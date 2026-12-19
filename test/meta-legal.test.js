'use strict';

// End to end over real sockets with the real GameManager and a fake 2.0 database:
// the legal gate (server-side table legal_acceptances only) refuses joinGame and
// startAIGame, a 1.x client gets a refusal it understands, and a legal/database
// outage fails closed without leaving the player stuck in the matchmaking queue.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io: connectClient } = require('socket.io-client');

const { loadConfig } = require('../meta/config');
const { createGameServer } = require('../meta/app');
const snapshot = require('../game/ai/cardSnapshot.json');
const {
    SECRET, USERS, createFakeSupabase, filterValue, mintToken, networkError, pgError, silentLog
} = require('./meta/fakes');

const CARDS = snapshot.map((row, index) => ({ id: index + 1, ...row }));
const NAMES = { [USERS.alice]: 'Alice_DB', [USERS.bob]: 'Bob_DB', [USERS.carol]: 'Carol_DB' };

function loadoutFor(userId) {
    const units = CARDS.filter(card => card.type === 'unit' && card.rarity !== 'legendary').slice(0, 15);
    return {
        ok: true, error: null, userId, username: NAMES[userId], rank: 1000,
        hero: { id: 1, name: 'Fire Mage', ability_name: 'Fireblast', ability_description: 'Deal 2 damage to enemy hero', ability_cost: 2, image: 'mage' },
        cardBack: { id: 1, slug: 'sanctum-seal', name: 'Sanctum Seal', rarity: 'common' },
        deck: { id: 1, name: 'Deck', source: 'active', problem: null, total: 30, cards: units.map(card => ({ ...card, quantity: 2 })) }
    };
}

// db.legal: 'ok' | 'down' | 'denied'; db.loadout: 'ok' | 'down'
function fakeDatabase(db) {
    return createFakeSupabase({
        rpc: {
            // The fake function never checks acceptance itself, so every refusal
            // below comes from the server's own gate.
            get_match_loadout: async ({ p_user_id: userId }) => {
                if (userId === '00000000-0000-0000-0000-000000000000') return { ok: false, error: 'profile_missing' };
                if (db.loadout === 'down') return networkError();
                return loadoutFor(userId);
            },
            record_match_result: async args => (args.p_mode === 'capability-probe'
                ? pgError('P0001', 'invalid_argument: mode') : { gameId: args.p_game_id, player1: null, player2: null })
        },
        tables: {
            legal_acceptances: async query => {
                if (db.legal === 'down') return networkError();
                if (db.legal === 'denied') return pgError('42501', 'permission denied for table legal_acceptances', 401);
                const userId = filterValue(query, 'user_id');
                return userId && db.accepted.has(userId) && filterValue(query, 'terms_version') === '1.0' ? [{ id: 1 }] : [];
            },
            legal_documents: async () => [{ version: '1.0' }],
            profiles: async query => [{ id: filterValue(query, 'id'), username: NAMES[filterValue(query, 'id')], rank: 1000 }],
            cards: async () => CARDS
        }
    });
}

function once(socket, event, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
        socket.once(event, value => {
            clearTimeout(timer);
            resolve(value);
        });
    });
}

async function startServer(db) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-legal-'));
    const config = loadConfig({
        SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_KEY: 'service', SUPABASE_JWT_SECRET: SECRET,
        CORS_ORIGIN: 'http://localhost:5173', MATCH_QUEUE_DIR: dir
    });
    const server = createGameServer({
        config, supabase: fakeDatabase(db), log: silentLog(), capabilityOptions: { confirmRetryMs: 1 }, startupProbeBudgetMs: 2000
    });
    const { port } = await server.start(0);
    const clients = [];
    return {
        server,
        manager: server.gameManager,
        async connect(sub, { v2 = true } = {}) {
            const auth = v2 ? { token: await mintToken({ sub }), protocolVersion: 2, clientVersion: '2.0.0' }
                : { token: await mintToken({ sub }), userId: sub, username: 'ignored' };
            const client = connectClient(`http://127.0.0.1:${port}`, {
                auth, transports: ['websocket'], reconnection: false, forceNew: true
            });
            clients.push(client);
            await once(client, 'connect');
            return client;
        },
        async close() {
            for (const gameId of [...server.gameManager.games.keys()]) server.gameManager.removeGame(gameId);
            clients.forEach(client => client.close());
            await server.stop({ drainMs: 0 });
            fs.rmSync(dir, { recursive: true, force: true });
        }
    };
}

// Nothing of the refused request is left behind in GameManager.
function assertNotQueued(manager, userId) {
    assert.equal(manager.queue.has(userId), false, 'not in the queue');
    assert.equal(manager.pendingJoins.size, 0, 'no pending join');
    assert.equal(manager.userGames.has(userId), false, 'not in a game');
}

test('právní brána end-to-end: klient 2.0 bez souhlasu dostane legal_acceptance_required u joinGame i startAIGame', async t => {
    const db = { legal: 'ok', loadout: 'ok', accepted: new Set() };
    const env = await startServer(db);
    t.after(() => env.close());
    assert.equal(env.server.caps.state('legalAcceptances'), 'available');

    const alice = await env.connect(USERS.alice);
    const refused = once(alice, 'joinGameResponse');
    alice.emit('joinGame', {});
    assert.deepEqual(await refused, {
        status: 'error', code: 'legal_acceptance_required', message: 'You cannot play right now.'
    });
    assertNotQueued(env.manager, USERS.alice);

    const refusedAi = once(alice, 'joinGameResponse');
    alice.emit('startAIGame', { difficulty: 'easy' });
    const ai = await refusedAi;
    assert.deepEqual([ai.status, ai.code, ai.isAIGame], ['error', 'legal_acceptance_required', true]);
    assertNotQueued(env.manager, USERS.alice);
    assert.equal(env.manager.games.size, 0);

    // after accepting (a row in legal_acceptances) the same socket can search
    db.accepted.add(USERS.alice);
    const waiting = once(alice, 'joinGameResponse');
    alice.emit('joinGame', {});
    assert.equal((await waiting).status, 'waiting');
    assert.equal(env.manager.queue.has(USERS.alice), true);
});

test('právní brána end-to-end: klient 1.x bez souhlasu dostane chybu (error), žádnou joinGameResponse', async t => {
    const db = { legal: 'ok', loadout: 'ok', accepted: new Set() };
    const env = await startServer(db);
    t.after(() => env.close());
    const old = await env.connect(USERS.bob, { v2: false });
    let responses = 0;
    old.on('joinGameResponse', () => { responses += 1; });

    const error = once(old, 'error');
    old.emit('joinGame', { userId: USERS.bob, username: 'Bob' });
    assert.equal(await error, 'You cannot play right now.');

    const aiError = once(old, 'error');
    old.emit('startAIGame', { difficulty: 'easy' });
    const aiRefusal = await aiError;
    assert.equal(aiRefusal.message, 'Failed to start AI game');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(responses, 0, 'the 1.x client treats any joinGameResponse as a found match');
    assertNotQueued(env.manager, USERS.bob);
});

test('výpadek: nečitelná legal_acceptances nebo nedostupná DB = odmítnutí (fail closed), fronta se nezasekne', async t => {
    const db = { legal: 'ok', loadout: 'ok', accepted: new Set([USERS.alice, USERS.bob]) };
    const env = await startServer(db);
    t.after(() => env.close());
    const alice = await env.connect(USERS.alice);
    const bob = await env.connect(USERS.bob);

    // legal table not reachable
    db.legal = 'down';
    let answer = once(alice, 'joinGameResponse');
    alice.emit('joinGame', {});
    assert.deepEqual([(await answer).status, (await answer).code], ['error', 'server_error']);
    assertNotQueued(env.manager, USERS.alice);

    // legal table not readable for the server (grant missing): also refused
    db.legal = 'denied';
    await env.server.caps.refresh();
    assert.equal(env.server.caps.state('legalAcceptances'), 'denied');
    answer = once(alice, 'joinGameResponse');
    alice.emit('joinGame', {});
    assert.equal((await answer).code, 'server_error');
    answer = once(alice, 'joinGameResponse');
    alice.emit('startAIGame', { difficulty: 'easy' });
    const aiRefusal = await answer;
    assert.equal(aiRefusal.code, 'server_error');
    assert.doesNotMatch(aiRefusal.message, /legal_acceptances|rpc|fetch/, 'no database details to the player');
    assertNotQueued(env.manager, USERS.alice);
    assert.equal(env.manager.games.size, 0);

    // loadout function not reachable
    db.legal = 'ok';
    await env.server.caps.refresh();
    db.loadout = 'down';
    await new Promise(resolve => setTimeout(resolve, 1100));   // lobby limit: 3 requests, then 1 per second
    answer = once(bob, 'joinGameResponse');
    bob.emit('joinGame', {});
    assert.equal((await answer).code, 'server_error');
    assertNotQueued(env.manager, USERS.bob);

    // everything back: the same two sockets are matched normally
    db.loadout = 'ok';
    await new Promise(resolve => setTimeout(resolve, 2100));
    const aliceWaiting = once(alice, 'joinGameResponse');
    alice.emit('joinGame', {});
    assert.equal((await aliceWaiting).status, 'waiting');
    const aliceJoined = once(alice, 'joinGameResponse');
    const bobJoined = once(bob, 'joinGameResponse');
    bob.emit('joinGame', {});
    assert.equal((await bobJoined).status, 'joined');
    assert.equal((await aliceJoined).status, 'joined');
    assert.equal(env.manager.games.size, 1);
    assert.equal(env.manager.queue.size, 0);
});
