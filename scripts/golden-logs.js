// Golden logs: celé sekvence zpráv serveru pro každého hráče (gameState, joinGameResponse,
// rewardEarned, chat, emote …) z reálného GameManageru, jako referenční data pro klienty.
//
//   node scripts/golden-logs.js [výstupní složka] [--seed N]
//
// Bez databáze (rozhraní v paměti, karty ze snímku game/ai/cardSnapshot.json), bez sítě.
// Hráče řídí plánovač AI přes stejné zprávy, jaké posílá klient (playCard, attack,
// useHeroAbility s cílem, endTurn, surrender, chatMessage, emote, attemptReconnect).
// Každý scénář je jeden soubor <scénář>.json ve tvaru golden logů klienta (WP-NET,
// remake-design/handover/net-golden/record-golden.cjs):
//   { meta, viewers: [ { viewer, userId, protocolVersion, messages } ] }
// kde zpráva je { event, data } tak, jak ji socket dostal, nebo značka:
//   { mark: 'intent', name, payload }  co hráč poslal
//   { mark: 'drop', lastSeq }          spojení spadlo; další reconnectedToGame odpovídá na lastSeq
//   { mark: 'resync', lastSeq }        hráč poslal resync; další gameState je odpověď
// meta.prepared: stav hry změnil skript (vzácné situace); odpověď na první resync
// (lastSeq null = úplný snímek bez událostí) je pak nový výchozí stav.
// index.json shrnuje scénáře a pokrytí typů událostí z docs/PROTOCOL.md §8. Průběh her řídí --seed,
// instanceId a časové značky se ale mezi běhy liší (a hra proti těžké AI může jít jinak).
// Výchozí složka golden-logs/ je v .gitignore.
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const seedArg = args.indexOf('--seed');
const SEED = seedArg >= 0 ? Number(args[seedArg + 1]) : 2026;
const OUT = path.resolve(args.find((arg, index) => !arg.startsWith('--') && args[index - 1] !== '--seed')
    || path.join(__dirname, '..', 'golden-logs'));

// Deterministická náhoda pro celý běh (GameManager i engine používají Math.random)
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
Math.random = mulberry32(SEED);

const GameManager = require('../GameManager');
const snapshot = require('../game/ai/cardSnapshot.json');
const { snapshotCatalog } = require('../game/ai/catalog');
const { TUNED_DECKS } = require('../game/ai/decks');
const { HEROES } = require('../game/ai/heroes');
const { DIFFICULTIES } = require('../game/ai/difficulties');
const { planTurnSync } = require('../game/ai/planner');
const { toMove } = require('../game/ai/simulator');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const HERO_KEYS = Object.keys(HEROES);
// Zprávy, které do logu nepatří (seznam online je mimo hru)
const SKIP = new Set(['online_players_update', 'online_players_delta']);
// Všechny typy událostí, které má sada logů obsahovat: popsané v docs/PROTOCOL.md §8,
// a u událostí s cílem oba způsoby výběru (section 9)
function expectedEvents() {
    const protocol = fs.readFileSync(path.join(__dirname, '..', 'docs', 'PROTOCOL.md'), 'utf8');
    const reference = protocol.slice(protocol.indexOf('## 8. Event reference'), protocol.indexOf('## 9. Targeting'));
    const types = [...new Set([...reference.matchAll(/^\*\*`([a-zA-Z]+)`\*\*/gm)].map(match => match[1]))];
    return [...types, 'keywordLost', 'cardPlayed:chosen', 'cardPlayed:random', 'spellCast:chosen', 'spellCast:random',
        'triggered:chosen', 'triggered:random', 'heroAbilityUsed:chosen'];
}
const EXPECTED_EVENTS = expectedEvents();

// ---------------------------------------------------------------------------
// Rozhraní v paměti a sockety, které si pamatují, co dostaly

function createBackend() {
    const decks = new Map(); // userId -> { hero, cards }
    const records = [];
    const rowsOf = cards => Object.entries(cards).map(([name, quantity]) => ({ ...snapshotCatalog.byName.get(name), quantity }));
    return {
        decks,
        records,
        options: {
            loadoutProvider: {
                async get(userId) {
                    const deck = decks.get(userId);
                    return {
                        ok: true, error: null, userId, username: userId, rank: 1000,
                        hero: HEROES[deck.hero],
                        cardBack: { id: 1, slug: 'sanctum-seal', name: 'Sanctum Seal', rarity: 'common' },
                        deck: { id: 1, name: 'Golden', source: 'active', problem: null, total: 30, cards: rowsOf(deck.cards) }
                    };
                }
            },
            matchRecorder: {
                async record(result) {
                    records.push(result);
                    const side = key => ({
                        playerId: result[key],
                        result: result.outcome === 'draw' ? 'draw' : result.outcome === key ? 'win' : 'loss',
                        gold: result.outcome === key ? 50 : 10, goldBalance: 1000, countsForRewards: true, rewardBlockedReason: null,
                        ...(result.mode === 'pvp' ? { rankBefore: 1000, rankAfter: result.outcome === key ? 1016 : 984, rankDelta: result.outcome === key ? 16 : -16 } : {}),
                        completedChallenges: [], challengeProgress: [], unlockedCardBacks: []
                    });
                    return { gameId: result.gameId, mode: result.mode, outcome: result.outcome, duplicate: false, player1: side('player1'), player2: result.player2 ? side('player2') : null };
                }
            },
            profileProvider: { async get(userId) { return { userId, username: userId, rank: 1000 }; } },
            catalogProvider: { async getCards() { return snapshot; } }
        }
    };
}

let socketCounter = 0;
// log: společný záznam hráče (nové spojení po výpadku pokračuje ve stejném)
function createSocket(userId, protocolVersion, log = []) {
    const listeners = new Map();
    const messages = log;
    const lastSeq = () => {
        const state = [...messages].reverse().find(message => message.event === 'gameState' || message.event === 'reconnectedToGame');
        return state ? (state.event === 'gameState' ? state.data.eventSeq : state.data.gameState.eventSeq) : null;
    };
    const socket = {
        id: `golden-${userId}-${++socketCounter}`,
        userId,
        username: userId,
        connected: true,
        handshake: { auth: protocolVersion >= 2 ? { protocolVersion } : {} },
        join() {},
        leave() {},
        on(event, listener) {
            if (!listeners.has(event)) listeners.set(event, []);
            listeners.get(event).push(listener);
        },
        off(event, listener) {
            listeners.set(event, (listeners.get(event) || []).filter(item => item !== listener));
        },
        listenerCount: event => (listeners.get(event) || []).length,
        emit(event, data) {
            // Odpojenému spojení už nic nepřijde (jako u Socket.IO)
            if (socket.connected && !SKIP.has(event)) messages.push({ event, data: JSON.parse(JSON.stringify(data ?? null)) });
        },
        client(event, data) {
            if (event === 'resync') messages.push({ mark: 'resync', lastSeq: data?.lastEventSeq ?? null });
            else if (event !== 'disconnect') messages.push({ mark: 'intent', name: event, payload: data === undefined ? null : JSON.parse(JSON.stringify(data)) });
            for (const listener of [...(listeners.get(event) || [])]) listener(data);
        },
        drop() {
            messages.push({ mark: 'drop', lastSeq: lastSeq() });
            socket.connected = false;
            socket.client('disconnect', 'transport close');
        },
        lastSeq,
        messages,
    };
    return socket;
}

function createManager() {
    const backend = createBackend();
    const io = { emit() {}, sockets: { sockets: new Map() } };
    const manager = new GameManager(io, backend.options);
    manager.supabase = new Proxy({}, { get() { throw new Error('golden logs nepoužívají databázi'); } });
    manager.aiPace = 0;
    manager.replyInterval = 0;
    manager.presenceInterval = 0;
    manager.gameRemoveDelay = 50;
    const connect = async socket => {
        io.sockets.sockets.set(socket.id, socket);
        socket.on('disconnect', () => {
            io.sockets.sockets.delete(socket.id);
            manager.handleSocketDisconnect(socket);
        });
        await manager.handlePlayerConnect(socket);
        // Jako meta/app.js: hledání, hra proti AI a návrat do hry
        socket.on('joinGame', () => manager.joinQueue(socket));
        socket.on('cancelSearch', () => manager.cancelSearch(socket));
        socket.on('startAIGame', data => manager.startAIGame(socket, data));
        socket.on('attemptReconnect', async data => {
            if (!(await manager.handleReconnect(socket, socket.userId, data?.lastEventSeq))) socket.emit('reconnectFailed');
        });
        return socket;
    };
    return { manager, backend, connect };
}

// ---------------------------------------------------------------------------
// Hráč řízený plánovačem přes zprávy klienta

function createDriver(profile, seed) {
    const random = mulberry32(seed);
    let requestId = 0;
    return {
        // Jedna akce hráče na tahu; false = tah ukončil
        act(manager, gameId, socket, playerIndex) {
            const game = manager.games.get(gameId);
            const { plan } = planTurnSync(game, playerIndex, snapshotCatalog, profile, Math.floor(random() * 4294967296));
            const move = plan.length > 0 ? toMove(game, plan[0]) : null;
            const id = ++requestId;
            if (!move) {
                socket.client('endTurn', { requestId: id });
                return false;
            }
            if (move.type === 'playCard') {
                socket.client('playCard', { cardIndex: move.cardIndex, destinationIndex: move.destinationIndex, target: move.target, requestId: id });
            } else if (move.type === 'attack') {
                socket.client('attack', { attackerIndex: move.attackerIndex, targetIndex: move.targetIndex, isHeroTarget: move.isHeroTarget, requestId: id });
            } else {
                socket.client('useHeroAbility', { target: move.target, requestId: id });
            }
            return true;
        }
    };
}

async function waitFor(condition, timeout = 60000) {
    const deadline = Date.now() + timeout;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('golden logs: čekání vypršelo');
        await sleep(1);
    }
}

// Odehraje hru: seats[i] = { socket, driver } (driver null = AI serveru nebo nikdo)
async function playOut(manager, gameId, seats, { maxActions = 1500, hook = null } = {}) {
    let actions = 0;
    while (actions < maxActions) {
        const game = manager.games.get(gameId);
        if (!game || game.gameOver) break;
        const index = game.currentPlayer;
        const seat = seats[index];
        if (!seat || !seat.driver) {
            // Tah AI serveru
            const turn = game.turnNumber;
            await waitFor(() => !manager.games.get(gameId) || manager.games.get(gameId).gameOver
                || manager.games.get(gameId).currentPlayer !== index || manager.games.get(gameId).turnNumber !== turn);
            continue;
        }
        if (hook && (await hook(game, index, actions)) === 'stop') return;
        seat.driver.act(manager, gameId, seat.socket, index);
        actions++;
        await sleep(0);
    }
    const game = manager.games.get(gameId);
    if (game && !game.gameOver) throw new Error(`golden logs: hra ${gameId} neskončila`);
}

// ---------------------------------------------------------------------------
// Scénáře

const scenarios = [];
const scenario = (name, description, run) => scenarios.push({ name, description, run });

const medium = DIFFICULTIES.medium.profile;

for (const level of ['easy', 'medium', 'hard']) {
    scenario(`ai-${level}`, `Klient 2.0 proti AI (${level}); hráč hraje Fire Mage s doladěným balíčkem`, async ({ manager, backend, connect }) => {
        backend.decks.set('alice', TUNED_DECKS.fireMage);
        const alice = await connect(createSocket('alice', 2));
        alice.client('startAIGame', { difficulty: level });
        await waitFor(() => manager.games.has(manager.userGames.get('alice')));
        const gameId = manager.userGames.get('alice');
        const game = manager.games.get(gameId);
        await playOut(manager, gameId, game.players.map(player => (player.socket === alice ? { socket: alice, driver: createDriver(medium, 11) } : null)));
        await sleep(20);
        return [alice];
    });
}

async function pvp({ manager, backend, connect }, decks, protocolVersion = 2, options = {}) {
    backend.decks.set('alice', decks[0]);
    backend.decks.set('bob', decks[1]);
    const alice = await connect(createSocket('alice', protocolVersion));
    const bob = await connect(createSocket('bob', protocolVersion));
    alice.client('joinGame', {});
    await sleep(1);
    bob.client('joinGame', {});
    await waitFor(() => manager.userGames.has('alice'));
    await waitFor(() => manager.games.has(manager.userGames.get('alice')));
    const gameId = manager.userGames.get('alice');
    const seats = [{ socket: alice, driver: createDriver(medium, 21) }, { socket: bob, driver: createDriver(medium, 22) }];
    return { alice, bob, gameId, seats, play: hook => playOut(manager, gameId, seats, { hook, ...options }) };
}

scenario('pvp', 'Klient 2.0 proti klientovi 2.0 (Frost Mage proti Priest), celá hra s chatem a emocemi', async context => {
    const { alice, bob, play } = await pvp(context, [TUNED_DECKS.frostMage, TUNED_DECKS.priest]);
    let chatted = false;
    await play(async (game, index, actions) => {
        if (!chatted && actions === 3) {
            chatted = true;
            alice.client('chatMessage', { message: 'Good luck!' });
            bob.client('emote', { emote: 'wow', requestId: 900 });
        }
    });
    await sleep(80);
    return [alice, bob];
});

scenario('pvp-legacy', 'Klient 1.x proti klientovi 1.x (Warrior proti Defender): starý tvar zpráv, cíle vybírá server', async context => {
    const { alice, bob, play } = await pvp(context, [TUNED_DECKS.warrior, TUNED_DECKS.defender], 1);
    // Klient 1.x cíl neposílá
    const strip = socket => {
        const client = socket.client;
        socket.client = (event, data) => client(event, data && typeof data === 'object' ? { ...data, target: undefined, requestId: undefined } : data);
    };
    strip(alice);
    strip(bob);
    await play();
    await sleep(80);
    return [alice, bob];
});

scenario('surrender', 'PvP 2.0: Bob se v 6. tahu vzdá', async context => {
    const { alice, bob, play } = await pvp(context, [TUNED_DECKS.seer, TUNED_DECKS.warrior]);
    await play(async game => {
        if (game.turnNumber >= 6) {
            bob.client('surrender', { requestId: 999 });
            return 'stop';
        }
        return null;
    });
    await sleep(80);
    return [alice, bob];
});

scenario('disconnect', 'PvP 2.0: Alice ve 4. tahu ztratí spojení a nevrátí se (prohra odpojením)', async context => {
    context.manager.RECONNECT_TIMEOUT = 30;
    const { alice, bob, play, gameId } = await pvp(context, [TUNED_DECKS.defender, TUNED_DECKS.frostMage]);
    await play(async game => {
        if (game.turnNumber >= 4) {
            alice.drop();
            return 'stop';
        }
        return null;
    });
    await waitFor(() => !context.manager.games.get(gameId) || context.manager.games.get(gameId).gameOver);
    await sleep(80);
    return [alice, bob];
});

scenario('reconnect', 'PvP 2.0: Alice ve 3. tahu ztratí spojení a vrátí se novým spojením (attemptReconnect s lastEventSeq)', async context => {
    const { manager } = context;
    const { alice, bob, play, seats, gameId } = await pvp(context, [TUNED_DECKS.priest, TUNED_DECKS.seer]);
    let replacement = null;
    await play(async game => {
        if (!replacement && game.turnNumber >= 3) {
            const lastEventSeq = alice.lastSeq();
            alice.drop();
            replacement = await context.connect(createSocket('alice', 2, alice.messages));
            replacement.client('attemptReconnect', { lastEventSeq });
            await waitFor(() => manager.games.get(gameId).players[0].socket === replacement);
            seats[0].socket = replacement;
        }
        return null;
    });
    await sleep(80);
    return [alice, bob];
});

scenario('draw', 'PvP 2.0, připravený stav (meta.prepared): oba hrdinové mají 5 zdraví a hráč na tahu zahraje Arcane Storm = skutečná remíza', async context => {
    const { manager } = context;
    const { alice, bob, gameId } = await pvp(context, [TUNED_DECKS.fireMage, TUNED_DECKS.warrior]);
    const game = manager.games.get(gameId);
    const index = game.currentPlayer;
    const player = game.players[index];
    const { createCardFromRow } = require('../game/cardFactory');
    player.hand.unshift(createCardFromRow(snapshotCatalog.byName.get('Arcane Storm')));
    player.mana = player.maxMana = 7;
    game.players.forEach(p => { p.hero.health = 5; });
    // Připravený stav dostanou oba jako úplný snímek
    for (const socket of [alice, bob]) socket.client('resync', {});
    context.prepared = true;
    await sleep(5);
    (index === 0 ? alice : bob).client('playCard', { cardIndex: 0, requestId: 1 });
    await sleep(80);
    return [alice, bob];
});

// Vzácné události ve skutečné hře skoro nenastanou, proto připravený stav: spálená
// karta, zrušené kouzlo, útok zrušený tajnou kartou, jednotka z Phantom Mirage, která
// se nemá kam vrátit
scenario('rare-events', 'PvP 2.0, připravený stav (meta.prepared): hráč na tahu (A) má na stole Sneaky Infiltrator a 5× Shield Bearer. Soupeř (B) si s plnou rukou spálí kartu (cardBurned) a nastraží Explosive Trap, Phantom Mirage a Counterspell; Battle Cry hráče A se zruší (spellCountered), útok Sneaky Infiltratora na hrdinu se zruší (attackCancelled: attackerDied), Phantom Mirage vezme Tiny Protector a ten se nemá kam vrátit (unitRemoved); B se pak vzdá', async context => {
    const { manager } = context;
    const { alice, bob, gameId } = await pvp(context, [TUNED_DECKS.defender, TUNED_DECKS.priest]);
    const { createCardFromRow } = require('../game/cardFactory');
    const card = name => createCardFromRow(snapshotCatalog.byName.get(name));
    const game = manager.games.get(gameId);
    const p = game.currentPlayer;
    const sockets = p === 0 ? [alice, bob] : [bob, alice];
    const [mover, other] = sockets;
    const player = game.players[p];
    const opponent = game.players[1 - p];
    player.field = ['Sneaky Infiltrator', 'Shield Bearer', 'Shield Bearer', 'Shield Bearer', 'Shield Bearer', 'Shield Bearer'].map(name => {
        const unit = card(name);
        unit.canAttack = true;
        unit.hasAttacked = false;
        return unit;
    });
    player.hand = ['Battle Cry', 'Tiny Protector', 'Tiny Protector', 'Tiny Protector'].map(card);
    player.maxMana = 9;
    opponent.hand = ['Explosive Trap', 'Phantom Mirage', 'Counterspell', ...Array(7).fill('Shield Bearer')].map(card);
    opponent.maxMana = 9;
    for (const socket of sockets) socket.client('resync', {});
    context.prepared = true;
    await sleep(5);
    let requestId = 0;
    const send = async (socket, event, data = {}) => {
        socket.client(event, { ...data, requestId: ++requestId });
        await sleep(5);
    };
    await send(mover, 'endTurn'); // Bob táhne s plnou rukou: cardBurned
    await send(other, 'playCard', { cardIndex: 0 }); // Explosive Trap
    await send(other, 'playCard', { cardIndex: 0 }); // Phantom Mirage
    await send(other, 'playCard', { cardIndex: 0 }); // Counterspell
    await send(other, 'endTurn');
    await send(mover, 'playCard', { cardIndex: 0 }); // Battle Cry: spellCountered
    await send(mover, 'attack', { attackerIndex: 0, targetIndex: null, isHeroTarget: true }); // attackCancelled
    for (let i = 0; i < 3; i++) await send(mover, 'playCard', { cardIndex: 0 }); // první vezme Phantom Mirage, stůl je pak plný
    await send(mover, 'endTurn');
    await send(other, 'endTurn'); // na začátku tahu se jednotka nemá kam vrátit: unitRemoved
    await send(other, 'surrender');
    await sleep(80);
    return [alice, bob];
});

// Balíčky s tajnými kartami a kartami, které vyvolají vzácné události
const SECRETS_DECK = hero => ({ hero, cards: {
    'Counterspell': 2, 'Explosive Trap': 2, 'Ambush': 2, 'Spell Reflector': 1, 'Phantom Mirage': 1,
    'Fireball': 2, 'Frostbolt': 2, 'Death Touch': 2, 'Mind Control': 1, 'Soothing Return': 2,
    'Earth Golem': 2, 'Stone Guardian': 2, 'Shield Bearer': 2, 'Balanced Warrior': 2, 'Fire Elemental': 2, 'Water Elemental': 2, 'Mirror Entity': 1
} });
scenario('secrets', 'PvP 2.0: balíčky s tajnými kartami a cílenými kouzly', async context => {
    const decks = [SECRETS_DECK('seer'), SECRETS_DECK('frostMage')].map(deck => {
        // Jen karty, které snímek zná
        deck.cards = Object.fromEntries(Object.entries(deck.cards).filter(([name]) => snapshotCatalog.byName.has(name)));
        return deck;
    });
    const { alice, bob, play } = await pvp(context, decks);
    await play();
    await sleep(80);
    return [alice, bob];
});

// Náhodné balíčky, dokud nejsou pokryté všechny typy událostí
function randomDeck(random, hero) {
    const pool = [...snapshotCatalog.byName.keys()].sort();
    const cards = {};
    while (Object.keys(cards).length < 30) cards[pool[Math.floor(random() * pool.length)]] = 1;
    return { hero, cards };
}

// ---------------------------------------------------------------------------

function eventTypes(socket) {
    const types = new Set();
    for (const { event, data } of socket.messages.filter(message => message.event)) {
        const events = event === 'gameState' ? data.events : event === 'reconnectedToGame' ? data.gameState.events : [];
        for (const item of events || []) {
            types.add(item.type);
            if (item.targetMode) types.add(`${item.type}:${item.targetMode}`);
        }
    }
    return types;
}

function finalReason(sockets) {
    for (const socket of sockets) {
        const last = [...socket.messages].reverse().find(message => message.event === 'gameState' && message.data.gameOver);
        if (last) return last.data.gameOverReason;
    }
    return null;
}

// Jeden soubor na scénář: { meta, viewers }; jedna zpráva na řádek
function writeLog(name, description, sockets, context) {
    const record = context.backend.records[0] || null;
    const viewers = sockets.map(socket => {
        const first = socket.messages.find(message => message.event === 'gameState');
        return {
            viewer: first ? first.data.playerIndex : null,
            userId: socket.userId,
            protocolVersion: socket.handshake.auth.protocolVersion || 1,
            messages: socket.messages
        };
    }).sort((a, b) => a.viewer - b.viewer);
    const meta = {
        name,
        kind: record ? record.mode : null,
        difficulty: record?.aiDifficulty || null,
        seed: SEED,
        turns: record ? record.turns : null,
        winner: !record || record.outcome === 'draw' ? null : record.outcome === 'player1' ? 0 : 1,
        draw: record ? record.outcome === 'draw' : false,
        // Důvod konce z pohledu protokolu (gameOverReason, remíza = 'draw')
        reason: finalReason(sockets),
        prepared: Boolean(context.prepared),
        description
    };
    const file = `${name}.json`;
    const body = viewers.map(viewer => {
        const { messages, ...head } = viewer;
        return `  ${JSON.stringify(head).slice(0, -1)}, "messages": [\n${messages.map(message => '    ' + JSON.stringify(message)).join(',\n')}\n  ] }`;
    }).join(',\n');
    fs.writeFileSync(path.join(OUT, file), `{ "meta": ${JSON.stringify(meta)},\n "viewers": [\n${body}\n ]\n}\n`);
    return { file, ...meta };
}

async function main() {
    fs.mkdirSync(OUT, { recursive: true });
    const index = [];
    const covered = new Set();
    const quiet = { log: console.log, error: console.error };
    console.log = () => {};
    try {
        for (const { name, description, run } of scenarios) {
            const context = createManager();
            const sockets = await run(context);
            sockets.filter(Boolean).forEach(socket => eventTypes(socket).forEach(type => covered.add(type)));
            index.push(writeLog(name, description, sockets, context));
            for (const gameId of [...context.manager.games.keys()]) context.manager.removeGame(gameId);
        }
        // Pokrytí zbylých typů událostí náhodnými balíčky (zapíší se jen hry, které přidají nový typ)
        const random = mulberry32(SEED + 1);
        for (let round = 1; round <= 60 && EXPECTED_EVENTS.some(type => !covered.has(type)); round++) {
            const context = createManager();
            const decks = [0, 1].map(i => randomDeck(random, HERO_KEYS[(round + i) % HERO_KEYS.length]));
            const { alice, bob, play } = await pvp(context, decks);
            await play();
            await sleep(60);
            const types = new Set([...eventTypes(alice), ...eventTypes(bob)]);
            const fresh = [...types].filter(type => !covered.has(type));
            if (fresh.length > 0) {
                fresh.forEach(type => covered.add(type));
                index.push(writeLog(`coverage-${round}`, `PvP 2.0 s náhodnými balíčky; přidává události: ${fresh.join(', ')}`, [alice, bob], context));
            }
            for (const gameId of [...context.manager.games.keys()]) context.manager.removeGame(gameId);
        }
    } finally {
        console.log = quiet.log;
    }
    const missing = EXPECTED_EVENTS.filter(type => !covered.has(type));
    fs.writeFileSync(path.join(OUT, 'index.json'), JSON.stringify({
        generatedAt: new Date().toISOString(), seed: SEED, protocol: 'docs/PROTOCOL.md',
        scenarios: index, eventTypes: [...covered].sort(), missingEventTypes: missing
    }, null, 1));
    console.log(`${index.length} scénářů v ${OUT}`);
    console.log(missing.length ? `Chybí události: ${missing.join(', ')}` : 'Pokryté všechny typy událostí.');
    process.exit(missing.length ? 1 : 0);
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
