// LEGACY: klient 1.x neumí vybrat cíl kouzla, schopnosti ani battlecry. Za něj
// vybere cíl server, stejně jako to dělal 1.x: útočné efekty na „nepřátelskou
// postavu" míří na hrdinu, léčení na vlastního hrdinu (když je zraněný), ostatní
// náhodně z platných cílů. Smazat spolu s podporou klienta 1.x (jediné volání je
// v GameManager.js, hledej legacyTarget).
const { random } = require('./engineUtils');
const T = require('./targeting');

// rule: pravidlo cílení karty nebo schopnosti; vrací Ref z pohledu hráče, nebo null
function legacyAutoTarget(state, playerIndex, rule) {
    if (!rule || rule.mode !== 'chosen') return null;
    if (rule.castable && !rule.castable(state, playerIndex)) return null;
    const targets = T.legalTargets(state, playerIndex, rule);
    if (targets.length === 0) return null;
    const pick = targets.find(target => target.kind === 'hero')
        || targets[Math.floor(random() * targets.length)];
    return T.toRef(pick, playerIndex);
}

// Cíl za klienta 1.x pro kartu z ruky (cardIndex) nebo schopnost hrdiny (cardIndex null)
function legacyTarget(state, playerIndex, cardIndex) {
    const rule = cardIndex === null
        ? T.abilityTargeting(state, playerIndex)
        : T.cardTargeting(state.players[playerIndex].hand[cardIndex]);
    return legacyAutoTarget(state, playerIndex, rule);
}

module.exports = { legacyTarget, legacyAutoTarget };
