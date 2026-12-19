'use strict';

// The assembled server over real sockets (socket.io-client) with a fake database:
// handshake, version gate, session takeover, token refresh and expiry, limits, REST.

process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:1';
process.env.SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY || 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io: connectClient } = require('socket.io-client');

const { loadConfig } = require('../meta/config');
const { createGameServer } = require('../meta/app');
const { SECRET, USERS, createFakeSupabase, filterValue, mintToken, FakeGameManager, silentLog } = require('./meta/fakes');

const CLIENT_ORIGIN = 'http://localhost:5173';

function profilesTable(names = { [USERS.alice]: 'Alice_DB', [USERS.bob]: 'Bob_DB' }) {
    return async query => {
        const id = filterValue(query, 'id');
        return names[id] ? [{ id, username: names[id], rank: 1000, hero_id: 1 }] : [];
    };
}

async function startServer({ env = {}, handlers = { tables: { profiles: profilesTable() } }, ...options } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-server-'));
    const config = loadConfig({
        SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_KEY: 'service', SUPABASE_JWT_SECRET: SECRET,
        CORS_ORIGIN: CLIENT_ORIGIN, MATCH_QUEUE_DIR: dir, ...env
    });
    const log = silentLog();
    const server = createGameServer({
        config, supabase: createFakeSupabase(handlers), GameManagerClass: FakeGameManager, log, ...options
    });
    const { port } = await server.start(0);
    const clients = [];
    return {
        server,
        log,
        url: `http://127.0.0.1:${port}`,
        connect(auth, extra = {}) {
            const socket = connectClient(`http://127.0.0.1:${port}`, {
                auth, transports: ['websocket'], reconnection: false, forceNew: true, ...extra
            });
            clients.push(socket);
            return socket;
        },
        async close() {
            for (const socket of clients) socket.close();
            await server.stop({ drainMs: 0 });
            fs.rmSync(dir, { recursive: true, force: true });
        }
    };
}

function once(socket, event, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
        socket.once(event, value => {
            clearTimeout(timer);
            resolve(value);
        });
    });
}

function connected(socket) {
    return new Promise((resolve, reject) => {
        socket.once('connect', () => resolve(socket));
        socket.once('connect_error', error => reject(error));
    });
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function serverSocketOf(env, userId) {
    return env.server.sessions.get(userId);
}

test('handshake: podvržený, vypršený a chybějící token -> connect_error se stabilním kódem a anglickým textem', async t => {
    const env = await startServer();
    t.after(() => env.close());

    const forged = await once(env.connect({ token: await mintToken({ secret: 'z'.repeat(40) }) }), 'connect_error');
    assert.equal(forged.data.code, 'AUTH_TOKEN_INVALID');
    assert.match(forged.message, /^Sign in again/);

    const expired = await once(env.connect({ token: await mintToken({ expiresInSeconds: -120 }) }), 'connect_error');
    assert.equal(expired.data.code, 'AUTH_TOKEN_EXPIRED');

    const missing = await once(env.connect({ userId: USERS.alice, username: 'Alice' }), 'connect_error');
    assert.equal(missing.data.code, 'AUTH_TOKEN_MISSING');

    // the service-role key is a JWT too, but not a player's token
    const service = await once(env.connect({ token: await mintToken({ role: 'service_role' }) }), 'connect_error');
    assert.equal(service.data.code, 'AUTH_TOKEN_INVALID');
    assert.equal(env.server.sessions.size(), 0);
});

test('handshake: userId a username od klienta se ignorují, identita je jen sub z tokenu', async t => {
    const env = await startServer();
    t.after(() => env.close());
    const client = env.connect({
        token: await mintToken({ sub: USERS.alice }), userId: USERS.bob, username: '<img src=x onerror=alert(1)>'
    });
    await connected(client);
    const socket = serverSocketOf(env, USERS.alice);
    assert.ok(socket, 'session registered under the token subject');
    assert.equal(socket.userId, USERS.alice);
    assert.equal(socket.username, undefined);
    assert.equal(socket.protocolVersion, 1);
    assert.equal(env.server.sessions.get(USERS.bob), null);
    const connect = env.server.gameManager.calls.find(call => call.name === 'handlePlayerConnect');
    assert.equal(connect.data.userId, USERS.alice);
});

test('handshake: protocolVersion se přečte a předá GameManageru; neznámá verze se odmítne', async t => {
    const env = await startServer();
    t.after(() => env.close());
    await connected(env.connect({ token: await mintToken(), protocolVersion: 2, clientVersion: '2.0.0' }));
    const socket = serverSocketOf(env, USERS.alice);
    assert.equal(socket.protocolVersion, 2);
    assert.equal(env.server.gameManager.options.protocolVersionOf(socket), 2);
    assert.equal(typeof env.server.gameManager.options.loadoutProvider.get, 'function');
    assert.equal(typeof env.server.gameManager.options.matchRecorder.record, 'function');
    assert.equal(typeof env.server.gameManager.options.profileProvider.get, 'function');
    assert.equal(typeof env.server.gameManager.options.catalogProvider.getCards, 'function');

    const refused = await once(env.connect({ token: await mintToken({ sub: USERS.bob }), protocolVersion: 3 }), 'connect_error');
    assert.equal(refused.data.code, 'PROTOCOL_UNSUPPORTED');
});

test('verze klienta: s MIN_CLIENT_VERSION se starý nebo neoznačený klient odmítne s CLIENT_OUTDATED', async t => {
    const env = await startServer({ env: { MIN_CLIENT_VERSION: '2.0.0' } });
    t.after(() => env.close());
    const token = await mintToken();
    const legacy = await once(env.connect({ token, userId: USERS.alice, username: 'Alice' }), 'connect_error');
    assert.equal(legacy.data.code, 'CLIENT_OUTDATED');
    assert.equal(legacy.data.minVersion, '2.0.0');
    assert.match(legacy.message, /Reload the page/);
    const old = await once(env.connect({ token, clientVersion: '1.9.9' }), 'connect_error');
    assert.equal(old.data.code, 'CLIENT_OUTDATED');
    const junk = await once(env.connect({ token, clientVersion: '2.0.0<script>' }), 'connect_error');
    assert.equal(junk.data.code, 'CLIENT_OUTDATED');
    await connected(env.connect({ token, clientVersion: '2.0.0', protocolVersion: 2 }));
    await connected(env.connect({ token: await mintToken({ sub: USERS.bob }), clientVersion: '2.1.0' }));
});

test('verze klienta: bez MIN_CLIENT_VERSION se klient 1.x připojí jako dnes (LEGACY)', async t => {
    const env = await startServer();
    t.after(() => env.close());
    await connected(env.connect({ token: await mintToken(), userId: USERS.alice, username: 'Alice' }));
    const socket = serverSocketOf(env, USERS.alice);
    assert.equal(socket.data.auth.enforceExpiry, false);
});

test('jedna relace na účet: nové připojení převezme staré hned (session:replaced, reconnect funguje)', async t => {
    const env = await startServer();
    t.after(() => env.close());
    const token = await mintToken();
    const first = env.connect({ token, protocolVersion: 2, clientVersion: '2.0.0' });
    await connected(first);
    const firstServerSocket = serverSocketOf(env, USERS.alice);

    const replaced = once(first, 'session:replaced');
    const dropped = once(first, 'disconnect');
    const second = env.connect({ token, protocolVersion: 2, clientVersion: '2.0.0' });
    await connected(second);
    assert.equal((await replaced).code, 'SESSION_REPLACED');
    await dropped;

    const manager = env.server.gameManager;
    const names = manager.calls.map(call => `${call.name}:${call.socketId === firstServerSocket.id ? 'old' : 'new'}`);
    // the old socket's disconnect is processed before the new socket is announced
    assert.ok(names.indexOf('handleSocketDisconnect:old') < names.lastIndexOf('handlePlayerConnect:new'), names.join(', '));
    assert.equal(serverSocketOf(env, USERS.alice).id, second.id);

    manager.reconnectable.add(USERS.alice);
    second.emit('attemptReconnect', { lastEventSeq: 12 });
    await wait(100);
    const reconnect = manager.calls.find(call => call.name === 'handleReconnect');
    assert.deepEqual(reconnect.data, { userId: USERS.alice, lastEventSeq: 12 });

    // lastEventSeq goes through the same request validation as the game events
    const failed = once(second, 'reconnectFailed');
    manager.reconnectable.clear();
    second.emit('attemptReconnect', { lastEventSeq: '12; drop', userId: USERS.bob });
    await failed;
    const second_ = manager.calls.filter(call => call.name === 'handleReconnect')[1];
    assert.deepEqual(second_.data, { userId: USERS.alice, lastEventSeq: undefined });
});

test('auth:refresh: nový token prodlouží platnost (ack); token jiného uživatele spojení ukončí', async t => {
    const env = await startServer();
    t.after(() => env.close());
    const client = env.connect({ token: await mintToken({ expiresInSeconds: 60 }), protocolVersion: 2, clientVersion: '2.0.0' });
    await connected(client);

    const refreshed = await client.timeout(2000).emitWithAck('auth:refresh', { token: await mintToken({ expiresInSeconds: 7200 }) });
    assert.equal(refreshed.ok, true);
    assert.ok(refreshed.expiresAt > Date.now() + 3600 * 1000);
    assert.ok(serverSocketOf(env, USERS.alice).data.auth.expiresAt > Date.now() + 3600 * 1000);

    const bad = await client.timeout(2000).emitWithAck('auth:refresh', { token: await mintToken({ secret: 'q'.repeat(40) }) });
    assert.deepEqual([bad.ok, bad.code], [false, 'AUTH_TOKEN_INVALID']);

    // without an acknowledgement callback the answer comes as an event
    const answer = once(client, 'auth:refreshed');
    client.emit('auth:refresh', await mintToken());
    assert.equal((await answer).ok, true);

    // three refreshes in a burst are fine, the fourth is over the limit
    const limited = await client.timeout(2000).emitWithAck('auth:refresh', { token: await mintToken() });
    assert.equal(limited.code, 'RATE_LIMITED');

    const other = env.connect({ token: await mintToken({ sub: USERS.carol }), protocolVersion: 2, clientVersion: '2.0.0' });
    await connected(other);
    const dropped = once(other, 'disconnect');
    const mismatch = await other.timeout(2000).emitWithAck('auth:refresh', { token: await mintToken({ sub: USERS.bob }) });
    assert.equal(mismatch.code, 'AUTH_USER_MISMATCH');
    await dropped;
    assert.equal(env.server.sessions.get(USERS.carol), null);
});

test('vypršení tokenu: nečinný klient 2.0 se odpojí s auth:expired, klient ve hře až po hře; klient 1.x ne (LEGACY)', async t => {
    const env = await startServer({ tokenLifetime: { graceMs: 0, busyRecheckMs: 100 } });
    t.after(() => env.close());

    const idle = env.connect({ token: await mintToken({ expiresInSeconds: 1 }), protocolVersion: 2, clientVersion: '2.0.0' });
    await connected(idle);
    const expired = once(idle, 'auth:expired', 4000);
    const idleDropped = once(idle, 'disconnect', 4000);
    assert.equal((await expired).code, 'AUTH_TOKEN_EXPIRED');
    await idleDropped;

    const playing = env.connect({ token: await mintToken({ sub: USERS.bob, expiresInSeconds: 1 }), protocolVersion: 2, clientVersion: '2.0.0' });
    await connected(playing);
    const serverSocket = serverSocketOf(env, USERS.bob);
    serverSocket.join('game-1');                     // GameManager binds sockets to their game's room
    await wait(1600);
    assert.equal(playing.connected, true, 'not disconnected during a game');
    // lobby requests with an expired token are refused
    const refused = once(playing, 'joinGameResponse');
    playing.emit('joinGame', {});
    const response = await refused;
    assert.deepEqual([response.status, response.code], ['error', 'AUTH_TOKEN_EXPIRED']);
    assert.ok(!env.server.gameManager.calls.some(call => call.name === 'joinQueue'));
    const playingDropped = once(playing, 'disconnect', 2000);
    serverSocket.leave('game-1');                    // the game ended
    await playingDropped;

    const legacy = env.connect({ token: await mintToken({ sub: USERS.carol, expiresInSeconds: 1 }) });
    await connected(legacy);
    await wait(1600);
    assert.equal(legacy.connected, true);
});

test('limity: zahlcení chatem a joinGame se zahodí a odesílatel dostane RATE_LIMITED', async t => {
    const env = await startServer();
    t.after(() => env.close());
    const client = env.connect({ token: await mintToken(), protocolVersion: 2, clientVersion: '2.0.0' });
    await connected(client);
    const serverSocket = serverSocketOf(env, USERS.alice);
    let chats = 0;
    serverSocket.on('chatMessage', () => { chats += 1; });

    const errors = [];
    client.on('error', error => errors.push(error));
    for (let i = 0; i < 20; i++) client.emit('chatMessage', { message: `spam ${i}` });
    await wait(200);
    assert.equal(chats, 5);
    assert.equal(errors[0].code, 'RATE_LIMITED');
    assert.equal(errors.length, 1, 'at most one answer per second');

    // chat that is not text or far too long is not passed on (the engine trims to 200)
    const other = env.connect({ token: await mintToken({ sub: USERS.bob }), protocolVersion: 2, clientVersion: '2.0.0' });
    await connected(other);
    let otherChats = 0;
    serverSocketOf(env, USERS.bob).on('chatMessage', () => { otherChats += 1; });
    const otherErrors = [];
    other.on('error', error => otherErrors.push(error));
    other.emit('chatMessage', { message: 'x'.repeat(5000) });
    other.emit('chatMessage', { message: { html: '<b>' } });
    other.emit('chatMessage', 'plain string');
    other.emit('chatMessage', { message: 'hello' });
    await wait(100);
    assert.equal(otherChats, 1);
    assert.equal(otherErrors.length, 0, 'malformed chat is dropped silently');

    const responses = [];
    client.on('joinGameResponse', response => responses.push(response));
    for (let i = 0; i < 6; i++) client.emit('joinGame', {});
    await wait(200);
    const joins = env.server.gameManager.calls.filter(call => call.name === 'joinQueue').length;
    assert.equal(joins, 3);
    // every joinGame is answered: 3 by GameManager, 3 refused
    assert.equal(responses.length, 6);
    assert.equal(responses.filter(response => response.code === 'RATE_LIMITED').length, 3);
});

test('limity: zahlcující socket se odpojí; příliš mnoho připojení z jedné adresy se odmítne', async t => {
    const env = await startServer({ connectionLimit: { capacity: 2, perSecond: 0 } });
    t.after(() => env.close());
    const client = env.connect({ token: await mintToken() });
    await connected(client);
    const dropped = once(client, 'disconnect');
    for (let i = 0; i < 200; i++) client.emit('playCard', { cardIndex: 0 });
    await dropped;

    await connected(env.connect({ token: await mintToken({ sub: USERS.bob }) }));
    const refused = await once(env.connect({ token: await mintToken({ sub: USERS.carol }) }), 'connect_error');
    assert.match(refused.message, /websocket error|too many|xhr/i);
    assert.equal(env.server.sessions.get(USERS.carol), null);
});

test('CORS a origin: socket z cizího originu se odmítne; REST hlavičky jen pro povolený origin', async t => {
    const env = await startServer();
    t.after(() => env.close());
    const evil = env.connect({ token: await mintToken() }, { extraHeaders: { Origin: 'https://evil.example' } });
    await once(evil, 'connect_error');
    await connected(env.connect({ token: await mintToken() }, { extraHeaders: { Origin: CLIENT_ORIGIN } }));

    const allowed = await fetch(`${env.url}/api/ping`, { headers: { Origin: CLIENT_ORIGIN } });
    assert.equal(allowed.headers.get('access-control-allow-origin'), CLIENT_ORIGIN);
    const foreign = await fetch(`${env.url}/api/ping`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(foreign.headers.get('access-control-allow-origin'), null);
});

test('REST: zůstal jen /api/ping bez údajů o prostředí; odstraněné endpointy vrací 404', async t => {
    const env = await startServer();
    t.after(() => env.close());
    const ping = await fetch(`${env.url}/api/ping`);
    assert.equal(ping.status, 200);
    const body = await ping.json();
    assert.deepEqual(Object.keys(body).sort(), ['status', 'timestamp']);
    assert.equal(ping.headers.get('x-powered-by'), null);
    assert.equal(ping.headers.get('x-content-type-options'), 'nosniff');

    for (const [method, url] of [['GET', `/api/decks?user_id=${USERS.alice}`], ['POST', '/api/decks'], ['GET', '/api/heroes'],
        ['PATCH', '/api/profiles/hero'], ['GET', '/index.html']]) {
        const response = await fetch(`${env.url}${url}`, {
            method, headers: { 'Content-Type': 'application/json' },
            body: method === 'GET' ? undefined : JSON.stringify({ user_id: USERS.alice, hero_id: 2, name: 'x', cards: [] })
        });
        assert.equal(response.status, 404, `${method} ${url}`);
        const text = await response.text();
        assert.ok(!text.includes('user_id') && !text.includes(USERS.alice), 'the request is not echoed back');
    }
});

test('klientské gameStarted/gameEnded už nic nepřepínají; cancelSearch dostane searchCancelled', async t => {
    const env = await startServer();
    t.after(() => env.close());
    const client = env.connect({ token: await mintToken() });
    await connected(client);
    client.emit('gameStarted', 'someone-elses-game');
    client.emit('gameEnded', 'someone-elses-game');
    const cancelled = once(client, 'searchCancelled');
    client.emit('cancelSearch');
    await cancelled;
    const names = env.server.gameManager.names();
    assert.ok(names.includes('cancelSearch'));
    assert.ok(!names.some(name => /status|gameStarted|gameEnded/i.test(name)));
});
