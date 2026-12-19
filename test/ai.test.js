const test = require('node:test');
const assert = require('node:assert/strict');
const { planTurnSync, planTurnAsync } = require('../game/ai/planner');
const { snapshotCatalog, loadCatalog } = require('../game/ai/catalog');
const { DIFFICULTIES, resolveDifficulty } = require('../game/ai/difficulties');
const { TUNED_DECKS, SIMPLE_DECKS } = require('../game/ai/decks');
const { HEROES } = require('../game/ai/heroes');
const { createWorld, createRandom, getActions, applyAction } = require('../game/ai/simulator');
const { playGame, createPlannerPlayer } = require('../scripts/arena-lib');
const { createState } = require('./helpers');

const { easy, medium, hard } = DIFFICULTIES;
const heroes = Object.keys(HEROES);
const plan = (state, profile = hard.profile, seed = 1) =>
    planTurnSync(state, state.currentPlayer, snapshotCatalog, profile, seed).plan;

for (const [label, decks] of [['doladěné', TUNED_DECKS], ['jednoduché', SIMPLE_DECKS]]) {
    test(`Balíčky (${label}) splňují pravidla pro hráče`, () => {
        assert.deepEqual(Object.keys(decks).sort(), [...heroes].sort());
        for (const deck of Object.values(decks)) {
            let size = 0;
            for (const [name, count] of Object.entries(deck.cards)) {
                const row = snapshotCatalog.byName.get(name);
                assert.ok(row, `neznámá karta ${name}`);
                assert.ok(count <= (row.rarity === 'legendary' ? 1 : 2), `${deck.hero}: příliš mnoho kopií ${name}`);
                size += count;
            }
            assert.equal(size, 30, deck.hero);
        }
    });
}

test('AI nevidí soupeřovu ruku, balíček ani tajné karty', () => {
    const build = (hand, deck, secrets) => createState(
        { hand: ['Fire Elemental', 'Shield Bearer', 'Charging Knight'], field: ['Frost Knight'], mana: 6 },
        { hand, deck, secrets, field: ['Earth Golem', 'Nimble Sprite'] }
    );
    const first = build(['Hellfire', 'Fireball'], ['Mountain Giant', 'Fireball'], ['Explosive Trap']);
    const second = build(['Arcane Wisp', 'Mass Dispel'], ['Nimble Sprite', 'Ambush'], ['Counterspell']);
    const describe = list => list.map(({ type, cardName, attackerName, targetName }) => [type, cardName, attackerName, targetName]);
    for (let seed = 1; seed <= 5; seed++) {
        assert.deepEqual(describe(plan(first, hard.profile, seed)), describe(plan(second, hard.profile, seed)));
    }
});

test('AI nezná pořadí vlastního balíčku', () => {
    const deck = ['Mountain Giant', 'Fireball', 'Nimble Sprite', 'Earth Golem', 'Shield Bearer', 'Phoenix'];
    const state = createState({ deck }, {});
    const tops = new Set();
    for (let seed = 1; seed <= 40; seed++) {
        const world = createWorld(state, 0, snapshotCatalog, createRandom(seed));
        assert.deepEqual(world.players[0].deck.map(card => card.name).sort(), [...deck].sort());
        tops.add(world.players[0].deck.at(-1).name);
    }
    assert.ok(tops.size >= 5, 'balíček se v odhadech nemíchá');
});

test('Přemýšlení nezmění skutečnou hru', () => {
    const state = createState(
        { hand: ['Fireball', 'Elven Commander', 'Phoenix', 'Mind Control'], field: ['Twin Blade', 'Death Prophet'], secrets: ['Ambush'] },
        { hand: ['Fireball'], field: ['Earth Golem', 'Arcane Wisp'] }
    );
    const before = JSON.stringify(state);
    for (const { profile } of Object.values(DIFFICULTIES)) plan(state, profile);
    assert.equal(JSON.stringify(state), before);
});

test('AI najde vítězný tah', () => {
    const builders = [
        // Přes Taunt: nejdřív ho zabít, pak dorazit hrdinu
        () => createState(
            { hand: ['Lightning Bolt'], field: ['Balanced Warrior', 'Aggressive Warrior'], mana: 2 },
            { health: 9, field: ['Stone Guardian'] }
        ),
        // Kombinace karty z ruky, schopnosti hrdiny a útoku
        () => createState(
            { hand: ['Shadow Assassin', 'Nimble Sprite'], field: ['Earth Golem'], mana: 5 },
            // Shadow Assassin (b30: 3/2): battlecry 2 + Fireblast 2 + útoky 4 + 3
            { health: 11, field: ['Arcane Wisp'] }
        )
    ];
    for (const build of builders) {
        for (const profile of [hard.profile, { ...medium.profile, noise: 0 }]) {
            let state = build();
            for (const action of plan(state, profile)) state = applyAction(state, action) || state;
            assert.equal(state.gameOver, true);
            assert.equal(state.winner, 0);
        }
    }
});

test('AI dotáhne vítězný tah, i když po každé akci plánuje znovu', () => {
    let state = createState({ hand: ['Fireball', 'Balanced Warrior'], field: ['Aggressive Warrior'], mana: 9 }, { health: 17 });
    for (let i = 0; i < 6 && !state.gameOver; i++) state = applyAction(state, plan(state, hard.profile, i + 1)[0]);
    assert.equal(state.winner, 0);
});

test('AI nikdy nenabídne akci, kterou engine odmítne', () => {
    const random = createRandom(42);
    const pool = [...snapshotCatalog.byName.keys()];
    const pick = count => Array.from({ length: count }, () => pool[Math.floor(random() * pool.length)]);
    const units = count => pick(60).filter(name => snapshotCatalog.byName.get(name).type === 'unit').slice(0, count);
    for (let i = 0; i < 150; i++) {
        const state = createState(
            { hand: pick(6), field: units(Math.floor(random() * 8)), mana: 1 + Math.floor(random() * 10) },
            { hand: pick(4), field: units(Math.floor(random() * 8)), secrets: ['Ambush'] }
        );
        for (const action of getActions(state)) {
            const next = applyAction(state, action);
            assert.ok(next, JSON.stringify(action));
            assert.doesNotMatch(next.notification?.message || '', /Not enough mana|full!|due to enemy Spell Breaker/, JSON.stringify(action));
        }
    }
});

test('Všechny obtížnosti odehrají celé hry bez chyby', () => {
    const levels = [easy, medium, hard];
    for (let i = 0; i < 12; i++) {
        const sides = [levels[i % 3], levels[(i + 1) % 3]].map((level, index) => ({
            deck: level.decks[heroes[(i + index * 2) % 6]],
            player: createPlannerPlayer(level.profile)
        }));
        const { game } = playGame(sides, i + 1);
        assert.equal(game.gameOver, true);
    }
});

test('Hry z náhodných karet engine ani AI neshodí', () => {
    const random = createRandom(7);
    const pool = [...snapshotCatalog.byName.keys()];
    const createDeck = hero => {
        const deck = {};
        while (Object.keys(deck).length < 30) deck[pool[Math.floor(random() * pool.length)]] = 1;
        return { hero, cards: deck };
    };
    for (let i = 0; i < 60; i++) {
        const sides = [0, 1].map(index => ({
            deck: createDeck(heroes[(i + index) % 6]),
            player: createPlannerPlayer(medium.profile)
        }));
        assert.equal(playGame(sides, i + 1).game.gameOver, true, 'hra se zasekla');
    }
});

test('Plánování nechá server obsluhovat ostatní a dodrží časový limit', async () => {
    const state = createState(
        {
            hand: ['Nimble Sprite', 'Shield Bearer', 'Frost Knight', 'Phoenix', 'Magic Arrows', 'Mana Wyrm', 'Battle Cry'],
            field: ['Twin Blade', 'Earth Golem', 'Death Prophet', 'Mana Wyrm']
        },
        { field: ['Earth Golem', 'Frost Knight', 'Phoenix', 'Mana Wyrm', 'Twin Blade'] }
    );
    let longestBlock = 0;
    let last = performance.now();
    let running = true;
    const tick = () => {
        longestBlock = Math.max(longestBlock, performance.now() - last);
        last = performance.now();
        if (running) setImmediate(tick);
    };
    const startedAt = performance.now();
    setImmediate(tick);
    const result = await planTurnAsync(state, 0, snapshotCatalog, { ...hard.profile, timeLimit: 300 }, 1);
    running = false;
    assert.ok(result.plan.length > 0);
    assert.ok(longestBlock < 150, `server stál ${longestBlock.toFixed(0)} ms`);
    assert.ok(performance.now() - startedAt < 1200);
});

test('Neznámá nebo chybějící obtížnost znamená střední', () => {
    for (const value of [undefined, null, 'extreme', 5, {}, 'toString', '__proto__']) {
        assert.equal(resolveDifficulty(value), 'medium');
    }
    assert.equal(resolveDifficulty('hard'), 'hard');
});

test('Když databáze neodpoví, AI použije uložené karty', async t => {
    t.mock.method(console, 'error', () => {});
    const broken = async () => { throw new Error('nedostupná'); };
    assert.equal(await loadCatalog(broken), snapshotCatalog);
    assert.equal(await loadCatalog(async () => null), snapshotCatalog);
});
