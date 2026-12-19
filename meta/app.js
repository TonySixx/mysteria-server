'use strict';

// Assembles the game server: HTTP (ping only), Socket.IO with the authenticated
// handshake, per-socket limits and session takeover, GameManager with the database
// providers and the match recorder. server.js only reads the configuration and
// calls createGameServer(...).start(); tests build the same server with fakes.

const http = require('node:http');
const path = require('node:path');
const { Server } = require('socket.io');

const { createDb } = require('./db');
const { createTokenVerifier } = require('./auth');
const { Capabilities } = require('./capabilities');
const { LegalGate } = require('./legal');
const { createLegacyBackend } = require('./legacy');
const { createLoadoutProvider, createProfileProvider, createCatalogProvider } = require('./providers');
const { ResultQueue } = require('./resultQueue');
const { MatchRecorder } = require('./recorder');
const { createLateRewardDelivery } = require('./rewards');
const { SessionRegistry } = require('./sessions');
const { createHandshake, attachTokenLifetime, handshakeError } = require('./socketAuth');
const { attachPacketGuards } = require('./guards');
const { ConnectionGate } = require('./connectionGate');
const { createHttpApp } = require('./http');
const { readLastEventSeq } = require('../game/requests');

const MAX_PACKET_BYTES = 16 * 1024;
const SEEN_V2_FILE = 'db-seen-v2.json';

// Refusals that are not a failed sign-in: no token was checked, or the sign-in
// service itself is not reachable (not the client's fault). Not counted anywhere.
const CHEAP_REFUSALS = new Set(['PROTOCOL_UNSUPPORTED', 'CLIENT_OUTDATED', 'AUTH_UNAVAILABLE']);

// Client address for the connection limits. Behind the hosting's proxy
// (TRUST_PROXY = number of proxies in front of the server that append the address
// they see to X-Forwarded-For) it is the entry TRUST_PROXY places from the right:
// entries further left were written by the client and are not trusted.
function clientAddress(req, trustProxy) {
    const direct = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown';
    if (!trustProxy) return direct;
    const header = req.headers['x-forwarded-for'];
    if (typeof header !== 'string' || !header) return direct;
    const hops = header.split(',').map(part => part.trim()).filter(Boolean);
    return hops[hops.length - trustProxy] || hops[0] || direct;
}

// options: { config, supabase (service-role client), GameManagerClass, log, now,
//            verifyToken, connectionGate (ConnectionGate limits), recorderOptions,
//            capabilityOptions, startupProbeBudgetMs,
//            tokenLifetime: { graceMs, busyRecheckMs } (all for tests) }
function createGameServer(options) {
    const { config, supabase, log = console, now = Date.now } = options;
    const GameManagerClass = options.GameManagerClass || require('../GameManager');

    const db = createDb(supabase);
    // db-seen-v2.json beside the result queue: once 2.0, never LEGACY again (re-check NEW-L1)
    const caps = new Capabilities(db, {
        log, seenFile: path.join(config.matchQueueDir, SEEN_V2_FILE), databaseUrl: config.supabaseUrl,
        ...(options.capabilityOptions || {})
    });
    const legal = new LegalGate({ db, termsVersion: config.termsVersion, log });
    const legacy = createLegacyBackend({ db, log });
    const sessions = new SessionRegistry();
    const queue = new ResultQueue({ dir: config.matchQueueDir, log, maxEntries: config.maxQueuedResults });

    const deliverLateRewards = createLateRewardDelivery({ sessions });
    const recorder = new MatchRecorder({
        db, caps, legacy, queue, log, onLateSummary: deliverLateRewards, ...(options.recorderOptions || {})
    });

    const providers = {
        loadoutProvider: createLoadoutProvider({ db, caps, legal, legacy, log }),
        profileProvider: createProfileProvider({ db }),
        catalogProvider: createCatalogProvider({ db })
    };

    const verifyToken = options.verifyToken || createTokenVerifier({
        jwtSecret: config.jwtSecret, jwksUrl: config.jwksUrl, issuer: config.jwtIssuer, log
    });

    const app = createHttpApp({ corsOrigins: config.corsOrigins, production: config.production, log });
    const httpServer = http.createServer(app);

    const allowedOrigins = new Set(config.corsOrigins);
    const gate = new ConnectionGate({ log, now, ...(options.connectionGate || {}) });
    const io = new Server(httpServer, {
        maxHttpBufferSize: MAX_PACKET_BYTES,
        connectTimeout: 10000,
        cors: { origin: [...allowedOrigins], methods: ['GET', 'POST'], credentials: false },
        // Every new engine.io connection (polling or websocket): browser origin must be
        // on the allow-list, and the connection gate must admit the address.
        allowRequest: (req, callback) => {
            const origin = req.headers.origin;
            if (origin && !allowedOrigins.has(origin)) return callback('origin not allowed', false);
            req.metaAddress = clientAddress(req, config.trustProxy);
            const { refusal, reconnectOnly } = gate.decide(req.metaAddress);
            if (refusal) return callback(refusal, false);
            req.metaReconnectOnly = reconnectOnly;
            return callback(null, true);
        }
    });
    const ticketOf = conn => {
        if (!conn.metaTicket) {
            const ticket = gate.opened(conn.request?.metaAddress ?? clientAddress(conn.request || {}, config.trustProxy),
                { reconnectOnly: Boolean(conn.request?.metaReconnectOnly) });
            conn.metaTicket = ticket;
            conn.once('close', () => gate.closed(ticket));
        }
        return conn.metaTicket;
    };
    io.engine.on('connection', conn => ticketOf(conn));

    const gameManager = new GameManagerClass(io, {
        ...providers,
        matchRecorder: recorder,
        protocolVersionOf: socket => socket.protocolVersion ?? 1
    });
    const handshake = createHandshake({ verifyToken, minClientVersion: config.minClientVersion, now });
    // Read only: is this account in a running game (so it may come back while the gate is busy)?
    const hasRunningGame = options.hasRunningGame
        || (userId => gameManager.userGames instanceof Map && gameManager.userGames.has(userId));
    io.use((socket, next) => {
        const ticket = ticketOf(socket.conn);
        if (!gate.mayTry(ticket)) {
            ticket.refused = true;
            return next(handshakeError('RATE_LIMITED', 'Too many failed sign-ins from this network. Try again in a minute.'));
        }
        return handshake(socket, error => {
            if (error) {
                if (CHEAP_REFUSALS.has(error.data?.code)) ticket.refused = true;
                else gate.failed(ticket);
                return next(error);
            }
            if (!gate.maySignIn(socket.userId)) {
                gate.failed(ticket);
                return next(handshakeError('RATE_LIMITED', 'Too many sign-ins for this account. Try again in a minute.'));
            }
            // Admitted while the gate was busy: only a player returning to a running game.
            if (ticket.reconnectOnly && !hasRunningGame(socket.userId)) {
                gate.refusedWithoutFailure(ticket);
                return next(handshakeError('SERVER_BUSY', 'The server is busy. Try again in a minute.'));
            }
            gate.signedIn(ticket);
            return next();
        });
    });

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

        // GameManager answers every joinGame / startAIGame (joinGameResponse, or the
        // `error` event for 1.x clients), refusals included.
        socket.on('joinGame', guarded('joinGame', data => gameManager.joinQueue(socket, data)));
        socket.on('startAIGame', guarded('startAIGame', data => gameManager.startAIGame(socket, data)));
        socket.on('cancelSearch', guarded('cancelSearch', () => {
            gameManager.cancelSearch(socket);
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
                gameManager.handleSocketDisconnect(socket);
            } catch (error) {
                log.error(`[meta] disconnect handling failed: ${error.message}`);
            }
        });

        // presence + request_online_players (answered to the requester only)
        Promise.resolve()
            .then(() => gameManager.handlePlayerConnect(socket, socket.userId))
            .catch(error => log.error(`[meta] connect handling failed: ${error.message}`));
    });

    let listening = false;

    // Listens first (the platform's health check sees the server at once), then
    // settles the database capabilities within a bounded time. Until they are known,
    // game starts are refused and results are queued, never guessed.
    async function start(port = config.port) {
        if (config.production && !config.trustProxy) {
            log.error('[ALERT] [meta] TRUST_PROXY=0 in production: every client behind the hosting proxy shares one '
                + 'address for the connection limits. Set TRUST_PROXY (README, Nasazení).');
        }
        recorder.start();
        await new Promise((resolve, reject) => {
            httpServer.once('error', reject);
            httpServer.listen(port, () => {
                httpServer.off('error', reject);
                resolve();
            });
        });
        listening = true;
        await caps.settle({ budgetMs: options.startupProbeBudgetMs ?? 10000 });
        log.info(`[meta] database capabilities at start-up: ${JSON.stringify(caps.snapshot())}`);
        if (caps.has('legalDocuments')) {
            await legal.checkDocuments().catch(error => log.error(`[meta] legal document check failed: ${error.message}`));
        }
        caps.start();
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

    return { app, httpServer, io, gameManager, db, caps, legal, recorder, sessions, providers, gate, start, stop };
}

module.exports = { createGameServer, clientAddress };
