'use strict';

// Assembles the game server: HTTP (ping only), Socket.IO with the authenticated
// handshake, per-socket limits and session takeover, GameManager with the database
// providers and the match recorder. server.js only reads the configuration and
// calls createGameServer(...).start(); tests build the same server with fakes.

const http = require('node:http');
const { Server } = require('socket.io');

const { createDb } = require('./db');
const { createTokenVerifier } = require('./auth');
const { Capabilities } = require('./capabilities');
const { LegalGate } = require('./legal');
const { createLegacyBackend } = require('./legacy');
const { createLoadoutProvider, createProfileProvider, createCatalogProvider } = require('./providers');
const { ResultQueue } = require('./resultQueue');
const { MatchRecorder } = require('./recorder');
const { rewardEarnedPayload } = require('./rewards');
const { SessionRegistry } = require('./sessions');
const { createHandshake, attachTokenLifetime } = require('./socketAuth');
const { attachPacketGuards } = require('./guards');
const { KeyedLimiter } = require('./rateLimit');
const { createHttpApp } = require('./http');
const { createCompatHandlers } = require('./compat');
const { readLastEventSeq } = require('../game/requests');

const MAX_PACKET_BYTES = 16 * 1024;

// Client address for the per-IP connection limit. Behind the hosting's proxy
// (TRUST_PROXY = number of proxies in front of the server) it comes from
// X-Forwarded-For, counted from the right so a client cannot choose it.
function clientAddress(req, trustProxy) {
    const direct = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown';
    if (!trustProxy) return direct;
    const header = req.headers['x-forwarded-for'];
    if (typeof header !== 'string' || !header) return direct;
    const hops = header.split(',').map(part => part.trim()).filter(Boolean);
    return hops[hops.length - trustProxy] || hops[0] || direct;
}

// options: { config, supabase (service-role client), GameManagerClass, log, now,
//            verifyToken, connectionLimit: { capacity, perSecond }, recorderOptions,
//            tokenLifetime: { graceMs, busyRecheckMs } (all four for tests) }
function createGameServer(options) {
    const { config, supabase, log = console, now = Date.now } = options;
    const GameManagerClass = options.GameManagerClass || require('../GameManager');

    const db = createDb(supabase);
    const caps = new Capabilities(db, { log });
    const legal = new LegalGate({ db, termsVersion: config.termsVersion, log });
    const legacy = createLegacyBackend({ db, log });
    const sessions = new SessionRegistry();
    const queue = new ResultQueue({ dir: config.matchQueueDir, log });

    // A queued result recorded later: tell the players who are still online.
    const deliverLateRewards = (result, summary) => {
        for (const [key, userId] of [['player1', result.player1], ['player2', result.player2]]) {
            const payload = userId ? rewardEarnedPayload(summary, key) : null;
            const socket = userId ? sessions.get(userId) : null;
            if (payload && socket && socket.connected) socket.emit('rewardEarned', { ...payload, delayed: true });
        }
    };
    const recorder = new MatchRecorder({
        db, caps, legacy, queue, log, onLateSummary: deliverLateRewards, ...(options.recorderOptions || {})
    });

    const providers = {
        loadoutProvider: createLoadoutProvider({ db, caps, legal, legacy, log }),
        profileProvider: createProfileProvider({ db }),
        catalogProvider: createCatalogProvider({ db })
    };

    const verifyToken = options.verifyToken || createTokenVerifier({
        jwtSecret: config.jwtSecret, jwksUrl: config.jwksUrl, issuer: config.jwtIssuer
    });

    const app = createHttpApp({ corsOrigins: config.corsOrigins, production: config.production, log });
    const httpServer = http.createServer(app);

    const allowedOrigins = new Set(config.corsOrigins);
    const connectionLimiter = new KeyedLimiter({
        capacity: options.connectionLimit?.capacity ?? 20,
        refillPerSecond: options.connectionLimit?.perSecond ?? 0.5,
        now
    });
    const io = new Server(httpServer, {
        maxHttpBufferSize: MAX_PACKET_BYTES,
        connectTimeout: 10000,
        cors: { origin: [...allowedOrigins], methods: ['GET', 'POST'], credentials: false },
        // Every new engine.io connection (polling or websocket): browser origin must be
        // on the allow-list, and one address may not open connections without limit.
        allowRequest: (req, callback) => {
            const origin = req.headers.origin;
            if (origin && !allowedOrigins.has(origin)) return callback('origin not allowed', false);
            if (!connectionLimiter.take(clientAddress(req, config.trustProxy))) return callback('too many connections', false);
            return callback(null, true);
        }
    });

    const gameManager = new GameManagerClass(io, {
        ...providers,
        matchRecorder: recorder,
        protocolVersionOf: socket => socket.protocolVersion ?? 1
    });
    // COMPAT: GameManager on remake-2.0 before the WP-SRV-GAME hooks (joinQueue,
    // startAIGame, handleSocketDisconnect) are merged. Delete with compat.js.
    const compat = typeof gameManager.joinQueue === 'function'
        ? null
        : createCompatHandlers({ gameManager, providers, log });

    io.use(createHandshake({ verifyToken, minClientVersion: config.minClientVersion, now }));

    io.on('connection', socket => {
        // One account = one live socket: the newest connection takes over at once.
        const previous = sessions.claim(socket);
        if (previous) {
            previous.emit('session:replaced', {
                code: 'SESSION_REPLACED', message: 'This account was opened in another tab or on another device.'
            });
            previous.disconnect(true);
        }

        attachPacketGuards(socket, { now, log });
        const lifetime = attachTokenLifetime(socket, { verifyToken, log, now, ...(options.tokenLifetime || {}) });

        const guarded = (name, fn) => async (...args) => {
            try {
                await fn(...args);
            } catch (error) {
                log.error(`[meta] ${name} failed: ${error.message}`);
            }
        };

        socket.on('joinGame', guarded('joinGame', data => (compat
            ? compat.joinGame(socket, data)
            : gameManager.joinQueue(socket, data))));
        socket.on('startAIGame', guarded('startAIGame', data => (compat
            ? compat.startAIGame(socket, data)
            : gameManager.startAIGame(socket, data))));
        socket.on('cancelSearch', guarded('cancelSearch', () => {
            if (compat) compat.cancelSearch(socket);
            else gameManager.cancelSearch(socket);
            socket.emit('searchCancelled');
        }));
        socket.on('attemptReconnect', async data => {
            try {
                // same request validation as the in-game events (null = not given / invalid)
                const lastEventSeq = readLastEventSeq(data) ?? undefined;
                const reconnected = await gameManager.handleReconnect(socket, socket.userId, lastEventSeq);
                if (!reconnected) socket.emit('reconnectFailed');
            } catch (error) {
                log.error(`[meta] attemptReconnect failed: ${error.message}`);
                socket.emit('reconnectFailed');
            }
        });
        // The 1.x client's `gameStarted` / `gameEnded` messages are not handled: the
        // server sets presence itself (SECURITY-AUDIT L5).
        socket.on('disconnect', () => {
            lifetime.clear();
            sessions.release(socket);
            try {
                if (compat) compat.disconnect(socket);
                else gameManager.handleSocketDisconnect(socket);
            } catch (error) {
                log.error(`[meta] disconnect handling failed: ${error.message}`);
            }
        });

        try {
            if (compat) compat.connected(socket);
            else if (typeof gameManager.handlePlayerConnect === 'function') gameManager.handlePlayerConnect(socket, socket.userId);
        } catch (error) {
            log.error(`[meta] connect handling failed: ${error.message}`);
        }
    });

    let listening = false;

    async function start(port = config.port) {
        await caps.refresh();
        for (let attempt = 1; caps.anyUnknown() && attempt < 3; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
            await caps.refresh();
        }
        log.info(`[meta] database capabilities at start-up: ${JSON.stringify(caps.snapshot())}`);
        if (caps.has('legalDocuments')) {
            await legal.checkDocuments().catch(error => log.error(`[meta] legal document check failed: ${error.message}`));
        }
        caps.start();
        recorder.start();
        await new Promise((resolve, reject) => {
            httpServer.once('error', reject);
            httpServer.listen(port, () => {
                httpServer.off('error', reject);
                resolve();
            });
        });
        listening = true;
        return httpServer.address();
    }

    async function stop({ drainMs = 10000 } = {}) {
        caps.stop();
        const left = await recorder.drain(drainMs);
        if (left) log.error(`[ALERT] [meta] ${left} match result(s) still queued at shutdown (kept in ${config.matchQueueDir})`);
        recorder.stop();
        await new Promise(resolve => io.close(() => resolve()));
        if (listening && httpServer.listening) await new Promise(resolve => httpServer.close(() => resolve()));
        listening = false;
    }

    return { app, httpServer, io, gameManager, db, caps, legal, recorder, sessions, providers, start, stop };
}

module.exports = { createGameServer, clientAddress };
