'use strict';

// Fixes of the security review of the meta layer (remake-design/handover/review-meta.md),
// one block per finding. The reviewer's attack scripts (review-meta/attack-*.js) are
// ported here where they run without a database; the database ones run in the
// integration test (test/meta/integration).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { generateKeyPair, exportJWK, SignJWT } = require('jose');

const { createDb, DbError } = require('../meta/db');
const { Capabilities, NIL_UUID, MISSING_CONFIRMATIONS } = require('../meta/capabilities');
const { LegalGate } = require('../meta/legal');
const { createLoadoutProvider } = require('../meta/providers');
const { createLegacyBackend, deckProblem } = require('../meta/legacy');
const { ResultQueue } = require('../meta/resultQueue');
const { MatchRecorder, compactDeck } = require('../meta/recorder');
const { createLateRewardDelivery } = require('../meta/rewards');
const { createTokenVerifier, MAX_TOKEN_LENGTH } = require('../meta/auth');
const { createCardFromRow } = require('../game/cardFactory');
const CARD_ROWS = require('../game/ai/cardSnapshot.json');
const {
    USERS, SECRET, ISSUER, pgError, networkError, createFakeSupabase, filterValue, mintToken, silentLog
} = require('./meta/fakes');

const tmpDirs = [];
function tmpDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-review-'));
    tmpDirs.push(dir);
    return dir;
}
test.after(() => tmpDirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (predicate, timeoutMs = 3000) => {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error('condition not reached');
        await wait(5);
    }
};

function pvp(gameId, extra = {}) {
    return {
        gameId, mode: 'pvp', player1: USERS.alice, player2: USERS.bob, outcome: 'player1', endReason: 'heroDefeated',
        turns: 10, durationSeconds: 400, aiDifficulty: null, player1Deck: [], player2Deck: [], ...extra
    };
}

// A 30-card deck of engine card objects, as GameManager keeps it (originalDeck).
function engineDeck() {
    const rows = CARD_ROWS.filter(row => row.rarity !== 'legendary').slice(0, 15);
    return rows.flatMap(row => [createCardFromRow(row), createCardFromRow(row)]);
}

// ---- a database whose schema can be switched between LEGACY (1.x) and 2.0 ----------------
// mode 'legacy': no 2.0 functions or tables (PGRST202/PGRST205)
// mode 'v2':     record_match_result idempotent by game id
// recordHook(args, commit) may throw/answer instead of the normal call (lost responses).
function switchableDb({ mode = 'v2', accepted = new Set([USERS.alice, USERS.bob]) } = {}) {
    const state = {
        mode, probeOverride: null, recordHook: null,
        recorded: new Map(), v2Payments: 0, legacyWrites: 0, gold: { [USERS.alice]: 100, [USERS.bob]: 10 }
    };
    const commit = args => {
        if (state.recorded.has(args.p_game_id)) return { ...state.recorded.get(args.p_game_id), duplicate: true };
        state.v2Payments += 1;
        const side = (id, won) => ({ result: won ? 'win' : 'loss', gold: won ? 50 : 0, rankDelta: won ? 25 : -25, playerId: id });
        const summary = {
            gameId: args.p_game_id, duplicate: false,
            player1: side(args.p_player1, args.p_outcome === 'player1'),
            player2: args.p_player2 ? side(args.p_player2, args.p_outcome === 'player2') : null
        };
        state.recorded.set(args.p_game_id, summary);
        return summary;
    };
    const profile = id => ({ id, username: id === USERS.alice ? 'Alice' : 'Bob', rank: 1000, hero_id: 1, total_games: 3, wins: 2, losses: 1 });
    const handlers = {
        rpc: {
            get_match_loadout: async ({ p_user_id: userId }) => {
                if (state.mode !== 'v2') return pgError('PGRST202', 'Could not find the function public.get_match_loadout', 404);
                return userId === NIL_UUID ? { ok: false, error: 'profile_missing' } : {
                    ok: true, userId, username: 'U', rank: 1000, hero: { id: 1, name: 'Mage', ability_cost: 2 },
                    cardBack: { id: 1, slug: 'sanctum-seal' },
                    deck: { source: 'active', cards: CARD_ROWS.slice(0, 15).map((row, index) => ({ ...row, id: index + 1, quantity: 2 })) }
                };
            },
            record_match_result: async args => {
                if (args.p_mode === 'capability-probe' && state.probeOverride) return state.probeOverride();
                if (state.mode !== 'v2') {
                    return pgError('PGRST202', 'Could not find the function public.record_match_result in the schema cache', 404);
                }
                if (args.p_mode === 'capability-probe' || !args.p_game_id) return pgError('P0001', 'invalid_argument: mode');
                if (state.recordHook) return state.recordHook(args, commit);
                return commit(args);
            }
        },
        tables: {
            legal_acceptances: async query => {
                if (state.mode !== 'v2') return pgError('PGRST205', 'Could not find the table public.legal_acceptances', 404);
                const userId = filterValue(query, 'user_id');
                return userId && accepted.has(userId) ? [{ id: 1 }] : [];
            },
            legal_documents: async () => (state.mode !== 'v2'
                ? pgError('PGRST205', 'Could not find the table public.legal_documents', 404) : [{ version: '1.0' }]),
            profiles: async query => {
                if (query.op === 'update') return [];
                return [profile(filterValue(query, 'id'))];
            },
            heroes: async () => [{ id: 1, name: 'Mage', ability_name: 'Fireblast', ability_description: 'x', ability_cost: 2, image: 'm.png' }],
            decks: async () => [],
            player_cards: async () => [],
            cards: async query => filterValue(query, 'id').map(id => ({ id, name: `Card ${id}`, rarity: 'common' })),
            game_history: async query => {
                if (query.op === 'insert') state.legacyWrites += 1;
                return [];
            },
            player_currency: async query => {
                const id = filterValue(query, 'player_id');
                if (query.op === 'update') {
                    state.gold[id] = query.payload.gold_amount;
                    return [];
                }
                return [{ gold_amount: state.gold[id] }];
            },
            player_challenges: async () => []
        }
    };
    return { state, client: createFakeSupabase(handlers) };
}

async function assemble(fake, { dir = tmpDir(), recorderOptions = {}, settle = true, capsOptions = {} } = {}) {
    const log = silentLog();
    const db = createDb(fake.client, { timeoutMs: 500 });
    const caps = new Capabilities(db, { log, confirmRetryMs: 1, probeTimeoutMs: 300, ...capsOptions });
    if (settle) await caps.settle({ budgetMs: 500 });
    const legacy = createLegacyBackend({ db, log });
    const queue = new ResultQueue({ dir, log });
    const late = [];
    const recorder = new MatchRecorder({
        db, caps, legacy, queue, log, retryDelayMs: 1, backoffBaseMs: 10, backoffMaxMs: 30,
        onLateSummary: (result, summary) => late.push({ result, summary }), ...recorderOptions
    });
    const legal = new LegalGate({ db, termsVersion: '1.0', log });
    const loadouts = createLoadoutProvider({ db, caps, legal, legacy, log });
    return { db, caps, legacy, queue, recorder, late, log, dir, loadouts };
}

const alerts = log => log.lines.filter(line => line.includes('[ALERT]'));

// =====================================================================================
// M-1  "never pays twice"
// =====================================================================================

test('M-1b: odmítnutá nebo nečekaná odpověď sondy = unknown, nikdy missing', async () => {
    const answers = {
        'probe refused with another error': () => pgError('P0001', 'player_not_found'),
        'probe accepted (a function that does not validate)': () => ({ gameId: '' }),
        'constraint error': () => pgError('23503', 'violates foreign key constraint', 409)
    };
    for (const [label, answer] of Object.entries(answers)) {
        const fake = switchableDb();
        fake.state.probeOverride = answer;
        const env = await assemble(fake);
        assert.equal(env.caps.state('recordMatchResult'), 'unknown', label);
        // results are queued, never written through LEGACY
        assert.equal(await env.recorder.record(pvp(`b-${label.length}`)), null);
        assert.equal(fake.state.legacyWrites, 0, label);
        assert.equal(env.recorder.pendingCount(), 1);
        env.recorder.stop();
    }
    // get_match_loadout answering the probe oddly is unknown as well
    const db = createDb(createFakeSupabase({ rpc: { get_match_loadout: async () => ({ ok: true }) } }));
    const caps = new Capabilities(db, { log: silentLog(), confirmRetryMs: 1 });
    await caps.settle({ budgetMs: 100 });
    assert.equal(caps.state('matchLoadout'), 'unknown');
});

test(`M-1c: missing jen po ${MISSING_CONFIRMATIONS} shodných odpovědích "nenalezeno" a jen dokud nebyla funkce dostupná`, async () => {
    const fake = switchableDb({ mode: 'legacy' });
    const env = await assemble(fake, { settle: false });
    await env.caps.refresh();
    assert.equal(env.caps.state('recordMatchResult'), 'unknown', 'one PGRST202 is not enough');
    assert.equal(env.caps.confirming(), true);
    await env.caps.settle({ budgetMs: 500 });
    assert.equal(env.caps.state('recordMatchResult'), 'missing');

    // the owner applies the migrations: available at once
    fake.state.mode = 'v2';
    await env.caps.refresh();
    assert.equal(env.caps.state('recordMatchResult'), 'available');
    // ... and a later "not found" (schema reload, rollback) never flips back to missing
    fake.state.mode = 'legacy';
    for (let i = 0; i < 10; i++) await env.caps.refresh();
    assert.equal(env.caps.state('recordMatchResult'), 'unknown');
    assert.equal(env.caps.state('matchLoadout'), 'unknown');
    assert.equal(alerts(env.log).filter(line => line.includes('recordMatchResult')).length, 1, 'one [ALERT], not one per probe');
    fake.state.mode = 'v2';
    await env.caps.refresh();
    assert.equal(env.caps.state('recordMatchResult'), 'available');
});

test('M-1d: právní brána po přechodu available -> "nenalezeno" zůstane zavřená (fail closed)', async () => {
    const fake = switchableDb({ accepted: new Set([USERS.alice]) });
    const env = await assemble(fake);
    assert.equal((await env.loadouts.get(USERS.alice)).ok, true);
    assert.equal((await env.loadouts.get(USERS.bob)).error, 'legal_acceptance_required');
    fake.state.mode = 'legacy';           // the 2.0 objects answer "not found"
    await env.caps.refresh();
    for (const user of [USERS.alice, USERS.bob]) {
        await assert.rejects(env.loadouts.get(user), error => error.name === 'ProviderError' || /unknown/.test(error.detail));
    }
    // only acceptances missing while get_match_loadout works: still closed
    const mixed = switchableDb({ accepted: new Set() });
    const mixedEnv = await assemble(mixed, { settle: false });
    const original = mixedEnv.db.run;
    mixedEnv.db.run = (builder, label, options) => (/legal_acceptances/.test(label)
        ? Promise.reject(new DbError('missing', 'PGRST205', 'probe legal_acceptances: not found', 404))
        : original(builder, label, options));
    await mixedEnv.caps.settle({ budgetMs: 500 });
    // "not found" on a database that has 2.0 objects is unknown, never missing (re-check NEW-L1)
    assert.equal(mixedEnv.caps.state('legalAcceptances'), 'unknown');
    assert.equal(mixedEnv.caps.state('matchLoadout'), 'available');
    await assert.rejects(mixedEnv.loadouts.get(USERS.bob));
});

// review-meta/attack-recorder.js r3, on a migrated database: the first call commits but
// its answer is lost, the retry fails, the result is queued; then the probe answers
// "function not found" (PostgREST reloading its schema). It must not be paid again
// through LEGACY; once the function answers again the queued result is replayed and
// the database reports it as a duplicate.
test('M-1e (r3, migrovaná DB): ztracená odpověď + jednorázové "nenalezeno" ve frontě nezaplatí hru podruhé', async () => {
    for (const vanishFor of [1, 10]) {
        const fake = switchableDb();
        const env = await assemble(fake);
        env.recorder.start();
        let calls = 0;
        fake.state.recordHook = (args, commit) => {
            calls += 1;
            if (calls === 1) {
                commit(args);
                return { data: null, error: { message: 'AbortError: The operation was aborted due to timeout' }, status: 0 };
            }
            return networkError();
        };
        assert.equal(await env.recorder.record(pvp(`r3-${vanishFor}`)), null);
        assert.equal(env.recorder.pendingCount(), 1);
        assert.equal(fake.state.v2Payments, 1);

        // "not found" for a while (once, or for ten probes)
        fake.state.recordHook = null;
        fake.state.mode = 'legacy';
        for (let i = 0; i < vanishFor; i++) {
            await env.caps.refresh();
            env.recorder.kick();
            await wait(20);
            await env.recorder.flushing;
        }
        assert.notEqual(env.caps.state('recordMatchResult'), 'missing');
        assert.equal(fake.state.legacyWrites, 0, 'no LEGACY write');
        assert.equal(fake.state.gold[USERS.alice], 100, 'LEGACY gold untouched');
        assert.equal(env.recorder.pendingCount(), 1, 'still queued');

        fake.state.mode = 'v2';
        await env.caps.refresh();
        await until(() => env.late.length === 1);
        assert.equal(env.late[0].summary.duplicate, true);
        assert.equal(fake.state.v2Payments, 1, 'paid exactly once');
        assert.equal(env.recorder.pendingCount(), 0);
        env.recorder.stop();
    }
});

// r3 on a process that started on the LEGACY database: the migration is applied, a
// result is sent to record_match_result (answer lost), and the migration is rolled
// back. The result has been attempted: it stays queued, and after maxAgeMs it goes to
// failed-results.jsonl with [ALERT] — never to LEGACY.
test('M-1a/e (r3, DB začala jako LEGACY): pokus přes record_match_result už nikdy nejde do LEGACY; po maxAge dead-letter s ALERT', async () => {
    const fake = switchableDb({ mode: 'legacy' });
    let clock = Date.now();
    const env = await assemble(fake, { recorderOptions: { now: () => clock, maxAgeMs: 60 * 60 * 1000 } });
    env.recorder.start();
    assert.equal(env.caps.state('recordMatchResult'), 'missing');
    assert.equal((await env.recorder.record(pvp('legacy-before'))).legacy, true, 'LEGACY while the DB is 1.x');
    assert.equal(fake.state.legacyWrites, 1);

    fake.state.mode = 'v2';
    await env.caps.refresh();
    fake.state.recordHook = (args, commit) => {
        commit(args);
        return networkError();
    };
    assert.equal(await env.recorder.record(pvp('r3-legacy-start')), null);
    assert.equal(fake.state.v2Payments, 1);

    fake.state.recordHook = null;
    fake.state.mode = 'legacy';
    for (let i = 0; i < 5; i++) await env.caps.refresh();
    assert.equal(env.caps.state('recordMatchResult'), 'unknown');
    env.recorder.kick();
    await wait(30);
    await env.recorder.flushing;
    assert.equal(fake.state.legacyWrites, 1, 'no second LEGACY write');
    assert.equal(env.recorder.pendingCount(), 1);

    clock += 2 * 60 * 60 * 1000;
    await env.recorder.flush({ all: true });
    assert.equal(env.recorder.pendingCount(), 0);
    const failed = fs.readFileSync(path.join(env.dir, 'failed-results.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(failed.pop().result.gameId, 'r3-legacy-start');
    assert.ok(alerts(env.log).some(line => line.includes('r3-legacy-start')));
    assert.equal(fake.state.legacyWrites, 1);
    env.recorder.stop();
});

test('M-1a: po restartu na LEGACY DB se výsledek zkoušený přes record_match_result nezapíše přes LEGACY; nezkoušený ano (jednou)', async () => {
    const dir = tmpDir();
    const first = switchableDb();
    const env1 = await assemble(first, { dir, recorderOptions: { backoffBaseMs: 60000, backoffMaxMs: 60000 } });
    env1.recorder.start();
    first.state.recordHook = () => networkError();
    assert.equal(await env1.recorder.record(pvp('attempted')), null);
    // a result queued while the function was unknown (never sent)
    first.state.mode = 'legacy';
    first.state.probeOverride = () => networkError();
    await env1.caps.refresh();
    first.state.probeOverride = null;
    assert.equal(env1.caps.state('recordMatchResult'), 'unknown');
    assert.equal(await env1.recorder.record(pvp('never-sent')), null);
    env1.recorder.stop();
    assert.equal(env1.queue.get('attempted').attemptedV2, true);
    assert.equal(env1.queue.get('never-sent').attemptedV2, false);

    const second = switchableDb({ mode: 'legacy' });
    const env2 = await assemble(second, { dir });
    env2.recorder.start();
    assert.equal(env2.caps.state('recordMatchResult'), 'missing');
    await until(() => second.state.legacyWrites === 1);
    await wait(50);
    await env2.recorder.flushing;
    assert.equal(second.state.legacyWrites, 1, 'only the never-sent result');
    assert.deepEqual(env2.queue.list().map(entry => entry.result.gameId), ['attempted']);
    assert.ok(alerts(env2.log).some(line => line.includes('attempted') && line.includes('never written through LEGACY')));
    env2.recorder.stop();
});

// =====================================================================================
// LM-1  write-ahead and drain (review-meta/attack-drain.js)
// =====================================================================================

test('LM-1: výsledek je na disku před prvním pokusem; drain() počká na rozběhnutý pokus', async () => {
    const dir = tmpDir();
    const queue = new ResultQueue({ dir, log: silentLog() });
    const caps = { ensureKnown: async () => 'available', onChange() {}, refresh: async () => {}, state: () => 'available' };
    let onDiskAtFirstCall = null;
    const db = {
        rpc: () => {
            // a crash now would keep the result: the journal already has it
            if (onDiskAtFirstCall === null) {
                const reloaded = new ResultQueue({ dir, log: silentLog() });
                onDiskAtFirstCall = reloaded.load() === 1 && reloaded.get('drain-1').attemptedV2 === true;
            }
            return new Promise((_, reject) => setTimeout(() => reject(new DbError('transient', '', 'fetch failed', 0)), 300));
        }
    };
    const recorder = new MatchRecorder({ db, caps, legacy: {}, queue, log: silentLog(), attemptTimeoutsMs: [300], backoffBaseMs: 60000 });
    recorder.start();
    const result = { ...pvp('drain-1'), mode: 'ai', player2: null, aiDifficulty: 'hard' };
    recorder.record(result);
    await until(() => onDiskAtFirstCall !== null);
    assert.equal(onDiskAtFirstCall, true, 'written ahead of the first attempt');

    const started = Date.now();
    const left = await recorder.drain(5000);
    assert.ok(Date.now() - started >= 200, 'drain waited for the attempt in flight');
    assert.equal(left, 1, 'still queued, not lost');
    assert.equal(recorder.inflight.size, 0);
    recorder.stop();

    // a drain shorter than the attempt returns in time; the result stays on disk
    const slow = new MatchRecorder({
        db: { rpc: () => new Promise(() => {}) }, caps, legacy: {}, queue: new ResultQueue({ dir: tmpDir(), log: silentLog() }),
        log: silentLog(), attemptTimeoutsMs: [10000]
    });
    slow.start();
    slow.record(pvp('drain-2'));
    await wait(100);
    const t0 = Date.now();
    assert.equal(await slow.drain(100), 1);
    assert.ok(Date.now() - t0 < 1000);
    assert.ok(fs.readFileSync(slow.queue.pendingPath, 'utf8').includes('drain-2'));
    slow.stop();
});

// =====================================================================================
// M-4  queue: append-only journal, compact decks, size cap (review-meta/attack-queue.js)
// =====================================================================================

test('M-4: fronta — zápis nezávisí na její velikosti, balíčky jako jména/id, limit velikosti s ALERT, poškozený řádek = ALERT', async () => {
    const dir = tmpDir();
    const log = silentLog();
    const queue = new ResultQueue({ dir, log, maxEntries: 3000 });
    const caps = { ensureKnown: async () => 'available', onChange() {}, refresh: async () => {}, state: () => 'available' };
    const db = { rpc: async () => { throw new DbError('transient', '', 'fetch failed', 0); } };
    const recorder = new MatchRecorder({ db, caps, legacy: {}, queue, log, retryDelayMs: 0, backoffBaseMs: 3600e3, backoffMaxMs: 3600e3 });
    const deckA = engineDeck();
    const deckB = engineDeck();
    assert.ok(JSON.stringify(deckA).length > 4000, 'engine decks are large');
    assert.ok(JSON.stringify(compactDeck(deckA)).length < 1000);
    assert.equal(compactDeck(deckA).reduce((sum, row) => sum + row.quantity, 0), 30);
    assert.deepEqual(compactDeck([{ cardId: 7 }, { cardId: 7 }, 3]), [{ cardId: 3, quantity: 1 }, { cardId: 7, quantity: 2 }]);

    // one by one, then many games ending at once (group commit, never blocking the
    // event loop); what one enqueue writes does not depend on the queue size
    const appended = async gameId => {
        await queue.idle();
        const before = fs.existsSync(queue.pendingPath) ? fs.statSync(queue.pendingPath).size : 0;
        await recorder.record(pvp(gameId, { player1Deck: deckA, player2Deck: deckB }));
        await queue.idle();
        return fs.statSync(queue.pendingPath).size - before;
    };
    const firstWrite = await appended('q-1');
    for (let i = 2; i <= 30; i++) await recorder.record(pvp(`q-${i}`, { player1Deck: deckA, player2Deck: deckB }));
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 1);
    await Promise.all(Array.from({ length: 1969 }, (_, i) => recorder.record(pvp(`q-${31 + i}`, { player1Deck: deckA, player2Deck: deckB }))));
    clearInterval(ticker);
    assert.ok(ticks > 0, 'the event loop kept running');
    const lastWrite = await appended('q-2000');
    const N = 2000;
    assert.equal(queue.size(), N);
    assert.ok(firstWrite < 2500 && lastWrite <= firstWrite + 16,
        `bytes written per enqueue: ${firstWrite} with an empty queue, ${lastWrite} with ${N - 1} queued`);
    const size = fs.statSync(queue.pendingPath).size;
    assert.ok(size / N < 2000, `bytes per queued result: ${Math.round(size / N)}`);

    // a flush with the database still down does not rewrite anything
    for (const entry of queue.list()) entry.nextAttemptAt = 0;
    recorder.stopped = false;
    const flushStart = Date.now();
    await recorder.flush();
    recorder.stop();
    assert.equal(fs.statSync(queue.pendingPath).size, size, 'no write per retry');
    assert.ok(Date.now() - flushStart < 5000);

    // restart: everything is still there
    const again = new ResultQueue({ dir, log: silentLog() });
    assert.equal(again.load(), N);

    // a damaged line: [ALERT], the file copied aside, the other entries kept
    fs.appendFileSync(queue.pendingPath, '{"op":"put","entry":{"resu\n');
    const damagedLog = silentLog();
    const damaged = new ResultQueue({ dir, log: damagedLog });
    assert.equal(damaged.load(), N);
    assert.ok(alerts(damagedLog).some(line => /damaged/.test(line)));
    assert.ok(fs.readdirSync(dir).some(name => name.includes('.damaged-')));

    // size cap: the next result is kept in failed-results.jsonl with [ALERT]
    const capLog = silentLog();
    const small = new ResultQueue({ dir: tmpDir(), log: capLog, maxEntries: 5 });
    const capped = new MatchRecorder({ db, caps, legacy: {}, queue: small, log: capLog, retryDelayMs: 0, backoffBaseMs: 3600e3 });
    for (let i = 0; i < 6; i++) await capped.record(pvp(`cap-${i}`));
    assert.equal(small.size(), 5);
    assert.ok(alerts(capLog).some(line => line.includes('cap-5') && line.includes('queue full')));
    assert.ok(alerts(capLog).some(line => /holds \d+ results/.test(line)), 'warning before the cap');
    assert.ok(fs.readFileSync(small.failedPath, 'utf8').includes('cap-5'));
    capped.stop();
});

test('M-4: fronta ze starší verze (pending-results.json) se načte a nikdy nejde do LEGACY', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'pending-results.json'), JSON.stringify([
        { result: pvp('old-1'), firstQueuedAt: Date.now() - 1000, attempts: 3, nextAttemptAt: 0, lastError: 'x' }
    ]));
    const queue = new ResultQueue({ dir, log: silentLog() });
    assert.equal(queue.load(), 1);
    assert.equal(queue.get('old-1').attemptedV2, true);
    assert.ok(!fs.existsSync(path.join(dir, 'pending-results.json')));
    assert.equal(new ResultQueue({ dir, log: silentLog() }).load(), 1);
    // the same game in the journal (never sent) and in an old file: the old copy may have been sent
    fs.writeFileSync(path.join(dir, 'pending-results.json'), JSON.stringify([{ result: pvp('old-1') }]));
    fs.writeFileSync(path.join(dir, 'pending-results.jsonl'),
        `${JSON.stringify({ op: 'put', entry: { result: pvp('old-1'), attemptedV2: false } })}\n`);
    const both = new ResultQueue({ dir, log: silentLog() });
    assert.equal(both.load(), 1);
    assert.equal(both.get('old-1').attemptedV2, true);
    assert.equal(new ResultQueue({ dir, log: silentLog() }).load() && JSON.parse(
        fs.readFileSync(path.join(dir, 'pending-results.jsonl'), 'utf8').trim()).entry.attemptedV2, true);
});

test('INFO: .gitignore se zapíše jen do adresáře fronty, který server sám vytvořil', () => {
    const existing = tmpDir();
    new ResultQueue({ dir: existing, log: silentLog() }).load();
    assert.ok(!fs.existsSync(path.join(existing, '.gitignore')));
    const created = path.join(tmpDir(), 'queue');
    new ResultQueue({ dir: created, log: silentLog() }).load();
    assert.ok(fs.existsSync(path.join(created, '.gitignore')));
});

test('INFO: dodatečný rewardEarned nese gameId a v procesu se pošle nejvýš jednou', () => {
    const sent = [];
    const socket = { connected: true, emit: (event, payload) => sent.push({ event, payload }) };
    const deliver = createLateRewardDelivery({ sessions: { get: id => (id === USERS.alice ? socket : null) } });
    const summary = { gameId: 'g-1', player1: { result: 'win', gold: 50 }, player2: { result: 'loss', gold: 0 } };
    assert.equal(deliver(pvp('g-1'), summary), 1);
    assert.equal(deliver(pvp('g-1'), { ...summary, duplicate: true }), 0);
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0].payload.gameId, sent[0].payload.delayed, sent[0].payload.gold], ['g-1', true, 50]);
});

test('LOW-D: dodatečný rewardEarned dostane klient 1.x jen, když něco získal (PROTOCOL §7)', () => {
    const sent = [];
    const v2 = { connected: true, protocolVersion: 2, emit: (event, payload) => sent.push({ to: 'v2', payload }) };
    const v1 = { connected: true, protocolVersion: 1, emit: (event, payload) => sent.push({ to: 'v1', payload }) };
    const deliver = createLateRewardDelivery({ sessions: { get: id => ({ [USERS.alice]: v2, [USERS.bob]: v1 })[id] || null } });
    // re-check S8: nothing earned -> the 2.0 client is told, the 1.x client is not
    assert.equal(deliver(pvp('g-s8'), { player1: { result: 'win', gold: 0 }, player2: { result: 'loss', gold: 0 } }), 1);
    assert.deepEqual(sent.map(entry => entry.to), ['v2']);
    // gold or a progressed / completed challenge: the 1.x client gets it too
    deliver(pvp('g-gold'), { player1: { result: 'win', gold: 0 }, player2: { result: 'loss', gold: 5 } });
    deliver(pvp('g-prog'), { player1: { result: 'win', gold: 0 }, player2: { result: 'loss', gold: 0, challengeProgress: [{ id: 'c1' }] } });
    deliver(pvp('g-done'), { player1: { result: 'win', gold: 0 }, player2: { result: 'loss', gold: 0, completedChallenges: [{ id: 'c2' }] } });
    assert.deepEqual(sent.filter(entry => entry.to === 'v1').map(entry => entry.payload.gameId), ['g-gold', 'g-prog', 'g-done']);
});

// =====================================================================================
// Re-check NEW-L1  a 2.0 database never goes through LEGACY (recheck-srv/meta/attack-m1-variants.js restart2)
// =====================================================================================

test('NEW-L1: po restartu proti 2.0 DB, která hlásí „nenalezeno“, výsledek nikdy nezkoušený zůstane ve frontě (značka db-seen-v2.json)', async () => {
    const dir = tmpDir();
    const seen = { seenFile: path.join(dir, 'db-seen-v2.json'), databaseUrl: 'https://db-one.example' };
    // process 1: the database answers as 2.0 -> the marker is written beside the queue
    const fake = switchableDb();
    const env1 = await assemble(fake, { dir, capsOptions: seen });
    assert.equal(env1.caps.state('recordMatchResult'), 'available');
    assert.equal(JSON.parse(fs.readFileSync(seen.seenFile, 'utf8')).databaseUrl, 'https://db-one.example');
    // a result queued and never sent (the database was down when the game ended)
    env1.queue.load();
    await env1.queue.put({ result: pvp('never-sent'), attemptedV2: false, firstQueuedAt: Date.now() });

    // process 2: get_match_loadout / record_match_result (and everything else) answer "not found"
    fake.state.mode = 'legacy';
    const env2 = await assemble(fake, { dir, capsOptions: seen });
    env2.recorder.start();
    for (let i = 0; i < 5; i++) await env2.caps.refresh();
    assert.equal(env2.caps.state('recordMatchResult'), 'unknown');
    assert.equal(env2.caps.state('matchLoadout'), 'unknown');
    assert.equal(await env2.recorder.record(pvp('new-one')), null);
    await wait(50);
    assert.equal(fake.state.legacyWrites, 0, 'nothing through LEGACY');
    assert.deepEqual(env2.queue.list().map(entry => entry.result.gameId).sort(), ['never-sent', 'new-one']);
    assert.ok(alerts(env2.log).some(line => line.includes('2.0 database')));
    // the database is back: both are recorded by record_match_result
    fake.state.mode = 'v2';
    await env2.caps.refresh();
    env2.recorder.kick();
    await until(() => env2.queue.size() === 0);
    assert.equal(fake.state.v2Payments, 2);
    env2.recorder.stop();

    // the marker belongs to its database: another database URL decides by the probes again
    const other = switchableDb({ mode: 'legacy' });
    const env3 = await assemble(other, { dir, capsOptions: { ...seen, databaseUrl: 'https://db-two.example' } });
    assert.equal(env3.caps.state('recordMatchResult'), 'missing');
});

test('NEW-L1: částečně migrovaná DB (právní tabulky ano, record_match_result „nenalezeno“) není 1.x — žádný LEGACY ani bez značky', async () => {
    const fake = switchableDb();
    fake.state.probeOverride = () => pgError('PGRST202', 'Could not find the function public.record_match_result', 404);
    const env = await assemble(fake);
    for (let i = 0; i < 4; i++) await env.caps.refresh();
    assert.equal(env.caps.state('legalAcceptances'), 'available');
    assert.equal(env.caps.state('recordMatchResult'), 'unknown');
    env.recorder.start();
    assert.equal(await env.recorder.record(pvp('partial')), null);
    assert.equal(fake.state.legacyWrites, 0);
    assert.ok(env.queue.has('partial'));
    env.recorder.stop();
});

// =====================================================================================
// Re-check NEW-L2 / NEW-L3  result queue (recheck-srv/meta/queue-recovery-profile.js, attack-queue2.js import)
// =====================================================================================

test('NEW-L2: vyprázdnění fronty 2000 výsledků přepíše deník nejvýš jednou (ne stokrát); stav po restartu sedí', async () => {
    const dir = tmpDir();
    const lines = [];
    for (let i = 0; i < 2000; i++) {
        lines.push(JSON.stringify({ op: 'put', entry: { result: pvp(`q-${i}`), attemptedV2: true, firstQueuedAt: Date.now() } }));
    }
    fs.writeFileSync(path.join(dir, 'pending-results.jsonl'), `${lines.join('\n')}\n`);
    const queue = new ResultQueue({ dir, log: silentLog() });
    assert.equal(queue.load(), 2000);
    const removals = [];
    for (let i = 0; i < 2000; i++) {
        removals.push(queue.remove(`q-${i}`));
        // a game that ends during the drain
        if (i === 1500) removals.push(queue.put({ result: pvp('during-drain'), attemptedV2: false, firstQueuedAt: Date.now() }));
    }
    await Promise.all(removals);
    await queue.idle();
    assert.ok(queue.compactions <= 1, `compactions: ${queue.compactions}`);
    const reloaded = new ResultQueue({ dir, log: silentLog() });
    assert.equal(reloaded.load(), 1);
    assert.ok(reloaded.has('during-drain'));

    // steady traffic (put + del per game) still compacts, about once per 1000 journal lines
    const steady = new ResultQueue({ dir: tmpDir(), log: silentLog() });
    steady.load();
    for (let i = 0; i < 1500; i++) {
        steady.put({ result: pvp(`s-${i}`), attemptedV2: true, firstQueuedAt: Date.now() });
        steady.remove(`s-${i}`);
        if (i % 100 === 99) await steady.idle();
    }
    await steady.idle();
    assert.ok(steady.compactions >= 2 && steady.compactions <= 3, `compactions: ${steady.compactions}`);
    assert.ok(fs.readFileSync(steady.pendingPath, 'utf8').trim().split('\n').length <= 1200);
});

test('NEW-L3: poškozený starý pending-results.json bez .jsonl: jasné [ALERT], soubor odložený, žádné ENOENT', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'pending-results.json'), '[{"result": {"gameId": "x"');
    const log = silentLog();
    const queue = new ResultQueue({ dir, log });
    assert.equal(queue.load(), 0);
    const files = fs.readdirSync(dir);
    assert.ok(files.some(name => name.startsWith('pending-results.json.damaged-')), files.join(', '));
    assert.ok(!files.includes('pending-results.json'));
    const alert = alerts(log).join('\n');
    assert.match(alert, /pending-results\.json .*cannot be read.*moved to pending-results\.json\.damaged-/);
    assert.doesNotMatch(alert, /ENOENT/);
    // new results are queued as usual
    await queue.put({ result: pvp('after'), attemptedV2: false, firstQueuedAt: Date.now() });
    assert.equal(new ResultQueue({ dir, log: silentLog() }).load(), 1);
});

// =====================================================================================
// LM-2  JWKS (review-meta/attack-jwks-stale.js, attack-auth.js "remote JWKS")
// =====================================================================================

async function jwksServer() {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
    const state = { mode: 'ok', hits: 0 };
    const server = http.createServer((req, res) => {
        state.hits += 1;
        if (state.mode === '503') return res.writeHead(503).end('down');
        if (state.mode === 'html') return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>');
        if (state.mode === 'nokeys') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"x":1}');
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { state, privateKey, server, url: `http://127.0.0.1:${server.address().port}/auth/v1/.well-known/jwks.json` };
}

function esToken(privateKey, clock, { kid = 'k1' } = {}) {
    const now = Math.floor(clock / 1000);
    return new SignJWT({ role: 'authenticated' }).setProtectedHeader({ alg: 'ES256', kid })
        .setSubject(USERS.alice).setIssuer(ISSUER).setAudience('authenticated')
        .setIssuedAt(now).setExpirationTime(now + 3600).sign(privateKey);
}

const outcome = promise => promise.then(() => 'accepted', error => error.code);

test('LM-2: nedostupné nebo rozbité JWKS = AUTH_UNAVAILABLE (ne neplatný token)', async t => {
    const jwks = await jwksServer();
    t.after(() => jwks.server.close());
    for (const mode of ['503', 'html', 'nokeys']) {
        jwks.state.mode = mode;
        const verify = createTokenVerifier({ jwksUrl: jwks.url, issuer: ISSUER, log: silentLog() });
        assert.equal(await outcome(verify(await esToken(jwks.privateKey, Date.now()))), 'AUTH_UNAVAILABLE', mode);
    }
    const refused = createTokenVerifier({ jwksUrl: 'http://127.0.0.1:9/jwks.json', issuer: ISSUER, log: silentLog() });
    assert.equal(await outcome(refused(await esToken(jwks.privateKey, Date.now()))), 'AUTH_UNAVAILABLE');
    jwks.state.mode = 'ok';
    const verify = createTokenVerifier({ jwksUrl: jwks.url, issuer: ISSUER, log: silentLog() });
    assert.equal(await outcome(verify(await esToken(jwks.privateKey, Date.now()))), 'accepted');
});

test('LM-2: při výpadku JWKS slouží poslední dobrá sada klíčů; obnova s back-off; neznámé kid nezahltí endpoint', async t => {
    const jwks = await jwksServer();
    t.after(() => jwks.server.close());
    let clock = Date.now();
    const log = silentLog();
    const verify = createTokenVerifier({ jwksUrl: jwks.url, issuer: ISSUER, now: () => clock, log });
    assert.equal(await outcome(verify(await esToken(jwks.privateKey, clock))), 'accepted');
    assert.equal(jwks.state.hits, 1);

    jwks.state.mode = '503';
    clock += 11 * 60 * 1000;               // older than the 10 min refresh
    assert.equal(await outcome(verify(await esToken(jwks.privateKey, clock))), 'accepted', 'stale keys serve');
    await wait(50);
    for (let i = 0; i < 20; i++) await verify(await esToken(jwks.privateKey, clock));
    await wait(50);
    assert.ok(jwks.state.hits <= 2, `20 handshakes during the outage caused ${jwks.state.hits - 1} fetch(es)`);
    assert.ok(alerts(log).some(line => /JWKS reload failed/.test(line)));

    // back-off over: one more try
    clock += 6000;
    await verify(await esToken(jwks.privateKey, clock));
    await until(() => jwks.state.hits === 3, 2000);

    // the endpoint is back
    jwks.state.mode = 'ok';
    clock += 60 * 1000;
    assert.equal(await outcome(verify(await esToken(jwks.privateKey, clock))), 'accepted');
    await wait(50);

    // unknown key ids: refused as invalid, at most one reload per cooldown
    const hitsBefore = jwks.state.hits;
    const { privateKey: stranger } = await generateKeyPair('ES256');
    for (let i = 0; i < 50; i++) {
        assert.equal(await outcome(verify(await esToken(stranger, clock, { kid: `k-${i}` }))), 'AUTH_TOKEN_INVALID');
    }
    assert.ok(jwks.state.hits - hitsBefore <= 1);

    // keys older than a day are not used any more
    jwks.state.mode = '503';
    clock += 25 * 60 * 60 * 1000;
    assert.equal(await outcome(verify(await esToken(jwks.privateKey, clock))), 'AUTH_UNAVAILABLE');
});

// =====================================================================================
// L-5 test gaps (surviving mutations) and INFO token lifetime
// =====================================================================================

test('L-5: limit délky tokenu 8192, pevné algoritmy (HS384/HS512 se stejným tajemstvím neprojdou)', async () => {
    const verify = createTokenVerifier({ jwtSecret: SECRET, issuer: ISSUER });
    const now = Date.now();
    const padded = size => mintToken({ now, extra: { pad: 'a'.repeat(size) } });
    // the longest token that still fits (binary search over the padding)
    let low = 0;
    let high = MAX_TOKEN_LENGTH;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if ((await padded(middle)).length <= MAX_TOKEN_LENGTH) low = middle;
        else high = middle - 1;
    }
    const fits = await padded(low);
    assert.ok(fits.length <= MAX_TOKEN_LENGTH && fits.length > MAX_TOKEN_LENGTH - 8, `token length ${fits.length}`);
    assert.equal(await outcome(verify(fits)), 'accepted');
    let extra = low + 1;
    while ((await padded(extra)).length <= MAX_TOKEN_LENGTH) extra += 1;
    assert.equal(await outcome(verify(await padded(extra))), 'AUTH_TOKEN_INVALID');

    for (const alg of ['HS384', 'HS512']) {
        assert.equal(await outcome(verify(await mintToken({ alg }))), 'AUTH_TOKEN_INVALID', alg);
    }
});

test('INFO: token vydaný v budoucnu nebo s extrémní platností se odmítne i se správným podpisem', async () => {
    const verify = createTokenVerifier({ jwtSecret: SECRET, issuer: ISSUER });
    const now = Date.now();
    assert.equal(await outcome(verify(await mintToken({ now: now + 365 * 24 * 3600e3 }))), 'AUTH_TOKEN_INVALID', 'iat a year ahead');
    assert.equal(await outcome(verify(await mintToken({ expiresInSeconds: 100 * 365 * 24 * 3600 }))), 'AUTH_TOKEN_INVALID', 'exp 100 years');
    assert.equal(await outcome(verify(await mintToken({ expiresInSeconds: 3600 }))), 'accepted');
    assert.equal(await outcome(verify(await mintToken({ expiresInSeconds: 6 * 24 * 3600 }))), 'accepted', 'a week is allowed');
});

test('L-5: sonda record_match_result přijme jen invalid_argument; LEGACY balíček s nevlastněnou kartou = card_not_owned', async () => {
    const fake = switchableDb();
    fake.state.probeOverride = () => pgError('P0001', 'invalid_mode');
    const env = await assemble(fake);
    assert.equal(env.caps.state('recordMatchResult'), 'unknown');
    fake.state.probeOverride = () => pgError('P0001', 'invalid_argument: mode');
    await env.caps.refresh();
    assert.equal(env.caps.state('recordMatchResult'), 'available');

    const cards = new Map();
    const rows = [];
    for (let id = 1; id <= 15; id++) {
        cards.set(id, 2);
        rows.push({ card_id: id, quantity: 2, cards: { id, rarity: 'common' } });
    }
    assert.equal(deckProblem(rows, cards), null);
    cards.set(15, 1);
    assert.equal(deckProblem(rows, cards), 'card_not_owned');
    cards.delete(15);
    assert.equal(deckProblem(rows, cards), 'card_not_owned');
});

// =====================================================================================
// L-3  start-up with a database that does not answer
// =====================================================================================

test('L-3: server poslouchá hned; sondy mají timeout; start je omezený i bez odpovědi DB', async () => {
    const { loadConfig } = require('../meta/config');
    const { createGameServer } = require('../meta/app');
    const { FakeGameManager } = require('./meta/fakes');
    const hang = () => new Promise(() => {});
    const supabase = createFakeSupabase({
        rpc: { get_match_loadout: hang, record_match_result: hang },
        tables: { legal_acceptances: hang, legal_documents: hang }
    });
    const config = loadConfig({
        SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_KEY: 'service', SUPABASE_JWT_SECRET: SECRET,
        CORS_ORIGIN: 'http://localhost:5173', MATCH_QUEUE_DIR: tmpDir()
    });
    const server = createGameServer({
        config, supabase, GameManagerClass: FakeGameManager, log: silentLog(),
        capabilityOptions: { probeTimeoutMs: 200 }, startupProbeBudgetMs: 600
    });
    const started = Date.now();
    const starting = server.start(0);
    await until(() => server.httpServer.listening, 2000);
    const ping = await fetch(`http://127.0.0.1:${server.httpServer.address().port}/api/ping`);
    assert.equal(ping.status, 200, 'listening while the probes run');
    await starting;
    assert.ok(Date.now() - started < 3000, `start-up took ${Date.now() - started} ms`);
    assert.equal(server.caps.anyUnknown(), true);
    await server.stop({ drainMs: 0 });
});
