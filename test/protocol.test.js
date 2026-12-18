// Protokol pro klienta 2.0 přes GameManager: události ve zprávách, obnova po výpadku a vzdání hry
process.env.SUPABASE_URL = 'http://localhost:1';
process.env.SUPABASE_SERVICE_KEY = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const GameManager = require('../GameManager');
const snapshot = require('../game/ai/cardSnapshot.json');
const { snapshotCatalog } = require('../game/ai/catalog');
const { DIFFICULTIES } = require('../game/ai/difficulties');
const { TUNED_DECKS } = require('../game/ai/decks');
const { HEROES } = require('../game/ai/heroes');
const { HUMAN, AI } = require('../game/ai/seats');
const { cards } = require('./helpers');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Databáze v paměti, která rozlišuje hráče podle filtru eq()
function createDatabase() {
    const gold = new Map();
    const goldUpdates = [];
    const stats = new Map();
    const history = [];
    const challengeUpdates = [];
    const deckCards = Object.entries(TUNED_DECKS.warrior.cards)
        .map(([name, quantity]) => ({ quantity, cards: snapshotCatalog.byName.get(name) }));
    const challenge = { id: 7, name: 'Odehraj hru', condition_type: 'games_played', condition_value: 5, reward_gold: 100 };

    const run = (table, operation, filters, values) => {
        const userId = filters.player_id || filters.id || filters.user_id;
        switch (table) {
            case 'cards': return snapshot;
            case 'decks': return { id: 1, deck_cards: deckCards };
            case 'profiles': {
                if (operation === 'update') {
                    stats.set(userId, { ...stats.get(userId), ...values });
                    return null;
                }
                const current = stats.get(userId) || { total_games: 0, wins: 0, losses: 0, rank: 100 };
                return { hero_id: 5, heroes: HEROES.warrior, username: userId, ...current };
            }
            case 'player_currency':
                if (operation === 'update') {
                    gold.set(userId, values.gold_amount);
                    goldUpdates.push(userId);
                    return null;
                }
                return { gold_amount: gold.get(userId) ?? 100 };
            case 'player_challenges':
                if (operation === 'update') {
                    challengeUpdates.push({ userId, ...values });
                    return null;
                }
                return [{ progress: 0, challenge }];
            case 'game_history':
                if (operation === 'insert') history.push(...values);
                return null;
            default:
                return null;
        }
    };

    const from = table => {
        const filters = {};
        let operation = 'select';
        let values = null;
        const query = {
            select: () => query,
            eq: (column, value) => { filters[column] = value; return query; },
            single: () => query,
            update: data => { operation = 'update'; values = data; return query; },
            insert: data => { operation = 'insert'; values = data; return query; },
            then: (resolve, reject) => Promise.resolve()
                .then(() => ({ data: run(table, operation, filters, values), error: null }))
                .then(resolve, reject)
        };
        return query;
    };
    return { client: { from }, gold, goldUpdates, stats, history, challengeUpdates };
}

function createSocket(userId) {
    const listeners = new EventEmitter();
    const received = [];
    return {
        id: `socket-${userId}-${Math.random().toString(36).slice(2, 7)}`,
        userId,
        username: userId,
        join() {},
        on: (event, listener) => listeners.on(event, listener),
        emit: (event, data) => { received.push({ event, data }); },
        client: (event, data) => listeners.emit(event, data),
        of: event => received.filter(item => item.event === event).map(item => item.data),
        events: () => received.filter(item => item.event === 'gameState').flatMap(item => item.data.events)
    };
}

function createManager(t) {
    t.mock.method(console, 'log', () => {});
    const errors = t.mock.method(console, 'error', () => {});
    const manager = new GameManager({ emit() {}, sockets: { sockets: new Map() } });
    const database = createDatabase();
    manager.supabase = database.client;
    manager.aiPace = 0;
    return { manager, database, errors };
}

async function startAIGame(t, difficulty = 'easy') {
    const context = createManager(t);
    const socket = createSocket('human');
    const gameId = await context.manager.createAIGame(socket, difficulty);
    t.after(() => context.manager.removeGame(gameId));
    return { ...context, socket, gameId, game: () => context.manager.games.get(gameId) };
}

async function startPvPGame(t) {
    const context = createManager(t);
    const sockets = [createSocket('alice'), createSocket('bob')];
    const gameId = await context.manager.createGame(sockets[0], sockets[1]);
    t.after(() => context.manager.removeGame(gameId));
    return { ...context, sockets, gameId, game: () => context.manager.games.get(gameId) };
}

async function waitFor(condition, message, timeout = 5000) {
    const deadline = Date.now() + timeout;
    while (!condition()) {
        if (Date.now() > deadline) assert.fail(message);
        await sleep(2);
    }
}

// Všechny zprávy gameState jednoho hráče tvoří souvislou řadu událostí
function assertContinuous(socket) {
    let last = 0;
    for (const view of socket.of('gameState')) {
        for (const event of view.events) {
            assert.equal(event.seq, last + 1, `událost ${event.type} má seq ${event.seq}, čekal jsem ${last + 1}`);
            last = event.seq;
        }
        assert.equal(view.eventSeq, last, 'eventSeq je poslední doručená událost');
    }
    return last;
}

const finalView = socket => socket.of('gameState').at(-1);

test('První stav hry nese úvodní události a stará pole zůstávají', async t => {
    const { socket, game } = await startAIGame(t);
    const [first] = socket.of('gameState');
    assert.deepEqual(first.events.slice(0, 2).map(event => event.type), ['gameStarted', 'turnStarted']);
    assert.ok(['self', 'opponent'].includes(first.events[0].firstPlayer));
    assert.equal(first.events[0].firstPlayer, first.currentPlayer === HUMAN ? 'self' : 'opponent');
    assert.equal(first.events[1].turnNumber, 1);
    assert.equal(first.events[1].player, first.events[0].firstPlayer);
    for (const key of ['gameId', 'currentPlayer', 'turn', 'gameOver', 'winner', 'playerIndex', 'player', 'opponent', 'notification', 'combatLogMessages', 'animation']) {
        assert.ok(key in first, `chybí ${key}`);
    }
    assert.equal(first.turnNumber, 1);
    assert.equal(first.gameOverReason, null);
    assert.equal(first.surrenderedBy, null);
    // Soupeřova ruka: rub se stálým instanceId, starý tvar zůstává
    const opponentHand = game().players[AI].hand;
    assert.deepEqual(first.opponent.hand.map(item => item.instanceId), opponentHand.map(item => item.instanceId));
    assert.ok(first.opponent.hand.every(item => item.isHidden && item.name === 'Hidden Card' && item.type === 'unknown'));
    assert.ok(first.player.hand.every(item => typeof item.instanceId === 'string'));
});

test('Celá hra proti AI: události navazují a končí událostí gameOver', { timeout: 60000 }, async t => {
    const { socket, game } = await startAIGame(t, 'medium');
    const { planTurnSync } = require('../game/ai/planner');
    const { toMove } = require('../game/ai/simulator');
    for (let i = 0; i < 1500; i++) {
        await waitFor(() => !game() || game().gameOver || game().currentPlayer === HUMAN, 'AI neukončila tah', 20000);
        const state = game();
        if (!state || state.gameOver) break;
        const { plan } = planTurnSync(state, HUMAN, snapshotCatalog, DIFFICULTIES.medium.profile, i);
        const move = plan.length > 0 ? toMove(state, plan[0]) : null;
        if (!move) socket.client('endTurn');
        else if (move.type === 'heroAbility') socket.client('useHeroAbility');
        else socket.client(move.type, move);
    }
    await waitFor(() => finalView(socket)?.gameOver, 'chybí konečný stav');
    const last = assertContinuous(socket);
    const final = finalView(socket);
    const over = final.events.at(-1);
    assert.equal(over.type, 'gameOver');
    assert.equal(over.seq, last);
    assert.equal(over.reason, 'heroDefeated');
    assert.equal(over.winner, final.winner === HUMAN ? 'self' : 'opponent');
    assert.equal(final.gameOverReason, 'heroDefeated');
    // Konečný stav přijde jen jednou a odpovídá události smrtícího zásahu
    assert.equal(socket.of('gameState').filter(view => view.gameOver).length, 1);
    const loser = final.winner === HUMAN ? final.opponent : final.player;
    assert.ok(loser.hero.health <= 0);
    const lethal = socket.events().filter(event => event.type === 'damage' && event.target.kind === 'hero' && event.lethal);
    assert.ok(lethal.length > 0);
});

test('Vzdání proti AI: AI vyhraje, výsledek se zapíše jednou a další zprávy nic nezmění', async t => {
    const { socket, game, database, errors } = await startAIGame(t, 'hard');
    await waitFor(() => game().currentPlayer === HUMAN, 'AI neukončila tah');
    socket.client('surrender');
    socket.client('surrender');
    await waitFor(() => finalView(socket).gameOver, 'chybí konečný stav');
    await sleep(20);
    socket.client('surrender');
    socket.client('endTurn');
    socket.client('playCard', { cardIndex: 0 });
    await sleep(20);

    const final = finalView(socket);
    assert.equal(final.winner, AI);
    assert.equal(final.gameOverReason, 'surrender');
    assert.equal(final.surrenderedBy, 'self');
    const over = final.events.at(-1);
    assert.deepEqual({ type: over.type, winner: over.winner, reason: over.reason, surrenderedBy: over.surrenderedBy },
        { type: 'gameOver', winner: 'opponent', reason: 'surrender', surrenderedBy: 'self' });
    assert.equal(socket.of('gameState').filter(view => view.gameOver).length, 1);
    assert.equal(game().eventLog.entries.filter(event => event.type === 'gameOver').length, 1);
    assertContinuous(socket);
    // Prohra: žádné zlato, výzva "odehraj hru" se započítá jednou
    assert.equal(database.goldUpdates.length, 0);
    assert.equal(database.challengeUpdates.length, 1);
    assert.equal(socket.of('rewardEarned').length, 1);
    assert.equal(socket.of('rewardEarned')[0].gold, 0);
    assert.deepEqual(errors.mock.calls.map(call => String(call.arguments[0])), []);
});

test('Vzdání během tahu AI tah AI zastaví', async t => {
    const { manager, socket, game, gameId, errors } = await startAIGame(t, 'hard');
    await waitFor(() => game().currentPlayer === HUMAN, 'AI neukončila tah');
    const state = game();
    state.currentPlayer = AI;
    state.players[AI].mana = state.players[AI].maxMana = 10;
    state.players[AI].hand = cards(['Earth Golem', 'Stone Guardian', 'Fireball', 'Phoenix']);
    manager.aiPace = 0.02;
    const turn = manager.playAITurn(gameId);
    await sleep(5);
    socket.client('surrender');
    await turn;
    await waitFor(() => finalView(socket).gameOver, 'chybí konečný stav');
    await sleep(80);
    const entries = game().eventLog.entries;
    assert.equal(entries.at(-1).type, 'gameOver');
    assert.equal(game().currentPlayer, AI);
    assert.equal(finalView(socket).winner, AI);
    assert.deepEqual(errors.mock.calls.map(call => String(call.arguments[0])), []);
});

test('Vzdání mezi hráči: vítěz soupeř, statistiky a odměny jen jednou, oba vidí, kdo se vzdal', async t => {
    const { sockets: [alice, bob], game, database, errors } = await startPvPGame(t);
    // Vzdát se jde i mimo vlastní tah
    assert.equal(game().currentPlayer, 0);
    bob.client('surrender');
    alice.client('surrender');
    bob.client('surrender');
    await waitFor(() => finalView(alice).gameOver && finalView(bob).gameOver, 'chybí konečný stav');
    await sleep(20);
    bob.client('surrender');
    await sleep(20);

    const [aliceView, bobView] = [finalView(alice), finalView(bob)];
    assert.equal(aliceView.winner, 0);
    assert.equal(bobView.winner, 0);
    assert.deepEqual([aliceView.gameOverReason, aliceView.surrenderedBy], ['surrender', 'opponent']);
    assert.deepEqual([bobView.gameOverReason, bobView.surrenderedBy], ['surrender', 'self']);
    const [aliceOver, bobOver] = [aliceView.events.at(-1), bobView.events.at(-1)];
    assert.deepEqual([aliceOver.type, aliceOver.winner, aliceOver.surrenderedBy], ['gameOver', 'self', 'opponent']);
    assert.deepEqual([bobOver.type, bobOver.winner, bobOver.surrenderedBy], ['gameOver', 'opponent', 'self']);
    assert.equal(aliceOver.seq, bobOver.seq);
    assertContinuous(alice);
    assertContinuous(bob);

    assert.equal(database.history.length, 1);
    assert.equal(database.history[0].winner_id, 'alice');
    assert.deepEqual([database.stats.get('alice').wins, database.stats.get('alice').losses, database.stats.get('alice').total_games], [1, 0, 1]);
    assert.deepEqual([database.stats.get('bob').wins, database.stats.get('bob').losses, database.stats.get('bob').total_games], [0, 1, 1]);
    assert.deepEqual(database.goldUpdates, ['alice']);
    assert.equal(database.gold.get('alice'), 150);
    assert.equal(alice.of('rewardEarned').length, 1);
    assert.equal(alice.of('rewardEarned')[0].gold, 50);
    assert.equal(bob.of('rewardEarned').length, 1);
    assert.equal(bob.of('rewardEarned')[0].gold, 0);
    assert.deepEqual(errors.mock.calls.map(call => String(call.arguments[0])), []);
});

test('Soupeř nevidí karty z ruky, lízání ani tajné karty, ani v událostech', async t => {
    const { sockets: [alice, bob], game } = await startPvPGame(t);
    const state = game();
    const secret = cards(['Counterspell'])[0];
    state.players[0].hand.unshift(secret);
    state.players[0].mana = state.players[0].maxMana = 10;
    const handNames = state.players[0].hand.map(item => item.name);
    alice.client('playCard', { cardIndex: 0 });
    alice.client('endTurn');
    bob.client('endTurn');
    await sleep(10);
    // Bob má stejný balíček, proto jen události o Alici a její část stavu
    const aboutAlice = bob.events().filter(event => event.player === 'opponent');
    const seenByBob = JSON.stringify({ events: aboutAlice, opponent: bob.of('gameState').map(view => view.opponent) });
    for (const name of new Set([...handNames, ...game().players[0].hand.map(item => item.name)])) {
        if (name === 'Hand of Fate') continue;
        // Jméno se smí objevit jen u karet, které Alice vyložila na stůl
        if (game().players[0].field.some(unit => unit.name === name)) continue;
        assert.ok(!seenByBob.includes(`"${name}"`), `Bob vidí ${name}`);
    }
    assert.ok(!seenByBob.includes(secret.id), 'engine id tajné karty');
    const secretSet = bob.events().find(event => event.type === 'secretSet');
    assert.equal(secretSet.player, 'opponent');
    assert.deepEqual(secretSet.secret, { instanceId: secret.instanceId, hidden: true, type: 'secret' });
    // Alice svou kartu vidí
    assert.equal(alice.events().find(event => event.type === 'secretSet').secret.name, 'Counterspell');
});

test('resync pošle chybějící události; neplatné číslo jen celý stav', async t => {
    const { sockets: [alice], game } = await startPvPGame(t);
    alice.client('endTurn');
    await sleep(5);
    const head = game().eventLog.head;
    assert.ok(head > 3);

    alice.client('resync', { lastEventSeq: 1 });
    const resent = finalView(alice);
    assert.deepEqual(resent.events.map(event => event.seq), Array.from({ length: head - 1 }, (_, i) => i + 2));
    assert.equal(resent.eventSeq, head);

    for (const lastEventSeq of [head + 5, -1, 'x', 1.5, null]) {
        alice.client('resync', { lastEventSeq });
        assert.deepEqual(finalView(alice).events, []);
        assert.equal(finalView(alice).eventSeq, head);
    }
    alice.client('resync');
    assert.deepEqual(finalView(alice).events, []);

    // Po resync se už doručené události znovu neposílají
    game().currentPlayer = 0;
    alice.client('endTurn');
    await sleep(5);
    assert.equal(finalView(alice).events[0].seq, head + 1);
});

test('Po obnovení spojení dostane hráč události, které zmeškal', async t => {
    const { manager, sockets: [alice, bob], game, gameId } = await startPvPGame(t);
    manager.RECONNECT_TIMEOUT = 30;
    const seen = assertContinuous(bob);
    bob.client('disconnect');
    alice.client('endTurn');
    await sleep(5);
    assert.ok(game().eventLog.head > seen);

    const back = createSocket('bob');
    assert.equal(await manager.handleReconnect(back, 'bob', seen), true);
    const [{ gameId: reconnectedId, gameState }] = back.of('reconnectedToGame');
    assert.equal(reconnectedId, gameId);
    assert.equal(gameState.events[0].seq, seen + 1);
    assert.equal(gameState.events.at(-1).seq, gameState.eventSeq);
    assert.equal(gameState.eventSeq, game().eventLog.head);
    assert.deepEqual(gameState.events.map(event => event.type).slice(0, 2), ['turnEnded', 'turnStarted']);
    assert.equal(gameState.events[1].player, 'self');
    assert.equal(alice.of('opponentReconnected').length, 1);

    // Nový socket hraje dál a dostává navazující události
    back.client('endTurn');
    await sleep(5);
    assert.equal(back.of('gameState').at(-1).events[0].seq, gameState.eventSeq + 1);
    await sleep(40);
    assert.equal(game().gameOver, false, 'po návratu hra neskončí kvůli odpojení');
});

test('Odpojení bez návratu ukončí hru událostí s důvodem disconnect', async t => {
    const { manager, sockets: [alice, bob], game } = await startPvPGame(t);
    manager.RECONNECT_TIMEOUT = 10;
    bob.client('disconnect');
    await waitFor(() => finalView(alice).gameOver, 'hra neskončila');
    const final = finalView(alice);
    assert.equal(final.gameOverReason, 'disconnect');
    assert.deepEqual([final.events.at(-1).type, final.events.at(-1).winner, final.events.at(-1).reason], ['gameOver', 'self', 'disconnect']);
    // Stará zpráva pro dnešního klienta zůstává
    assert.deepEqual(alice.of('gameOver'), [{ winner: 0, reason: 'opponent_disconnected' }]);
    assert.equal(game().eventLog.entries.filter(event => event.type === 'gameOver').length, 1);
});

test('Nepovinný cíl v playCard a useHeroAbility server zatím přijme a ignoruje', async t => {
    const { sockets: [alice], game, errors } = await startPvPGame(t);
    const state = game();
    state.players[0].hand.unshift(...cards(['Fireball']));
    state.players[0].mana = state.players[0].maxMana = 10;
    const target = { kind: 'unit', owner: 'opponent', instanceId: 'neexistuje' };
    alice.client('playCard', { cardIndex: 0, target });
    alice.client('useHeroAbility', { target: { kind: 'hero', owner: 'opponent' } });
    await sleep(5);
    const types = alice.events().map(event => event.type);
    assert.ok(types.includes('spellCast'));
    assert.ok(types.includes('heroAbilityUsed'));
    const cast = alice.events().find(event => event.type === 'spellCast');
    assert.deepEqual(cast.targets, [{ kind: 'hero', owner: 'opponent' }]);
    assert.equal(errors.mock.callCount(), 0);
});

test('Vzdání během čekání na odpojeného soupeře: časovač už nic nepošle', async t => {
    const { manager, sockets: [alice, bob], game, database } = await startPvPGame(t);
    manager.RECONNECT_TIMEOUT = 20;
    bob.client('disconnect');
    alice.client('surrender');
    await waitFor(() => finalView(alice).gameOver, 'hra neskončila');
    await sleep(60);
    const final = finalView(alice);
    assert.deepEqual([final.winner, final.gameOverReason, final.surrenderedBy], [1, 'surrender', 'self']);
    assert.deepEqual(alice.of('gameOver'), []);
    assert.equal(alice.of('gameState').filter(view => view.gameOver).length, 1);
    assert.equal(game().eventLog.entries.filter(event => event.type === 'gameOver').length, 1);
    assert.equal(database.history.length, 1);
    assert.equal(database.history[0].winner_id, 'bob');
});
