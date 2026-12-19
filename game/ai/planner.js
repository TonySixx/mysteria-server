// Plánování celého tahu.
//
// 1. V několika odhadech skrytých informací se paprskovým prohledáváním najdou
//    slibné posloupnosti akcí (plány).
// 2. Nejlepší plány se přehrají v nových odhadech, a pokud to profil obtížnosti
//    chce, odpoví na ně simulovaný soupeř. Vyhrává plán s nejlepším průměrem.
//    Díky novým odhadům AI nespoléhá na plán, kterému při hledání jen přálo štěstí.
//
// Funkce planTurn je generátor: po každých pár krocích se vzdává řízení. Ve hře ji
// pouští společný plánovač (scheduler.js), který střídá všechny hry proti AI a mezi
// krátkými úseky nechá server obsluhovat ostatní. Po termínu (isOutOfTime) výpočet
// skončí co nejdřív s tím nejlepším, co zatím má.

const { performance } = require('node:perf_hooks');
const { withRandom, getRandomCalls } = require('../engineUtils');
const { createRandom, createWorld, getActions, applyAction, endTurn, getSignature, canAttack } = require('./simulator');
const { evaluate, getPotential, DEFAULT_WEIGHTS, WIN } = require('./evaluation');
const { shared } = require('./scheduler');

const MAX_DEPTH = 16;
// Po kolika simulovaných akcích se výpočet vzdá řízení (jeden krok musí být krátký,
// plánovač kontroluje čas jen mezi kroky)
const YIELD_EVERY = 2;

const getPlanKey = plan => plan.map(action =>
    `${action.type}:${action.cardName || action.attackerName || ''}:${action.position ?? ''}:${action.targetName || ''}`
).join('>');

function* searchPlans(world, rng, profile, playerIndex, limit, isOutOfTime) {
    const weights = profile.weights || DEFAULT_WEIGHTS;
    const seen = new Set([getSignature(world, playerIndex)]);
    const finished = [{ plan: [], score: evaluate(world, playerIndex, weights), state: world }];
    let beam = [{ plan: [], state: world, score: 0 }];
    let steps = 0;

    for (let depth = 0; depth < MAX_DEPTH && beam.length > 0; depth++) {
        const next = [];
        for (const node of beam) {
            const actions = getActions(node.state);
            yield;
            for (const action of actions) {
                if (++steps % YIELD_EVERY === 0) yield;
                // První úroveň (každá možná první akce) se prohledá vždy celá
                if (depth > 0 && isOutOfTime()) break;

                const callsBefore = getRandomCalls();
                const state = withRandom(rng, () => applyAction(node.state, action));
                if (!state) continue;
                const isRandom = getRandomCalls() !== callsBefore;

                const plan = [...node.plan, action];
                if (state.gameOver) {
                    if (state.winner === playerIndex && !isRandom) {
                        return [{ plan, score: WIN, state }];
                    }
                    if (state.winner === playerIndex) finished.push({ plan, score: WIN / 2, state });
                    continue;
                }

                const signature = getSignature(state, playerIndex);
                if (seen.has(signature)) continue;
                seen.add(signature);

                let score = evaluate(state, playerIndex, weights);
                if (isRandom) {
                    // Nejistý výsledek hodnotíme průměrem, ne jedním šťastným pokusem
                    yield;
                    for (let i = 0; i < 2; i++) {
                        const other = withRandom(rng, () => applyAction(node.state, action));
                        score += Math.max(-WIN / 100, Math.min(WIN / 100, evaluate(other, playerIndex, weights)));
                    }
                    score /= 3;
                }
                finished.push({ plan, score, state });
                next.push({ plan, state, score: score + getPotential(state, playerIndex, canAttack, weights) });
            }
            if (isOutOfTime()) break;
        }
        if (isOutOfTime()) break;
        beam = next.sort((a, b) => b.score - a.score).slice(0, profile.beamWidth);
    }

    return finished.sort((a, b) => b.score - a.score).slice(0, limit);
}

// Ukončí tah a úzkým paprskem odehraje co nejlepší tah dalšího hráče
function* simulateNextTurn(state, rng, beamWidth, weights, isOutOfTime) {
    const nextState = withRandom(rng, () => endTurn(state));
    if (nextState.gameOver) return nextState;
    yield;

    const [best] = yield* searchPlans(
        nextState, rng, { beamWidth, weights }, nextState.currentPlayer, 1, isOutOfTime
    );
    return best.state;
}

// Přehraje plán v jiném odhadu; akce, které v něm nejdou provést, vynechá
function* replayPlan(world, plan, rng) {
    let state = world;
    for (const [index, action] of plan.entries()) {
        if (state.gameOver) break;
        if (index > 0 && index % YIELD_EVERY === 0) yield;
        state = withRandom(rng, () => applyAction(state, action)) || state;
    }
    return state;
}

/**
 * Naplánuje zbytek tahu.
 * @returns {{ plan: Array, score: number }} prázdný plán znamená konec tahu
 */
function* planTurn(game, playerIndex, catalog, profile, seed, isOutOfTime = () => false) {
    const rng = createRandom(seed);
    const weights = profile.weights || DEFAULT_WEIGHTS;

    // 1. hledání kandidátů
    const candidates = new Map();
    for (let i = 0; i < profile.searchWorlds; i++) {
        if (i > 0 && isOutOfTime()) break;
        const world = withRandom(rng, () => createWorld(game, playerIndex, catalog, rng));
        yield;
        const found = yield* searchPlans(world, rng, profile, playerIndex, profile.candidates, isOutOfTime);
        if (found[0].score === WIN) return { plan: found[0].plan, score: WIN };
        for (const { plan, score } of found) {
            const key = getPlanKey(plan);
            if (!candidates.has(key)) candidates.set(key, { plan, searchScore: score, total: 0, count: 0 });
        }
    }

    let pool = [...candidates.values()]
        .sort((a, b) => b.searchScore - a.searchScore)
        .slice(0, profile.candidates);

    // 2. ověření v nových odhadech; slabší plány průběžně vypadávají
    for (let i = 0; i < profile.evaluationWorlds && pool.length > 1; i++) {
        const worldSeed = Math.floor(rng() * 4294967296);
        for (const candidate of pool) {
            if (isOutOfTime()) break;
            // Všechny plány porovnáváme ve stejném světě a se stejnou náhodou
            const worldRng = createRandom(worldSeed);
            const world = createWorld(game, playerIndex, catalog, worldRng);
            yield;
            let state = yield* replayPlan(world, candidate.plan, worldRng);
            // Odpověď soupeře a případně i vlastní následující tah
            for (const beamWidth of profile.lookahead || []) {
                if (state.gameOver) break;
                state = yield* simulateNextTurn(state, worldRng, beamWidth, weights, isOutOfTime);
            }
            candidate.total += Math.max(-WIN / 100, Math.min(WIN / 100, evaluate(state, playerIndex, weights)));
            candidate.count++;
            yield;
        }
        if (isOutOfTime()) break;
        if (i % 2 === 1) {
            pool.sort((a, b) => b.total / b.count - a.total / a.count);
            pool = pool.slice(0, Math.max(2, Math.ceil(pool.length / 2)));
        }
    }

    const getScore = candidate => candidate.count > 0 ? candidate.total / candidate.count : candidate.searchScore;
    // Došel-li čas uprostřed ověřování, rozhodují jen ověřené plány (skóre ověření
    // a hledání nejsou na stejné stupnici)
    if (pool.some(candidate => candidate.count > 0)) pool = pool.filter(candidate => candidate.count > 0);
    if (profile.noise) {
        // Slabší úrovně plány nehodnotí přesně, takže občas zvolí horší
        for (const candidate of pool) candidate.noise = (rng() + rng() + rng() - 1.5) * profile.noise;
    }
    const best = pool.reduce((a, b) => getScore(b) + (b.noise || 0) > getScore(a) + (a.noise || 0) ? b : a);
    return { plan: best.plan, score: getScore(best) };
}

// Spočítá plán najednou (testy a měření)
function planTurnSync(...args) {
    const generator = planTurn(...args);
    let step = generator.next();
    while (!step.done) step = generator.next();
    return step.value;
}

// Rezerva před časovým limitem obtížnosti na dokončení rozhodnutí po termínu
const deadlineMargin = timeLimit => Math.min(100, timeLimit * 0.1);

// Počítá ve společném plánovači; rozhodnutí je hotové do profile.timeLimit
function planTurnAsync(game, playerIndex, catalog, profile, seed, scheduler = shared) {
    const deadline = performance.now() + profile.timeLimit - deadlineMargin(profile.timeLimit);
    const generator = planTurn(game, playerIndex, catalog, profile, seed, () => performance.now() > deadline);
    return scheduler.run(generator, deadline);
}

module.exports = { planTurn, planTurnSync, planTurnAsync };
