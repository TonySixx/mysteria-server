// Celé hry proti AI přes GameManager, bez sítě a s databází v paměti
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
const { PERSONALITIES } = require('../game/ai/personalities');
const { planTurnSync } = require('../game/ai/planner');
const { toMove } = require('../game/ai/simulator');
const { HUMAN, AI } = require('../game/ai/seats');
const { cards } = require('./helpers');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function createDatabase() {
    const gold = { amount: 100, updates: 0 };
    const deckCards = Object.entries(TUNED_DECKS.warrior.cards)
        .map(([name, quantity]) => ({ quantity, cards: snapshotCatalog.byName.get(name) }));
    const rows = {
        cards: snapshot,
        decks: { id: 1, deck_cards: deckCards },
        profiles: { hero_id: 5, heroes: HEROES.warrior, username: 'Tester', rank: 0 },
        player_challenges: [],
        get player_currency() { return { gold_amount: gold.amount }; }
    };
    const from = table => {
        const query = {
            select: () => query,
            eq: () => query,
            single: () => query,
            update: values => {
                if (table === 'player_currency') {
                    gold.amount = values.gold_amount;
                    gold.updates++;
                }
                return query;
            },
            then: (resolve, reject) => Promise.resolve({ data: rows[table], error: null }).then(resolve, reject)
        };
        return query;
    };
    return { gold, client: { from } };
}

function createSocket() {
    const listeners = new EventEmitter();
    const received = [];
    return {
        id: 'human-socket',
        userId: 'user-1',
        username: 'Tester',
        join() {},
        on: (event, listener) => listeners.on(event, listener),
        emit: (event, data) => { received.push({ event, data }); },
        // Zpráva od klienta a zprávy, které klient dostal
        client: (event, data) => listeners.emit(event, data),
        of: event => received.filter(item => item.event === event).map(item => item.data)
    };
}

async function startGame(t, difficulty) {
    t.mock.method(console, 'log', () => {});
    const errors = t.mock.method(console, 'error', () => {});
    const manager = new GameManager({ emit() {}, sockets: { sockets: new Map() } });
    const database = createDatabase();
    manager.supabase = database.client;
    manager.aiPace = 0;
    const socket = createSocket();
    const gameId = await manager.createAIGame(socket, difficulty);
    t.after(() => manager.removeGame(gameId));
    return { manager, socket, gameId, gold: database.gold, errors, game: () => manager.games.get(gameId) };
}

async function waitFor(condition, message, timeout = 20000) {
    const deadline = Date.now() + timeout;
    while (!condition()) {
        if (Date.now() > deadline) assert.fail(message);
        await sleep(5);
    }
}

// Za člověka hraje střední AI přes stejné události, jaké posílá klient
async function playAsHuman({ socket, game }) {
    for (let i = 0; i < 1500; i++) {
        await waitFor(() => !game() || game().gameOver || game().currentPlayer === HUMAN, 'AI neukončila svůj tah');
        const state = game();
        if (!state || state.gameOver) return;
        const { plan } = planTurnSync(state, HUMAN, snapshotCatalog, DIFFICULTIES.medium.profile, i);
        const move = plan.length > 0 ? toMove(state, plan[0]) : null;
        if (!move) socket.client('endTurn');
        else if (move.type === 'heroAbility') socket.client('useHeroAbility');
        else socket.client(move.type, move);
    }
    assert.fail('hra neskončila');
}

for (const difficulty of ['easy', 'medium', 'hard']) {
    test(`Celá hra proti AI: ${difficulty}`, { timeout: 60000 }, async t => {
        const context = await startGame(t, difficulty);
        const { socket, gold, errors } = context;
        assert.equal(context.game().ai.difficulty, difficulty);

        await playAsHuman(context);
        await waitFor(() => socket.of('gameState').at(-1).gameOver, 'klient se nedozvěděl konec hry');
        // Výsledek se zapisuje až po odeslání konečného stavu
        await context.game().resultRecording;
        await waitFor(() => socket.of('chatMessage').length > 0, 'AI se po hře neozvala');

        const final = socket.of('gameState').at(-1);
        assert.match(final.opponent.username, /\(AI\)$/);
        const won = final.winner === HUMAN;
        assert.equal(gold.amount, 100 + (won ? DIFFICULTIES[difficulty].reward : 0));
        assert.equal(socket.of('rewardEarned').length, won ? 1 : 0);
        assert.deepEqual(errors.mock.calls.map(call => String(call.arguments[0])), []);
    });
}

for (const [difficulty, reward] of [['easy', 15], ['medium', 25], ['hard', 40], [undefined, 25]]) {
    test(`Odměna za výhru (${difficulty || 'bez obtížnosti'}) je ${reward} a nejde vybrat dvakrát`, async t => {
        const { socket, gold, game } = await startGame(t, difficulty);
        const state = game();
        state.currentPlayer = HUMAN;
        state.players[AI].hero.health = 1;
        state.players[HUMAN].field = cards(['Earth Golem', 'Balanced Warrior']);

        const hit = attackerIndex => socket.client('attack', { attackerIndex, targetIndex: 0, isHeroTarget: true });
        hit(0);
        hit(1);
        await waitFor(() => socket.of('rewardEarned').length > 0, 'chybí odměna');
        hit(1);
        socket.client('endTurn');
        await sleep(30);
        assert.deepEqual(socket.of('rewardEarned').map(({ gold: amount }) => amount), [reward]);
        assert.equal(gold.updates, 1);
        assert.equal(gold.amount, 100 + reward);
    });
}

test('Konec hry únavou se zapíše jako každý jiný', async t => {
    const { socket, gold, game } = await startGame(t, 'hard');
    const state = game();
    state.currentPlayer = HUMAN;
    state.players[AI].deck = [];
    state.players[AI].hero.health = 1;
    socket.client('endTurn');
    await waitFor(() => socket.of('rewardEarned').length === 1, 'výsledek se nezapsal');
    assert.equal(gold.amount, 140);
    assert.equal(socket.of('gameState').at(-1).winner, HUMAN);
});

test('Začíná střídavě člověk i AI a druhý dostane minci', async t => {
    const starts = [0, 0];
    for (let i = 0; i < 40; i++) {
        const { game } = await startGame(t, 'easy');
        const { players, currentPlayer } = game();
        starts[currentPlayer]++;
        const [first, second] = [players[currentPlayer], players[1 - currentPlayer]];
        assert.deepEqual([first.maxMana, second.maxMana], [1, 0]);
        assert.ok(!first.hand.some(card => card.name === 'The Coin'));
        assert.ok(second.hand.some(card => card.name === 'The Coin'));
        for (const player of players) {
            assert.equal(player.hand.at(-1).name, 'Hand of Fate');
            assert.equal(player.deck.length, 27);
        }
    }
    assert.ok(starts[0] > 5 && starts[1] > 5, `začínal pořád stejný hráč: ${starts}`);
});

test('Nesmyslné zprávy od klienta server neshodí', async t => {
    const { socket, game, errors } = await startGame(t, 'easy');
    game().currentPlayer = HUMAN;
    for (const data of [{ cardIndex: 99 }, { cardIndex: -1 }, {}, undefined, null]) socket.client('playCard', data);
    for (const data of [{ attackerIndex: 5, targetIndex: 0 }, { attackerIndex: 0, isHeroTarget: true }, {}, undefined]) socket.client('attack', data);
    for (const data of [undefined, {}, { message: 5 }, { message: '   ' }]) socket.client('chatMessage', data);
    await sleep(20);
    assert.equal(socket.of('chatMessage').length, 0);
    assert.equal(game().gameOver, false);
    assert.equal(errors.mock.callCount(), 0);
});

test('V chatu odpovídá postava AI a odesílatele nejde podvrhnout', { timeout: 20000 }, async t => {
    const { socket, game } = await startGame(t, 'easy');
    socket.client('chatMessage', { sender: 'Admin', message: 'ahoj' });
    const [own] = socket.of('chatMessage');
    assert.deepEqual([own.sender, own.message], ['Tester', 'ahoj']);

    const { lines, name } = PERSONALITIES[game().ai.heroKey];
    const replies = () => socket.of('chatMessage').filter(({ sender }) => sender === name).map(({ message }) => message);
    await waitFor(() => replies().some(message => lines.hello.includes(message)), 'AI neodpověděla na pozdrav');
    await waitFor(() => replies().some(message => lines.greeting.includes(message)), 'AI nepozdravila');
});

test('Klient nedostane nic z vnitřností AI ani její karty', async t => {
    const { socket } = await startGame(t, 'hard');
    const [view] = socket.of('gameState');
    const text = JSON.stringify(view);
    for (const secret of ['"ai"', 'profile', 'beamWidth', 'chattiness']) assert.ok(!text.includes(secret), secret);
    assert.ok(view.opponent.hand.every(card => card.name === 'Hidden Card'));
});

test('Když hra během tahu AI zmizí, tah se v klidu ukončí', async t => {
    const { manager, gameId, errors } = await startGame(t, 'hard');
    manager.games.get(gameId).currentPlayer = AI;
    const turn = manager.playAITurn(gameId);
    manager.removeGame(gameId);
    await turn;
    assert.equal(manager.games.size, 0);
    assert.equal(manager.playerGameMap.size, 0);
    assert.equal(errors.mock.callCount(), 0);
});
