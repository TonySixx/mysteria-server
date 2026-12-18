// Rozdělí hry mezi procesorová jádra. Úloha: { sides: [{ deck, profile }, { deck, profile }], seed }
const { Worker, isMainThread, parentPort } = require('worker_threads');
const os = require('os');

if (!isMainThread) {
    const { playGame, createPlannerPlayer } = require('./arena-lib');
    parentPort.on('message', tasks => {
        parentPort.postMessage(tasks.map(({ sides, seed, tag }) => {
            const startedAt = Date.now();
            try {
                const { winner, turns, game } = playGame(
                    sides.map(side => ({ deck: side.deck, player: createPlannerPlayer(side.profile) })), seed
                );
                return { winner, turns, tag, seed, ms: Date.now() - startedAt, health: game.players.map(p => p.hero.health) };
            } catch (error) {
                return { error: `${error.stack}`, tag, seed };
            }
        }));
    });
}

// Dvě jádra necháváme volná, aby počítač zůstal použitelný
async function runGames(tasks, { workers = Math.max(1, os.cpus().length - 2), batch = 4, timeLimit = Infinity } = {}) {
    const deadline = Date.now() + timeLimit;
    const results = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(workers, Math.ceil(tasks.length / batch)) }, () => new Promise((resolve, reject) => {
        const worker = new Worker(__filename);
        const send = () => {
            if (next >= tasks.length || Date.now() > deadline) return worker.terminate().then(resolve);
            worker.postMessage(tasks.slice(next, next + batch));
            next += batch;
        };
        worker.on('message', done => { results.push(...done); send(); });
        worker.on('error', reject);
        send();
    })));
    return results;
}

// Každé semínko se hraje dvakrát s prohozeným pořadím, aby nerozhodovalo, kdo začíná
function createDuel(a, b, pairs, tag, firstSeed = 1) {
    const tasks = [];
    for (let i = 0; i < pairs; i++) {
        tasks.push({ sides: [a, b], seed: firstSeed + i, tag: { ...tag, first: true } });
        tasks.push({ sides: [b, a], seed: firstSeed + i, tag: { ...tag, first: false } });
    }
    return tasks;
}

// Podíl výher strany A (nerozhodná hra = půl bodu) a směrodatná chyba
function summarize(results) {
    const valid = results.filter(result => !result.error);
    const score = valid.reduce((sum, { winner, tag }) =>
        sum + (winner === null ? 0.5 : (winner === 0) === tag.first ? 1 : 0), 0) / (valid.length || 1);
    return {
        score,
        error: Math.sqrt(score * (1 - score) / (valid.length || 1)),
        games: valid.length,
        failures: results.length - valid.length,
        turns: valid.reduce((sum, result) => sum + result.turns, 0) / (valid.length || 1),
        ms: valid.reduce((sum, result) => sum + result.ms, 0) / (valid.length || 1)
    };
}

module.exports = { runGames, createDuel, summarize };
