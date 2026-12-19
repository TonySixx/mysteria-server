// Opravy herního enginu, které se týkají i her mezi hráči
const test = require('node:test');
const assert = require('node:assert/strict');
const { playCardCommon, startNextTurn } = require('../game/gameLogic');
const { attack } = require('../game/combatLogic');
const { UnitCard, SecretCard } = require('../game/CardClasses');
const { createHandOfFate } = require('../game/cardFactory');
const { shuffle, withRandom } = require('../game/engineUtils');
const { createState } = require('./helpers');

const names = list => list.map(item => item.name);
const createFateToken = () => Object.assign(createHandOfFate(), { name: 'Fate Token', manaCost: 99 });

test('Mind Copy zkopíruje tajnou kartu jako použitelnou tajnou kartu', () => {
    const state = playCardCommon(createState({ hand: ['Mind Copy'] }, { hand: ['Counterspell'] }), 0, 0);
    const [copy] = state.players[0].hand;
    assert.ok(copy instanceof SecretCard);
    assert.equal(copy.triggerType, 'spell_played');
    const played = playCardCommon(state, 0, 0);
    assert.deepEqual(names(played.players[0].secrets), ['Counterspell']);
});

test('Mind Copy nespadne, když není co kopírovat', () => {
    const state = createState({ hand: ['Mind Copy'] }, {});
    state.players[1].hand.push(createFateToken());
    const next = playCardCommon(state, 0, 0);
    assert.equal(next.players[0].hand.length, 0);
});

test('Mind Mimic zkopíruje tajnou kartu a nechá Fate Token být', () => {
    for (let i = 0; i < 10; i++) {
        const state = createState({ hand: ['Mind Mimic'] }, { hand: ['Ambush'] });
        state.players[1].hand.push(createFateToken(), createHandOfFate());
        const next = playCardCommon(state, 0, 0);
        assert.deepEqual(names(next.players[0].hand), ['Ambush']);
        assert.ok(next.players[0].hand[0] instanceof SecretCard);
    }
});

test('Echo Warrior zamíchá do balíčku kopii, kterou jde znovu zahrát', () => {
    const state = playCardCommon(createState({ hand: ['Echo Warrior'], deck: [] }, {}), 0, 0);
    const [copy] = state.players[0].deck;
    assert.ok(copy instanceof UnitCard);
    state.players[0].hand.push(state.players[0].deck.pop());
    state.players[0].mana = 10;
    assert.deepEqual(names(playCardCommon(state, 0, 0).players[0].field), ['Echo Warrior', 'Echo Warrior']);
});

test('Spell Breaker nesebere manu za kouzlo, na které hráč nemá', () => {
    const state = createState({ hand: ['Fireball'], mana: 4 }, { field: ['Spell Breaker'] });
    const next = playCardCommon(state, 0, 0);
    assert.equal(next.players[0].mana, 4);
    assert.deepEqual(names(next.players[0].hand), ['Fireball']);
    assert.match(next.notification.message, /Spell Breaker/);
    assert.equal(next.players[1].hero.health, 30);
});

test('Spell Breaker zdraží kouzlo o 1, když na něj mana je', () => {
    const next = playCardCommon(createState({ hand: ['Fireball'], mana: 5 }, { field: ['Spell Breaker'] }), 0, 0, { kind: 'hero', owner: 'opponent' });
    assert.equal(next.players[0].mana, 0);
    assert.equal(next.players[1].hero.health, 24);
});

test('Nesesílatelné kouzlo zdarma neposiluje jednotky ani nespotřebuje tajnou kartu', () => {
    const state = createState({ hand: ['Mind Control'], field: ['Mana Wyrm'] }, { secrets: ['Counterspell'] });
    const next = playCardCommon(state, 0, 0);
    assert.equal(next.players[0].field[0].attack, 2);
    assert.equal(next.players[0].mana, 10);
    assert.equal(next.players[1].secrets.length, 1);
    assert.match(next.notification.message, /No enemy minions/);
});

test('Hand of Fate nezmizí po pokusu o kartu, na kterou není mana', () => {
    const state = createState({ hand: ['Fireball'], mana: 1 }, {});
    state.players[0].hand.push(createHandOfFate());
    const next = playCardCommon(state, 0, 0);
    assert.deepEqual(names(next.players[0].hand), ['Fireball', 'Hand of Fate']);
});

test('Phantom Mirage převezme právě vyloženou jednotku, i když není poslední', () => {
    const state = createState(
        { hand: ['Earth Golem'], field: ['Shield Bearer', 'Stone Guardian'] },
        { secrets: ['Phantom Mirage'] }
    );
    const next = playCardCommon(state, 0, 0, null, 0);
    assert.deepEqual(names(next.players[1].field), ['Earth Golem']);
    assert.deepEqual(names(next.players[0].field), ['Shield Bearer', 'Stone Guardian']);
});

test('Explosive Trap nezamění útočníka, když zabije jednotku před ním', () => {
    const state = createState(
        { field: ['Death Prophet', 'Earth Golem', 'Balanced Warrior'] },
        { secrets: ['Explosive Trap'] }
    );
    const next = attack(1, 0, true)(state);
    assert.deepEqual(names(next.players[0].field), ['Earth Golem', 'Balanced Warrior']);
    const [golem, warrior] = next.players[0].field;
    assert.equal(golem.hasAttacked, true);
    assert.equal(Boolean(warrior.hasAttacked), false);
    assert.equal(next.players[1].hero.health, 30 - golem.attack);
});

test('Blind Assassin, který mine, Cursed Warriora nezraní', () => {
    const fight = roll => {
        // Vlastnosti obou jednotek nastavuje engine až při vyložení
        let state = createState({ hand: ['Blind Assassin'] }, { hand: ['Cursed Warrior'] });
        state = playCardCommon(playCardCommon(state, 0, 0), 1, 0);
        return withRandom(() => roll, () => attack(0, 0, false)(state));
    };
    const outcomes = [0, 0.99].map(roll => fight(roll).players[1].field[0]?.health ?? 'zabit');
    assert.deepEqual(outcomes.map(String).sort(), ['3', 'zabit']);
});

test('Dva Mana Collectory dají manu každý jednou', () => {
    const state = createState({}, { field: ['Mana Collector', 'Mana Collector'], mana: 2 });
    const next = startNextTurn(state, 1);
    assert.equal(next.players[1].maxMana, 3);
    assert.equal(next.players[1].mana, 3 + 3 + 3);
});

test('Únava z prázdného balíčku ukončí hru', () => {
    const next = startNextTurn(createState({}, { deck: [], health: 1 }), 1);
    assert.equal(next.gameOver, true);
    assert.equal(next.winner, 0);
});

test('Míchání je rovnoměrné a nic neztratí', () => {
    const counts = [0, 0, 0, 0];
    for (let i = 0; i < 20000; i++) counts[shuffle([0, 1, 2, 3]).indexOf(0)]++;
    for (const count of counts) assert.ok(Math.abs(count - 5000) < 400, `nerovnoměrné: ${counts}`);
    assert.deepEqual(shuffle([1, 2, 3]).sort(), [1, 2, 3]);
});
