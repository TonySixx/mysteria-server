'use strict';

// COMPAT path: the assembled server with today's GameManager (before the WP-SRV-GAME
// hooks are merged). Delete together with meta/compat.js.

const test = require('node:test');
const http = require('node:http');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io: connectClient } = require('socket.io-client');

const GameManager = require('../GameManager');
const { loadConfig } = require('../meta/config');
const { createGameServer } = require('../meta/app');
const { SECRET, USERS, createFakeSupabase, filterValue, mintToken, silentLog } = require('./meta/fakes');

const NAMES = { [USERS.alice]: 'Alice_DB', [USERS.bob]: 'Bob_DB' };

function once(socket, event, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
        socket.once(event, value => {
            clearTimeout(timer);
            resolve(value);
        });
    });
}

test('COMPAT: dnešní GameManager — dva klienti 1.x se spojí, jména ve hře jsou z DB, ne z handshake', async t => {
    if (typeof GameManager.prototype.joinQueue === 'function') {
        t.skip('GameManager already has the WP-SRV-GAME hooks; compat.js is not used');
        return;
    }
    // Today's GameManager has its own Supabase client (process.env.SUPABASE_URL).
    // A local stub answers every request with "no rows" at once, so it falls back to
    // its defaults without supabase-js's network retries.
    const stub = http.createServer((req, res) => {
        res.writeHead(406, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'PGRST116', message: 'no rows', details: null, hint: null }));
    });
    await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
    process.env.SUPABASE_URL = `http://127.0.0.1:${stub.address().port}`;
    process.env.SUPABASE_SERVICE_KEY = 'test';

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-compat-'));
    const config = loadConfig({
        SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_KEY: 'service', SUPABASE_JWT_SECRET: SECRET,
        CORS_ORIGIN: 'http://localhost:5173', MATCH_QUEUE_DIR: dir
    });
    const supabase = createFakeSupabase({
        tables: { profiles: async query => [{ id: filterValue(query, 'id'), username: NAMES[filterValue(query, 'id')], rank: 1000 }] }
    });
    const server = createGameServer({ config, supabase, log: silentLog() });
    const { port } = await server.start(0);
    const clients = [];
    t.after(async () => {
        // end the games first: their listeners go away, so closing the clients does not
        // start GameManager's 30 s reconnect timers
        for (const gameId of [...server.gameManager.games.keys()]) server.gameManager.removeGame(gameId);
        clients.forEach(client => client.close());
        await server.stop({ drainMs: 0 });
        await new Promise(resolve => stub.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const connect = async (sub, handshakeName) => {
        const client = connectClient(`http://127.0.0.1:${port}`, {
            auth: { token: await mintToken({ sub }), userId: USERS.carol, username: handshakeName },
            transports: ['websocket'], reconnection: false, forceNew: true
        });
        clients.push(client);
        await once(client, 'connect');
        return client;
    };
    const alice = await connect(USERS.alice, 'Mallory');
    const bob = await connect(USERS.bob, '<script>x</script>');

    const aliceJoined = once(alice, 'joinGameResponse');
    const bobJoined = once(bob, 'joinGameResponse');
    const aliceState = once(alice, 'gameState');
    alice.emit('joinGame', { userId: USERS.carol, username: 'Mallory' });
    await new Promise(resolve => setTimeout(resolve, 50));
    bob.emit('joinGame', {});
    assert.equal((await aliceJoined).status, 'joined');
    assert.equal((await bobJoined).status, 'joined');

    // request_online_players is answered to the requester only
    let bobLists = 0;
    bob.on('online_players_update', () => { bobLists += 1; });
    const list = once(alice, 'online_players_update');
    alice.emit('request_online_players');
    assert.ok(Array.isArray(await list));
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(bobLists, 0);

    const state = await aliceState;
    const text = JSON.stringify(state);
    assert.ok(text.includes('Alice_DB') && text.includes('Bob_DB'), 'names from the database');
    assert.ok(!text.includes('Mallory') && !text.includes('<script>'), 'handshake names are ignored');
});
