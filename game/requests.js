// Kontrola žádostí od klienta dřív, než se dostanou k enginu.
//
// Klient může poslat cokoli. Index jako '__proto__' nebo 'length' by v enginu
// sáhl na Array.prototype (a změnil ho pro všechny hry na serveru) nebo na délku
// pole. Proto se každý index ověří jako celé číslo v rozsahu pole a neplatná
// žádost se odmítne celá, dřív než cokoli změní stav, zapíše událost nebo se
// pošle soupeři. Funkce vracejí upravenou žádost, nebo null, když je neplatná.

const SIDE_NAMES = ['self', 'opponent'];

// Nejvíc jednotek na stole jednoho hráče
const MAX_FIELD = 7;

// instanceId je 12 znaků (viz game/events.js); delší řetězec je určitě nesmysl
const MAX_INSTANCE_ID_LENGTH = 64;

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isAbsent = value => value === undefined || value === null;
const isIndex = (value, length) => Number.isInteger(value) && value >= 0 && value < length;
const hasOnlyKeys = (value, allowed) => Object.keys(value).every(key => allowed.includes(key));

// Nepovinný cíl, který zatím engine nečte: { kind: 'hero', owner } nebo
// { kind: 'unit', owner, instanceId }, owner je 'self' nebo 'opponent'
function isValidTarget(target) {
    if (isAbsent(target)) return true;
    if (!isPlainObject(target) || !SIDE_NAMES.includes(target.owner)) return false;
    if (target.kind === 'hero') return hasOnlyKeys(target, ['kind', 'owner']);
    if (target.kind === 'unit') {
        return hasOnlyKeys(target, ['kind', 'owner', 'instanceId'])
            && typeof target.instanceId === 'string'
            && target.instanceId.length > 0
            && target.instanceId.length <= MAX_INSTANCE_ID_LENGTH;
    }
    return false;
}

// playCard { cardIndex, destinationIndex?, target?, requestId? }
// destinationIndex je pozice jednotky na stole 0..7, nebo null (na konec). Klient ji
// počítá ze svého posledního stavu; když mezitím na stole jednotka ubyla, pozice
// za koncem znamená konec stolu (tak to fungovalo vždycky). Kouzla a tajné karty
// pozici nepoužívají, u nich se nekontroluje ani nepředává.
function readPlayCard(game, playerIndex, data) {
    if (!isPlainObject(data)) return null;
    const player = game.players[playerIndex];
    const { cardIndex } = data;
    const target = isAbsent(data.target) ? null : data.target;
    if (!isIndex(cardIndex, player.hand.length)) return null;
    if (!isValidTarget(target)) return null;
    if (player.hand[cardIndex].type !== 'unit') return { cardIndex, destinationIndex: null, target };
    const destinationIndex = isAbsent(data.destinationIndex) ? null : data.destinationIndex;
    if (destinationIndex !== null && !isIndex(destinationIndex, MAX_FIELD + 1)) return null;
    return { cardIndex, destinationIndex: destinationIndex === null ? null : Math.min(destinationIndex, player.field.length), target };
}

// attack { attackerIndex, targetIndex, isHeroTarget }
// Při útoku na hrdinu engine targetIndex nečte; starý klient posílá null, AI 0.
function readAttack(game, playerIndex, data) {
    if (!isPlainObject(data)) return null;
    const { attackerIndex } = data;
    const targetIndex = isAbsent(data.targetIndex) ? null : data.targetIndex;
    const isHeroTarget = isAbsent(data.isHeroTarget) ? false : data.isHeroTarget;
    if (typeof isHeroTarget !== 'boolean') return null;
    if (!isIndex(attackerIndex, game.players[playerIndex].field.length)) return null;
    if (isHeroTarget) {
        if (targetIndex !== null && !isIndex(targetIndex, MAX_FIELD)) return null;
    } else if (!isIndex(targetIndex, game.players[1 - playerIndex].field.length)) {
        return null;
    }
    return { attackerIndex, targetIndex, isHeroTarget };
}

// useHeroAbility: bez dat, nebo { target? }
function readHeroAbility(data) {
    if (isAbsent(data)) return { target: null };
    if (!isPlainObject(data) || !isValidTarget(data.target)) return null;
    return { target: isAbsent(data.target) ? null : data.target };
}

// resync / attemptReconnect { lastEventSeq }: celé číslo, jinak null (rozsah ověří eventsSince)
function readLastEventSeq(data) {
    return isPlainObject(data) && Number.isInteger(data.lastEventSeq) ? data.lastEventSeq : null;
}

// Číslo žádosti, které server vrátí odesílateli v odpovědi (replyTo). Nepovinné:
// { requestId } chybí → undefined; nezáporné celé číslo → číslo; cokoli jiného → NaN
// (žádost je pak neplatná, odpověď půjde bez čísla).
function readRequestId(data) {
    if (!isPlainObject(data) || isAbsent(data.requestId)) return undefined;
    const { requestId } = data;
    return Number.isSafeInteger(requestId) && requestId >= 0 ? requestId : NaN;
}

// emote { emote, requestId? }
function readEmote(data) {
    if (!isPlainObject(data) || typeof data.emote !== 'string') return null;
    return EMOTES.includes(data.emote) ? data.emote : null;
}

// Emoce, které smí hráč poslat soupeři (pevný seznam, klient je ukazuje jako bubliny)
const EMOTES = ['greetings', 'well_played', 'thanks', 'wow', 'oops', 'threaten'];

// ---------------------------------------------------------------------------
// Odmítnutí žádosti: stálý kód pro klienta 2.0 a anglický text

const REJECTIONS = {
    INVALID_REQUEST: 'Invalid request.',
    NOT_YOUR_TURN: 'Not your turn!',
    GAME_OVER: 'The game is over.',
    NOT_ENOUGH_MANA: 'Not enough mana!',
    BOARD_FULL: 'No space on the field!',
    SECRET_ALREADY_ACTIVE: 'You already have this secret active!',
    NO_VALID_TARGET: 'There is no valid target.',
    TARGET_REQUIRED: 'Choose a target.',
    INVALID_TARGET: 'That is not a valid target.',
    UNIT_FROZEN: 'Frozen unit cannot attack!',
    UNIT_CANNOT_ATTACK: 'This unit cannot attack right now!',
    TAUNT_BLOCKS: 'You must attack the Taunt unit first!',
    ABILITY_ALREADY_USED: 'Hero ability already used this turn!',
    EMOTE_UNKNOWN: 'Unknown emote.',
    RATE_LIMITED: 'Too many requests, slow down.'
};

// Odmítnutí { code, text }; text může upřesnit (např. daň Spell Breaker)
const rejection = (code, text = REJECTIONS[code]) => ({ code, text });

module.exports = {
    readPlayCard, readAttack, readHeroAbility, readLastEventSeq, readRequestId, readEmote, isValidTarget,
    MAX_FIELD, EMOTES, REJECTIONS, rejection
};
