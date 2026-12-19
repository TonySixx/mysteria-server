// Hodnocení pozice: o kolik je na tom hráč lépe než soupeř.
// Jednotkou je zhruba "jeden bod útoku nebo zdraví na stole".

const WIN = 100000;

// Trvalá hodnota schopností, kterou z útoku a zdraví není vidět.
// Efekty při vyložení sem nepatří, ty se projeví samy už v simulaci.
const ABILITY_VALUE = {
    // rostou nebo přinášejí užitek každé kolo
    'Mystic Chronicler': 4.5, 'Zoxus': 3.5, 'Spirit Summoner': 2.5, 'Twilight Guardian': 2.5,
    'Frost Overseer': 2.5, 'Time Weaver': 2, 'Wolf Warrior': 2, 'Mana Collector': 2,
    'Angel Guardian': 1, 'Friendly Spirit': 1, 'Healing Acolyte': 0.8, 'Raging Berserker': -1.5,
    // reagují na dění ve hře
    'Arcane Berserker': 2, 'Runic Warden': 1.2, 'Battle Mage': 1, 'Mana Wyrm': 1, 'Arcane Familiar': 1,
    'Arcane Protector': 1, 'Spirit Healer': 1, 'Soul Harvester': 1, 'Blood Cultist': 1, 'Soul Collector': 1,
    'Spell Breaker': 1.2, 'Defensive Scout': 1, 'Frost Knight': 1.5, 'Frost Giant': 1.5,
    'Assassin Scout': 1.5, 'Sneaky Infiltrator': -1, 'Life Drainer': 1, 'Shadow Priest': 1.5,
    'Healing Wisp': 0.5, 'Mana Leech': 1, 'Mana Vampire': 1, 'Mana Siphon': 0.5, 'Flame Warrior': -2,
    // efekty při smrti
    'Phoenix': 3, 'Eternal Wanderer': 3, 'Fire Dragon': 2, 'Arcane Summoner': 0.8, 'Death Prophet': 1.5,
    'Arcane Wisp': 0.8, 'Ice Revenant': 0.8, 'Frost Spirit': 0.8, 'Cursed Imp': -1.5, 'Bee Guardian': -1.5,
    'Spirit Guardian': 1
};

// Poškození soupeřova hrdiny, které jde zahrát přímo z ruky
const DIRECT_DAMAGE = {
    'Fireball': 6, 'Lightning Bolt': 3, 'Hellfire': 10, 'Fire Elemental': 2, 'Shadow Assassin': 2, 'Lava Golem': 3,
    'Holy Nova': 2, 'Magic Arrows': 1
};

const DEFAULT_WEIGHTS = {
    unitBase: 0.8,
    attack: 1.22,
    health: 0.85,
    shieldBase: 1.2,
    shieldPerAttack: 0.45,
    taunt: 0.65,
    tauntPerHealth: 0.12,
    frozen: 0.45,
    heroLinear: 0.42,
    heroDanger: 13,
    heroDangerScale: 8,
    enemyHero: 1.0,
    card: 2.4,
    extraCard: 0.9,
    enemyCard: 2.2,
    secret: 2.8,
    overload: 1.3,
    reach: 0.5,
    ability: 1.0,
    cheapReach: 18,
    potentialAttack: 0.55,
    potentialMana: 0.8,
    board: 1.0,
    enemyBoard: 1.25
};

function getUnitValue(unit, owner, weights) {
    let attack = unit.attack;
    if (unit.canAttackTwice) attack *= 1.7;
    if (unit.isBlind) attack *= 0.6;
    if (unit.name === 'Ancient Guardian') attack *= 0.45;

    const health = unit.isCursed && !unit.hasDivineShield ? unit.health * 0.55 : unit.health;
    let value = weights.unitBase + attack * weights.attack + health * weights.health;

    if (unit.hasDivineShield) value += weights.shieldBase + attack * weights.shieldPerAttack;
    if (unit.hasTaunt) value += weights.taunt + health * weights.tauntPerHealth;
    if (unit.frozen) value -= attack * weights.frozen;
    value += (ABILITY_VALUE[unit.name] || 0) * weights.ability;
    if (unit.name === 'Sacred Dragon') value += (30 - owner.hero.health) * 0.3;

    // Jednotka ukradená přes Phantom Mirage se brzy vrátí
    return unit.temporaryOwnerChange ? value * 0.25 : value;
}

// Poslední životy mají mnohem větší cenu než první
function getHeroValue(health, weights) {
    if (health <= 0) return -weights.heroDanger * 2;
    return health * weights.heroLinear - weights.heroDanger * Math.exp(-health / weights.heroDangerScale);
}

// The Coin a Fate Token nejsou plnohodnotné karty
const getHandSize = hand => hand.reduce((sum, card) => {
    if (card.name === 'The Coin') return sum + 0.35;
    return card.name === 'Fate Token' ? sum : sum + 1;
}, 0);

function getHandValue(size, perCard, weights) {
    const full = Math.min(size, 5);
    return full * perCard + Math.max(0, Math.min(size, 9) - full) * weights.extraCard;
}

// Unity Strike dává tolik poškození, kolik má hráč jednotek
const directDamage = (card, player) => (card.name === 'Unity Strike'
    ? player.field.filter(Boolean).length
    : DIRECT_DAMAGE[card.name] || 0);

// Kolik poškození přímo do hrdiny AI zvládne zahrát v příštím kole
function getReach(player) {
    let mana = Math.min(10, player.maxMana + 1) - (player.overloadedMana || 0);
    let damage = 0;
    const burn = player.hand
        .filter(card => directDamage(card, player) > 0)
        .sort((a, b) => directDamage(b, player) / Math.max(1, b.manaCost) - directDamage(a, player) / Math.max(1, a.manaCost));
    for (const card of burn) {
        if (card.manaCost <= mana) {
            mana -= card.manaCost;
            damage += directDamage(card, player);
        }
    }
    if (player.hero.id === 1 && mana >= player.hero.abilityCost) damage += 2;
    return damage;
}

function evaluate(state, playerIndex, weights = DEFAULT_WEIGHTS) {
    if (state.gameOver) {
        if (state.winner === playerIndex) return WIN;
        // Remízu hra vyhodnocuje ve prospěch prvního hráče
        if (state.winner === 'draw') return playerIndex === 0 ? WIN / 2 : -WIN / 2;
        return -WIN;
    }

    const player = state.players[playerIndex];
    const opponent = state.players[1 - playerIndex];

    let score = getHeroValue(player.hero.health, weights) -
        getHeroValue(opponent.hero.health, weights) * weights.enemyHero;

    for (const unit of player.field) score += getUnitValue(unit, player, weights) * weights.board;
    for (const unit of opponent.field) score -= getUnitValue(unit, opponent, weights) * weights.enemyBoard;

    score += getHandValue(getHandSize(player.hand), weights.card, weights);
    score -= getHandValue(opponent.hand.length, weights.enemyCard, weights);
    score += (player.secrets.length - opponent.secrets.length) * weights.secret;
    score -= ((player.overloadedMana || 0) - (opponent.overloadedMana || 0)) * weights.overload;
    score += ((player.nextTurnExtraMana || 0) - (opponent.nextTurnExtraMana || 0)) * weights.overload;

    // Blíží se únava z prázdného balíčku
    if (player.deck.length < 4) score -= (4 - player.deck.length) * 1.2 + (player.fatigueDamage || 0);
    if (opponent.deck.length < 4) score += (4 - opponent.deck.length) * 1.2 + (opponent.fatigueDamage || 0);

    const reach = getReach(player);
    score += reach * weights.reach;
    if (reach >= opponent.hero.health) score += weights.cheapReach;

    return score;
}

// Co ještě hráč může v rozehraném tahu získat. Jen pro porovnání rozpracovaných tahů.
function getPotential(state, playerIndex, canAttack, weights = DEFAULT_WEIGHTS) {
    const player = state.players[playerIndex];
    let potential = 0;
    for (const unit of player.field) {
        if (canAttack(unit)) potential += 0.6 + unit.attack * weights.potentialAttack;
    }
    const cheapest = player.hand.reduce((min, card) => Math.min(min, card.manaCost), Infinity);
    if (cheapest <= player.mana) potential += player.mana * weights.potentialMana;
    else if (!player.hero.hasUsedAbility && player.mana >= player.hero.abilityCost) potential += 0.8;
    return potential;
}

module.exports = { evaluate, getPotential, getUnitValue, DEFAULT_WEIGHTS, WIN };
