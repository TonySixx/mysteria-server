// Společné pomůcky pro testy GameManageru s klientem 2.0 a vlastními rozhraními
// (bez databáze: loadoutProvider, matchRecorder, profileProvider, catalogProvider)
const { EventEmitter } = require('node:events');
const GameManager = require('../GameManager');
const snapshot = require('../game/ai/cardSnapshot.json');
const { snapshotCatalog } = require('../game/ai/catalog');
const { TUNED_DECKS } = require('../game/ai/decks');
const { HEROES } = require('../game/ai/heroes');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(condition, message, timeout = 5000) {
    const deadline = Date.now() + timeout;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(message);
        await sleep(2);
    }
}

// Socket klienta; protocolVersion v handshake jako u skutečného klienta (null = klient 1.x)
function createSocket(userId, { protocolVersion = 2 } = {}) {
    const listeners = new EventEmitter();
    const received = [];
    const socket = {
        id: `socket-${userId}-${Math.random().toString(36).slice(2, 8)}`,
        userId,
        username: userId,
        connected: true,
        handshake: { auth: protocolVersion ? { protocolVersion } : {} },
        join() {},
        leave() {},
        on: (event, listener) => listeners.on(event, listener),
        off: (event, listener) => listeners.off(event, listener),
        listenerCount: event => listeners.listenerCount(event),
        emit: (event, data) => { received.push({ event, data }); },
        // Zpráva od klienta a zprávy, které klient dostal
        client: (event, data) => listeners.emit(event, data),
        of: event => received.filter(item => item.event === event).map(item => item.data),
        names: () => received.map(item => item.event),
        received: () => received.slice(),
        events: () => received.filter(item => item.event === 'gameState').flatMap(item => item.data.events),
        last: () => received.filter(item => item.event === 'gameState').at(-1)?.data,
        // Spojení skončilo (jako Socket.IO: nejdřív connected = false, pak událost)
        drop() {
            socket.connected = false;
            listeners.emit('disconnect', 'transport close');
        }
    };
    return socket;
}

// Rozhraní k "databázi" v paměti
function createBackend({ deck = TUNED_DECKS.warrior.cards, hero = HEROES.warrior, failRecord = false } = {}) {
    const results = [];
    const refuse = new Map(); // userId -> kód odmítnutí z loadoutu
    const names = new Map(); // userId -> jméno v databázi
    const cardBacks = new Map(); // userId -> slug rubu
    const deckRows = Object.entries(deck).map(([name, quantity]) => ({ ...snapshotCatalog.byName.get(name), quantity }));
    const sideOf = (result, key) => ({
        playerId: result[key],
        result: result.outcome === 'draw' ? 'draw' : result.outcome === key ? 'win' : 'loss',
        gold: result.outcome === key ? 50 : 0,
        goldBalance: 1000,
        countsForRewards: true,
        rewardBlockedReason: null,
        ...(result.mode === 'pvp' ? { rankBefore: 1000, rankAfter: 1000, rankDelta: 0 } : {}),
        completedChallenges: [],
        challengeProgress: [],
        unlockedCardBacks: []
    });
    const options = {
        loadoutProvider: {
            async get(userId) {
                if (refuse.has(userId)) return { ok: false, error: refuse.get(userId) };
                return {
                    ok: true,
                    error: null,
                    userId,
                    username: names.get(userId) || userId,
                    rank: 1000,
                    hero,
                    cardBack: { id: 1, slug: cardBacks.get(userId) || 'sanctum-seal', name: 'Back', rarity: 'common' },
                    deck: { id: 1, name: 'Deck', source: 'active', problem: null, total: 30, cards: deckRows }
                };
            }
        },
        matchRecorder: {
            async record(result) {
                results.push(result);
                if (failRecord) throw new Error('databáze nedostupná');
                return {
                    gameId: result.gameId,
                    mode: result.mode,
                    outcome: result.outcome,
                    duplicate: false,
                    player1: sideOf(result, 'player1'),
                    player2: result.player2 ? sideOf(result, 'player2') : null
                };
            }
        },
        profileProvider: { async get(userId) { return { userId, username: names.get(userId) || userId, rank: 1000 }; } },
        catalogProvider: { async getCards() { return snapshot; } }
    };
    return { results, refuse, names, cardBacks, options };
}

function createManager(t, backendOptions = {}) {
    t.mock.method(console, 'log', () => {});
    const errors = t.mock.method(console, 'error', () => {});
    const backend = createBackend(backendOptions);
    const io = { emitted: [], emit(event, data) { io.emitted.push({ event, data }); }, sockets: { sockets: new Map() } };
    const manager = new GameManager(io, backend.options);
    // S vlastními rozhraními se databáze nesmí použít
    manager.supabase = new Proxy({}, { get() { throw new Error('supabase se nemá použít'); } });
    manager.aiPace = 0;
    manager.replyInterval = 0;
    manager.presenceInterval = 0;
    // Jako meta/app.js: nové spojení ohlásí handlePlayerConnect, konec spojení handleSocketDisconnect;
    // spojení je v io.sockets.sockets jako u Socket.IO
    const handlePlayerConnect = manager.handlePlayerConnect.bind(manager);
    manager.handlePlayerConnect = (socket, ...rest) => {
        io.sockets.sockets.set(socket.id, socket);
        socket.on('disconnect', () => {
            io.sockets.sockets.delete(socket.id);
            manager.handleSocketDisconnect(socket);
        });
        return handlePlayerConnect(socket, ...rest);
    };
    return { manager, backend, errors, io };
}

async function startPvP(t, options = {}) {
    const context = createManager(t, options.backend);
    const alice = createSocket('alice', options.alice);
    const bob = createSocket('bob', options.bob);
    for (const socket of [alice, bob]) {
        if (options.connect) await context.manager.handlePlayerConnect(socket);
    }
    const gameId = await context.manager.createGame(alice, bob);
    t.after(() => context.manager.removeGame(gameId));
    return { ...context, alice, bob, gameId, game: () => context.manager.games.get(gameId) };
}

module.exports = { sleep, waitFor, createSocket, createBackend, createManager, startPvP };
