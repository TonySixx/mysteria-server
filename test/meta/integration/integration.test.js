'use strict';

// Integration test of the server's database side against a throwaway local
// postgres:15.8 + PostgREST, started by run.sh in this folder (never the live
// database). supabase-js talks to PostgREST through a small proxy that serves the
// /rest/v1 prefix, exactly as against Supabase.
//
// Phases (IT_PHASE): legacy  — production schema as of 2026-12-19, no 2.0 migrations
//                    v2      — after a10..a60 + a70
//                    release — after b10, b20, b30
//
// Environment from run.sh: IT_PHASE, IT_REST_URL, IT_JWT_SECRET, IT_PG_CONTAINER,
// IT_REST_CONTAINER, IT_EXCLUDED_RULES (=enforce once the corrected a60 is on remake-2.0).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createClient } = require('@supabase/supabase-js');
const { SignJWT } = require('jose');

const { loadConfig } = require('../../../meta/config');
const { createGameServer } = require('../../../meta/app');
const { FakeGameManager, silentLog } = require('../fakes');
const { DbError } = require('../../../meta/db');

const PHASE = process.env.IT_PHASE;
const REST_URL = process.env.IT_REST_URL;
const SECRET = process.env.IT_JWT_SECRET;
const PG_CONTAINER = process.env.IT_PG_CONTAINER;
const REST_CONTAINER = process.env.IT_REST_CONTAINER;
const EXCLUDED_RULES = process.env.IT_EXCLUDED_RULES === 'enforce'
    ? {} : { todo: 'record_match_result excluded-games fix pending in a60 (coordinator will announce)' };

if (!PHASE || !REST_URL || !SECRET) {
    test('integration environment', t => t.skip('run through test/meta/integration/run.sh'));
    return;
}

const RUN = crypto.randomBytes(3).toString('hex');
const gameId = name => `it-${RUN}-${name}`;

async function sign(claims) {
    return new SignJWT(claims).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuedAt().setExpirationTime('1h')
        .sign(new TextEncoder().encode(SECRET));
}

// /rest/v1/* -> PostgREST /*
function startProxy() {
    const target = new URL(REST_URL);
    const server = http.createServer((req, res) => {
        if (!req.url.startsWith('/rest/v1')) {
            res.writeHead(404).end();
            return;
        }
        const upstream = http.request({
            host: target.hostname, port: target.port, method: req.method,
            path: req.url.slice('/rest/v1'.length) || '/', headers: { ...req.headers, host: target.host }
        }, answer => {
            res.writeHead(answer.statusCode, answer.headers);
            answer.pipe(res);
        });
        upstream.on('error', () => {
            if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'upstream unavailable' }));
        });
        req.pipe(upstream);
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let proxy;
let baseUrl;
let serviceKey;
let anonKey;
let admin;
let env;
const players = {};

function docker(...args) {
    return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function sql(statement) {
    return docker('exec', PG_CONTAINER, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
        '-X', '-q', '-At', '-c', statement);
}

async function waitForRest(timeoutMs = 30000) {
    const start = Date.now();
    for (;;) {
        const { error } = await admin.from('cards').select('id').limit(1);
        if (!error) return;
        if (Date.now() - start > timeoutMs) throw new Error(`PostgREST not ready: ${error.message}`);
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}

// After an outage: postgres accepts connections, then PostgREST is restarted (it
// would otherwise reconnect on its own back-off schedule), then it answers.
async function waitForDatabase(timeoutMs = 60000) {
    const start = Date.now();
    for (;;) {
        try {
            docker('exec', PG_CONTAINER, 'pg_isready', '-U', 'supabase_admin', '-d', 'postgres');
            sql('select 1');
            break;
        } catch (error) {
            if (Date.now() - start > timeoutMs) throw new Error(`postgres not ready: ${error.message}`);
            await new Promise(resolve => setTimeout(resolve, 300));
        }
    }
    if (REST_CONTAINER) docker('restart', '-t', '1', REST_CONTAINER);
    await waitForRest(Math.max(5000, timeoutMs - (Date.now() - start)));
}

const historyRows = async userId => {
    const { count } = await admin.from('game_history').select('id', { count: 'exact', head: true }).eq('player_id', userId);
    return count;
};

async function profile(userId) {
    const { data, error } = await admin.from('profiles').select('*').eq('id', userId).single();
    if (error) throw new Error(error.message);
    return data;
}

async function gold(userId) {
    const { data } = await admin.from('player_currency').select('gold_amount').eq('player_id', userId).maybeSingle();
    return data ? data.gold_amount : null;
}

function userClient(token) {
    return createClient(baseUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: { headers: { Authorization: `Bearer ${token}` } }
    });
}

function pvp(name, extra = {}) {
    return {
        gameId: gameId(name), mode: 'pvp', player1: players.alice, player2: players.bob, outcome: 'player1',
        endReason: 'heroDefeated', turns: 10, durationSeconds: 400, startedAt: new Date(Date.now() - 400000).toISOString(),
        endedAt: new Date().toISOString(), aiDifficulty: null, player1Deck: [], player2Deck: [], ...extra
    };
}

function ai(name, extra = {}) {
    return pvp(name, { mode: 'ai', player2: null, aiDifficulty: 'hard', ...extra });
}

test.before(async () => {
    proxy = await startProxy();
    baseUrl = `http://127.0.0.1:${proxy.address().port}`;
    serviceKey = await sign({ role: 'service_role', iss: 'supabase' });
    anonKey = await sign({ role: 'anon', iss: 'supabase' });
    admin = createClient(baseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    await waitForRest();
    for (const [key, username] of [['alice', 'ItAlice'], ['bob', 'ItBob'], ['carol', 'ItCarol']]) {
        const { data, error } = await admin.from('profiles').select('id').eq('username', username).single();
        if (error) throw new Error(`fixture player ${username}: ${error.message}`);
        players[key] = data.id;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-it-'));
    const config = loadConfig({
        SUPABASE_URL: baseUrl, SUPABASE_SERVICE_KEY: serviceKey, SUPABASE_JWT_SECRET: SECRET,
        CORS_ORIGIN: 'http://localhost:5173', MATCH_QUEUE_DIR: dir
    });
    env = createGameServer({
        config, supabase: createClient(baseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }),
        GameManagerClass: FakeGameManager, log: silentLog(),
        recorderOptions: { retryDelayMs: 50, backoffBaseMs: 300, backoffMaxMs: 1000, attemptTimeoutsMs: [3000, 3000] }
    });
    env.dir = dir;
    await env.start(0);
});

test.after(async () => {
    if (env) await env.stop({ drainMs: 0 });
    if (proxy) await new Promise(resolve => proxy.close(resolve));
    if (env) fs.rmSync(env.dir, { recursive: true, force: true });
});

// =============================================================================
if (PHASE === 'legacy') {
    test('LEGACY DB: no 2.0 function or table is detected', () => {
        assert.deepEqual(env.caps.snapshot(), {
            matchLoadout: 'missing', recordMatchResult: 'missing', legalAcceptances: 'missing', legalDocuments: 'missing'
        });
    });

    test('LEGACY DB: loadout from the 1.x tables, username from profiles, no legal gate', async () => {
        const loadout = await env.providers.loadoutProvider.get(players.alice);
        assert.equal(loadout.ok, true);
        assert.equal(loadout.username, 'ItAlice');
        assert.equal(loadout.deck.cards.reduce((sum, card) => sum + card.quantity, 0), 30);
        assert.equal(typeof loadout.hero.name, 'string');
        assert.equal((await env.providers.profileProvider.get(players.bob)).username, 'ItBob');
        assert.ok((await env.providers.catalogProvider.getCards()).length >= 150);
    });

    test('LEGACY DB: results recorded with the 1.x rules (PvP 50 gold, rank ±25; AI hard 40 gold)', async () => {
        const goldBefore = await gold(players.alice);
        const [a, b] = [await profile(players.alice), await profile(players.bob)];
        const summary = await env.recorder.record(pvp('legacy-pvp'));
        assert.equal(summary.legacy, true);
        assert.equal(await gold(players.alice), goldBefore + 50);
        assert.equal((await profile(players.alice)).rank, a.rank + 25);
        assert.equal((await profile(players.bob)).rank, Math.max(0, b.rank - 25));
        const { data: history } = await admin.from('game_history').select('id').eq('player_id', players.alice);
        assert.ok(history.length >= 1);

        const goldAi = await gold(players.alice);
        await env.recorder.record(ai('legacy-ai'));
        assert.equal(await gold(players.alice), goldAi + 40);
    });

    // SECURITY review M-1 at the LEGACY database state: a result an earlier process
    // already sent to record_match_result (queue entry attemptedV2) may have been paid
    // there, so it is never written through LEGACY; a never-sent one is, once.
    test('LEGACY DB (M-1): a queued result once sent to record_match_result is never written through LEGACY', async () => {
        const goldBefore = await gold(players.alice);
        const historyBefore = await historyRows(players.alice);
        const queue = env.recorder.queue;
        await queue.put({ result: pvp('legacy-attempted'), attemptedV2: true, firstQueuedAt: Date.now() });
        await queue.put({ result: pvp('legacy-never-sent'), attemptedV2: false, firstQueuedAt: Date.now() });
        env.recorder.kick();
        const start = Date.now();
        while (queue.has(gameId('legacy-never-sent')) && Date.now() - start < 10000) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        await env.recorder.flush({ all: true });
        assert.equal(await gold(players.alice), goldBefore + 50, 'only the never-sent result is paid (LEGACY 50 gold)');
        assert.equal(await historyRows(players.alice), historyBefore + 1);
        assert.equal(queue.has(gameId('legacy-attempted')), true, 'still queued');
        await queue.remove(gameId('legacy-attempted'));
    });
}

// =============================================================================
if (PHASE === 'v2') {
    test('2.0 DB: every capability is detected on its own', () => {
        assert.deepEqual(env.caps.snapshot(), {
            matchLoadout: 'available', recordMatchResult: 'available', legalAcceptances: 'available', legalDocuments: 'available'
        });
    });

    test('2.0 DB: the server Terms version matches legal_documents', async () => {
        assert.deepEqual(await env.legal.checkDocuments(), { ok: true, current: '1.0' });
    });

    test('2.0 DB: legal gate — refused until the player accepts through accept_terms, then the loadout', async () => {
        const before = await env.providers.loadoutProvider.get(players.carol);
        assert.deepEqual([before.ok, before.error], [false, 'legal_acceptance_required']);

        // a token whose user_metadata claims acceptance changes nothing
        const claiming = await sign({ sub: players.carol, role: 'authenticated', aud: 'authenticated',
            user_metadata: { terms_version: '1.0', age_confirmed: true } });
        assert.equal((await env.providers.loadoutProvider.get(players.carol)).error, 'legal_acceptance_required');

        for (const key of ['alice', 'bob', 'carol']) {
            const token = key === 'carol' ? claiming
                : await sign({ sub: players[key], role: 'authenticated', aud: 'authenticated' });
            const { error } = await userClient(token).rpc('accept_terms',
                { p_terms_version: '1.0', p_privacy_version: '1.0', p_age_confirmed: true });
            assert.equal(error, null, error && error.message);
        }
        const after = await env.providers.loadoutProvider.get(players.carol);
        assert.equal(after.ok, true);
        assert.equal(after.username, 'ItCarol');
        assert.equal(after.deck.total, 30);
        assert.ok(after.cardBack && after.cardBack.slug);
    });

    test('2.0 DB: record_match_result through the recorder; a replay is not paid twice', async () => {
        const goldBefore = await gold(players.alice);
        const summary = await env.recorder.record(pvp('v2-pvp'));
        assert.equal(summary.gameId, gameId('v2-pvp'));
        assert.ok(summary.player1 && summary.player2);
        const goldAfter = await gold(players.alice);
        assert.ok(goldAfter > goldBefore, 'winner is paid');

        const replay = await env.recorder.record(pvp('v2-pvp'));
        assert.equal(replay.duplicate, true);
        assert.equal(await gold(players.alice), goldAfter);
    });

    // review-meta/attack-recorder.js r3: the first call commits but its answer is lost,
    // the retry fails, the result is queued; then the probe answers "function not
    // found" once (PostgREST reloading its schema cache). It must not be paid again
    // through LEGACY; when the function answers again the replay is a duplicate.
    test('2.0 DB (M-1, r3): lost answer + one "function not found" probe -> paid exactly once', async () => {
        const goldBefore = await gold(players.alice);
        const [rankAlice, rankBob] = [(await profile(players.alice)).rank, (await profile(players.bob)).rank];
        const historyBefore = await historyRows(players.alice);
        const late = [];
        const originalLate = env.recorder.onLateSummary;
        env.recorder.onLateSummary = (result, summary) => late.push(summary);
        const rpc = env.db.rpc;
        let calls = 0;
        let probeMissing = false;
        env.db.rpc = async (name, args, options) => {
            if (name === 'record_match_result' && args.p_mode === 'capability-probe' && probeMissing) {
                probeMissing = false;
                throw new DbError('missing', 'PGRST202', 'rpc record_match_result: Could not find the function (PGRST202)', 404);
            }
            if (name !== 'record_match_result' || args.p_mode === 'capability-probe') return rpc(name, args, options);
            calls += 1;
            if (calls === 1) {
                await rpc(name, args, options);
                throw new DbError('transient', '', 'rpc record_match_result: The operation was aborted due to timeout', 0);
            }
            throw new DbError('transient', '', 'rpc record_match_result: fetch failed', 0);
        };
        try {
            assert.equal(await env.recorder.record(pvp('v2-r3')), null);
            assert.equal(env.recorder.pendingCount(), 1);
            assert.equal(await gold(players.alice), goldBefore + 50, 'the first call committed');

            probeMissing = true;
            await env.caps.refresh();
            assert.notEqual(env.caps.state('recordMatchResult'), 'missing');
            env.recorder.kick();
            await new Promise(resolve => setTimeout(resolve, 1500));
            if (env.recorder.flushing) await env.recorder.flushing;
            assert.equal(await gold(players.alice), goldBefore + 50, 'not paid again');
            assert.equal((await profile(players.alice)).rank, rankAlice + 25);
            assert.equal((await profile(players.bob)).rank, Math.max(0, rankBob - 25));
            assert.equal(await historyRows(players.alice), historyBefore + 1, 'no LEGACY history row');
            assert.equal(env.recorder.pendingCount(), 1);
        } finally {
            env.db.rpc = rpc;
        }
        await env.caps.refresh();
        assert.equal(env.caps.state('recordMatchResult'), 'available');
        await env.recorder.flush({ all: true });
        env.recorder.onLateSummary = originalLate;
        assert.equal(env.recorder.pendingCount(), 0);
        assert.equal(late.length, 1);
        assert.equal(late[0].duplicate, true);
        assert.equal(await gold(players.alice), goldBefore + 50, 'paid exactly once');
    });

    test('2.0 DB: database down -> queued on disk -> recorded when it is back, reward delivered late', async () => {
        const late = [];
        const original = env.recorder.onLateSummary;
        env.recorder.onLateSummary = (result, summary) => {
            late.push(summary);
            original(result, summary);
        };
        try {
            docker('stop', '-t', '2', PG_CONTAINER);
            const summary = await env.recorder.record(pvp('v2-down'));
            assert.equal(summary, null);
            assert.equal(env.recorder.pendingCount(), 1);
            assert.ok(fs.readFileSync(path.join(env.dir, 'pending-results.jsonl'), 'utf8').includes(gameId('v2-down')));
        } finally {
            docker('start', PG_CONTAINER);
        }
        await waitForDatabase(60000);
        const start = Date.now();
        while (late.length === 0 && Date.now() - start < 30000) {
            env.recorder.kick();
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        env.recorder.onLateSummary = original;
        assert.equal(late.length, 1);
        assert.equal(late[0].gameId, gameId('v2-down'));
        assert.equal(env.recorder.pendingCount(), 0);
        const { data } = await admin.from('match_results').select('game_id').eq('game_id', gameId('v2-down'));
        assert.equal(data.length, 1);
    });

    test('2.0 DB: a player who no longer exists — recorded for the other side or refused once, never retried', async () => {
        const unknown = '99999999-9999-4999-8999-999999999999';
        const calls = [];
        const rpc = env.db.rpc;
        env.db.rpc = (...args) => {
            calls.push(args[0]);
            return rpc(...args);
        };
        try {
            const summary = await env.recorder.record(pvp('v2-unknown', { player2: unknown }));
            assert.equal(calls.filter(name => name === 'record_match_result').length, 1, 'exactly one call');
            assert.equal(env.recorder.pendingCount(), 0, 'not queued for retry');
            if (summary === null) {
                // function error: dropped with an alert, kept for the owner
                assert.ok(fs.readFileSync(path.join(env.dir, 'failed-results.jsonl'), 'utf8').includes(gameId('v2-unknown')));
            } else {
                assert.equal(summary.gameId, gameId('v2-unknown'));
            }
        } finally {
            env.db.rpc = rpc;
        }
    });

    // ---- excluded games (contract; the rule lives in record_match_result) -------------------
    test('excluded games: a short game ended by surrender — the leaver takes a normal loss, the other player gets nothing',
        EXCLUDED_RULES, async () => {
            const [a, b] = [await profile(players.alice), await profile(players.bob)];
            const goldA = await gold(players.alice);
            // Bob (player2) surrenders on turn 2
            const summary = await env.recorder.record(pvp('short-surrender', { turns: 2, endReason: 'surrender', outcome: 'player1' }));
            const [a2, b2] = [await profile(players.alice), await profile(players.bob)];
            assert.equal(b2.rank, Math.max(0, b.rank - 25), 'leaver loses rank');
            assert.equal(b2.losses, b.losses + 1);
            assert.equal(b2.total_games, b.total_games + 1);
            assert.equal(a2.rank, a.rank, 'the other player: no rank');
            assert.equal(a2.wins, a.wins, 'no win');
            assert.equal(await gold(players.alice), goldA, 'no gold');
            assert.equal(summary.player1.countsForRewards, false);
            assert.ok(summary.player1.rewardBlockedReason);
        });

    test('excluded games: a short game ended by hero defeat is a normal game', EXCLUDED_RULES, async () => {
        const a = await profile(players.alice);
        const summary = await env.recorder.record(pvp('short-defeat', { turns: 2, endReason: 'heroDefeated' }));
        assert.equal((await profile(players.alice)).rank, a.rank + 25);
        assert.equal(summary.player1.countsForRewards, true);
    });

    test('excluded games: past the per-pair cap nothing counts for either side (history only)', EXCLUDED_RULES, async () => {
        // ItBob vs ItCarol: play until the cap answers
        let blocked = null;
        for (let i = 0; i < 12 && !blocked; i++) {
            const summary = await env.recorder.record(pvp(`pair-${i}`, { player1: players.bob, player2: players.carol }));
            if (summary.player1.countsForRewards === false && summary.player2.countsForRewards === false) blocked = summary;
        }
        assert.ok(blocked, 'the cap was reached within 12 games');
        const [b, c] = [await profile(players.bob), await profile(players.carol)];
        const goldB = await gold(players.bob);
        await env.recorder.record(pvp('pair-after-cap', { player1: players.bob, player2: players.carol }));
        const [b2, c2] = [await profile(players.bob), await profile(players.carol)];
        assert.deepEqual([b2.rank, b2.wins, b2.total_games], [b.rank, b.wins, b.total_games]);
        assert.deepEqual([c2.rank, c2.losses, c2.total_games], [c.rank, c.losses, c.total_games]);
        assert.equal(await gold(players.bob), goldB);
        const { data } = await admin.from('match_results').select('game_id').eq('game_id', gameId('pair-after-cap'));
        assert.equal(data.length, 1, 'history is kept');
    });

    test('excluded games: at most 20 rewarded AI wins per rolling 24 h', EXCLUDED_RULES, async () => {
        let last = null;
        for (let i = 0; i < 22; i++) last = await env.recorder.record(ai(`ai-cap-${i}`, { player1: players.carol }));
        assert.equal(last.player1.countsForRewards, false);
        assert.ok(last.player1.rewardBlockedReason);
        assert.equal(last.player1.gold, 0);
    });

    test('leaderboard view: anon reads public fields, win rate from 10 games, stable positions', async () => {
        const anon = createClient(baseUrl, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
        const { data, error } = await anon.from('leaderboard').select('*').order('rank_position').limit(100);
        assert.equal(error, null, error && error.message);
        assert.ok(data.length >= 3);
        assert.deepEqual(Object.keys(data[0]).sort(), ['card_back_id', 'draws', 'hero_id', 'id', 'losses', 'rank',
            'rank_position', 'total_games', 'username', 'win_rate', 'win_rate_position', 'wins', 'wins_position'].sort());
        data.forEach((row, index) => assert.equal(row.rank_position, index + 1));
        for (const row of data) {
            if (row.total_games < 10) assert.equal(row.win_rate, null);
            else assert.ok(Math.abs(Number(row.win_rate) - row.wins / row.total_games) < 0.0001);
        }
        const { error: writeError } = await anon.from('leaderboard').update({ rank: 9999 }).eq('id', players.alice);
        assert.ok(writeError, 'not writable');
    });
}

// =============================================================================
if (PHASE === 'release') {
    test('after b10/b20/b30: the server-side functions still work with the service role', async () => {
        assert.equal(env.caps.state('matchLoadout'), 'available');
        assert.equal(env.caps.state('recordMatchResult'), 'available');
        assert.equal(env.caps.state('legalAcceptances'), 'available');
        const loadout = await env.providers.loadoutProvider.get(players.alice);
        assert.equal(loadout.ok, true);
        const summary = await env.recorder.record(pvp('release-pvp'));
        assert.equal(summary.gameId, gameId('release-pvp'));
    });

    test('after b30: the loadout and the catalogue carry the rebalanced cards', async () => {
        const cards = await env.providers.catalogProvider.getCards();
        const byName = Object.fromEntries(cards.map(card => [card.name, card]));
        assert.equal(byName['Fire Elemental'].health, 5);
        assert.equal(byName['Shadow Assassin'].attack, 3);
        assert.equal(byName['Lava Golem'].health, 6);
        assert.equal(byName['Mind Control'].mana_cost, 7);
        assert.equal(byName.Fireball.effect, 'Deal 6 damage to an enemy character');
        assert.equal(byName['Water Elemental'].effect, 'Freeze an enemy minion when played');
    });

    test('after b20: anon still reads the leaderboard', async () => {
        const anon = createClient(baseUrl, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
        const { data, error } = await anon.from('leaderboard').select('username, win_rate').limit(5);
        assert.equal(error, null, error && error.message);
        assert.ok(data.length > 0);
    });

    test('database rows are reachable for the owner check (sql helper)', () => {
        assert.equal(sql("select count(*) > 0 from public.cards where name = 'Hellfire'"), 't');
    });
}
