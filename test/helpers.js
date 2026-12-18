const { Hero } = require('../game/CardClasses');
const { createCardFromRow } = require('../game/cardFactory');
const { snapshotCatalog } = require('../game/ai/catalog');
const { HEROES } = require('../game/ai/heroes');

const card = name => createCardFromRow(snapshotCatalog.byName.get(name));
const cards = names => names.map(card);

const DEFAULT_DECK = ['Shield Bearer', 'Nimble Sprite', 'Earth Golem', 'Fireball', 'Stone Guardian'];

function player({ hero = 'fireMage', health = 30, hand = [], field = [], deck = DEFAULT_DECK, mana = 10, secrets = [] } = {}) {
    const result = {
        socket: { id: `socket-${hero}`, emit() {} },
        username: hero,
        hero: new Hero(hero, 30, HEROES[hero]),
        hand: cards(hand),
        field: cards(field),
        deck: cards(deck),
        mana,
        maxMana: mana,
        fatigueDamage: 0,
        secrets: cards(secrets)
    };
    result.hero.health = health;
    return result;
}

function createState(first, second, overrides = {}) {
    return {
        players: [player(first), player(second)],
        currentPlayer: 0,
        turn: 1,
        gameOver: false,
        winner: null,
        endTurnEffects: [],
        startTurnEffects: [],
        combatLogMessages: [],
        deadMinionsCount: 0,
        ...overrides
    };
}

module.exports = { card, cards, createState };
