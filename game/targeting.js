// Cílení kouzel, schopností hrdinů a battlecry jednotek (remake-design/TARGETING-PROPOSAL.md,
// schváleno). Jediné místo pravdy: tabulky níže a legalTargets(). Používá je engine
// (kontrola cíle před zaplacením), pohled hráče (nápověda targeting) i AI.
//
// Cíl uvnitř enginu: { kind: 'hero', player } nebo { kind: 'unit', player, unit }
// (player = index hráče, na jehož straně stolu cíl je). Cíl od klienta (Ref):
// { kind: 'hero', owner } nebo { kind: 'unit', owner, instanceId }, owner je
// 'self' / 'opponent' z pohledu hráče, který hraje.

const HERO_MAX_HEALTH = 30;

// Kdo smí být cílem: strana (enemy = soupeř hrajícího) a zda i hrdina
const CLASSES = {
    ENEMY_MINION: { enemy: true, hero: false },
    ENEMY_CHARACTER: { enemy: true, hero: true },
    FRIENDLY_MINION: { enemy: false, hero: false },
    FRIENDLY_CHARACTER: { enemy: false, hero: true }
};

// Doplňkové pravidlo „efekt naprázdno není platný cíl"
const FILTERS = {
    notFrozen: target => target.kind !== 'unit' || !target.unit.frozen,
    noTaunt: target => target.kind !== 'unit' || !target.unit.hasTaunt,
    damaged: (target, state) => target.kind === 'hero'
        ? state.players[target.player].hero.health < HERO_MAX_HEALTH
        : target.unit.health < target.unit.maxHealth,
    // Mirror Entity: kopie stejných hodnot by nic nezměnila (rule.source = jednotka s battlecry)
    changesStats: (target, state, rule) => target.kind !== 'unit' || !rule.source
        || target.unit.attack !== rule.source.attack || target.unit.health !== rule.source.health
        || target.unit.health !== rule.source.maxHealth
};

const countUnits = field => field.filter(Boolean).length;

// Kouzla s vybraným cílem. castable: síla kouzla by nebyla 0 (jinak nejde seslat).
const SPELLS = {
    'Fireball': { targetClass: 'ENEMY_CHARACTER' },
    'Lightning Bolt': { targetClass: 'ENEMY_CHARACTER' },
    'Hellfire': { targetClass: 'ENEMY_CHARACTER' },
    'Unity Strike': {
        targetClass: 'ENEMY_CHARACTER',
        castable: (state, playerIndex) => countUnits(state.players[playerIndex].field) > 0
    },
    'Frostbolt': { targetClass: 'ENEMY_MINION' },
    'Holy Strike': { targetClass: 'ENEMY_MINION' },
    'Death Touch': { targetClass: 'ENEMY_MINION' },
    'Soothing Return': { targetClass: 'ENEMY_MINION' },
    'Mind Control': { targetClass: 'ENEMY_MINION' },
    'Healing Touch': { targetClass: 'FRIENDLY_CHARACTER', filter: 'damaged' },
    'Source Healing': {
        targetClass: 'FRIENDLY_CHARACTER',
        filter: 'damaged',
        castable: state => countUnits(state.players[0].field) + countUnits(state.players[1].field) > 0
    }
};

// Battlecry jednotek s vybraným cílem. Jednotka jde zahrát vždy; bez platného
// cíle se battlecry přeskočí.
const BATTLECRIES = {
    'Fire Elemental': { targetClass: 'ENEMY_CHARACTER' },
    'Shadow Assassin': { targetClass: 'ENEMY_CHARACTER' },
    'Lava Golem': { targetClass: 'ENEMY_CHARACTER' },
    'Water Elemental': { targetClass: 'ENEMY_MINION', filter: 'notFrozen' },
    'Frost Warden': { targetClass: 'ENEMY_MINION', filter: 'notFrozen' },
    'Mirror Entity': { targetClass: 'ENEMY_MINION', filter: 'changesStats' }
};

// Schopnosti hrdinů podle id hrdiny (1 Fireblast a 3 Fortune Draw cíl nemají)
const ABILITIES = {
    2: { targetClass: 'FRIENDLY_CHARACTER', filter: 'damaged' },   // Lesser Heal
    4: { targetClass: 'FRIENDLY_MINION', filter: 'noTaunt' },      // Protect
    5: { targetClass: 'FRIENDLY_MINION' },                          // Battle Command
    6: { targetClass: 'ENEMY_MINION', filter: 'notFrozen' }         // Frost Nova
};

// Efekty, jejichž cíl (nebo cíle) losuje server; jen pro nápovědu a události
const RANDOM_SPELLS = new Set(['Magic Arrows', 'Mind Copy', 'Mind Theft']);
const RANDOM_BATTLECRIES = new Set(['Chaos Imp', 'Chaos Lord', 'Mind Mimic', 'Spell Seeker', 'Arcane Scholar']);

// Texty odmítnutí mají jediný zdroj: REJECTIONS v requests.js
const { REJECTIONS } = require('./requests');
const TARGET_CODES = {
    NO_VALID_TARGET: REJECTIONS.NO_VALID_TARGET,
    TARGET_REQUIRED: REJECTIONS.TARGET_REQUIRED,
    INVALID_TARGET: REJECTIONS.INVALID_TARGET
};

// Pravidlo cílení karty: { kind: 'spell' | 'battlecry', mode, targetClass?, filter?, castable? } nebo null
function cardTargeting(card) {
    if (!card) return null;
    if (card.type === 'spell') {
        if (SPELLS[card.name]) return { kind: 'spell', mode: 'chosen', ...SPELLS[card.name] };
        if (RANDOM_SPELLS.has(card.name)) return { kind: 'spell', mode: 'random' };
        return null;
    }
    if (card.type === 'unit') {
        if (BATTLECRIES[card.name]) return { kind: 'battlecry', mode: 'chosen', ...BATTLECRIES[card.name], source: card };
        if (RANDOM_BATTLECRIES.has(card.name)) return { kind: 'battlecry', mode: 'random' };
    }
    return null;
}

// Pravidlo cílení schopnosti hrdiny hráče
function abilityTargeting(state, playerIndex) {
    const hero = state.players[playerIndex].hero;
    const rule = hero && ABILITIES[hero.id];
    return rule ? { kind: 'ability', mode: 'chosen', ...rule } : null;
}

// Všechny platné cíle pravidla (v pořadí: hrdina, jednotky zleva doprava)
function legalTargets(state, playerIndex, rule) {
    if (!rule || rule.mode !== 'chosen') return [];
    const targetClass = CLASSES[rule.targetClass];
    const side = targetClass.enemy ? 1 - playerIndex : playerIndex;
    const candidates = [];
    if (targetClass.hero) candidates.push({ kind: 'hero', player: side });
    for (const unit of state.players[side].field) {
        if (unit && unit.health > 0) candidates.push({ kind: 'unit', player: side, unit });
    }
    const filter = rule.filter ? FILTERS[rule.filter] : null;
    return filter ? candidates.filter(target => filter(target, state, rule)) : candidates;
}

// Cíl z enginu jako Ref z pohledu hráče viewer
function toRef(target, viewer) {
    const owner = target.player === viewer ? 'self' : 'opponent';
    return target.kind === 'hero'
        ? { kind: 'hero', owner }
        : { kind: 'unit', owner, instanceId: target.unit.instanceId };
}

const sameTarget = (a, b) => a.kind === b.kind && a.player === b.player && (a.kind === 'hero' || a.unit === b.unit);

// Najde Ref od klienta mezi platnými cíli; null = není mezi nimi
function findTarget(targets, ref, playerIndex) {
    if (!ref || typeof ref !== 'object') return null;
    const player = ref.owner === 'self' ? playerIndex : ref.owner === 'opponent' ? 1 - playerIndex : -1;
    return targets.find(target => target.kind === ref.kind && target.player === player
        && (target.kind === 'hero' || target.unit.instanceId === ref.instanceId)) || null;
}

const error = code => ({ code, text: TARGET_CODES[code] });

// Kontrola cíle před zaplacením.
//   ref === undefined  jen nápověda: jde efekt použít s nějakým cílem?
//   ref null / Ref     opravdová žádost
// Vrací { error } nebo { target } (target = cíl enginu, nebo null bez cíle).
function checkTarget(state, playerIndex, rule, ref) {
    if (!rule || rule.mode !== 'chosen') return { target: null };
    if (rule.castable && !rule.castable(state, playerIndex)) return { error: error('NO_VALID_TARGET') };
    const targets = legalTargets(state, playerIndex, rule);
    if (targets.length === 0) {
        // Kouzlo a schopnost bez cíle nejdou použít; battlecry se přeskočí
        return rule.kind === 'battlecry' ? { target: null } : { error: error('NO_VALID_TARGET') };
    }
    if (ref === undefined) return { target: null };
    if (ref === null) return { error: error('TARGET_REQUIRED') };
    const target = findTarget(targets, ref, playerIndex);
    return target ? { target } : { error: error('INVALID_TARGET') };
}

// Platí cíl zvolený při zahrání i těsně před účinkem? (pojistka „fizzle")
function stillValid(state, playerIndex, rule, target) {
    return Boolean(target) && legalTargets(state, playerIndex, rule).some(candidate => sameTarget(candidate, target));
}

// Nápověda pro klienta: { mode, required, targetClass, validTargets: Ref[] }
function targetingHint(state, playerIndex, rule) {
    if (!rule) return { mode: 'none', required: false, targetClass: null, validTargets: [] };
    if (rule.mode !== 'chosen') return { mode: rule.mode, required: false, targetClass: null, validTargets: [] };
    const castable = !rule.castable || rule.castable(state, playerIndex);
    const targets = castable ? legalTargets(state, playerIndex, rule) : [];
    return {
        mode: 'chosen',
        required: rule.kind !== 'battlecry' || targets.length > 0,
        targetClass: rule.targetClass,
        validTargets: targets.map(target => toRef(target, playerIndex))
    };
}

// Pole události s cílem (cardPlayed, spellCast, heroAbilityUsed, triggered)
function targetFields(rule, target, entity) {
    if (!rule) return {};
    if (rule.mode === 'random') return { targetMode: 'random' };
    if (!target) return {};
    return { target: entity(target), targetMode: 'chosen' };
}

module.exports = {
    HERO_MAX_HEALTH,
    CLASSES,
    SPELLS,
    BATTLECRIES,
    ABILITIES,
    RANDOM_SPELLS,
    RANDOM_BATTLECRIES,
    TARGET_CODES,
    cardTargeting,
    abilityTargeting,
    legalTargets,
    checkTarget,
    stillValid,
    targetingHint,
    targetFields,
    toRef,
    findTarget,
    sameTarget
};
