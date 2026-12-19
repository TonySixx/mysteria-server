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
        config, supabase: createFakeSupabase(handlers), GameManagerClass: FakeGameManager, log,
        capabilityOptions: { confirmRetryMs: 1 }, ...options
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

test('limity: zahlcující socket se odpojí; adresu blokují jen neúspěšná přihlášení, ne úspěšní hráči (M-2)', async t => {
    const env = await startServer({ connectionGate: { failuresPerAddress: 2, failureRefillPerSecond: 0 } });
    t.after(() => env.close());
    const client = env.connect({ token: await mintToken() });
    await connected(client);
    const dropped = once(client, 'disconnect');
    for (let i = 0; i < 200; i++) client.emit('playCard', { cardIndex: 0 });
    await dropped;

    // many players behind one address: successful sign-ins do not use the address budget
    for (let i = 0; i < 6; i++) {
        const socket = env.connect({ token: await mintToken({ sub: [USERS.bob, USERS.carol][i % 2] }) });
        await connected(socket);
        socket.close();
    }
    // two refused sign-ins use it up ...
    for (let i = 0; i < 2; i++) {
        const refused = await once(env.connect({ token: 'garbage' }), 'connect_error');
        assert.equal(refused.data.code, 'AUTH_TOKEN_INVALID');
    }
    // ... and then the address is refused before any token is checked
    const blocked = await once(env.connect({ token: await mintToken({ sub: USERS.carol }) }), 'connect_error');
    assert.match(blocked.message, /websocket error|too many failed sign-ins|xhr/i);
    assert.equal(env.server.sessions.get(USERS.carol), null);
});

test('limity: X-Forwarded-For se čte zprava podle TRUST_PROXY; klientem podvržené položky vlevo nic nemění (M-2, L-5)', async t => {
    const { clientAddress } = require('../meta/app');
    const req = header => ({ socket: { remoteAddress: '10.9.9.9' }, headers: header ? { 'x-forwarded-for': header } : {} });
    assert.equal(clientAddress(req('1.1.1.1, 203.0.113.7'), 0), '10.9.9.9');
    assert.equal(clientAddress(req('1.1.1.1, 203.0.113.7'), 1), '203.0.113.7');
    assert.equal(clientAddress(req('1.1.1.1, 2.2.2.2, 203.0.113.7'), 2), '2.2.2.2');
    assert.equal(clientAddress(req(null), 1), '10.9.9.9');

    const env = await startServer({ env: { TRUST_PROXY: '1' }, connectionGate: { failuresPerAddress: 2, failureRefillPerSecond: 0 } });
    t.after(() => env.close());
    // the attacker varies the left entry; the proxy's (right) entry stays 203.0.113.7
    for (let i = 0; i < 2; i++) {
        await once(env.connect({ token: 'garbage' }, { extraHeaders: { 'X-Forwarded-For': `10.0.0.${i}, 203.0.113.7` } }), 'connect_error');
    }
    const blocked = await once(env.connect({ token: await mintToken() },
        { extraHeaders: { 'X-Forwarded-For': '10.0.0.99, 203.0.113.7' } }), 'connect_error');
    assert.match(blocked.message, /websocket error|too many failed sign-ins|xhr/i);
    // another client address (as the proxy reports it) is not affected
    await connected(env.connect({ token: await mintToken() }, { extraHeaders: { 'X-Forwarded-For': '198.51.100.4' } }));
});

test('limity: přihlášení jednoho účtu jsou omezená; globální pojistka nejde vyčerpat z jedné adresy (M-2)', async t => {
    const env = await startServer({ connectionGate: { signInsPerAccount: 3, signInRefillPerSecond: 0 } });
    t.after(() => env.close());
    for (let i = 0; i < 3; i++) await connected(env.connect({ token: await mintToken() }));
    const limited = await once(env.connect({ token: await mintToken() }), 'connect_error');
    assert.equal(limited.data.code, 'RATE_LIMITED');
    await connected(env.connect({ token: await mintToken({ sub: USERS.bob }) }));

    const { ConnectionGate } = require('../meta/connectionGate');
    let clock = 0;
    const lines = [];
    const gate = new ConnectionGate({ now: () => clock, log: { error: line => lines.push(line) },
        failuresPerAddress: 20, failureRefillPerSecond: 0, globalFailures: 50, globalFailureRefillPerSecond: 0 });
    // one address can only spend its own 20
    for (let i = 0; i < 100; i++) {
        if (gate.admit('203.0.113.7')) continue;
        const ticket = gate.opened('203.0.113.7');
        if (gate.mayTry(ticket)) gate.failed(ticket);
        gate.closed(ticket);
    }
    assert.equal(gate.admit('203.0.113.7'), 'too many failed sign-ins');
    assert.equal(gate.admit('198.51.100.1'), null, 'other addresses still get in');
    // many addresses trip the valve, with [ALERT]
    for (let i = 0; i < 40; i++) {
        const ticket = gate.opened(`10.1.0.${i}`);
        gate.failed(ticket);
        gate.closed(ticket);
    }
    assert.equal(gate.valveOpen, true);
    assert.ok(lines.some(line => line.includes('[ALERT]')));
    // a busy gate lets a network in only through the reconnect reserve (3 per network)
    assert.deepEqual([1, 2, 3].map(() => gate.decide('198.51.100.1')), Array(3).fill({ refusal: null, reconnectOnly: true }));
    assert.equal(gate.admit('198.51.100.1'), 'server busy');
    // pending connections without sign-in are limited per address; too many in total make the gate busy
    const pendingGate = new ConnectionGate({ now: () => clock, log: { error() {} }, maxPendingPerAddress: 2, maxPendingTotal: 3 });
    pendingGate.opened('1.1.1.1');
    pendingGate.opened('1.1.1.1');
    assert.equal(pendingGate.admit('1.1.1.1'), 'too many connections');
    assert.deepEqual(pendingGate.decide('2.2.2.2'), { refusal: null, reconnectOnly: false });
    pendingGate.opened('2.2.2.2');
    assert.deepEqual(pendingGate.decide('3.3.3.3'), { refusal: null, reconnectOnly: true });
    // IPv6 clients are grouped by /64, IPv4-mapped addresses as IPv4
    const { addressKey } = require('../meta/connectionGate');
    assert.equal(addressKey('2001:db8:1:2::9'), addressKey('2001:db8:1:2:ffff:1:2:3'));
    assert.notEqual(addressKey('2001:db8:1:2::9'), addressKey('2001:db8:1:3::9'));
    assert.equal(addressKey('::ffff:192.0.2.1'), '192.0.2.1');
});

test('NEW-M1: jedna IPv6 /56 (256 sítí /64) nevyčerpá globální pojistku; nečinná spojení ji nekrmí (recheck attack-m2-pending)', () => {
    const { ConnectionGate, addressKeys } = require('../meta/connectionGate');
    assert.deepEqual(addressKeys('2001:db8:2:1ab::1').map(entry => entry.key), ['2001:db8:2:1ab::/64', '2001:db8:2:100::/56', '2001:db8:2::/48']);
    assert.deepEqual(addressKeys('[2001:DB8:2:1AB:0:0:0:1]').map(entry => entry.key), ['2001:db8:2:1ab::/64', '2001:db8:2:100::/56', '2001:db8:2::/48']);
    assert.deepEqual(addressKeys('::ffff:192.0.2.1').map(entry => entry.key), ['192.0.2.1']);
    let clock = 0;
    const lines = [];
    const gate = new ConnectionGate({ now: () => clock, log: { error: line => lines.push(line) } });
    // every 10 s (connectTimeout): 10 idle connections from each /64 of one /56, closed without a sign-in; 2 minutes
    const genuine = [];
    let held = 0;
    let admitted = 0;
    for (let cycle = 0; cycle < 12; cycle++) {
        const tickets = [];
        for (let net = 0; net < 256; net++) {
            for (let i = 0; i < 10; i++) {
                const address = `2001:db8:2:${(0x100 + net).toString(16)}::${i + 1}`;
                if (!gate.admit(address)) tickets.push(gate.opened(address));
            }
        }
        held = Math.max(held, tickets.length);
        admitted += tickets.length;
        genuine.push(gate.decide(`198.51.100.${cycle}`));
        clock += 10000;
        tickets.forEach(ticket => gate.closed(ticket));
        genuine.push(gate.decide(`198.51.100.${100 + cycle}`), gate.decide(`2001:db8:9:${cycle}::1`));
    }
    assert.ok(held <= 30, `one /56 holds at most 30 connections without a sign-in (held ${held})`);
    // its failure budget (60, then 1.5/s) bounds it: 30,720 attempts in 2 minutes, at most ~270 connections
    assert.ok(admitted <= 60 + 1.5 * 120 + 30, `admitted ${admitted}`);
    assert.equal(gate.valveOpen, false);
    assert.ok(genuine.every(decision => decision.refusal === null && !decision.reconnectOnly), JSON.stringify(genuine));
    assert.deepEqual(lines, []);
    // another /48 is not affected
    assert.equal(gate.admit('2001:db8:3:1ff::77'), null);
});

test('NEW-M1: při zavřené pojistce se hráč s běžící hrou vrátí; nový hráč dostane SERVER_BUSY; nečinná spojení pojistku neotevřou', async t => {
    const env = await startServer({ env: { TRUST_PROXY: '1' }, connectionGate: { globalFailures: 4, globalFailureRefillPerSecond: 0 } });
    t.after(() => env.close());
    const gate = env.server.gate;
    const via = address => ({ extraHeaders: { 'X-Forwarded-For': address } });
    // 20 idle engine connections from 20 /64s of one /56, closed without a sign-in
    const raws = [];
    for (let i = 0; i < 20; i++) {
        const raw = env.connect(undefined, { autoConnect: false, ...via(`2001:db8:5:${(0x500 + i).toString(16)}::1`) });
        await new Promise((resolve, reject) => raw.io.open(error => (error ? reject(error) : resolve())));
        raws.push(raw);
    }
    assert.equal(gate.pendingTotal, 20);
    raws.forEach(raw => raw.io.engine.close());
    const start = Date.now();
    while (gate.pendingTotal > 0 && Date.now() - start < 3000) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(gate.pendingTotal, 0);
    assert.equal(gate.valveOpen, false, 'idle closes do not feed the valve');
    await connected(env.connect({ token: await mintToken({ sub: USERS.carol }) }, via('198.51.100.20')));

    // refused tokens from many addresses open the valve
    for (let i = 0; i < 5; i++) {
        const refused = await once(env.connect({ token: 'garbage' }, via(`10.3.0.${i}`)), 'connect_error');
        assert.equal(refused.data.code, 'AUTH_TOKEN_INVALID');
    }
    assert.equal(gate.valveOpen, true);
    // a player with a running game comes back; a new one is told the server is busy
    env.server.gameManager.userGames.set(USERS.alice, 'game-1');
    await connected(env.connect({ token: await mintToken({ sub: USERS.alice }) }, via('198.51.100.30')));
    const busy = await once(env.connect({ token: await mintToken({ sub: USERS.bob }) }, via('198.51.100.31')), 'connect_error');
    assert.equal(busy.data.code, 'SERVER_BUSY');
    assert.equal(env.server.sessions.get(USERS.bob), null);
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

test('limity: největší legální tah (28 herních akcí naráz, dvakrát za sekundu) projde celý, zahlcení ne', async t => {
    const env = await startServer();
    t.after(() => env.close());
    const client = env.connect({ token: await mintToken() });
    await connected(client);
    const received = [];
    const serverSocket = serverSocketOf(env, USERS.alice);
    for (const event of ['playCard', 'attack', 'useHeroAbility', 'endTurn', 'resync']) {
        serverSocket.on(event, () => received.push(event));
    }
    const refusals = [];
    client.on('error', error => refusals.push(error));
    // 11 attacks (7 minions, 4 of them attacking twice), 14 plays, hero power, resync, endTurn
    const turn = [...Array(14).fill('playCard'), ...Array(11).fill('attack'), 'useHeroAbility', 'resync', 'endTurn'];
    for (const event of turn) client.emit(event, { requestId: `r-${received.length}` });
    await wait(1000);
    for (const event of turn) client.emit(event, {});
    await wait(300);
    assert.equal(received.length, 2 * turn.length, `delivered ${received.length} of ${2 * turn.length}`);
    assert.equal(refusals.length, 0);
    // a script sending far more at once is cut off
    for (let i = 0; i < 100; i++) client.emit('attack', {});
    await wait(300);
    assert.ok(received.length < 2 * turn.length + 100);
    assert.ok(refusals.some(error => error && error.code === 'RATE_LIMITED' || error === 'Too many requests. Slow down a little.'));
});

test('REST: chyba uvnitř serveru = obecná 500 bez podrobností (L-5)', async () => {
    const { createHttpApp } = require('../meta/http');
    const lines = [];
    const app = createHttpApp({
        corsOrigins: [CLIENT_ORIGIN], log: { error: line => lines.push(line) },
        extend: router => router.get('/boom', () => { throw new Error('relation "secret_table" does not exist'); })
    });
    const server = require('node:http').createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/boom`);
        assert.equal(response.status, 500);
        assert.deepEqual(await response.json(), { status: 'error', message: 'Internal server error' });
        assert.ok(lines.some(line => line.includes('secret_table')), 'the detail goes to the log only');
    } finally {
        server.close();
    }
});

test('pakety: neplatné názvy událostí se počítají jako zahlcení (L-1); paket nad 16 KB spojení ukončí (L-5)', async t => {
    const env = await startServer();
    t.after(() => env.close());
    const client = env.connect({ token: await mintToken() });
    await connected(client);
    const dropped = once(client, 'disconnect', 5000);
    // raw Socket.IO EVENT packets (type 2; engine.send adds the engine.io message
    // type) with a numeric and an overlong event name
    for (let i = 0; i < 150; i++) {
        client.io.engine.send(`2${JSON.stringify([i % 2 ? 12345 : 'x'.repeat(65), {}])}`);
    }
    assert.match(await dropped, /io server disconnect|transport close/);
    assert.ok(env.log.lines.some(line => /disconnected for flooding/.test(line)), 'the guard closed it, not the parser');

    const small = env.connect({ token: await mintToken({ sub: USERS.bob }) });
    await connected(small);
    small.emit('chatMessage', { message: 'y'.repeat(15 * 1024) });
    await wait(200);
    assert.equal(small.connected, true, '15 KB is allowed');
    const closed = once(small, 'disconnect', 5000);
    small.emit('chatMessage', { message: 'y'.repeat(17 * 1024) });
    assert.match(await closed, /transport close|transport error|io server disconnect/);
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
