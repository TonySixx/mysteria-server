// Odehrání celé hry mezi dvěma AI bez serveru a čekání
const { playCardCommon, useHeroAbility, startNextTurn } = require('../game/gameLogic');
const { attack } = require('../game/combatLogic');
const { Hero } = require('../game/CardClasses');
const { createCardFromRow, createCoin, createHandOfFate } = require('../game/cardFactory');
const { withRandom, shuffle } = require('../game/engineUtils');
const { HEROES } = require('../game/ai/heroes');
const { snapshotCatalog } = require('../game/ai/catalog');
const { createRandom, toMove } = require('../game/ai/simulator');
const { planTurnSync } = require('../game/ai/planner');

const MAX_TURNS = 80;

function buildCards(cards, catalog = snapshotCatalog) {
    return Object.entries(cards).flatMap(([name, count]) => {
        const row = catalog.byName.get(name);
        if (!row) throw new Error(`Neznámá karta: ${name}`);
        return Array.from({ length: count }, () => createCardFromRow(row));
    });
}

function createGame(sides) {
    const players = sides.map((side, index) => {
        const deck = shuffle(buildCards(side.deck.cards));
        const hand = deck.splice(0, 3);
        if (index === 1) hand.push(createCoin());
        hand.push(createHandOfFate());
        return {
            socket: { id: `arena-${index}` },
            username: `P${index}`,
            hero: new Hero(`P${index}`, 30, HEROES[side.deck.hero]),
            deck, hand, field: [], secrets: [],
            mana: index === 0 ? 1 : 0,
            maxMana: index === 0 ? 1 : 0,
            fatigueDamage: 0
        };
    });
    return {
        players, currentPlayer: 0, turn: 1, gameOver: false, winner: null,
        endTurnEffects: [], startTurnEffects: [], combatLogMessages: [], deadMinionsCount: 0
    };
}

function applyMove(game, move) {
    const index = game.currentPlayer;
    if (move.type === 'playCard') return playCardCommon(game, index, move.cardIndex, move.target || null, move.destinationIndex);
    if (move.type === 'attack') return attack(move.attackerIndex, move.targetIndex, move.isHeroTarget)(game);
    if (move.type === 'heroAbility') return useHeroAbility(game, index, move.target || null);
    throw new Error(`Neznámý tah ${move.type}`);
}

// Hráč řízený plánovačem: po každé akci plánuje znovu
function createPlannerPlayer(profile) {
    return (game, rng) => {
        const { plan } = planTurnSync(game, game.currentPlayer, snapshotCatalog, profile, Math.floor(rng() * 4294967296));
        return plan.length > 0 ? toMove(game, plan[0]) : null;
    };
}

// side: { deck: { hero, cards }, player: (game, rng) => move | null }
function playGame(sides, seed, observer) {
    const rng = createRandom(seed);
    return withRandom(rng, () => {
        let game = createGame(sides);
        let turns = 1;
        while (turns <= MAX_TURNS) {
            const index = game.currentPlayer;
            for (let actions = 0; actions < 40; actions++) {
                // Plánovač běží s vlastní náhodou, hra s tou od semínka
                const move = sides[index].player(game, rng);
                if (!move) break;
                if (observer) observer(game, move);
                game = applyMove(game, move);
                game.notification = null;
                game.combatLogMessages = [];
                if (game.gameOver) return { winner: game.winner === 'draw' ? null : game.winner, turns, game };
            }
            game = startNextTurn(game, 1 - index);
            if (game.gameOver) return { winner: game.winner === 'draw' ? null : game.winner, turns, game };
            turns++;
        }
        return { winner: null, turns, game };
    });
}

module.exports = { playGame, createPlannerPlayer, buildCards, createGame, applyMove };
