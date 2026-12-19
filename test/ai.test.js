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
const { AIScheduler } = require('../game/ai/scheduler');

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

// Rozehraný stav, ve kterém má těžká AI hodně možností
const busyState = () => createState(
    {
        hand: ['Nimble Sprite', 'Shield Bearer', 'Frost Knight', 'Phoenix', 'Magic Arrows', 'Mana Wyrm', 'Battle Cry'],
        field: ['Twin Blade', 'Earth Golem', 'Death Prophet', 'Mana Wyrm']
    },
    { field: ['Earth Golem', 'Frost Knight', 'Phoenix', 'Mana Wyrm', 'Twin Blade'] }
);

// Měří, co plánovač opravdu dělá: nejdelší úsek výpočtu bez přerušení (čas procesoru,
// viz scheduler.js), ne mezery ve smyčce událostí, které na vytíženém stroji vznikají
// i bez výpočtu. Časový limit hlídají hodiny, proto ho kontrolujeme s rezervou.
test('Plánování nechá server obsluhovat ostatní a dodrží časový limit', async () => {
    const scheduler = new AIScheduler();
    const timeLimit = 300;
    const startedAt = performance.now();
    const result = await planTurnAsync(busyState(), 0, snapshotCatalog, { ...hard.profile, timeLimit }, 1, scheduler);
    assert.ok(result.plan.length > 0);
    assert.ok(scheduler.stats.turns > 5, 'výpočet běžel po úsecích');
    assert.ok(scheduler.stats.longestSliceMs < 50, `úsek výpočtu trval ${scheduler.stats.longestSliceMs.toFixed(0)} ms`);
    assert.ok(performance.now() - startedAt < timeLimit + 900);
});

test('Dvacet souběžných těžkých AI: úseky zůstanou krátké a každé rozhodnutí přijde včas', async () => {
    const scheduler = new AIScheduler();
    const timeLimit = 400;
    const durations = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
        const startedAt = performance.now();
        const result = await planTurnAsync(busyState(), 0, snapshotCatalog, { ...hard.profile, timeLimit }, i + 1, scheduler);
        assert.ok(result.plan.length > 0, 'i se zkráceným hledáním AI něco zahraje');
        return performance.now() - startedAt;
    }));
    assert.ok(scheduler.stats.longestSliceMs < 50, `úsek výpočtu trval ${scheduler.stats.longestSliceMs.toFixed(0)} ms`);
    // Bez zátěže stroje skončí všechna do limitu; rezerva je jen pro vytížený stroj
    assert.ok(Math.max(...durations) < timeLimit * 2, `nejdelší rozhodnutí ${Math.max(...durations).toFixed(0)} ms`);
});

test('Plánovač: nejvýš rozpočet práce za úsek, hry se střídají, hry po termínu mají přednost', async () => {
    let clock = 0;
    const order = [];
    const ticks = [];
    const scheduler = new AIScheduler({ budgetMs: 10, quantumMs: 2, now: () => clock, defer: fn => ticks.push(fn) });
    function* job(name, steps) {
        for (let i = 0; i < steps; i++) {
            order.push(name);
            clock += 1;
            yield;
        }
        return name;
    }
    const a = scheduler.run(job('a', 30), 100);
    const b = scheduler.run(job('b', 30), 100);
    const late = scheduler.run(job('late', 3), -1);
    // Úseky: každý nejvýš 10 kroků po 1 ms
    let turns = 0;
    while (ticks.length > 0) {
        const before = order.length;
        ticks.shift()();
        turns++;
        assert.ok(order.length - before <= 10, `úsek ${turns} udělal ${order.length - before} kroků`);
    }
    assert.deepEqual(await Promise.all([a, b, late]), ['a', 'b', 'late']);
    // Hra po termínu doběhne první, pak se a a b střídají po dvou krocích
    assert.deepEqual(order.slice(0, 9), ['late', 'late', 'late', 'a', 'a', 'b', 'b', 'a', 'a']);
    assert.equal(scheduler.pending, 0);
});

test('Plánovač: chyba výpočtu odmítne jen jeho rozhodnutí', async () => {
    const scheduler = new AIScheduler();
    function* broken() { yield; throw new Error('chyba'); }
    function* fine() { yield; return 'ok'; }
    const results = await Promise.allSettled([scheduler.run(broken()), scheduler.run(fine())]);
    assert.equal(results[0].status, 'rejected');
    assert.equal(results[1].value, 'ok');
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
