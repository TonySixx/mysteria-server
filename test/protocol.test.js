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
const { cards, createKnowledge, assertHiddenCardsBare } = require('./helpers');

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
        off: (event, listener) => listeners.off(event, listener),
        listenerCount: event => listeners.listenerCount(event),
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
    const { manager, sockets: [alice, bob], game } = await startPvPGame(t);
    manager.replyInterval = 0;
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
    const { manager, sockets: [alice], game } = await startPvPGame(t);
    manager.replyInterval = 0;
    alice.client('endTurn');
    await sleep(5);
    const head = game().eventLog.head;
    assert.ok(head > 3);

    alice.client('resync', { lastEventSeq: 1 });
    const resent = finalView(alice);
    assert.deepEqual(resent.events.map(event => event.seq), Array.from({ length: head - 1 }, (_, i) => i + 2));
    assert.equal(resent.eventSeq, head);

    for (const lastEventSeq of [head + 5, -1, 'x', 1.5, null, { valueOf: () => 2 }, [2], '2']) {
        alice.client('resync', { lastEventSeq });
        assert.deepEqual(finalView(alice).events, []);
        assert.equal(finalView(alice).eventSeq, head);
    }
    for (const data of [undefined, null, 'x', 5, [1]]) {
        alice.client('resync', data);
        assert.deepEqual(finalView(alice).events, []);
    }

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

test('Klient 1.x cíl neposílá: server vybere cíl za něj, poslaný cíl ověří', async t => {
    const { sockets: [alice], game, errors } = await startPvPGame(t);
    const state = game();
    state.players[0].hand.unshift(...cards(['Fireball', 'Fireball']));
    state.players[0].field = cards(['Stone Guardian']);
    state.players[1].field = cards(['Earth Golem']);
    state.players[0].mana = state.players[0].maxMana = 10;
    const ownUnit = state.players[0].field[0].instanceId;
    const attackBefore = state.players[0].field[0].attack;

    // Neplatný cíl se odmítne a nic se nestane
    alice.client('playCard', { cardIndex: 0, target: { kind: 'unit', owner: 'opponent', instanceId: 'neexistuje' } });
    await sleep(5);
    assert.ok(!alice.events().some(event => event.type === 'spellCast'));
    assert.equal(game().players[0].hand.length, state.players[0].hand.length);

    // Bez cíle: Fireball míří na hrdinu jako v 1.x
    alice.client('playCard', { cardIndex: 0 });
    await sleep(5);
    const played = alice.events().find(event => event.type === 'cardPlayed');
    assert.deepEqual([played.target, played.targetMode], [{ kind: 'hero', owner: 'opponent' }, 'chosen']);
    const cast = alice.events().find(event => event.type === 'spellCast');
    assert.deepEqual(cast.targets, [{ kind: 'hero', owner: 'opponent' }]);
    assert.equal(game().players[1].hero.health, 24);

    // Schopnost Warriora bez cíle: jediná vlastní jednotka
    alice.client('useHeroAbility');
    await sleep(5);
    const ability = alice.events().find(event => event.type === 'heroAbilityUsed');
    assert.deepEqual([ability.target, ability.targetMode], [{ kind: 'unit', instanceId: ownUnit, owner: 'self' }, 'chosen']);
    assert.equal(game().players[0].field[0].attack, attackBefore + 1);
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

// ---------------------------------------------------------------------------
// Neplatné a odmítnuté žádosti

// Stav hry, který žádná odmítnutá žádost nesmí změnit
function fingerprint(game) {
    return JSON.stringify({
        head: game.eventLog.head,
        currentPlayer: game.currentPlayer,
        players: game.players.map(player => ({
            hero: player.hero.health,
            used: Boolean(player.hero.hasUsedAbility),
            mana: player.mana,
            hand: player.hand.map(item => [item.instanceId, item.manaCost]),
            deck: player.deck.length,
            field: player.field.map(unit => [unit.instanceId, unit.attack, unit.health, unit.hasAttacked, unit.frozen]),
            secrets: player.secrets.map(item => item.instanceId)
        }))
    });
}

// Nesmyslné indexy včetně klíčů, které by v enginu sáhly na Array.prototype
const BAD_INDEXES = ['__proto__', 'length', 'constructor', 'toString', 'hasOwnProperty', '0', '', 1.5, -1, -0.5, 1e300, 2 ** 53,
    Infinity, NaN, true, false, {}, [], [0], { valueOf: () => 0 }, JSON.parse('{"__proto__": {"health": 1}}')];

function assertPrototypeClean() {
    assert.deepEqual(Object.keys(Array.prototype), []);
    assert.deepEqual(Object.keys(Object.prototype), []);
    assert.equal([].health, undefined);
    assert.equal([].hasAttacked, undefined);
}

async function startValidationGame(t) {
    const context = await startPvPGame(t);
    const { manager, sockets: [alice, bob], game } = context;
    manager.replyInterval = 0;
    const state = game();
    state.players[0].mana = state.players[0].maxMana = 10;
    state.players[0].hand.unshift(...cards(['Earth Golem', 'Fireball']));
    state.players[0].field = cards(['Stone Guardian', 'Shield Bearer']);
    state.players[0].field.forEach(unit => { unit.canAttack = true; });
    state.players[1].field = cards(['Earth Golem']);
    state.players[1].secrets = cards(['Explosive Trap']);
    return { ...context, alice, bob };
}

test('Neplatné indexy a tvary žádostí server odmítne dřív, než cokoli změní, a odpoví jen odesílateli', async t => {
    const { manager, alice, bob, game, errors } = await startValidationGame(t);
    const before = fingerprint(game());
    const bobBefore = bob.of('gameState').length;
    const repliesBefore = alice.of('gameState').length;
    const hand = game().players[0].hand.length;
    const field = game().players[0].field.length;
    const enemyField = game().players[1].field.length;

    const requests = [];
    for (const data of [undefined, null, 'playCard', 42, [], [0]]) {
        requests.push(['playCard', data], ['attack', data]);
    }
    for (const index of [...BAD_INDEXES, null, hand]) requests.push(['playCard', { cardIndex: index }]);
    // Pozice jednotky je 0..7; za koncem stolu (race s klientem) znamená konec, víc je nesmysl
    void field;
    for (const index of [...BAD_INDEXES, 8]) requests.push(['playCard', { cardIndex: 0, destinationIndex: index }]);
    for (const index of [...BAD_INDEXES, null, field]) requests.push(['attack', { attackerIndex: index, targetIndex: 0, isHeroTarget: false }]);
    for (const index of [...BAD_INDEXES, null, enemyField]) requests.push(['attack', { attackerIndex: 0, targetIndex: index, isHeroTarget: false }]);
    for (const index of [...BAD_INDEXES, 7]) requests.push(['attack', { attackerIndex: 0, targetIndex: index, isHeroTarget: true }]);
    for (const flag of ['yes', 1, 0, {}, [], 'true']) requests.push(['attack', { attackerIndex: 0, targetIndex: 0, isHeroTarget: flag }]);
    const badTargets = ['hero', 5, [], {}, { kind: 'hero' }, { kind: 'hero', owner: 'them' }, { kind: 'hero', owner: 'self', extra: 1 },
        { kind: 'unit', owner: 'opponent' }, { kind: 'unit', owner: 'opponent', instanceId: 5 }, { kind: 'unit', owner: 'opponent', instanceId: '' },
        { kind: 'unit', owner: 'opponent', instanceId: 'x'.repeat(65) }, { kind: 'spell', owner: 'self' },
        JSON.parse('{"kind": "hero", "owner": "self", "__proto__": {"health": 1}}')];
    for (const target of badTargets) {
        requests.push(['playCard', { cardIndex: 1, target }]);
        requests.push(['useHeroAbility', { target }]);
    }
    for (const data of ['x', 5, [], [{ kind: 'hero', owner: 'opponent' }]]) requests.push(['useHeroAbility', data]);

    for (const [event, data] of requests) {
        alice.client(event, data);
        assertPrototypeClean();
    }
    await sleep(5);

    assert.equal(fingerprint(game()), before, 'stav se nezměnil');
    assert.equal(game().players[1].secrets.length, 1, 'Explosive Trap se nespustil');
    assert.equal(bob.of('gameState').length, bobBefore, 'soupeř nedostal nic');
    // Každá odmítnutá žádost dostala odpověď jen pro odesílatele, bez událostí
    const replies = alice.of('gameState').slice(repliesBefore);
    assert.equal(replies.length, requests.length);
    assert.ok(replies.every(view => view.events.length === 0 && view.animation === null));
    assertPrototypeClean();
    assert.equal(errors.mock.callCount(), 0);

    // Hra jde dál normálně
    alice.client('attack', { attackerIndex: 0, targetIndex: 0, isHeroTarget: false });
    assert.ok(game().eventLog.head > JSON.parse(before).head);
    assert.equal(bob.of('gameState').length, bobBefore + 1);
    assertPrototypeClean();
    void manager;
});

test('Útok s indexem __proto__ už nezmění Array.prototype ani nespustí soupeřovu past', async t => {
    const { alice, bob, game } = await startValidationGame(t);
    const head = game().eventLog.head;
    alice.client('attack', { attackerIndex: 0, targetIndex: '__proto__', isHeroTarget: false });
    alice.client('attack', { attackerIndex: '__proto__', targetIndex: 0, isHeroTarget: true });
    alice.client('attack', { attackerIndex: 'length', targetIndex: 0, isHeroTarget: true });
    assertPrototypeClean();
    assert.equal(game().eventLog.head, head);
    assert.equal(game().players[1].secrets.length, 1);
    assert.deepEqual(game().players.map(player => player.hero.health), [30, 30]);
    assert.equal(bob.of('gameState').length, 1);
});

test('Záplava neplatných žádostí: log neroste, soupeř nedostane nic a odpovědí je nejvýš jedna za interval', async t => {
    const { manager, alice, bob, game } = await startValidationGame(t);
    manager.replyInterval = 60;
    const head = game().eventLog.head;
    const bobBefore = bob.of('gameState').length;
    const repliesBefore = alice.of('gameState').length;
    for (let i = 0; i < 10000; i++) alice.client('attack', { attackerIndex: '__proto__', targetIndex: 0, isHeroTarget: true });
    // Hned jedna odpověď, zbytek se sloučí do jedné na konci intervalu
    assert.equal(alice.of('gameState').length - repliesBefore, 1);
    await sleep(120);
    assert.equal(alice.of('gameState').length - repliesBefore, 2);
    assert.equal(game().eventLog.head, head);
    assert.equal(bob.of('gameState').length, bobBefore);
    assertPrototypeClean();
});

test('Tah odmítnutý pravidly: soupeř nedostane nic, ani animaci, ani kartu', async t => {
    const { manager, sockets: [alice, bob], game } = await startPvPGame(t);
    manager.replyInterval = 0;
    const state = game();
    state.players[0].field = cards(Array(7).fill('Stone Guardian'));
    const [phoenix] = cards(['Phoenix']);
    state.players[0].hand.unshift(phoenix);
    state.players[0].mana = state.players[0].maxMana = 10;
    state.players[1].field = cards(['Earth Golem']);
    const head = state.eventLog.head;
    const bobBefore = bob.of('gameState').length;

    // Plný stůl
    alice.client('playCard', { cardIndex: 0, destinationIndex: 0 });
    let reply = finalView(alice);
    assert.equal(reply.notification, 'No space on the field!');
    assert.equal(reply.animation, null);
    assert.deepEqual(reply.events, []);
    // Zmražená jednotka
    game().players[0].field[0].frozen = true;
    alice.client('attack', { attackerIndex: 0, targetIndex: 0, isHeroTarget: false });
    assert.equal(finalView(alice).notification, 'Frozen unit cannot attack!');
    // Jednotka, která už útočila
    game().players[0].field[1].hasAttacked = true;
    alice.client('attack', { attackerIndex: 1, targetIndex: 0, isHeroTarget: false });
    assert.equal(finalView(alice).notification, 'This unit has already attacked this turn!');
    // Cizí tah
    bob.client('playCard', { cardIndex: 0 });
    reply = finalView(bob);
    assert.equal(reply.notification, 'Not your turn!');

    assert.equal(game().eventLog.head, head);
    assert.equal(bob.of('gameState').length, bobBefore + 1, 'Bob dostal jen odpověď na svou žádost');
    assert.ok(!JSON.stringify(bob.of('gameState')).includes('Phoenix'));
    assert.ok(alice.of('gameState').every(view => !view.animation));
    assert.equal(game().animation, null);
    assert.ok(game().players[0].hand.includes(phoenix));
});

test('Animace zahrané karty jen po úspěšném zahrání; tajná karta bez jména a identity', async t => {
    const { manager, sockets: [alice, bob], game } = await startPvPGame(t);
    manager.replyInterval = 0;
    const state = game();
    const [golem, trap] = cards(['Earth Golem', 'Explosive Trap']);
    state.players[0].hand.unshift(golem, trap);
    state.players[0].mana = state.players[0].maxMana = 10;

    alice.client('playCard', { cardIndex: 0, destinationIndex: 0 });
    let animation = finalView(bob).animation;
    assert.deepEqual([animation.type, animation.card.name, animation.card.instanceId, animation.playerIndex], ['playCard', 'Earth Golem', golem.instanceId, 0]);

    alice.client('playCard', { cardIndex: 0 });
    animation = finalView(bob).animation;
    assert.deepEqual(Object.keys(animation.card).sort(), ['id', 'image', 'manaCost', 'name', 'type']);
    assert.deepEqual([animation.card.name, animation.card.type, animation.card.image], ['Secret', 'secret', 'secretCard']);
    assert.ok(!JSON.stringify(finalView(bob)).includes('Explosive Trap'));
    assert.ok(!JSON.stringify(finalView(bob)).includes(trap.id));

    // Další stav už animaci nenese
    alice.client('endTurn');
    assert.equal(finalView(bob).animation, null);
});

test('Ve zprávách soupeři není nic ze skrytých karet, v žádném poli', async t => {
    const { manager, sockets: [alice, bob], game, gameId } = await startPvPGame(t);
    manager.replyInterval = 0;
    const knowledge = createKnowledge(1);
    knowledge.learnFromState(game());
    // Každou zprávu pro Boba zkontrolujeme v okamžiku odeslání (stav se pak dál mění)
    const checked = [];
    const emit = bob.emit;
    bob.emit = (event, data) => {
        const payload = JSON.parse(JSON.stringify(data === undefined ? null : data));
        const current = manager.games.get(gameId);
        if (event === 'gameState') knowledge.learnFromEvents(payload.events);
        assertHiddenCardsBare(payload, knowledge.hiddenCards(current), `zpráva ${event} #${checked.length}`);
        knowledge.learnFromState(current);
        checked.push({ event, payload });
        emit(event, data);
    };

    const state = game();
    const marked = cards(['Phoenix', 'Counterspell', 'Mind Copy', 'Sacred Dragon']);
    const bobNames = new Set([...state.players[1].hand, ...state.players[1].deck].map(item => item.name));
    assert.ok(marked.every(item => !bobNames.has(item.name)), 'testovací karty Bob sám nemá');
    state.players[0].hand.unshift(...marked);
    state.players[0].deck.push(...cards(['Hellfire']));
    state.players[0].mana = state.players[0].maxMana = 10;
    state.players[0].field = cards(Array(7).fill('Stone Guardian'));

    alice.client('playCard', { cardIndex: 0 }); // Phoenix: plný stůl, odmítnuto
    alice.client('playCard', { cardIndex: 0, target: { kind: 'hero', owner: 'opponent' } }); // Phoenix znovu, s cílem
    alice.client('playCard', { cardIndex: 1 }); // Counterspell: tajná karta
    alice.client('chatMessage', { message: 'gl hf' });
    alice.client('endTurn');
    bob.client('endTurn');
    alice.client('endTurn');
    bob.client('resync', { lastEventSeq: 0 });
    await sleep(10);

    assert.ok(checked.length >= 5);
    // Jména Aliciných skrytých karet nejsou nikde, ani v combat logu a notifikacích
    const text = JSON.stringify(checked);
    for (const item of [...marked, ...game().players[0].deck]) {
        const visible = game().players.some(player => player.field.some(unit => unit.name === item.name));
        if (!visible && !bobNames.has(item.name)) assert.ok(!text.includes(`"${item.name}"`) && !text.includes(`>${item.name}<`), `Bob vidí ${item.name}`);
    }
});

// ---------------------------------------------------------------------------
// Omezení odpovědí a listenery socketu

test('resync je omezený: nejvýš jedna odpověď za interval, další žádosti se sloučí do jedné', async t => {
    const { manager, sockets: [alice], game } = await startPvPGame(t);
    manager.replyInterval = 50;
    alice.client('endTurn');
    const head = game().eventLog.head;
    const before = alice.of('gameState').length;
    for (let i = 0; i < 500; i++) alice.client('resync', { lastEventSeq: i % 3 });
    alice.client('resync', { lastEventSeq: 2 });
    assert.equal(alice.of('gameState').length - before, 1, 'hned jen jedna odpověď');
    await sleep(100);
    const replies = alice.of('gameState').slice(before);
    assert.equal(replies.length, 2, 'zbytek sloučený do jedné odpovědi');
    // Sloučená odpověď odpovídá poslední žádosti
    assert.deepEqual(replies[1].events.map(event => event.seq), Array.from({ length: head - 2 }, (_, i) => i + 3));
    // Po intervalu (od poslední odpovědi) se zase odpovídá hned
    await sleep(80);
    alice.client('resync', { lastEventSeq: head });
    assert.equal(alice.of('gameState').length - before, 3);
});

test('Socket poslouchá jen svou aktuální hru; po konci hry o listenery přijde', async t => {
    const { manager, database } = createManager(t);
    void database;
    const socket = createSocket('human');
    const GAME_EVENTS = ['playCard', 'attack', 'useHeroAbility', 'endTurn', 'surrender', 'emote', 'resync', 'disconnect', 'chatMessage'];
    const counts = () => GAME_EVENTS.map(event => socket.listenerCount(event));

    const first = await manager.createAIGame(socket, 'easy');
    t.after(() => manager.removeGame(first));
    assert.deepEqual(counts(), GAME_EVENTS.map(() => 1));
    socket.client('surrender');
    await waitFor(() => socket.of('gameState').at(-1).gameOver, 'hra neskončila');

    // Během pěti sekund po konci se socket naváže na novou hru (třeba po obnovení spojení)
    manager.playerGameMap.delete(socket.id);
    const second = await manager.createAIGame(socket, 'easy');
    t.after(() => manager.removeGame(second));
    assert.deepEqual(counts(), GAME_EVENTS.map(() => 1), 'staré listenery jsou pryč');
    const before = socket.of('gameState').length;
    socket.client('resync', { lastEventSeq: 0 });
    const replies = socket.of('gameState').slice(before);
    assert.deepEqual(replies.map(view => view.gameId), [second]);

    // Úklid staré hry novou hru nerozbije
    manager.removeGame(first);
    assert.deepEqual(counts(), GAME_EVENTS.map(() => 1));
    assert.equal(manager.playerGameMap.get(socket.id), second);

    // Po úklidu hry socket nic z ní neposlouchá
    manager.removeGame(second);
    assert.deepEqual(counts(), GAME_EVENTS.map(() => 0));
    assert.equal(manager.playerGameMap.has(socket.id), false);
});

test('Po obnovení spojení starý socket hru neovládá', async t => {
    const { manager, sockets: [alice, bob], game } = await startPvPGame(t);
    manager.replyInterval = 0;
    manager.RECONNECT_TIMEOUT = 30;
    bob.client('disconnect');
    const back = createSocket('bob');
    assert.equal(await manager.handleReconnect(back, 'bob', 0), true);
    assert.equal(bob.listenerCount('endTurn'), 0);
    assert.equal(back.listenerCount('endTurn'), 1);
    alice.client('endTurn');
    const head = game().eventLog.head;
    bob.client('endTurn');
    assert.equal(game().eventLog.head, head, 'starý socket tah neukončil');
    back.client('endTurn');
    assert.ok(game().eventLog.head > head);
});
