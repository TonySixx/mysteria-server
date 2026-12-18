// Společné pomůcky herního enginu.
//
// Náhoda jde přes jedno místo, aby ji AI mohla při simulaci tahů nahradit
// vlastním (opakovatelným) generátorem a neovlivnila tím skutečnou hru.

let randomSource = Math.random;
let randomCalls = 0;

function random() {
    randomCalls++;
    return randomSource();
}

// Spustí synchronní funkci s jiným zdrojem náhody a pak vše vrátí zpět.
function withRandom(source, fn) {
    const previous = randomSource;
    randomSource = source;
    try {
        return fn();
    } finally {
        randomSource = previous;
    }
}

// Počet použití náhody; AI podle něj pozná, že výsledek akce není jistý.
function getRandomCalls() {
    return randomCalls;
}

let idCounter = 0;

// Samotné Date.now() nestačí: dvě karty vzniklé ve stejné milisekundě by měly stejné ID.
function uniqueId(prefix) {
    idCounter = (idCounter + 1) % Number.MAX_SAFE_INTEGER;
    return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

// Fisher-Yates; sort(() => Math.random() - 0.5) karty nemíchá rovnoměrně.
function shuffle(cards, source = random) {
    const result = [...cards];
    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(source() * (i + 1));
        [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
}

// Podrobné logy enginu se zapínají proměnnou DEBUG_GAME=1.
const debugLog = process.env.DEBUG_GAME === '1' ? console.log.bind(console) : () => {};

module.exports = { random, withRandom, getRandomCalls, uniqueId, shuffle, debugLog };
