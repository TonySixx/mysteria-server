// Události hry pro klienta: co se ve hře stalo a v jakém pořadí.
//
// Engine zapisuje události do state.eventLog (instance EventLog). Když stav
// eventLog nemá (simulace AI, testy enginu), zápis nic nestojí a nic nedělá.
//
// Událost se ukládá jednou pro oba hráče. Hráč (Side) a karta (CardView) jsou
// v ní uložené jako značky; teprve projectEvent() z nich pro konkrétního
// hráče udělá 'self' / 'opponent' a kartu, kterou smí vidět, nebo jen její rub.
// Popis všech událostí je v docs/PROTOCOL.md.

const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Identita karet
//
// instanceId je náhodný, aby z něj nešlo nic vyčíst (pořadí vzniku karet by
// prozradilo, které karty v balíčku patří k sobě). Nepoužívá engineUtils.random,
// aby neovlivnil simulace AI ani opakovatelnost her.

// Náhodné znaky se generují po dávkách: 9 bajtů = přesně 12 znaků base64url,
// takže dávku jde zakódovat najednou a rozřezat (karty vznikají i v simulacích AI).
const ID_LENGTH = 12;
const IDS_PER_BATCH = 512;
let idPool = '';
let idOffset = 0;
let idsSuspended = false;

function createInstanceId() {
    if (idsSuspended) return null;
    if (idOffset >= idPool.length) {
        idPool = crypto.randomBytes(IDS_PER_BATCH * 9).toString('base64url');
        idOffset = 0;
    }
    const id = idPool.slice(idOffset, idOffset + ID_LENGTH);
    idOffset += ID_LENGTH;
    return id;
}

// Karty vytvořené uvnitř fn dostanou instanceId null. Jen pro karty, které si AI
// při plánování domýšlí (soupeřova ruka, balíček a tajné karty): do skutečné hry
// ani k hráči se nikdy nedostanou a simulace bez eventLog identitu nečte.
// fn musí být synchronní, jinak by bez identity vznikly i karty jiných her.
function withoutInstanceIds(fn) {
    const previous = idsSuspended;
    idsSuspended = true;
    try {
        return fn();
    } finally {
        idsSuspended = previous;
    }
}

// ---------------------------------------------------------------------------
// Značky, které se mění podle toho, kdo se dívá

class Side {
    constructor(index) {
        this.index = index;
    }
}
const SIDES = [new Side(0), new Side(1)];

// Kdo kartu uvidí:
//   public         - oba hráči celou kartu
//   owner          - vlastník celou kartu, soupeř jen rub ({ instanceId, hidden })
//   ownerAnonymous - oba vidí, co je to za kartu, soupeř ale bez instanceId
//                    (karta míří do balíčku, kde ji nesmí jít sledovat)
class CardView {
    constructor(data, owner, visibility, hints) {
        this.data = data;
        this.owner = owner;
        this.visibility = visibility;
        this.hints = hints;
    }

    project(viewer) {
        if (this.visibility === 'public' || viewer === this.owner) return { ...this.data };
        if (this.visibility === 'ownerAnonymous') return { ...this.data, instanceId: null };
        return { instanceId: this.data.instanceId, hidden: true, ...this.hints };
    }
}

function cardData(card) {
    const data = {
        instanceId: card.instanceId,
        name: card.name,
        type: card.type,
        manaCost: card.manaCost,
        effect: card.effect,
        image: card.image,
        rarity: card.rarity
    };
    if (card.type === 'unit') {
        data.attack = card.attack;
        data.health = card.health;
        data.maxHealth = card.maxHealth;
        data.hasTaunt = Boolean(card.hasTaunt);
        data.hasDivineShield = Boolean(card.hasDivineShield);
        data.frozen = Boolean(card.frozen);
        // Vlastnosti, které si jednotka nastaví při vyložení (Cursed Warrior, Blind Assassin)
        data.isCursed = Boolean(card.isCursed);
        data.isBlind = Boolean(card.isBlind);
    }
    return data;
}

const cardView = (card, owner, visibility = 'public', hints) => new CardView(cardData(card), owner, visibility, hints);

// Odkazy na objekty ve hře
const unitEntity = (unit, owner) => ({ kind: 'unit', instanceId: unit.instanceId, owner: SIDES[owner] });
const heroEntity = owner => ({ kind: 'hero', owner: SIDES[owner] });
const cardEntity = (card, owner) => ({ kind: 'card', instanceId: card.instanceId, owner: SIDES[owner] });

function projectEvent(value, viewer) {
    if (value === null || typeof value !== 'object') return value;
    if (value instanceof Side) return value.index === viewer ? 'self' : 'opponent';
    if (value instanceof CardView) return value.project(viewer);
    if (Array.isArray(value)) return value.map(item => projectEvent(item, viewer));
    const result = {};
    for (const key of Object.keys(value)) {
        if (key === 'targetKeys') continue;
        result[key] = projectEvent(value[key], viewer);
    }
    return result;
}

// ---------------------------------------------------------------------------
// Cíle efektů
//
// Události, které něco spouštějí (kouzlo, schopnost hrdiny, schopnost jednotky,
// tajná karta), nesou seznam targets: všechny jednotky a hrdiny, na které jejich
// účinky dopadly, i když cíl vybrala náhoda. Doplňuje se průběžně, jak engine
// zapisuje účinky se stejným zdrojem (source). Až si hráč bude cíle vybírat sám,
// formát se nezmění.

// Událost začínající novou akci hráče; spouštěče z dřívějších akcí se uzavřou
const ACTION_ROOTS = new Set(['gameStarted', 'turnEnded', 'turnStarted', 'cardPlayed', 'attackDeclared', 'heroAbilityUsed']);

// Pole s cílem u událostí, které na něco dopadají
const TARGET_FIELDS = {
    damage: 'target',
    heal: 'target',
    statsChanged: 'unit',
    keywordGained: 'unit',
    keywordLost: 'unit',
    divineShieldBroken: 'unit',
    controlChanged: 'unit',
    unitTransformed: 'unit',
    unitReturnedToHand: 'unit',
    spellCountered: 'card'
};

const entityKey = ref => (ref.kind === 'hero' ? `hero:${ref.owner.index}` : `${ref.kind}:${ref.instanceId}`);

// Klíč spouštěče, podle kterého se k němu přiřadí účinky
function causeKey(entry) {
    switch (entry.type) {
        case 'spellCast': return `card:${entry.card.data.instanceId}`;
        case 'secretTriggered': return `card:${entry.secret.data.instanceId}`;
        case 'heroAbilityUsed': return `hero:${entry.player.index}`;
        case 'triggered': return entityKey(entry.source);
        default: return null;
    }
}

function targetsOf(entry) {
    if (entry.type === 'heroHealthSwapped') return entry.heroes.map(item => item.hero);
    const field = TARGET_FIELDS[entry.type];
    return field && entry[field] ? [entry[field]] : [];
}

// ---------------------------------------------------------------------------
// Záznam událostí jedné hry

class EventLog {
    constructor() {
        this.entries = [];
        // Poslední událost, kterou už hráč 0 / 1 dostal
        this.cursors = [0, 0];
        // Jednotky, jejichž smrt už byla ohlášena
        this.dead = new WeakSet();
        // Zahraná kouzla, která engine drží v ruce, dokud se nevyhodnotí
        this.limbo = new WeakSet();
        // Otevřené spouštěče aktuální akce podle klíče zdroje
        this.causes = new Map();
    }

    get head() {
        return this.entries.length;
    }

    push(type, fields) {
        const entry = { seq: this.entries.length + 1, type, ...fields };
        this.entries.push(entry);
        if (ACTION_ROOTS.has(type)) this.causes.clear();
        const key = causeKey(entry);
        if (key) {
            entry.targets = [];
            entry.targetKeys = new Set();
            this.causes.set(key, entry);
        } else if (entry.source) {
            const cause = this.causes.get(entityKey(entry.source));
            if (cause) {
                for (const target of targetsOf(entry)) {
                    const targetKey = entityKey(target);
                    if (cause.targetKeys.has(targetKey)) continue;
                    cause.targetKeys.add(targetKey);
                    cause.targets.push(target);
                }
            }
        }
        return entry;
    }

    // Události s seq > afterSeq z pohledu hráče
    since(afterSeq, viewer) {
        return this.entries.slice(Math.max(0, afterSeq)).map(entry => projectEvent(entry, viewer));
    }

    // Události, které hráč ještě nedostal; posune jeho kurzor na konec
    take(viewer) {
        const events = this.since(this.cursors[viewer], viewer);
        this.cursors[viewer] = this.head;
        return events;
    }
}

// ---------------------------------------------------------------------------
// Pomůcky pro engine. Všechny nic nedělají, když stav nemá eventLog.
// Volají se až po změně stavu a výsledné hodnoty čtou ze stavu.

function record(state, type, fields) {
    const log = state.eventLog;
    if (log) log.push(type, fields);
}

function ownerOf(state, unit) {
    for (let index = 0; index < state.players.length; index++) {
        if (state.players[index].field.includes(unit)) return index;
    }
    return -1;
}

const resolveOwner = (state, unit, owner) => (owner === undefined || owner === null || owner < 0 ? ownerOf(state, unit) : owner);

const isDead = (state, unit) => Boolean(state.eventLog && state.eventLog.dead.has(unit));

// Pozice jednotky po odebrání jednotek, jejichž smrt už byla ohlášena
function boardPosition(state, field, unit) {
    let position = 0;
    for (const other of field) {
        if (other === unit) return position;
        if (other && !state.eventLog.dead.has(other)) position++;
    }
    return position;
}

// Pozice karty v ruce, jak ji vidí klient (bez zahraných kouzel, která ještě leží v ruce enginu)
function handPosition(state, hand, card) {
    let position = 0;
    for (const other of hand) {
        if (other === card) return position;
        if (!state.eventLog.limbo.has(other)) position++;
    }
    return -1;
}

function unitRef(state, unit, owner) {
    return unitEntity(unit, resolveOwner(state, unit, owner));
}

// Schopnost jednotky se právě spustila; její účinky následují hned za touto událostí
// extra: u battlecry zvolený cíl (target, targetMode), viz game/targeting.js
function triggered(state, unit, owner, trigger, extra) {
    if (!state.eventLog) return;
    const resolved = resolveOwner(state, unit, owner);
    state.eventLog.push('triggered', {
        source: unitEntity(unit, resolved),
        name: unit.name,
        trigger,
        ...extra
    });
}

function heroDamaged(state, owner, amount, source, extra) {
    if (!state.eventLog || !(amount > 0)) return;
    const health = state.players[owner].hero.health;
    state.eventLog.push('damage', {
        target: heroEntity(owner), amount, health, lethal: health <= 0, source: source || null, ...extra
    });
}

function heroHealed(state, owner, before, source) {
    if (!state.eventLog) return;
    const health = state.players[owner].hero.health;
    if (health <= before) return;
    state.eventLog.push('heal', { target: heroEntity(owner), amount: health - before, health, source: source || null });
}

// Zranění jednotky; smrt ohlašuje až unitDeath(), aby šlo nejdřív ukázat oba zásahy
function unitDamaged(state, unit, owner, amount, source, extra) {
    if (!state.eventLog || !(amount > 0) || isDead(state, unit)) return;
    state.eventLog.push('damage', {
        target: unitRef(state, unit, owner), amount, health: unit.health, lethal: unit.health <= 0, source: source || null, ...extra
    });
}

function unitHealed(state, unit, owner, before, source) {
    if (!state.eventLog || unit.health <= before || isDead(state, unit)) return;
    state.eventLog.push('heal', { target: unitRef(state, unit, owner), amount: unit.health - before, health: unit.health, source: source || null });
}

function unitDeath(state, unit, owner, cause = 'damage') {
    const log = state.eventLog;
    if (!log || !unit || unit.health > 0 || log.dead.has(unit)) return;
    const resolved = resolveOwner(state, unit, owner);
    log.dead.add(unit);
    log.push('unitDied', { unit: unitEntity(unit, resolved), card: cardView(unit, resolved), cause });
}

// Ohlásí smrt všech jednotek s nulovým zdravím, které ještě ohlášené nejsou
function sweepDeaths(state) {
    if (!state.eventLog) return;
    state.players.forEach((player, owner) => {
        for (const unit of player.field) {
            if (unit && unit.health <= 0) unitDeath(state, unit, owner, 'destroyed');
        }
    });
}

function shieldBroken(state, unit, owner, source) {
    if (!state.eventLog || isDead(state, unit)) return;
    state.eventLog.push('divineShieldBroken', { unit: unitRef(state, unit, owner), source: source || null });
}

// before: [attack, health, maxHealth] před změnou
function statsChanged(state, unit, owner, attack, health, maxHealth, source, reason = 'buff') {
    if (!state.eventLog || isDead(state, unit)) return;
    if (unit.attack === attack && unit.health === health && unit.maxHealth === maxHealth) return;
    state.eventLog.push('statsChanged', {
        unit: unitRef(state, unit, owner),
        attack: unit.attack,
        health: unit.health,
        maxHealth: unit.maxHealth,
        attackDelta: unit.attack - attack,
        healthDelta: unit.health - health,
        reason,
        source: source || null
    });
}

const KEYWORD_FLAGS = { taunt: 'hasTaunt', divineShield: 'hasDivineShield', frozen: 'frozen' };

// Klíčové slovo se změnilo z hadBefore na aktuální hodnotu. S reapplied se hlásí
// i opakované použití (nové zmražení už zmražené jednotky obnoví jeho délku).
function keywordChanged(state, unit, owner, keyword, hadBefore, source, reapplied = false) {
    if (!state.eventLog || isDead(state, unit)) return;
    const has = Boolean(unit[KEYWORD_FLAGS[keyword]]);
    if (has === Boolean(hadBefore) && !(has && reapplied)) return;
    state.eventLog.push(has ? 'keywordGained' : 'keywordLost', {
        unit: unitRef(state, unit, owner),
        keyword,
        ...(has && hadBefore ? { refreshed: true } : {}),
        source: source || null
    });
}

function freezeApplied(state, unit, owner, hadBefore, source) {
    keywordChanged(state, unit, owner, 'frozen', hadBefore, source, true);
}

function manaChanged(state, owner, before, reason, source, force = false) {
    if (!state.eventLog) return;
    const player = state.players[owner];
    if (player.mana === before && !force) return;
    state.eventLog.push('manaChanged', {
        player: SIDES[owner],
        mana: player.mana,
        maxMana: player.maxMana,
        delta: player.mana - before,
        overloaded: player.overloadedMana || 0,
        reason,
        source: source || null
    });
}

// Karta vzatá z balíčku: skončila v ruce, nebo shořela, protože ruka byla plná
function cardTaken(state, owner, card, source) {
    if (!state.eventLog || !card) return;
    const player = state.players[owner];
    const handIndex = handPosition(state, player.hand, card);
    if (handIndex === -1) {
        state.eventLog.push('cardBurned', {
            player: SIDES[owner], card: cardView(card, owner, 'owner'), deckSize: player.deck.length, source: source || null
        });
    } else {
        state.eventLog.push('cardDrawn', {
            player: SIDES[owner], card: cardView(card, owner, 'owner'), handIndex, deckSize: player.deck.length, source: source || null
        });
    }
}

// Nová karta v ruce, která nepochází z balíčku
function cardAddedToHand(state, owner, card, reason, source, visibility = 'public') {
    if (!state.eventLog) return;
    const player = state.players[owner];
    state.eventLog.push('cardAddedToHand', {
        player: SIDES[owner], card: cardView(card, owner, visibility), handIndex: handPosition(state, player.hand, card), reason, source: source || null
    });
}

function cardsShuffledIntoDeck(state, owner, cards, source) {
    if (!state.eventLog || cards.length === 0) return;
    state.eventLog.push('cardsShuffledIntoDeck', {
        player: SIDES[owner],
        cards: cards.map(card => cardView(card, owner, 'ownerAnonymous')),
        deckSize: state.players[owner].deck.length,
        source: source || null
    });
}

function unitSummoned(state, unit, owner, reason, source) {
    if (!state.eventLog) return;
    const field = state.players[owner].field;
    return state.eventLog.push('unitSummoned', {
        player: SIDES[owner],
        unit: cardView(unit, owner),
        position: boardPosition(state, field, unit),
        reason,
        source: source || null
    });
}

module.exports = {
    createInstanceId,
    withoutInstanceIds,
    EventLog,
    SIDES,
    CardView,
    cardData,
    cardView,
    unitEntity,
    heroEntity,
    cardEntity,
    projectEvent,
    record,
    ownerOf,
    isDead,
    boardPosition,
    handPosition,
    unitRef,
    triggered,
    heroDamaged,
    heroHealed,
    unitDamaged,
    unitHealed,
    unitDeath,
    sweepDeaths,
    shieldBroken,
    statsChanged,
    keywordChanged,
    freezeApplied,
    manaChanged,
    cardTaken,
    cardAddedToHand,
    cardsShuffledIntoDeck,
    unitSummoned
};
