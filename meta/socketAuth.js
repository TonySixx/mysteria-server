'use strict';

// Socket.IO handshake and token lifetime (SECURITY-AUDIT M3, §4.8; PROTOCOL.md §1.1).
//
// Handshake `auth` (the 2.0 client sends it from a function, so every reconnect
// carries a fresh token):
//   { token: '<supabase access token>', clientVersion: '2.0.0', protocolVersion: 2 }
// `userId` and `username` (sent by the 1.x client) are ignored.
//
// Refusals arrive as `connect_error` with `err.message` (English) and
// `err.data = { code, message, ... }`:
//   AUTH_TOKEN_MISSING, AUTH_TOKEN_INVALID, AUTH_TOKEN_EXPIRED, AUTH_ACCOUNT_REQUIRED,
//   AUTH_UNAVAILABLE, CLIENT_OUTDATED (+ minVersion), PROTOCOL_UNSUPPORTED.
//
// Token refresh on a live socket: `auth:refresh` with `{ token }` (or the token
// string); the answer is the acknowledgement `{ ok: true, expiresAt }` /
// `{ ok: false, code, message }`, or the event `auth:refreshed` with the same body
// when no acknowledgement callback was given. A token of another user ends the
// connection.
//
// Expiry: a socket whose token expired (plus a short grace) and was not refreshed
// is disconnected with `auth:expired { code, message }` at the next safe point —
// never during a game (the game is server-authoritative anyway). Lobby requests
// with an expired token are refused with AUTH_TOKEN_EXPIRED.
// LEGACY: 1.x clients (no clientVersion) cannot refresh their token, so while
// MIN_CLIENT_VERSION is unset their token is checked at the handshake only, as
// today. Setting MIN_CLIENT_VERSION at the release removes this exception.

const { parseVersion, compareVersions } = require('./version');

const SUPPORTED_PROTOCOLS = [1, 2];
const EXPIRY_GRACE_MS = 30 * 1000;
const BUSY_RECHECK_MS = 15 * 1000;
const MAX_TIMER_MS = 2 ** 31 - 1;

function handshakeError(code, message, extra = {}) {
    const error = new Error(message);
    error.data = { code, message, ...extra };
    return error;
}

function readProtocolVersion(value) {
    if (value === undefined || value === null) return 1;
    return SUPPORTED_PROTOCOLS.includes(value) ? value : null;
}

// io.use() middleware
function createHandshake({ verifyToken, minClientVersion, now = Date.now }) {
    const minVersion = minClientVersion ? parseVersion(minClientVersion) : null;

    return async function handshake(socket, next) {
        const auth = socket.handshake && typeof socket.handshake.auth === 'object' && socket.handshake.auth
            ? socket.handshake.auth : {};

        const protocolVersion = readProtocolVersion(auth.protocolVersion);
        if (protocolVersion === null) {
            return next(handshakeError('PROTOCOL_UNSUPPORTED',
                'This client speaks a game protocol the server does not know. Reload the page.'));
        }

        const clientVersion = typeof auth.clientVersion === 'string' && parseVersion(auth.clientVersion)
            ? auth.clientVersion : null;
        if (minVersion && (!clientVersion || compareVersions(clientVersion, minVersion) < 0)) {
            return next(handshakeError('CLIENT_OUTDATED',
                'A new version of Mysteria is available. Reload the page to continue.', { minVersion: minClientVersion }));
        }

        let identity;
        try {
            identity = await verifyToken(auth.token);
        } catch (error) {
            return next(handshakeError(error.code || 'AUTH_TOKEN_INVALID', error.code ? error.message : 'Sign in again.'));
        }

        socket.userId = identity.userId;
        socket.protocolVersion = protocolVersion;
        // Never the handshake username: display names come from the database.
        socket.username = undefined;
        socket.data.auth = {
            userId: identity.userId,
            expiresAt: identity.expiresAt,
            clientVersion,
            protocolVersion,
            // LEGACY: see the header comment
            enforceExpiry: Boolean(clientVersion || minVersion),
            connectedAt: now()
        };
        return next();
    };
}

// Is this socket in a running game? GameManager puts a socket into the room of its
// game while it is bound to it (setupGameListeners) and removes it afterwards.
function isInGame(socket) {
    return socket.rooms instanceof Set && socket.rooms.size > 1;
}

function isExpired(socket, now = Date.now()) {
    const auth = socket.data && socket.data.auth;
    return Boolean(auth && auth.enforceExpiry && now >= auth.expiresAt);
}

// Token refresh handler + expiry timer for one socket.
function attachTokenLifetime(socket, { verifyToken, log = console, now = Date.now, timers = { setTimeout, clearTimeout },
    isBusy = isInGame, graceMs = EXPIRY_GRACE_MS, busyRecheckMs = BUSY_RECHECK_MS }) {
    const auth = socket.data.auth;
    let timer = null;

    const clear = () => {
        if (timer) timers.clearTimeout(timer);
        timer = null;
    };

    const check = () => {
        timer = null;
        if (!socket.connected || !auth.enforceExpiry) return;
        const remaining = auth.expiresAt + graceMs - now();
        if (remaining > 0) return schedule();
        if (isBusy(socket)) {
            timer = timers.setTimeout(check, busyRecheckMs);
            if (timer && timer.unref) timer.unref();
            return undefined;
        }
        socket.emit('auth:expired', { code: 'AUTH_TOKEN_EXPIRED', message: 'Your session has expired. Sign in again.' });
        socket.disconnect(true);
        return undefined;
    };

    function schedule() {
        clear();
        if (!auth.enforceExpiry) return;
        const delay = Math.min(MAX_TIMER_MS, Math.max(0, auth.expiresAt + graceMs - now()));
        timer = timers.setTimeout(check, delay);
        if (timer && timer.unref) timer.unref();
    }

    socket.on('auth:refresh', async (payload, ack) => {
        const reply = typeof ack === 'function' ? ack : body => socket.emit('auth:refreshed', body);
        const token = typeof payload === 'string' ? payload : payload && payload.token;
        let identity;
        try {
            identity = await verifyToken(token);
        } catch (error) {
            reply({ ok: false, code: error.code || 'AUTH_TOKEN_INVALID', message: error.code ? error.message : 'Sign in again.' });
            return;
        }
        if (identity.userId !== socket.userId) {
            log.warn('[meta] auth:refresh with a token of another user; closing the connection');
            reply({ ok: false, code: 'AUTH_USER_MISMATCH', message: 'The new token belongs to another account.' });
            socket.disconnect(true);
            return;
        }
        auth.expiresAt = identity.expiresAt;
        schedule();
        reply({ ok: true, expiresAt: identity.expiresAt });
    });

    schedule();
    return { clear, reschedule: schedule };
}

module.exports = { createHandshake, attachTokenLifetime, isInGame, isExpired, handshakeError, readProtocolVersion };
