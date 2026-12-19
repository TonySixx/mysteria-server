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

// playCard { cardIndex, destinationIndex?, target? }
// destinationIndex je pozice na stole 0..počet jednotek (včetně, tj. na konec), nebo null
function readPlayCard(game, playerIndex, data) {
    if (!isPlainObject(data)) return null;
    const player = game.players[playerIndex];
    const { cardIndex } = data;
    const destinationIndex = isAbsent(data.destinationIndex) ? null : data.destinationIndex;
    const target = isAbsent(data.target) ? null : data.target;
    if (!isIndex(cardIndex, player.hand.length)) return null;
    if (destinationIndex !== null && !isIndex(destinationIndex, player.field.length + 1)) return null;
    if (!isValidTarget(target)) return null;
    return { cardIndex, destinationIndex, target };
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

module.exports = { readPlayCard, readAttack, readHeroAbility, readLastEventSeq, isValidTarget, MAX_FIELD };
