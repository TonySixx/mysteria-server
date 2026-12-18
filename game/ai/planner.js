// Plánování celého tahu.
//
// 1. V několika odhadech skrytých informací se paprskovým prohledáváním najdou
//    slibné posloupnosti akcí (plány).
// 2. Nejlepší plány se přehrají v nových odhadech, a pokud to profil obtížnosti
//    chce, odpoví na ně simulovaný soupeř. Vyhrává plán s nejlepším průměrem.
//    Díky novým odhadům AI nespoléhá na plán, kterému při hledání jen přálo štěstí.
//
// Funkce planTurn je generátor: pravidelně se vzdává řízení, aby výpočet
// neblokoval ostatní hry na serveru.

const { withRandom, getRandomCalls } = require('../engineUtils');
const { createRandom, createWorld, getActions, applyAction, endTurn, getSignature, canAttack } = require('./simulator');
const { evaluate, getPotential, DEFAULT_WEIGHTS, WIN } = require('./evaluation');

const MAX_DEPTH = 16;
const YIELD_EVERY = 24;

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
            for (const action of getActions(node.state)) {
                if (++steps % YIELD_EVERY === 0) yield;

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

    const [best] = yield* searchPlans(
        nextState, rng, { beamWidth, weights }, nextState.currentPlayer, 1, isOutOfTime
    );
    return best.state;
}

// Přehraje plán v jiném odhadu; akce, které v něm nejdou provést, vynechá
function replayPlan(world, plan, rng) {
    let state = world;
    for (const action of plan) {
        if (state.gameOver) break;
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
            // Všechny plány porovnáváme ve stejném světě a se stejnou náhodou
            const worldRng = createRandom(worldSeed);
            const world = createWorld(game, playerIndex, catalog, worldRng);
            let state = replayPlan(world, candidate.plan, worldRng);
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

// Počítá po krátkých úsecích, mezi kterými server obsluhuje ostatní hry
async function planTurnAsync(game, playerIndex, catalog, profile, seed) {
    const deadline = Date.now() + profile.timeLimit;
    const generator = planTurn(game, playerIndex, catalog, profile, seed, () => Date.now() > deadline);
    let sliceEnd = Date.now() + 10;
    let step = generator.next();
    while (!step.done) {
        if (Date.now() > sliceEnd) {
            await new Promise(resolve => setImmediate(resolve));
            sliceEnd = Date.now() + 10;
        }
        step = generator.next();
    }
    return step.value;
}

module.exports = { planTurn, planTurnSync, planTurnAsync };
