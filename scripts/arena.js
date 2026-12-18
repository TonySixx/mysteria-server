// Měření síly AI: npm run ai:arena -- [levels | balance] [sekundy]
//   levels  - o kolik je každá obtížnost silnější než ta nižší
//   balance - vzájemné zápasy balíčků střední a těžké obtížnosti
const { runGames, createDuel, summarize } = require('./arena-pool');
const { DIFFICULTIES } = require('../game/ai/difficulties');
const { HEROES } = require('../game/ai/heroes');

const heroes = Object.keys(HEROES);
const [mode = 'levels', seconds = '55'] = process.argv.slice(2);
const options = { timeLimit: Number(seconds) * 1000, batch: 2 };
const percent = value => `${(value * 100).toFixed(1)} %`;
const side = (level, hero) => ({ deck: DIFFICULTIES[level].decks[hero], profile: DIFFICULTIES[level].profile });

function reportFailures(results) {
    const failures = results.filter(result => result.error);
    if (failures.length > 0) {
        console.error(`${failures.length} her skončilo chybou, první:`, failures[0].error);
        process.exitCode = 1;
    }
}

async function compareLevels() {
    const pairs = [['hard', 'medium'], ['medium', 'easy'], ['hard', 'easy']];
    const tasks = [];
    for (let i = 0; i < 400; i++) {
        pairs.forEach(([a, b], pair) => {
            // Hry s lehkou obtížností jsou jednoznačné, stačí jich méně
            if (pair > 0 && i % 2 === 1) return;
            tasks.push(...createDuel(side(a, heroes[i % 6]), side(b, heroes[(i * 5 + Math.floor(i / 6)) % 6]), 1, { pair }, i + 1));
        });
    }
    const results = await runGames(tasks, options);
    pairs.forEach(([a, b], pair) => {
        const summary = summarize(results.filter(result => result.tag.pair === pair));
        console.log(`${a} proti ${b}: ${percent(summary.score)} ± ${percent(summary.error)} (${summary.games} her, ${summary.turns.toFixed(1)} tahů)`);
    });
    reportFailures(results);
}

async function compareDecks() {
    const tasks = [];
    for (let i = 0; i < 2000; i++) {
        heroes.forEach((a, x) => heroes.slice(x + 1).forEach(b => {
            tasks.push(...createDuel(side('medium', a), side('medium', b), 1, { a, b }, i + 1));
        }));
    }
    const results = await runGames(tasks, options);
    for (const hero of heroes) {
        const scores = heroes.filter(other => other !== hero).map(other => {
            const asA = results.filter(({ tag }) => tag.a === hero && tag.b === other);
            return asA.length > 0
                ? summarize(asA).score
                : 1 - summarize(results.filter(({ tag }) => tag.a === other && tag.b === hero)).score;
        });
        console.log(hero.padEnd(10), percent(scores.reduce((sum, score) => sum + score, 0) / scores.length));
    }
    console.log(`celkem ${results.length} her`);
    reportFailures(results);
}

(mode === 'balance' ? compareDecks() : compareLevels()).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
