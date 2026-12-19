// Simulace tahů nad skutečným herním enginem.
//
// AI nikdy nepočítá se skutečnou hrou přímo: createWorld() z ní vytvoří kopii,
// ve které je všechno, co by člověk na místě AI neviděl (ruka a balíček
// soupeře, jeho tajné karty, pořadí vlastního balíčku), nahrazeno odhadem.

const { playCardCommon, useHeroAbility, startNextTurn, getSpellTax, getSpellCastError } = require('../gameLogic');
const { attack } = require('../combatLogic');
const { createCardFromRow } = require('../cardFactory');
const { shuffle, uniqueId } = require('../engineUtils');
const { withoutInstanceIds } = require('../events');
const { cardTargeting, abilityTargeting, legalTargets, checkTarget } = require('../targeting');

const MAX_FIELD = 7;
const COLOSSUS_BASE_COST = 30;

// U těchto karet záleží na tom, vedle koho stojí
const POSITIONAL_UNITS = new Set(['Ancient Protector', 'Guardian Totem']);

// Combat log při simulaci nikdo nečte
const SILENT_LOG = { push() {} };

// Rychlý generátor náhodných čísel s pevným počátkem (mulberry32)
function createRandom(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function cloneCard(card) {
    return Object.assign(Object.create(Object.getPrototypeOf(card)), card);
}

// Karty v ruce a balíčku se sdílejí, engine je mění až po zahrání (viz applyAction)
function cloneState(state) {
    return {
        ...state,
        players: state.players.map(player => ({
            ...player,
            hero: { ...player.hero },
            hand: player.hand.slice(),
            field: player.field.map(cloneCard),
            deck: player.deck.slice(),
            secrets: player.secrets.map(cloneCard)
        })),
        endTurnEffects: [],
        startTurnEffects: [],
        combatLogMessages: SILENT_LOG,
        // Simulace nesmí zapisovat do událostí skutečné hry
        eventLog: null,
        notification: null,
        animation: null,
        secretAnimation: null
    };
}

function sampleCards(count, pool, rng) {
    const cards = [];
    for (let i = 0; i < count; i++) {
        cards.push(createCardFromRow(pool[Math.floor(rng() * pool.length)], uniqueId('hidden')));
    }
    return cards;
}

// Jedna možná podoba skrytých informací z pohledu hráče playerIndex.
// Ze soupeřovy ruky, balíčku a tajných karet se čte výhradně jejich počet.
function createWorld(game, playerIndex, catalog, rng) {
    const players = game.players.map((player, index) => {
        const visible = {
            username: player.username,
            hero: { ...player.hero },
            field: player.field.filter(Boolean).map(cloneCard),
            mana: player.mana,
            maxMana: player.maxMana,
            fatigueDamage: player.fatigueDamage || 0,
            overloadedMana: player.overloadedMana || 0,
            nextTurnExtraMana: player.nextTurnExtraMana || 0
        };
        if (index === playerIndex) {
            return {
                ...visible,
                hand: player.hand.map(cloneCard),
                deck: shuffle(player.deck.map(cloneCard), rng),
                secrets: player.secrets.map(cloneCard)
            };
        }
        // Domyšlené karty identitu pro klienta nepotřebují (viz withoutInstanceIds)
        return withoutInstanceIds(() => ({
            ...visible,
            hand: sampleCards(player.hand.length, catalog.sampling, rng),
            deck: sampleCards(player.deck.length, catalog.sampling, rng),
            secrets: shuffle(catalog.secrets, rng)
                .slice(0, player.secrets.length)
                .map(row => createCardFromRow(row, uniqueId('hidden')))
        }));
    });

    return {
        players,
        currentPlayer: game.currentPlayer,
        turn: game.turn,
        gameOver: false,
        winner: null,
        deadMinionsCount: game.deadMinionsCount || 0,
        endTurnEffects: [],
        startTurnEffects: [],
        combatLogMessages: SILENT_LOG,
        eventLog: null
    };
}

function getCardCost(state, card, opponent) {
    if (card.name === 'Ancient Colossus') {
        return Math.max(1, COLOSSUS_BASE_COST - state.deadMinionsCount);
    }
    return card.type === 'spell' ? card.manaCost + getSpellTax(opponent) : card.manaCost;
}

function canPlay(state, card, player, opponent) {
    if (card.name === 'Fate Token' || getCardCost(state, card, opponent) > player.mana) return false;
    if (card.type === 'unit') return player.field.length < MAX_FIELD;
    if (card.type === 'secret') return !player.secrets.some(secret => secret.name === card.name);
    // Kouzlo s cílem bez platného cíle zahrát nejde (game/targeting.js)
    return !getSpellCastError(card, player, opponent)
        && !checkTarget(state, state.currentPlayer, cardTargeting(card), undefined).error;
}

const canAttack = unit => !unit.hasAttacked && !unit.frozen && unit.attack > 0;

// Dvě jednotky se stejným otiskem jsou pro rozhodování zaměnitelné
function unitKey(unit) {
    return `${unit.name}:${unit.attack}/${unit.health}/${unit.maxHealth}` +
        (unit.hasTaunt ? 't' : '') + (unit.hasDivineShield ? 'd' : '') +
        (unit.frozen ? (unit.frozenLastTurn ? 'F' : 'f') : '') +
        (unit.hasAttacked ? 'x' : '') + (unit.attacksThisTurn || '') +
        (unit.temporaryOwnerChange ? `m${unit.turnsUntilReturn}` : '');
}

// Odlišné cíle efektu z pohledu hráče na tahu: [null] = bez cíle, [] = nejde použít.
// Stejné jednotky (unitKey) jsou jeden cíl, jako u útoků.
function targetOptions(state, rule) {
    const playerIndex = state.currentPlayer;
    if (!rule || rule.mode !== 'chosen') return [null];
    if (rule.castable && !rule.castable(state, playerIndex)) return [];
    const targets = legalTargets(state, playerIndex, rule);
    if (targets.length === 0) return rule.kind === 'battlecry' ? [null] : [];
    const options = [];
    const seen = new Set();
    for (const target of targets) {
        const side = target.player === playerIndex ? 'self' : 'opponent';
        const option = target.kind === 'hero'
            ? { kind: 'hero', side, key: `${side}:hero` }
            : { kind: 'unit', side, unitId: target.unit.id, unitName: target.unit.name, key: `${side}:${unitKey(target.unit)}` };
        if (seen.has(option.key)) continue;
        seen.add(option.key);
        options.push(option);
    }
    return options;
}

// Cíl akce jako Ref pro engine; null = cíl v tomto stavu není
function targetRef(state, option) {
    if (option.kind === 'hero') return { kind: 'hero', owner: option.side };
    const side = option.side === 'self' ? state.currentPlayer : 1 - state.currentPlayer;
    const field = state.players[side].field;
    const unit = field.find(candidate => candidate.id === option.unitId)
        || field.find(candidate => `${option.side}:${unitKey(candidate)}` === option.key)
        || field.find(candidate => candidate.name === option.unitName);
    return unit ? { kind: 'unit', owner: option.side, instanceId: unit.instanceId } : null;
}

const withTarget = (action, option) => (option ? { ...action, target: option, targetName: option.key } : action);

// Všechny smysluplně odlišné akce hráče na tahu
function getActions(state) {
    const player = state.players[state.currentPlayer];
    const opponent = state.players[1 - state.currentPlayer];
    const actions = [];

    const seenCards = new Set();
    for (const card of player.hand) {
        if (seenCards.has(card.name) || !canPlay(state, card, player, opponent)) continue;
        seenCards.add(card.name);

        const action = { type: 'playCard', cardId: card.id, cardName: card.name };
        for (const option of targetOptions(state, cardTargeting(card))) {
            if (POSITIONAL_UNITS.has(card.name) && player.field.length > 1) {
                for (let position = 0; position <= player.field.length; position++) {
                    actions.push(withTarget({ ...action, position }, option));
                }
            } else {
                actions.push(withTarget(action, option));
            }
        }
    }

    const taunts = opponent.field.filter(unit => unit.hasTaunt);
    const targets = [];
    const seenTargets = new Set();
    for (const target of taunts.length > 0 ? taunts : opponent.field) {
        const key = unitKey(target);
        if (seenTargets.has(key)) continue;
        seenTargets.add(key);
        targets.push(target);
    }
    const seenAttackers = new Set();
    for (const unit of player.field) {
        if (!canAttack(unit)) continue;
        const key = unitKey(unit);
        if (seenAttackers.has(key)) continue;
        seenAttackers.add(key);

        const action = { type: 'attack', attackerId: unit.id, attackerName: unit.name };
        if (taunts.length === 0) actions.push({ ...action, targetId: null });
        for (const target of targets) {
            actions.push({ ...action, targetId: target.id, targetName: target.name });
        }
    }

    if (!player.hero.hasUsedAbility && player.mana >= player.hero.abilityCost) {
        for (const option of targetOptions(state, abilityTargeting(state, state.currentPlayer))) {
            actions.push(withTarget({ type: 'heroAbility' }, option));
        }
    }

    return actions;
}

// V jiném odhadu skrytých informací může mít stejná karta jiné ID, proto i podle jména
function findIndex(cards, id, name) {
    const index = cards.findIndex(card => card.id === id);
    return index !== -1 ? index : cards.findIndex(card => card.name === name);
}

// Převede akci na konkrétní indexy, nebo vrátí null, pokud v tomto stavu provést nejde
function toMove(state, action) {
    const player = state.players[state.currentPlayer];
    const opponent = state.players[1 - state.currentPlayer];

    // Cíl akce musí být platný i v tomto stavu (jiný odhad skrytých informací)
    const resolveTarget = rule => {
        if (!action.target) return checkTarget(state, state.currentPlayer, rule, null).error ? undefined : null;
        const ref = targetRef(state, action.target);
        return ref && !checkTarget(state, state.currentPlayer, rule, ref).error ? ref : undefined;
    };

    if (action.type === 'heroAbility') {
        if (player.hero.hasUsedAbility || player.mana < player.hero.abilityCost) return null;
        const target = resolveTarget(abilityTargeting(state, state.currentPlayer));
        if (target === undefined) return null;
        return target ? { type: 'heroAbility', target } : { type: 'heroAbility' };
    }

    if (action.type === 'playCard') {
        const cardIndex = findIndex(player.hand, action.cardId, action.cardName);
        if (cardIndex === -1 || !canPlay(state, player.hand[cardIndex], player, opponent)) return null;
        const target = resolveTarget(cardTargeting(player.hand[cardIndex]));
        if (target === undefined) return null;
        const move = { type: 'playCard', cardIndex };
        if (target) move.target = target;
        if (player.hand[cardIndex].type === 'unit') {
            move.destinationIndex = Math.min(action.position ?? player.field.length, player.field.length);
        }
        return move;
    }

    if (action.type === 'attack') {
        const attackerIndex = findIndex(player.field, action.attackerId, action.attackerName);
        if (attackerIndex === -1 || !canAttack(player.field[attackerIndex])) return null;
        const hasTaunt = opponent.field.some(unit => unit.hasTaunt);
        if (action.targetId === null) {
            return hasTaunt ? null : { type: 'attack', attackerIndex, targetIndex: 0, isHeroTarget: true };
        }
        const targetIndex = findIndex(opponent.field, action.targetId, action.targetName);
        if (targetIndex === -1 || (hasTaunt && !opponent.field[targetIndex].hasTaunt)) return null;
        return { type: 'attack', attackerIndex, targetIndex, isHeroTarget: false };
    }

    return null;
}

// Provede akci na kopii stavu; null znamená, že v tomto stavu není možná
function applyAction(state, action) {
    const move = toMove(state, action);
    if (!move) return null;

    const next = cloneState(state);
    const playerIndex = next.currentPlayer;
    switch (move.type) {
        case 'playCard': {
            const hand = next.players[playerIndex].hand;
            const card = cloneCard(hand[move.cardIndex]);
            if (card.name === 'Ancient Colossus') {
                card.manaCost = getCardCost(next, card, next.players[1 - playerIndex]);
            }
            hand[move.cardIndex] = card;
            return playCardCommon(next, playerIndex, move.cardIndex, move.target || null, move.destinationIndex);
        }
        case 'attack':
            return attack(move.attackerIndex, move.targetIndex, move.isHeroTarget)(next);
        default:
            return useHeroAbility(next, playerIndex, move.target || null);
    }
}

// Ukončí tah hráče, který je právě na tahu
function endTurn(state) {
    return startNextTurn(cloneState(state), 1 - state.currentPlayer);
}

// Otisk všeho, co hráč vidí. Stejný otisk = stejná situace.
function getSignature(state, playerIndex) {
    const player = state.players[playerIndex];
    const opponent = state.players[1 - playerIndex];
    const field = cards => cards.map(unitKey).sort().join(',');
    return [
        player.hero.health, opponent.hero.health, player.mana, player.overloadedMana || 0,
        player.hero.hasUsedAbility ? 1 : 0, player.deck.length, opponent.hand.length,
        player.secrets.length, opponent.secrets.length, state.deadMinionsCount,
        player.hand.map(card => card.name).sort().join(','),
        field(player.field), field(opponent.field)
    ].join('|');
}

module.exports = {
    createRandom,
    createWorld,
    cloneState,
    getActions,
    applyAction,
    toMove,
    endTurn,
    getSignature,
    canAttack,
    MAX_FIELD
};
