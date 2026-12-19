'use strict';

// Database side of the server with a fake Supabase client: capability detection,
// loadout + legal gate, match recording (idempotency, retry, durable queue, late
// delivery, function errors), rewardEarned pass-through, LEGACY paths.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDb, classify } = require('../meta/db');
const { Capabilities, NIL_UUID } = require('../meta/capabilities');
const { LegalGate } = require('../meta/legal');
const { createLoadoutProvider, createProfileProvider, normalizeLoadout } = require('../meta/providers');
const { createLegacyBackend, deckProblem } = require('../meta/legacy');
const { ResultQueue } = require('../meta/resultQueue');
const { MatchRecorder, validateResult, toRpcArgs, plainResult } = require('../meta/recorder');
const { rewardEarnedPayload, BLOCK_MESSAGES } = require('../meta/rewards');
const {
    USERS, ok, pgError, networkError, createFakeSupabase, filterValue, silentLog
} = require('./meta/fakes');

const tmpDirs = [];
function tmpDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-backend-'));
    tmpDirs.push(dir);
    return dir;
}
test.after(() => tmpDirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

// ---- fake 2.0 database -----------------------------------------------------------
function loadoutFor(userId, extra = {}) {
    return {
        ok: true, error: null, userId, username: `user-${userId.slice(0, 4)}`, rank: 1000,
        hero: { id: 1, name: 'Mage', ability_name: 'Fireblast', ability_description: 'Deal 1 damage', ability_cost: 2, image: 'mage.png' },
        cardBack: { id: 1, slug: 'sanctum-seal', name: 'Sanctum Seal', rarity: 'common' },
        deck: { id: 7, name: 'Deck', source: 'active', problem: null, total: 30,
            cards: [{ id: 1, name: 'Fire Elemental', quantity: 2 }] },
        ...extra
    };
}

function summaryFor(result, extra = {}) {
    const side = (playerId, won) => ({
        result: won ? 'win' : 'loss', countsForRewards: true, rewardBlockedReason: null, gold: won ? 50 : 0,
        goldBalance: 100, rankBefore: 1000, rankAfter: won ? 1025 : 975, rankDelta: won ? 25 : -25,
        completedChallenges: [], challengeProgress: [], unlockedCardBacks: [], playerId
    });
    return {
        gameId: result.p_game_id, duplicate: false,
        player1: side(result.p_player1, result.p_outcome === 'player1'),
        player2: result.p_player2 ? side(result.p_player2, result.p_outcome === 'player2') : null,
        ...extra
    };
}

// A stateful fake of record_match_result: validation first, idempotent per game id.
function recordFunction({ failures = [] } = {}) {
    const recorded = new Map();
    const fn = async args => {
        if (args.p_mode === 'capability-probe' || !args.p_game_id) return pgError('P0001', 'invalid_argument: mode');
        if (failures.length) return failures.shift();
        if (recorded.has(args.p_game_id)) return { ...recorded.get(args.p_game_id), duplicate: true };
        const summary = summaryFor(args);
        recorded.set(args.p_game_id, summary);
        return summary;
    };
    fn.recorded = recorded;
    return fn;
}

function v2Handlers({ accepted = new Set([USERS.alice, USERS.bob]), record = recordFunction(), termsVersion = '1.0' } = {}) {
    return {
        rpc: {
            get_match_loadout: async ({ p_user_id: userId }) => (userId === NIL_UUID
                ? { ok: false, error: 'profile_missing' } : loadoutFor(userId)),
            record_match_result: record
        },
        tables: {
            legal_acceptances: async query => {
                const userId = filterValue(query, 'user_id');
                if (userId === undefined) return [];
                return accepted.has(userId) && filterValue(query, 'terms_version') === termsVersion ? [{ id: 1 }] : [];
            },
            legal_documents: async () => [{ version: termsVersion }],
            profiles: async query => {
                const id = filterValue(query, 'id');
                return [{ id, username: '<b>Alice</b>', rank: 1200 }];
            }
        }
    };
}

async function backend(handlers, { recorderOptions = {}, dir = tmpDir() } = {}) {
    const log = silentLog();
    const client = createFakeSupabase(handlers);
    const db = createDb(client, { timeoutMs: 500 });
    const caps = new Capabilities(db, { log, confirmRetryMs: 1 });
    await caps.settle({ budgetMs: 500 });
    const legal = new LegalGate({ db, termsVersion: '1.0', log });
    const legacy = createLegacyBackend({ db, log });
    const queue = new ResultQueue({ dir, log });
    const late = [];
    const recorder = new MatchRecorder({
        db, caps, legacy, queue, log, retryDelayMs: 1, backoffBaseMs: 20, backoffMaxMs: 50,
        onLateSummary: (result, summary) => late.push({ result, summary }), ...recorderOptions
    });
    recorder.start();
    const loadouts = createLoadoutProvider({ db, caps, legal, legacy, log });
    return { client, db, caps, legal, legacy, queue, recorder, loadouts, log, late, dir };
}

function pvpResult(extra = {}) {
    return {
        gameId: 'game-1', mode: 'pvp', player1: USERS.alice, player2: USERS.bob, outcome: 'player1',
        endReason: 'heroDefeated', turns: 9, durationSeconds: 420, startedAt: '2026-12-19T10:00:00.000Z',
        endedAt: '2026-12-19T10:07:00.000Z', aiDifficulty: null, player1Deck: [1, 2], player2Deck: [3], ...extra
    };
}

const until = async (predicate, timeoutMs = 2000) => {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error('condition not reached');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
};

// ---- classification -----------------------------------------------------------------
test('chyby databáze: síť/PGRST00x/5xx = dočasné; PGRST202/PGRST205 = chybí; 42501 = odepřeno; P0001/22003 = odmítnuto', () => {
    assert.equal(classify({ message: 'TypeError: fetch failed' }, 0), 'transient');
    assert.equal(classify({ code: 'PGRST002' }, 503), 'transient');
    assert.equal(classify({ code: '57P01' }, 503), 'transient');
    assert.equal(classify({}, 502), 'transient');
    assert.equal(classify({ code: 'PGRST202' }, 404), 'missing');
    assert.equal(classify({ code: 'PGRST205' }, 404), 'missing');
    assert.equal(classify({ code: '42501' }, 401), 'denied');
    assert.equal(classify({ code: 'P0001' }, 400), 'rejected');
    assert.equal(classify({ code: '22003' }, 400), 'rejected');
    assert.equal(classify({ code: '23503' }, 409), 'rejected');
});

// ---- capabilities ------------------------------------------------------------------
test('detekce schopností: každá funkce/tabulka zvlášť; živá DB bez migrací = LEGACY; nedostupná DB = unknown', async () => {
    const migrated = await backend(v2Handlers());
    assert.deepEqual(migrated.caps.snapshot(), {
        matchLoadout: 'available', recordMatchResult: 'available', legalAcceptances: 'available', legalDocuments: 'available'
    });
    // the probe never writes: record_match_result refuses the probe in its validation
    assert.equal(migrated.client.calls.find(call => call.name === 'record_match_result').args.p_mode, 'capability-probe');

    const live = await backend({ tables: {} });
    assert.deepEqual(Object.values(live.caps.snapshot()), ['missing', 'missing', 'missing', 'missing']);
    // 'missing' only after repeated "not found" answers (SECURITY review M-1)
    assert.ok(live.client.calls.filter(call => call.name === 'get_match_loadout').length >= 3);

    const partial = await backend({ ...v2Handlers(), rpc: { get_match_loadout: v2Handlers().rpc.get_match_loadout } });
    assert.equal(partial.caps.state('matchLoadout'), 'available');
    // a database with some 2.0 objects is not 1.x: "not found" is unknown, never LEGACY (re-check NEW-L1)
    assert.equal(partial.caps.state('recordMatchResult'), 'unknown');

    const denied = await backend({ rpc: { record_match_result: async () => pgError('42501', 'permission denied for function', 401) } });
    assert.equal(denied.caps.state('recordMatchResult'), 'denied');

    const down = createFakeSupabase({ rpc: { get_match_loadout: networkError, record_match_result: networkError },
        tables: { legal_acceptances: networkError, legal_documents: networkError } });
    const caps = new Capabilities(createDb(down), { log: silentLog(), confirmRetryMs: 1 });
    await caps.refresh();
    assert.equal(caps.anyUnknown(), true);
    assert.equal(caps.state('legalAcceptances'), 'unknown');
});

// ---- loadout + legal gate ---------------------------------------------------------------
test('loadout: z get_match_loadout; username jen z DB; cena schopnosti se ořízne na 0–10', async () => {
    const env = await backend(v2Handlers());
    const loadout = await env.loadouts.get(USERS.alice);
    assert.equal(loadout.ok, true);
    assert.equal(loadout.userId, USERS.alice);
    assert.equal(loadout.username, `user-${USERS.alice.slice(0, 4)}`);
    const normalized = normalizeLoadout(loadoutFor(USERS.alice, {
        hero: { id: 1, name: 'Mage', ability_cost: 999 }
    }), USERS.alice);
    assert.equal(normalized.hero.ability_cost, 10);
    assert.throws(() => normalizeLoadout(loadoutFor(USERS.bob), USERS.alice), error => /mismatch/.test(error.detail));
    assert.throws(() => normalizeLoadout({ ...loadoutFor(USERS.alice), deck: { cards: [{ id: 1, quantity: 9 }] } }, USERS.alice));
    await assert.rejects(env.loadouts.get('not-a-uuid'));
    // ok:false from the database is passed on with its code
    const refused = normalizeLoadout({ ok: false, error: 'profile_missing' }, USERS.carol);
    assert.deepEqual([refused.ok, refused.error], [false, 'profile_missing']);
});

test('právní brána: bez souhlasu se současnou verzí legal_acceptance_required; zdroj je jen tabulka legal_acceptances', async () => {
    const env = await backend(v2Handlers({ accepted: new Set([USERS.alice]) }));
    assert.equal((await env.loadouts.get(USERS.alice)).ok, true);
    const refused = await env.loadouts.get(USERS.bob);
    assert.deepEqual([refused.ok, refused.error], [false, 'legal_acceptance_required']);
    const query = env.client.calls.filter(call => call.table === 'legal_acceptances' && filterValue(call, 'user_id') === USERS.bob)[0];
    assert.equal(filterValue(query, 'terms_version'), '1.0');
    assert.equal(filterValue(query, 'age_confirmed'), true);

    // acceptance of an older version does not count
    const old = await backend(v2Handlers({ termsVersion: '0.9' }));
    assert.equal((await old.loadouts.get(USERS.alice)).error, 'legal_acceptance_required');
    const check = await old.legal.checkDocuments();
    assert.deepEqual(check, { ok: false, current: '0.9' });
    assert.ok(old.log.lines.some(line => /LEGAL_TERMS_VERSION is 1.0/.test(line)));
});

test('právní brána: nečitelná tabulka = hra se nespustí (fail closed); živá DB bez tabulky = LEGACY bez brány', async () => {
    const handlers = v2Handlers();
    let fail = false;
    const original = handlers.tables.legal_acceptances;
    handlers.tables.legal_acceptances = async query => (fail ? pgError('42501', 'permission denied for table', 401) : original(query));
    const env = await backend(handlers);
    fail = true;
    await env.caps.refresh();
    assert.equal(env.caps.state('legalAcceptances'), 'denied');
    await assert.rejects(env.loadouts.get(USERS.alice), error => /cannot be read/.test(error.detail)
        && !/legal_acceptances|rpc/.test(error.message));

    const legacyDb = await backend(legacyHandlers());
    const loadout = await legacyDb.loadouts.get(USERS.alice);
    assert.equal(loadout.ok, true);
    assert.equal(loadout.legal, null);

    // denied get_match_loadout is not LEGACY: the game start is refused (review R9)
    const deniedLoadout = v2Handlers();
    deniedLoadout.rpc.get_match_loadout = async () => pgError('42501', 'permission denied for function', 401);
    const deniedEnv = await backend(deniedLoadout);
    assert.equal(deniedEnv.caps.state('matchLoadout'), 'denied');
    await assert.rejects(deniedEnv.loadouts.get(USERS.alice), error => /denied/.test(error.detail));
});

// ---- recorder ----------------------------------------------------------------------------
test('výsledek: předá se 1:1 do record_match_result a klient dostane souhrn', async () => {
    const env = await backend(v2Handlers());
    const summary = await env.recorder.record(pvpResult());
    assert.equal(summary.gameId, 'game-1');
    const call = env.client.calls.filter(c => c.name === 'record_match_result').pop();
    assert.deepEqual(call.args, toRpcArgs(plainResult(pvpResult())));
    assert.deepEqual(call.args.p_player1_deck, [{ cardId: 1, quantity: 1 }, { cardId: 2, quantity: 1 }]);
    assert.deepEqual(Object.keys(call.args).sort(), ['p_ai_difficulty', 'p_duration_seconds', 'p_end_reason', 'p_game_id',
        'p_mode', 'p_outcome', 'p_player1', 'p_player1_deck', 'p_player2', 'p_player2_deck', 'p_turns'].sort());
    const payload = rewardEarnedPayload(summary, 'player1');
    assert.deepEqual([payload.result, payload.gold, payload.rankDelta], ['win', 50, 25]);
});

test('výsledek: opakované odeslání téže hry se nezapočítá dvakrát (souběžně i později)', async () => {
    const record = recordFunction();
    const env = await backend(v2Handlers({ record }));
    const [a, b] = await Promise.all([env.recorder.record(pvpResult()), env.recorder.record(pvpResult())]);
    assert.equal(a, b, 'concurrent calls share one database call');
    assert.equal(env.client.calls.filter(c => c.name === 'record_match_result' && c.args.p_game_id === 'game-1').length, 1);
    const replay = await env.recorder.record(pvpResult());
    assert.equal(replay.duplicate, true);
    assert.equal(record.recorded.size, 1);
});

test('výsledek: neplatný výsledek se odmítne bez volání databáze', async () => {
    const env = await backend(v2Handlers());
    await assert.rejects(env.recorder.record(pvpResult({ player2: USERS.alice })), /player2/);
    await assert.rejects(env.recorder.record(pvpResult({ outcome: 'draw', endReason: 'surrender' })), /draw/);
    await assert.rejects(env.recorder.record(pvpResult({ mode: 'ai', aiDifficulty: 'nightmare', player2: null })), /aiDifficulty/);
    assert.deepEqual(validateResult(pvpResult()), []);
    assert.equal(env.client.calls.filter(c => c.name === 'record_match_result' && c.args.p_game_id === 'game-1').length, 0);
});

test('výsledek: DB nedostupná -> fronta na disku -> po návratu DB se zapíše a odměna dorazí dodatečně', async () => {
    const record = recordFunction({ failures: [networkError(), pgError('PGRST002', 'Could not query the database', 503)] });
    const env = await backend(v2Handlers({ record }));
    const summary = await env.recorder.record(pvpResult({ gameId: 'game-down' }));
    assert.equal(summary, null, 'no rewardEarned from GameManager');
    assert.equal(env.recorder.pendingCount(), 1);
    const onDisk = fs.readFileSync(path.join(env.dir, 'pending-results.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(onDisk.filter(line => line.op === 'put').pop().entry.result.gameId, 'game-down');

    await until(() => env.late.length === 1);
    assert.equal(env.late[0].summary.gameId, 'game-down');
    assert.equal(env.recorder.pendingCount(), 0);
    assert.equal(record.recorded.size, 1);
    env.recorder.stop();
});

test('výsledek: fronta přežije restart procesu', async () => {
    const dir = tmpDir();
    const down = recordFunction({ failures: [networkError(), networkError(), networkError(), networkError()] });
    const first = await backend(v2Handlers({ record: down }), { dir, recorderOptions: { backoffBaseMs: 60000, backoffMaxMs: 60000 } });
    assert.equal(await first.recorder.record(pvpResult({ gameId: 'game-restart' })), null);
    first.recorder.stop();

    const second = await backend(v2Handlers(), { dir });
    await until(() => second.late.length === 1);
    assert.equal(second.late[0].result.gameId, 'game-restart');
    assert.equal(second.recorder.pendingCount(), 0);
    second.recorder.stop();
});

test('výsledek: chyba funkce (P0001, 22003) se neopakuje — zahodí se s ALERT a uloží do failed-results', async () => {
    for (const failure of [pgError('P0001', 'unknown_player'), pgError('22003', 'integer out of range')]) {
        const record = recordFunction({ failures: [failure] });
        const env = await backend(v2Handlers({ record }));
        const before = env.client.calls.length;
        assert.equal(await env.recorder.record(pvpResult({ gameId: `game-${failure.error.code}` })), null);
        assert.equal(env.client.calls.length - before, 1, 'exactly one call, no retry');
        assert.equal(env.recorder.pendingCount(), 0);
        assert.ok(env.log.lines.some(line => line.includes('[ALERT]') && line.includes(failure.error.code)));
        const failed = fs.readFileSync(path.join(env.dir, 'failed-results.jsonl'), 'utf8').trim().split('\n');
        assert.equal(JSON.parse(failed[0]).result.gameId, `game-${failure.error.code}`);
        env.recorder.stop();
    }
});

test('výsledek: dočasná chyba se zkusí znovu hned jednou a projde', async () => {
    const record = recordFunction({ failures: [pgError('57014', 'canceling statement due to statement timeout', 500)] });
    const env = await backend(v2Handlers({ record }));
    const summary = await env.recorder.record(pvpResult({ gameId: 'game-retry' }));
    assert.equal(summary.gameId, 'game-retry');
    assert.equal(env.recorder.pendingCount(), 0);
    env.recorder.stop();
});

test('výsledek: souhrn z DB jde do rewardEarned beze změny (proč se hra nezapočítala)', () => {
    const side = {
        result: 'win', countsForStats: false, countsForRewards: false, rewardBlockedReason: 'opponent_left_early',
        gold: 0, goldBalance: 40, rankBefore: 1000, rankAfter: 1000, rankDelta: 0,
        completedChallenges: [], challengeProgress: [], unlockedCardBacks: [], someFutureField: { nested: true }
    };
    const payload = rewardEarnedPayload({ gameId: 'g', rewardBlockedReason: 'short_game', player1: side, player2: null }, 'player1');
    for (const [key, value] of Object.entries(side)) assert.deepEqual(payload[key], value, key);
    assert.match(payload.message, /opponent left the game early/);
    // a readable text for every code of record_match_result (a60); unknown codes still get one
    const codes = ['left_early', 'opponent_left_early', 'short_game', 'same_opponent_cap', 'ai_daily_cap'];
    for (const code of codes) {
        const message = rewardEarnedPayload({ player1: { ...side, rewardBlockedReason: code } }, 'player1').message;
        assert.equal(message, BLOCK_MESSAGES[code], code);
        assert.ok(!/\d/.test(message), `${code}: no numbers (they live in game_rules)`);
    }
    assert.match(rewardEarnedPayload({ player1: { ...side, rewardBlockedReason: 'new_code' } }, 'player1').message, /did not count/);
    assert.equal(rewardEarnedPayload({ player1: { ...side, rewardBlockedReason: 'left_early' } }, 'player1').rewardBlockedReason, 'left_early');
    assert.equal(rewardEarnedPayload({ gameId: 'g', player1: side, player2: null }, 'player2'), null);
    const withMessage = rewardEarnedPayload({ player1: { ...side, message: 'From the database' } }, 'player1');
    assert.equal(withMessage.message, 'From the database');
});

// ---- contract of the excluded-games rule (owned by record_match_result) ------------------
// The server passes truthful inputs and never computes rewards itself; the
// rule (short game / per-pair cap / AI daily cap) is enforced by the database
// function and covered by the integration run against the migrated database.
test('výsledek: server nic nepočítá — krátká hra s odchodem se předá s pravdivým turns a endReason', async () => {
    const env = await backend(v2Handlers());
    await env.recorder.record(pvpResult({ gameId: 'short', turns: 2, endReason: 'surrender', outcome: 'player2' }));
    const call = env.client.calls.filter(c => c.name === 'record_match_result').pop();
    assert.deepEqual([call.args.p_turns, call.args.p_end_reason, call.args.p_outcome], [2, 'surrender', 'player2']);
    env.recorder.stop();
});

// ---- LEGACY database (no 2.0 migrations) --------------------------------------------------
function legacyHandlers(state = { gold: { [USERS.alice]: 100, [USERS.bob]: 10 }, inserts: [], updates: [] }) {
    const profile = id => ({ id, username: id === USERS.alice ? 'Alice' : 'Bob', rank: 1000, hero_id: 1,
        total_games: 3, wins: 2, losses: 1 });
    return {
        state,
        tables: {
            profiles: async query => {
                if (query.op === 'update') {
                    state.updates.push({ table: 'profiles', id: filterValue(query, 'id'), payload: query.payload });
                    return [];
                }
                return [profile(filterValue(query, 'id'))];
            },
            heroes: async () => [{ id: 1, name: 'Mage', ability_name: 'Fireblast', ability_description: 'Deal 1 damage to enemy hero', ability_cost: 2, image: 'm.png' }],
            decks: async () => [],
            player_cards: async () => [],
            cards: async query => filterValue(query, 'id').map(id => ({ id, name: `Card ${id}`, rarity: 'common' })),
            game_history: async query => {
                state.inserts.push(query.payload);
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
}

test('LEGACY: živá DB bez migrací — loadout ze startovního balíčku, username z profiles', async () => {
    const env = await backend(legacyHandlers());
    const loadout = await env.loadouts.get(USERS.alice);
    assert.equal(loadout.ok, true);
    assert.equal(loadout.username, 'Alice');
    assert.equal(loadout.deck.source, 'starter_fallback');
    assert.equal(loadout.deck.cards.reduce((sum, card) => sum + card.quantity, 0), 30);
    assert.equal(loadout.cardBack.slug, 'sanctum-seal');
    assert.equal(deckProblem([{ card_id: 1, quantity: 3 }], new Map()), 'unknown_card');
});

test('LEGACY: zápis výsledku pravidly 1.x (50 zlata, ±25 rank), odpojení v PvP se nezapisuje', async () => {
    const handlers = legacyHandlers();
    const env = await backend(handlers);
    const summary = await env.recorder.record(pvpResult({ gameId: 'legacy-1' }));
    assert.equal(summary.legacy, true);
    assert.equal(handlers.state.gold[USERS.alice], 150);
    assert.equal(handlers.state.gold[USERS.bob], 10);
    assert.equal(handlers.state.inserts.length, 1);
    assert.equal(summary.player1.rankDelta, 25);
    assert.equal(summary.player2.rankDelta, -25);
    assert.equal(await env.recorder.record(pvpResult({ gameId: 'legacy-2', endReason: 'disconnect' })), null);
    assert.equal(handlers.state.inserts.length, 1);

    const ai = await env.recorder.record({ ...pvpResult({ gameId: 'legacy-ai', mode: 'ai', player2: null, aiDifficulty: 'hard', player2Deck: [] }) });
    assert.equal(ai.player1.gold, 40);
    assert.equal(rewardEarnedPayload(ai, 'player1').rankDelta, undefined, 'no rank in AI games');
    env.recorder.stop();
});

test('profil pro seznam hráčů online: jméno přesně z DB (nečistěné, klient ho vykreslí jako text)', async () => {
    const env = await backend(v2Handlers());
    const profiles = createProfileProvider({ db: env.db });
    assert.deepEqual(await profiles.get(USERS.alice), { userId: USERS.alice, username: '<b>Alice</b>', rank: 1200 });
    assert.equal(await profiles.get('x'), null);
});

test('fake: ok() helper', () => {
    assert.deepEqual(ok([1]), { data: [1], error: null, status: 200 });
});
