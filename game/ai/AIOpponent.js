const { Hero } = require('../CardClasses');
const { createCardFromRow } = require('../cardFactory');
const { shuffle } = require('../engineUtils');
const { loadCatalog } = require('./catalog');
const { DIFFICULTIES, resolveDifficulty } = require('./difficulties');
const { HEROES } = require('./heroes');
const { PERSONALITIES } = require('./personalities');
const { planTurnAsync } = require('./planner');
const { toMove } = require('./simulator');
const { AIChat } = require('./chat');
const { AI } = require('./seats');

// Jeden AI protivník v jedné hře: obtížnost, postava, balíček a rozhodování
class AIOpponent {
    /**
     * @param {string} difficulty easy | medium | hard
     * @param {() => Promise<object[]>} getCards načte aktuální karty (řádky tabulky cards)
     * @param {(message: string) => void} sendChat doručí zprávu z chatu hráči
     */
    static async create(difficulty, getCards, sendChat) {
        return new AIOpponent(resolveDifficulty(difficulty), await loadCatalog(getCards), sendChat);
    }

    constructor(difficulty, catalog, sendChat) {
        const heroKeys = Object.keys(HEROES);
        this.heroKey = heroKeys[Math.floor(Math.random() * heroKeys.length)];
        this.difficulty = difficulty;
        this.settings = DIFFICULTIES[difficulty];
        this.catalog = catalog;
        this.personality = PERSONALITIES[this.heroKey];
        this.name = this.personality.name;
        this.chat = new AIChat(this.personality, sendChat);
    }

    createHero() {
        return new Hero(this.name, 30, HEROES[this.heroKey]);
    }

    createDeck() {
        const { cards } = this.settings.decks[this.heroKey];
        return shuffle(Object.entries(cards).flatMap(([name, count]) =>
            Array.from({ length: count }, () => createCardFromRow(this.catalog.byName.get(name)))
        ));
    }

    // Další akce v rozehraném tahu, nebo null, když je lepší tah ukončit.
    // Plánuje se po každé akci znovu, protože dobrání karty nebo náhoda plán mění.
    async chooseMove(game) {
        const seed = Math.floor(Math.random() * 4294967296);
        const { plan } = await planTurnAsync(game, AI, this.catalog, this.settings.profile, seed);
        return plan.length > 0 ? toMove(game, plan[0]) : null;
    }
}

module.exports = AIOpponent;
