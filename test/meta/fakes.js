'use strict';

// Test doubles for the meta modules: a Supabase-like client whose answers come
// from handler functions (no network, no database), token minting with jose, and
// a GameManager stand-in that records the server's hook calls.

const { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } = require('jose');

const SECRET = 'unit-test-secret-unit-test-secret-0123456789';
const ISSUER = 'http://127.0.0.1:54321/auth/v1';

const USERS = {
    alice: '11111111-1111-4111-8111-111111111111',
    bob: '22222222-2222-4222-8222-222222222222',
    carol: '33333333-3333-4333-8333-333333333333'
};

// ---- database answers --------------------------------------------------------
function ok(data) {
    return { data, error: null, status: 200 };
}
function pgError(code, message, status = 400) {
    return { data: null, error: { code, message, details: null, hint: null }, status };
}
function networkError() {
    return { data: null, error: { code: '', message: 'TypeError: fetch failed' }, status: 0 };
}
const missingFunction = name => pgError('PGRST202', `Could not find the function public.${name}`, 404);
const missingTable = name => pgError('PGRST205', `Could not find the table 'public.${name}' in the schema cache`, 404);

// handlers: { rpc: { name: async args => answer }, tables: { name: async query => answer } }
// An answer is ok(...)/pgError(...)/networkError() or plain data (wrapped in ok()).
function createFakeSupabase(handlers = {}) {
    const calls = [];
    const wrap = value => (value && typeof value === 'object' && 'status' in value && 'error' in value ? value : ok(value));

    // honours abortSignal like supabase-js: an aborted request answers status 0
    function thenable(execute) {
        let signal = null;
        return {
            abortSignal(value) {
                signal = value;
                return this;
            },
            then(resolve, reject) {
                const run = Promise.resolve().then(execute);
                if (!signal) return run.then(resolve, reject);
                const aborted = new Promise(done => {
                    const answer = () => done({ data: null, error: { message: 'AbortError: The operation was aborted due to timeout', code: '' }, status: 0 });
                    if (signal.aborted) answer();
                    else signal.addEventListener('abort', answer, { once: true });
                });
                return Promise.race([run, aborted]).then(resolve, reject);
            }
        };
    }

    function queryBuilder(table) {
        const query = { table, op: 'select', columns: null, filters: [], modifiers: {}, payload: null, single: false };
        const builder = thenable(async () => {
            calls.push({ type: 'query', ...query });
            const handler = (handlers.tables || {})[table];
            if (!handler) return missingTable(table);
            const answer = wrap(await handler(query));
            if (query.single && answer.error === null) {
                const rows = Array.isArray(answer.data) ? answer.data : (answer.data ? [answer.data] : []);
                return { ...answer, data: rows[0] || null };
            }
            return answer;
        });
        const chain = (fn) => (...args) => {
            fn(...args);
            return builder;
        };
        Object.assign(builder, {
            select: chain(columns => { query.columns = columns; }),
            insert: chain(payload => { query.op = 'insert'; query.payload = payload; }),
            update: chain(payload => { query.op = 'update'; query.payload = payload; }),
            eq: chain((column, value) => query.filters.push([column, 'eq', value])),
            in: chain((column, values) => query.filters.push([column, 'in', values])),
            order: chain((column, options) => { query.modifiers.order = [column, options]; }),
            limit: chain(count => { query.modifiers.limit = count; }),
            maybeSingle: chain(() => { query.single = true; }),
            single: chain(() => { query.single = true; })
        });
        return builder;
    }

    return {
        calls,
        rpc(name, args) {
            return thenable(async () => {
                calls.push({ type: 'rpc', name, args });
                const handler = (handlers.rpc || {})[name];
                if (!handler) return missingFunction(name);
                return wrap(await handler(args));
            });
        },
        from(table) {
            return queryBuilder(table);
        }
    };
}

// filter value helper for table handlers
function filterValue(query, column) {
    const found = query.filters.find(([name]) => name === column);
    return found ? found[2] : undefined;
}

// ---- tokens ------------------------------------------------------------------
async function mintToken({
    sub = USERS.alice, secret = SECRET, issuer = ISSUER, audience = 'authenticated', role = 'authenticated',
    expiresInSeconds = 3600, alg = 'HS256', key = null, kid, extra = {}, now = Date.now()
} = {}) {
    const iat = Math.floor(now / 1000);
    const jwt = new SignJWT({ role, ...extra })
        .setProtectedHeader({ alg, typ: 'JWT', ...(kid ? { kid } : {}) })
        .setIssuedAt(iat)
        .setExpirationTime(iat + expiresInSeconds);
    if (sub !== null) jwt.setSubject(sub);
    if (issuer !== null) jwt.setIssuer(issuer);
    if (audience !== null) jwt.setAudience(audience);
    return jwt.sign(key || new TextEncoder().encode(secret));
}

async function createSigningKeys() {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'ES256', use: 'sig' };
    return { privateKey, jwks: createLocalJWKSet({ keys: [jwk] }) };
}

// ---- GameManager stand-in -------------------------------------------------------
class FakeGameManager {
    constructor(io, options = {}) {
        this.io = io;
        this.options = options;
        this.calls = [];
        this.reconnectable = new Set();
        this.userGames = new Map();   // userId -> gameId of a running game (as GameManager)
        this.onJoinQueue = null;
    }

    record(name, socket, data) {
        this.calls.push({ name, socketId: socket && socket.id, userId: socket && socket.userId, data });
    }

    joinQueue(socket, data) {
        this.record('joinQueue', socket, data);
        if (this.onJoinQueue) return this.onJoinQueue(socket, data);
        socket.emit('joinGameResponse', { status: 'waiting' });
        return undefined;
    }

    startAIGame(socket, data) {
        this.record('startAIGame', socket, data);
        socket.emit('joinGameResponse', { status: 'joined', gameId: 'ai-game', isAIGame: true });
    }

    cancelSearch(socket) {
        this.record('cancelSearch', socket);
    }

    handleReconnect(socket, userId, lastEventSeq) {
        this.record('handleReconnect', socket, { userId, lastEventSeq });
        return this.reconnectable.has(userId);
    }

    handleSocketDisconnect(socket) {
        this.record('handleSocketDisconnect', socket);
    }

    handlePlayerConnect(socket, userId) {
        this.record('handlePlayerConnect', socket, { userId });
    }

    names() {
        return this.calls.map(call => call.name);
    }
}

function silentLog() {
    const lines = [];
    const push = level => (...args) => lines.push(`${level} ${args.join(' ')}`);
    return { lines, info: push('info'), warn: push('warn'), error: push('error'), log: push('log') };
}

module.exports = {
    SECRET, ISSUER, USERS, ok, pgError, networkError, missingFunction, missingTable,
    createFakeSupabase, filterValue, mintToken, createSigningKeys, FakeGameManager, silentLog
};
