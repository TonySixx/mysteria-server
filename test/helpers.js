const assert = require('node:assert/strict');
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

// ---------------------------------------------------------------------------
// Skryté informace: co smí hráč (viewer) o soupeřových kartách vědět.
//
// Vlastní karty zná vždycky. Soupeřovy jen ty, které někdy byly vidět: na stole,
// odhalené tajné karty, žetony přidané do ruky viditelným efektem (reason
// 'generated'), jednotky vrácené ze stolu do ruky a Fate Token z Hand of Fate.
// Ostatní soupeřovy karty v ruce, balíčku a neodhalených tajných kartách smí
// zpráva nést jen jako rub, a to v kterémkoli poli (události, stav, animace...).

// Jediné hodnoty, které smí nést rub karty (v události i ve starém tvaru stavu)
const BARE = {
    instanceId: () => true,
    // Odkaz { kind: 'card', instanceId, owner } (třeba zdroj many za zahranou tajnou kartu)
    kind: value => value === 'card',
    owner: value => value === 'self' || value === 'opponent',
    id: (value, hiddenCard) => value !== hiddenCard.id,
    hidden: value => value === true,
    isHidden: value => value === true,
    isSecret: value => value === true,
    isRevealed: value => value === false,
    triggerType: value => value === null,
    type: value => value === 'unknown' || value === 'secret',
    name: value => value === 'Hidden Card' || value === 'Secret',
    image: value => value === 'secretCard',
    manaCost: value => value === 0
};

function createKnowledge(viewer) {
    const known = new Set();
    return {
        // Co je teď na stole, odhalené nebo vlastní, zůstane známé i potom
        learnFromState(game) {
            game.players.forEach((player, index) => {
                for (const unit of player.field) if (unit) known.add(unit.instanceId);
                for (const secret of player.secrets) if (index === viewer || secret.isRevealed) known.add(secret.instanceId);
                if (index === viewer) for (const zone of ['hand', 'deck']) for (const item of player[zone]) known.add(item.instanceId);
            });
        },
        // Karty, které hráč vidí z povahy události (events z jeho pohledu)
        learnFromEvents(events) {
            for (const event of events) {
                if (event.type === 'cardAddedToHand' && event.reason === 'generated') known.add(event.card.instanceId);
                if (event.type === 'unitReturnedToHand' || event.type === 'unitSummoned') known.add(event.unit.instanceId);
                // Proměna Hand of Fate ve Fate Token je veřejná (Hand of Fate má na začátku každý)
                if (event.type === 'cardTransformed' && event.from.name === 'Hand of Fate') {
                    known.add(event.from.instanceId);
                    known.add(event.to.instanceId);
                }
            }
        },
        // Soupeřovy karty, které hráč teď znát nesmí (instanceId -> karta)
        hiddenCards(game) {
            const opponent = game.players[1 - viewer];
            const result = new Map();
            for (const zone of ['hand', 'deck', 'secrets']) {
                for (const item of opponent[zone]) {
                    if (zone === 'secrets' && item.isRevealed) continue;
                    if (!known.has(item.instanceId)) result.set(item.instanceId, item);
                }
            }
            return result;
        }
    };
}

// Žádný objekt ve zprávě nesmí o skryté kartě prozradit víc než rub
function assertHiddenCardsBare(value, hiddenCards, context, path = '') {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
        value.forEach((item, index) => assertHiddenCardsBare(item, hiddenCards, context, `${path}[${index}]`));
        return;
    }
    const hiddenCard = typeof value.instanceId === 'string' ? hiddenCards.get(value.instanceId) : undefined;
    if (hiddenCard) {
        for (const [key, item] of Object.entries(value)) {
            assert.ok(BARE[key] && BARE[key](item, hiddenCard), `${context}: ${path}.${key} = ${JSON.stringify(item)} prozrazuje skrytou kartu ${hiddenCard.name}`);
        }
        return;
    }
    for (const [key, item] of Object.entries(value)) assertHiddenCardsBare(item, hiddenCards, context, `${path}.${key}`);
}

module.exports = { card, cards, createState, createKnowledge, assertHiddenCardsBare };
