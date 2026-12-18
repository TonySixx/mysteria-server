// Události pro klienta 2.0: pořadí, výsledné hodnoty, skryté informace a identita karet
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventLog } = require('../game/events');
const { createPlayerView } = require('../game/playerView');
const { playCardCommon, startNextTurn, useHeroAbility } = require('../game/gameLogic');
const { attack } = require('../game/combatLogic');
const { withRandom } = require('../game/engineUtils');
const { snapshotCatalog } = require('../game/ai/catalog');
const { createRandom, getActions, toMove, cloneState, applyAction } = require('../game/ai/simulator');
const { createGame, createPlannerPlayer } = require('../scripts/arena-lib');
const { DIFFICULTIES } = require('../game/ai/difficulties');
const { HEROES } = require('../game/ai/heroes');
const { createCoin, createHandOfFate } = require('../game/cardFactory');
const { card, cards, createState } = require('./helpers');

const heroKeys = Object.keys(HEROES);

// ---------------------------------------------------------------------------
// Klient, který zná jen události: z předchozího stavu a událostí musí dojít
// přesně ke stavu, který mu server pošle.

const unitOf = data => ({
    instanceId: data.instanceId,
    name: data.name,
    attack: data.attack,
    health: data.health,
    maxHealth: data.maxHealth,
    hasTaunt: Boolean(data.hasTaunt),
    hasDivineShield: Boolean(data.hasDivineShield),
    frozen: Boolean(data.frozen)
});

function sideFromView(side, deck) {
    return {
        health: side.hero.health,
        mana: side.mana,
        maxMana: side.maxMana,
        hand: side.hand.map(item => item.instanceId),
        deck,
        field: side.field.map(unitOf),
        secrets: side.secrets.map(item => item.instanceId)
    };
}

const modelFromView = view => ({
    self: sideFromView(view.player, view.player.deck),
    opponent: sideFromView(view.opponent, view.opponent.deckSize),
    gameOver: view.gameOver
});

const KEYWORDS = { taunt: 'hasTaunt', divineShield: 'hasDivineShield', frozen: 'frozen' };

function applyEvent(model, event) {
    const where = `#${event.seq} ${event.type}`;
    const findUnit = ref => {
        const unit = model[ref.owner].field.find(item => item.instanceId === ref.instanceId);
        assert.ok(unit, `${where}: jednotka ${ref.instanceId} není na straně ${ref.owner}`);
        return unit;
    };
    const removeUnit = ref => {
        const field = model[ref.owner].field;
        const index = field.findIndex(item => item.instanceId === ref.instanceId);
        assert.notEqual(index, -1, `${where}: jednotka ${ref.instanceId} není na straně ${ref.owner}`);
        return field.splice(index, 1)[0];
    };
    const removeFromHand = (side, instanceId, handIndex) => {
        const hand = model[side].hand;
        const index = hand.indexOf(instanceId);
        assert.notEqual(index, -1, `${where}: karta ${instanceId} není v ruce ${side}`);
        if (handIndex !== undefined && handIndex !== null) assert.equal(index, handIndex, `${where}: handIndex`);
        hand.splice(index, 1);
    };
    const insertIntoHand = (side, instanceId, handIndex) => {
        assert.ok(handIndex >= 0 && handIndex <= model[side].hand.length, `${where}: handIndex ${handIndex}`);
        model[side].hand.splice(handIndex, 0, instanceId);
    };
    const setHealth = (ref, health) => {
        if (ref.kind === 'hero') model[ref.owner].health = health;
        else findUnit(ref).health = health;
    };

    switch (event.type) {
        case 'manaChanged':
            model[event.player].mana = event.mana;
            model[event.player].maxMana = event.maxMana;
            break;
        case 'cardDrawn':
            insertIntoHand(event.player, event.card.instanceId, event.handIndex);
            model[event.player].deck = event.deckSize;
            break;
        case 'cardBurned':
        case 'cardsShuffledIntoDeck':
            model[event.player].deck = event.deckSize;
            break;
        case 'cardPlayed':
            removeFromHand(event.player, event.card.instanceId, event.handIndex);
            break;
        case 'unitSummoned':
            assert.ok(event.position >= 0 && event.position <= model[event.player].field.length, `${where}: position`);
            model[event.player].field.splice(event.position, 0, unitOf(event.unit));
            break;
        case 'secretSet':
            model[event.player].secrets.push(event.secret.instanceId);
            break;
        case 'secretTriggered': {
            const secrets = model[event.player].secrets;
            const index = secrets.indexOf(event.secret.instanceId);
            assert.notEqual(index, -1, `${where}: tajná karta`);
            secrets.splice(index, 1);
            break;
        }
        case 'damage':
        case 'heal':
            setHealth(event.target, event.health);
            break;
        case 'statsChanged': {
            const unit = findUnit(event.unit);
            Object.assign(unit, { attack: event.attack, health: event.health, maxHealth: event.maxHealth });
            break;
        }
        case 'keywordGained':
        case 'keywordLost':
            findUnit(event.unit)[KEYWORDS[event.keyword]] = event.type === 'keywordGained';
            break;
        case 'divineShieldBroken':
            findUnit(event.unit).hasDivineShield = false;
            break;
        case 'unitDied':
        case 'unitRemoved':
            removeUnit(event.unit);
            break;
        case 'controlChanged': {
            const unit = removeUnit({ ...event.unit, owner: event.from });
            assert.equal(event.unit.owner, event.to);
            model[event.to].field.splice(event.position, 0, unit);
            break;
        }
        case 'unitTransformed': {
            const field = model[event.unit.owner].field;
            const index = field.findIndex(item => item.instanceId === event.unit.instanceId);
            assert.equal(index, event.position, `${where}: position`);
            field[index] = unitOf(event.into);
            break;
        }
        case 'unitReturnedToHand':
            removeUnit(event.unit);
            insertIntoHand(event.player, event.card.instanceId, event.handIndex);
            break;
        case 'cardAddedToHand':
            insertIntoHand(event.player, event.card.instanceId, event.handIndex);
            break;
        case 'cardDiscarded':
        case 'cardRemovedFromHand':
            removeFromHand(event.player, event.card.instanceId);
            break;
        case 'cardTransformed': {
            const hand = model[event.player].hand;
            const index = hand.indexOf(event.from.instanceId);
            assert.equal(index, event.handIndex, `${where}: handIndex`);
            hand[index] = event.to.instanceId;
            break;
        }
        case 'cardStolen':
            removeFromHand(event.from, event.card.instanceId);
            if (!event.burned) insertIntoHand(event.to, event.card.instanceId, event.handIndex);
            break;
        case 'handRedrawn':
            for (const returned of event.returned) removeFromHand(event.player, returned.instanceId);
            assert.deepEqual(model[event.player].hand, event.kept, `${where}: kept`);
            model[event.player].hand.push(...event.drawn.map(item => item.instanceId));
            model[event.player].deck = event.deckSize;
            break;
        case 'heroHealthSwapped':
            for (const item of event.heroes) model[item.hero.owner].health = item.health;
            break;
        case 'gameOver':
            model.gameOver = true;
            break;
        case 'gameStarted': case 'turnStarted': case 'turnEnded': case 'fatigue':
        case 'overloadScheduled': case 'bonusManaScheduled': case 'attackDeclared': case 'attackCancelled':
        case 'attackMissed': case 'triggered': case 'spellCast': case 'spellCountered': case 'heroAbilityUsed':
            break;
        default:
            assert.fail(`${where}: neznámý typ události`);
    }
}

function assertModelMatches(model, view, context) {
    const expected = modelFromView(view);
    for (const side of ['self', 'opponent']) {
        for (const key of ['health', 'mana', 'maxMana', 'deck', 'hand', 'field', 'secrets']) {
            assert.deepEqual(model[side][key], expected[side][key], `${context}: ${side}.${key}`);
        }
    }
}

// Rub karty nesmí nést nic kromě instanceId a typu
function assertHiddenCardsAreBare(value, context) {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) return value.forEach(item => assertHiddenCardsAreBare(item, context));
    if (value.hidden === true) {
        for (const key of Object.keys(value)) assert.ok(['instanceId', 'hidden', 'type'].includes(key), `${context}: rub karty nese ${key}`);
        return;
    }
    Object.values(value).forEach(item => assertHiddenCardsAreBare(item, context));
}

// Každé instanceId ve hře patří právě jedné kartě
function assertUniqueIds(game, context) {
    const seen = new Map();
    for (const [index, player] of game.players.entries()) {
        for (const zone of ['hand', 'deck', 'field', 'secrets']) {
            for (const item of player[zone]) {
                assert.ok(typeof item.instanceId === 'string' && item.instanceId.length > 0, `${context}: karta bez instanceId`);
                const where = `${index}.${zone}`;
                assert.ok(!seen.has(item.instanceId), `${context}: instanceId ${item.instanceId} je v ${seen.get(item.instanceId)} i v ${where}`);
                seen.set(item.instanceId, where);
            }
        }
    }
}

// Server po každé akci: oba hráči dostanou nové události a stav
function deliver(game, clients, context) {
    for (const viewer of [0, 1]) {
        const client = clients[viewer];
        const events = game.eventLog.take(viewer);
        const view = createPlayerView(game, viewer);
        for (const event of events) {
            assert.equal(event.seq, client.lastSeq + 1, `${context}: seq navazuje`);
            client.lastSeq = event.seq;
            assertHiddenCardsAreBare(event, `${context} #${event.seq} ${event.type}`);
            client.onEvent?.(event, viewer);
            applyEvent(client.model, event);
        }
        assert.equal(view.eventSeq, client.lastSeq, `${context}: eventSeq`);
        assertModelMatches(client.model, view, `${context} (hráč ${viewer})`);
    }
}

function startRecordedGame(sides) {
    const game = createGame(sides);
    game.turnNumber = 1;
    game.eventLog = new EventLog();
    game.eventLog.push('gameStarted', {});
    const clients = [0, 1].map(viewer => {
        const view = createPlayerView(game, viewer);
        game.eventLog.take(viewer);
        return { model: modelFromView(view), lastSeq: view.eventSeq };
    });
    return { game, clients };
}

function randomDeck(random, hero) {
    const pool = [...snapshotCatalog.byName.keys()];
    const deck = {};
    while (Object.keys(deck).length < 30) deck[pool[Math.floor(random() * pool.length)]] = 1;
    return { hero, cards: deck };
}

// Občas i nesmyslný tah, jaký může poslat klient (engine ho má odmítnout beze stop v událostech)
function randomMove(game, random) {
    const player = game.players[game.currentPlayer];
    const opponent = game.players[1 - game.currentPlayer];
    if (random() < 0.15) {
        const roll = random();
        if (roll < 0.4 && player.hand.length > 0) {
            return { type: 'playCard', cardIndex: Math.floor(random() * player.hand.length), destinationIndex: Math.floor(random() * (player.field.length + 1)) };
        }
        if (roll < 0.8 && player.field.length > 0) {
            const isHeroTarget = opponent.field.length === 0 || random() < 0.5;
            return {
                type: 'attack',
                attackerIndex: Math.floor(random() * player.field.length),
                targetIndex: isHeroTarget ? 0 : Math.floor(random() * opponent.field.length),
                isHeroTarget
            };
        }
        return { type: 'heroAbility' };
    }
    const actions = getActions(game);
    if (actions.length === 0 || random() < 0.08) return null;
    return toMove(game, actions[Math.floor(random() * actions.length)]);
}

function applyMove(game, move) {
    const index = game.currentPlayer;
    if (move.type === 'playCard') return playCardCommon(game, index, move.cardIndex, null, move.destinationIndex);
    if (move.type === 'attack') return attack(move.attackerIndex, move.targetIndex, move.isHeroTarget)(game);
    return useHeroAbility(game, index);
}

function playRecordedGame(sides, seed, chooseMove, onEvent) {
    const random = createRandom(seed);
    return withRandom(random, () => {
        let { game, clients } = startRecordedGame(sides);
        clients.forEach(client => { client.onEvent = onEvent; });
        const seen = new Set();
        for (let turn = 1; turn <= 80 && !game.gameOver; turn++) {
            for (let actions = 0; actions < 40 && !game.gameOver; actions++) {
                const move = chooseMove(game, random);
                if (!move) break;
                const context = `hra ${seed}, tah ${turn}, ${JSON.stringify(move)}`;
                game = applyMove(game, move);
                game.notification = null;
                game.combatLogMessages = [];
                game.players.forEach(player => player.field.forEach(unit => seen.add(unit.name)));
                assertUniqueIds(game, context);
                deliver(game, clients, context);
            }
            if (game.gameOver) break;
            game = startNextTurn(game, 1 - game.currentPlayer);
            assertUniqueIds(game, `hra ${seed}, konec tahu ${turn}`);
            deliver(game, clients, `hra ${seed}, konec tahu ${turn}`);
        }
        return { game, clients, seen };
    });
}

test('Z událostí jde přesně složit stav, který server posílá (náhodné karty a tahy)', { timeout: 120000 }, () => {
    const types = new Set();
    const seen = new Set();
    for (let seed = 1; seed <= 120; seed++) {
        const random = createRandom(seed * 7919);
        const sides = [0, 1].map(index => ({ deck: randomDeck(random, heroKeys[(seed + index) % heroKeys.length]) }));
        const result = playRecordedGame(sides, seed, randomMove, event => types.add(event.type));
        result.seen.forEach(name => seen.add(name));
    }
    // Kontrola, že test opravdu prošel většinu událostí
    for (const type of ['cardDrawn', 'cardBurned', 'unitSummoned', 'spellCast', 'secretSet', 'secretTriggered', 'damage', 'heal',
        'statsChanged', 'keywordGained', 'keywordLost', 'divineShieldBroken', 'unitDied', 'controlChanged', 'unitTransformed',
        'cardAddedToHand', 'cardsShuffledIntoDeck', 'handRedrawn', 'cardTransformed', 'triggered', 'attackDeclared', 'fatigue']) {
        assert.ok(types.has(type), `žádná událost ${type}`);
    }
});

test('Z událostí jde složit stav i ve hrách plánovače s doladěnými balíčky', { timeout: 120000 }, () => {
    for (let seed = 1; seed <= 6; seed++) {
        const levels = ['easy', 'medium', 'hard'];
        const sides = [0, 1].map(index => {
            const level = levels[(seed + index) % 3];
            return { deck: DIFFICULTIES[level].decks[heroKeys[(seed + 2 * index) % heroKeys.length]], player: createPlannerPlayer(DIFFICULTIES[level].profile) };
        });
        const { game } = playRecordedGame(sides, 500 + seed, (state, random) => sides[state.currentPlayer].player(state, random));
        assert.equal(game.gameOver, true);
    }
});

// ---------------------------------------------------------------------------
// Konkrétní situace

function recorded(state) {
    state.eventLog = new EventLog();
    state.turnNumber = 1;
    return state;
}

const types = events => events.map(event => event.type);
const view = (state, viewer = 0) => state.eventLog.since(0, viewer);
const unitIds = units => units.map(unit => unit.instanceId);

test('Plošné kouzlo: všechny zásahy, pak smrti, a divine shield se jen rozbije', () => {
    const state = recorded(createState(
        { hand: ['Arcane Explosion'] },
        { field: ['Divine Squire', 'Death Prophet', 'Arcane Wisp', 'Stone Guardian'] }
    ));
    const [squire, prophet, wisp, guardian] = state.players[1].field;
    const after = withRandom(createRandom(3), () => playCardCommon(state, 0, 0, null));
    const events = view(after);
    assert.deepEqual(types(events).slice(0, 4), ['cardPlayed', 'manaChanged', 'spellCast', 'divineShieldBroken']);

    const cast = events.find(event => event.type === 'spellCast');
    assert.equal(cast.card.name, 'Arcane Explosion');
    assert.deepEqual(cast.targets.map(target => target.instanceId), unitIds([squire, prophet, wisp, guardian]));

    const damage = events.filter(event => event.type === 'damage');
    assert.deepEqual(damage.map(event => event.target.instanceId), unitIds([prophet, wisp, guardian]));
    assert.deepEqual(damage.map(event => [event.amount, event.health, event.lethal]), [[1, 0, true], [1, 0, true], [1, 4, false]]);
    assert.ok(damage.every(event => event.target.owner === 'opponent' && event.source.kind === 'card'));

    // Smrt Death Prophet a jeho dobrání, pak smrt wispu a mince pro jeho majitele
    const prophetDied = events.findIndex(event => event.type === 'unitDied' && event.unit.instanceId === prophet.instanceId);
    const wispDied = events.findIndex(event => event.type === 'unitDied' && event.unit.instanceId === wisp.instanceId);
    assert.ok(prophetDied > events.indexOf(damage[0]) && wispDied > events.indexOf(damage[1]));
    const triggers = events.filter(event => event.type === 'triggered').map(event => [event.name, event.trigger]);
    assert.deepEqual(triggers, [['Death Prophet', 'onDeath'], ['Arcane Wisp', 'onDeath']]);
    const coin = events.find(event => event.type === 'cardAddedToHand');
    assert.equal(coin.player, 'opponent');
    assert.equal(coin.card.name, 'The Coin');
    // Hráč 0 vidí jen rub karty, kterou si soupeř lízl
    const drawn = events.find(event => event.type === 'cardDrawn');
    assert.equal(drawn.player, 'opponent');
    assert.deepEqual(Object.keys(drawn.card).sort(), ['hidden', 'instanceId']);
    assert.deepEqual(after.players[1].field.map(unit => unit.name), ['Divine Squire', 'Stone Guardian']);
});

test('Útok: oba zásahy jsou ohlášené před smrtmi a smrt nese důvod', () => {
    const state = recorded(createState({ field: ['Aggressive Warrior'] }, { field: ['Cursed Warrior', 'Charging Knight'] }));
    const [attacker] = state.players[0].field;
    const [defender] = state.players[1].field;
    defender.isCursed = true;
    const after = attack(0, 0, false)(state);
    const events = view(after);
    assert.deepEqual(types(events), ['attackDeclared', 'damage', 'damage', 'unitDied', 'unitDied']);
    assert.deepEqual(events[0].attacker, { kind: 'unit', instanceId: attacker.instanceId, owner: 'self' });
    assert.deepEqual(events[0].target, { kind: 'unit', instanceId: defender.instanceId, owner: 'opponent' });
    assert.deepEqual([events[1].amount, events[1].health, events[1].lethal], [6, -3, true]);
    assert.deepEqual([events[2].target.instanceId, events[2].counterAttack, events[2].lethal], [attacker.instanceId, true, true]);
    assert.deepEqual(events.slice(3).map(event => event.unit.instanceId), [defender.instanceId, attacker.instanceId]);
    assert.ok(events.slice(3).every(event => event.cause === 'damage' && event.card.name));
});

test('Prokletá jednotka dostane druhý zásah jako samostatnou událost', () => {
    const state = recorded(createState({ field: ['Arcane Familiar'] }, { field: ['Cursed Warrior'] }));
    state.players[1].field[0].isCursed = true;
    const events = view(attack(0, 0, false)(state));
    assert.deepEqual(types(events), ['attackDeclared', 'damage', 'damage', 'unitDied', 'damage']);
    assert.deepEqual([events[1].amount, events[1].health], [1, 2]);
    assert.deepEqual([events[4].amount, events[4].health, events[4].cursed, events[4].target.owner], [1, 1, true, 'opponent']);
});

test('Divine shield při útoku: rozbije se a jednotka nic neztratí', () => {
    const state = recorded(createState({ field: ['Balanced Warrior'] }, { field: ['Charging Knight'] }));
    const after = attack(0, 0, false)(state);
    const events = view(after);
    assert.deepEqual(types(events), ['attackDeclared', 'divineShieldBroken', 'damage']);
    assert.equal(events[1].unit.owner, 'opponent');
    assert.equal(events[1].source.kind, 'unit');
    assert.deepEqual([events[2].target.owner, events[2].amount, events[2].health, events[2].counterAttack], ['self', 5, 1, true]);
    assert.equal(after.players[1].field[0].health, 3);
});

test('Tajná karta: soupeř ji vidí až při spuštění, pak efekt a cíle', () => {
    const state = recorded(createState({ hand: ['Explosive Trap'] }, { field: ['Shadow Assassin', 'Stone Guardian'] }));
    let after = playCardCommon(state, 0, 0, null);
    const set = view(after, 1);
    assert.deepEqual(types(set), ['cardPlayed', 'manaChanged', 'secretSet']);
    assert.deepEqual(Object.keys(set[0].card).sort(), ['hidden', 'instanceId', 'type']);
    assert.equal(set[0].card.type, 'secret');
    assert.deepEqual(set[2].secret, { instanceId: set[0].card.instanceId, hidden: true, type: 'secret' });
    assert.ok(!JSON.stringify(set).includes('Explosive'));
    // Vlastník vidí svou tajnou kartu celou
    assert.equal(view(after, 0)[2].secret.name, 'Explosive Trap');
    // Ve stavu ji soupeř vidí jen jako rub, bez engine id
    const opponentView = createPlayerView(after, 1);
    assert.deepEqual(opponentView.opponent.secrets[0].id, set[2].secret.instanceId);
    assert.ok(!JSON.stringify(opponentView.opponent).includes('Explosive'));

    after.currentPlayer = 1;
    const start = after.eventLog.head;
    after = attack(0, 0, true)(after);
    const events = after.eventLog.since(start, 1);
    assert.deepEqual(types(events).slice(0, 3), ['attackDeclared', 'secretTriggered', 'damage']);
    assert.equal(events[1].secret.name, 'Explosive Trap');
    assert.equal(events[1].player, 'opponent');
    assert.equal(events[1].trigger, 'heroAttacked');
    assert.equal(events[2].target.kind, 'hero');
    assert.equal(events[2].target.owner, 'self');
    // Výbuch zabil útočníka, útok se nekoná
    assert.ok(types(events).includes('unitDied'));
    assert.equal(events.at(-1).type, 'attackCancelled');
    const targets = events[1].targets.map(target => target.kind === 'hero' ? 'hero' : target.instanceId);
    assert.deepEqual(targets, ['hero', ...unitIds(state.players[1].field)]);
});

test('Counterspell zruší kouzlo: kouzlo je zahrané, ale neseslané', () => {
    const state = recorded(createState({ hand: ['Fireball'] }, { secrets: ['Counterspell'] }));
    const after = playCardCommon(state, 0, 0, null);
    const events = view(after);
    assert.deepEqual(types(events), ['cardPlayed', 'manaChanged', 'secretTriggered', 'spellCountered']);
    assert.equal(events[3].card.instanceId, events[0].card.instanceId);
    assert.equal(after.players[1].hero.health, 30);
});

test('Efekty na konci tahu mají zdroj a jdou po konci tahu', () => {
    // Efekty konce tahu si engine zapíše při vyložení jednotky
    const fresh = recorded(createState({ hand: ['Zoxus', 'Spirit Summoner'] }, {}));
    let game = playCardCommon(fresh, 0, 0, null, 0);
    game = playCardCommon(game, 0, 0, null, 1);
    const start = game.eventLog.head;
    game = startNextTurn(game, 1);
    const events = game.eventLog.since(start, 0);
    assert.deepEqual(types(events).slice(0, 2), ['turnEnded', 'turnStarted']);
    const zoxusId = game.players[0].field[0].instanceId;
    const buff = events.find(event => event.type === 'statsChanged');
    assert.equal(buff.unit.instanceId, zoxusId);
    assert.equal(buff.source.instanceId, zoxusId);
    assert.deepEqual([buff.attackDelta, buff.healthDelta], [1, 1]);
    const spirit = events.find(event => event.type === 'unitSummoned');
    assert.equal(spirit.reason, 'summoned');
    assert.equal(spirit.source.instanceId, game.players[0].field[1].instanceId);
    assert.equal(spirit.unit.name, 'Spirit');
    assert.equal(spirit.position, 2);
    assert.ok(events.indexOf(spirit) > events.findIndex(event => event.type === 'turnStarted'));
});

test('Mind Control přesune jednotku i s identitou a nese cíl', () => {
    const state = recorded(createState({ hand: ['Mind Control'] }, { field: ['Earth Golem'] }));
    const [golem] = state.players[1].field;
    const after = playCardCommon(state, 0, 0, null);
    const events = view(after, 1);
    const control = events.find(event => event.type === 'controlChanged');
    assert.deepEqual(control.unit, { kind: 'unit', instanceId: golem.instanceId, owner: 'opponent' });
    assert.deepEqual([control.from, control.to, control.position, control.temporary, control.reason], ['self', 'opponent', 0, false, 'mindControl']);
    assert.deepEqual(events.find(event => event.type === 'spellCast').targets, [{ kind: 'unit', instanceId: golem.instanceId, owner: 'opponent' }]);
    assert.equal(after.players[0].field[0].instanceId, golem.instanceId);
});

test('Kopie karty dostane nové instanceId, originál zůstane', () => {
    const state = recorded(createState({ hand: ['Mind Copy'] }, { hand: ['Phoenix'] }));
    const [original] = state.players[1].hand;
    const after = playCardCommon(state, 0, 0, null);
    const copy = after.players[0].hand.find(item => item.name === 'Phoenix');
    assert.ok(copy);
    assert.notEqual(copy.instanceId, original.instanceId);
    assert.equal(after.players[1].hand[0].instanceId, original.instanceId);
    const added = view(after, 0).find(event => event.type === 'cardAddedToHand');
    assert.equal(added.card.instanceId, copy.instanceId);
    assert.equal(added.reason, 'copied');
    // Soupeř ví, že si hráč něco zkopíroval, ale ne co
    const hidden = view(after, 1).find(event => event.type === 'cardAddedToHand');
    assert.deepEqual(Object.keys(hidden.card).sort(), ['hidden', 'instanceId']);
});

test('Phoenix: smrt, schopnost a vyvolané mládě na stejném místě', () => {
    const state = recorded(createState({ field: ['Balanced Warrior'] }, { field: ['Stone Guardian', 'Phoenix', 'Tiny Protector'] }));
    state.players[1].field.forEach(unit => { unit.hasTaunt = false; });
    const after = attack(0, 1, false)(state);
    const events = view(after);
    const died = events.findIndex(event => event.type === 'unitDied' && event.card.name === 'Phoenix');
    assert.ok(died > 0);
    assert.deepEqual([events[died + 1].type, events[died + 1].trigger], ['triggered', 'onDeath']);
    const hatchling = events[died + 2];
    assert.equal(hatchling.type, 'unitSummoned');
    assert.equal(hatchling.unit.name, 'Phoenix Hatchling');
    assert.equal(hatchling.player, 'opponent');
    assert.equal(after.players[1].field[hatchling.position].instanceId, hatchling.unit.instanceId);
});

test('Hand of Fate: vrácené karty dostanou nové instanceId, soupeř vidí jen ruby', () => {
    const state = recorded(createState({ hand: ['Fireball', 'Earth Golem'], deck: ['Phoenix', 'Zoxus', 'Stone Guardian', 'Shield Bearer'] }, {}));
    state.players[0].hand.push(createCoin(), createHandOfFate());
    const before = state.players[0].hand.map(item => item.instanceId);
    const after = withRandom(createRandom(5), () => playCardCommon(state, 0, 3, null));
    const own = view(after, 0);
    assert.deepEqual(types(own), ['cardPlayed', 'handRedrawn']);
    assert.deepEqual([own[0].card.name, own[0].handIndex, own[0].cost], ['Hand of Fate', 3, 0]);
    const redrawn = own.find(event => event.type === 'handRedrawn');
    assert.deepEqual(redrawn.returned.map(item => item.instanceId), before.slice(0, 2));
    assert.deepEqual(redrawn.kept, [before[2]]);
    const ids = after.players[0].hand.map(item => item.instanceId);
    assert.deepEqual(ids, [before[2], ...redrawn.drawn.map(item => item.instanceId)]);
    for (const id of before.slice(0, 2)) assert.ok(!ids.includes(id), 'vrácená karta si nesmí nechat instanceId');
    const other = view(after, 1).find(event => event.type === 'handRedrawn');
    assert.ok([...other.returned, ...other.drawn].every(item => item.hidden && !item.name));
    assert.ok(!JSON.stringify(view(after, 1)).includes('Earth Golem'));
});

test('Lízání soupeře, spálení a únava neprozradí karty', () => {
    const state = recorded(createState({}, { hand: Array(10).fill('Tiny Protector'), deck: ['Sacred Dragon', 'Hellfire'] }));
    let game = startNextTurn(state, 1);
    game = startNextTurn(game, 0);
    game = startNextTurn(game, 1);
    game.players[1].deck = [];
    game = startNextTurn(game, 0);
    game = startNextTurn(game, 1);
    const seen = JSON.stringify(view(game, 0));
    for (const name of ['Sacred Dragon', 'Hellfire', 'Tiny Protector']) assert.ok(!seen.includes(name), name);
    const own = view(game, 1);
    assert.equal(own.filter(event => event.type === 'cardBurned').length, 2);
    assert.ok(own.some(event => event.type === 'cardBurned' && event.card.name === 'Sacred Dragon'));
    const fatigue = own.find(event => event.type === 'fatigue');
    assert.equal(fatigue.player, 'self');
    const hit = own[own.indexOf(fatigue) + 1];
    assert.deepEqual([hit.type, hit.target.kind, hit.target.owner, hit.cause], ['damage', 'hero', 'self', 'fatigue']);
});

test('Odmítnutý tah nezapíše žádnou událost', () => {
    const state = recorded(createState({ hand: ['Sacred Dragon', 'Hellfire'], field: ['Rookie Guard'], mana: 2 }, { field: ['Stone Guardian'] }));
    let game = playCardCommon(state, 0, 0, null);
    game = playCardCommon(game, 0, 1, null);
    // Útok na hrdinu přes Taunt
    game = attack(0, 0, true)(game);
    game.players[0].field[0].frozen = true;
    game = attack(0, 0, false)(game);
    assert.equal(game.eventLog.head, 0);
});

test('Zahraná jednotka nese výsledné hodnoty a klíčová slova ze svého efektu', () => {
    const state = recorded(createState({ hand: ['Lone Protector', 'Rune Defender'], health: 20 }, {}));
    let game = playCardCommon(state, 0, 0, null, 0);
    const lone = view(game).find(event => event.type === 'unitSummoned');
    // Na prázdném stole získá Divine Shield a Taunt
    assert.deepEqual([lone.unit.hasDivineShield, lone.unit.hasTaunt], [true, true]);
    const start = game.eventLog.head;
    game = playCardCommon(game, 0, 0, null, 1);
    // Rune Defender Taunt nedostane (hrdina nemá plné zdraví) a klient ho nemá ani na chvíli vidět
    const rune = game.eventLog.since(start, 0).find(event => event.type === 'unitSummoned');
    assert.equal(rune.unit.hasTaunt, false);
    assert.equal(game.players[0].field[1].hasTaunt, false);
});

test('Simulace AI nezapisuje do událostí skutečné hry', () => {
    const state = recorded(createState({ hand: ['Fireball', 'Earth Golem'], field: ['Balanced Warrior'] }, { field: ['Stone Guardian'] }));
    const clone = cloneState(state);
    assert.equal(clone.eventLog, null);
    for (const action of getActions(state)) applyAction(state, action);
    assert.equal(state.eventLog.head, 0);
});

test('Engine bez eventLog funguje stejně a nic nezapisuje', () => {
    const run = withLog => withRandom(createRandom(11), () => {
        const state = createState({ hand: ['Arcane Explosion', 'Phoenix'], field: ['Frost Knight'] }, { field: ['Death Prophet', 'Charging Knight'] });
        if (withLog) recorded(state);
        let game = playCardCommon(state, 0, 0, null);
        game = playCardCommon(game, 0, 0, null, 0);
        game = attack(1, 0, false)(game);
        game = startNextTurn(game, 1);
        return game.players.map(player => [player.hero.health, player.mana, player.hand.map(item => item.name), player.field.map(unit => `${unit.name}${unit.attack}/${unit.health}`)]);
    });
    assert.deepEqual(run(true), run(false));
});

test('instanceId je u každé karty jiné a nemění se mezi zónami', () => {
    const ids = new Set(cards(Array(200).fill('Fireball')).map(item => item.instanceId));
    assert.equal(ids.size, 200);
    for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{12}$/);

    const state = recorded(createState({ hand: ['Earth Golem'] }, {}));
    const [golem] = state.players[0].hand;
    const game = playCardCommon(state, 0, 0, null, 0);
    assert.equal(game.players[0].field[0].instanceId, golem.instanceId);
    const [played, , summoned] = view(game);
    assert.equal(played.card.instanceId, golem.instanceId);
    assert.equal(summoned.unit.instanceId, golem.instanceId);
    assert.equal(card('Earth Golem').instanceId === golem.instanceId, false);
});

test('Zprávy pro klienta jsou čistá data bez HTML', () => {
    const state = recorded(createState({ hand: ['Fireball'] }, {}));
    state.players[0].username = '<img src=x onerror=alert(1)>';
    const game = playCardCommon(state, 0, 0, null);
    const text = JSON.stringify(view(game, 1));
    assert.ok(!text.includes('<'), text);
    assert.ok(!text.includes('img'), text);
});
