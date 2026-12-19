// Společný plánovač výpočtů AI pro celý proces.
//
// Každá hra proti AI plánuje tah jako generátor (planner.js), který se často vzdává
// řízení. Plánovač je všechny střídá v jednom úseku za průchod smyčkou událostí a
// za ten úsek spotřebuje nejvýš budgetMs práce dohromady (ne za každou hru), takže
// zprávy hráčů a časovače čekají nejvýš tak dlouho, ať běží her kolik chce. Víc
// souběžných her tak znamená mělčí hledání (každá dostane menší díl času do svého
// termínu), ne pomalejší server.
//
// Pořadí: hry po termínu (dokončují rozhodnutí, aby ho nepřetáhly) dostanou přednost,
// nejdřív ta s nejstarším termínem; ostatní se střídají po quantumMs.

const { performance } = require('node:perf_hooks');

const BUDGET_MS = 16;   // práce AI za jeden průchod smyčkou událostí, všechny hry dohromady
const QUANTUM_MS = 4;   // jedna hra v kuse, pak přijde na řadu další

// Doba úseku: nejmenší z času na hodinách a času procesoru. Na vytíženém stroji
// hodiny běží i ve chvílích, kdy proces procesor nedostal; čas procesoru je na
// Windows zaokrouhlený na tiky (15,6 ms). Menší z obou je blíž skutečné práci.
const cpuMs = since => {
    const used = process.cpuUsage(since);
    return (used.user + used.system) / 1000;
};

class AIScheduler {
    constructor({ budgetMs = BUDGET_MS, quantumMs = QUANTUM_MS, now = () => performance.now(), defer = setImmediate } = {}) {
        this.budgetMs = budgetMs;
        this.quantumMs = quantumMs;
        this.now = now;
        this.defer = defer;
        this.jobs = [];
        this.cursor = 0;
        this.scheduled = false;
        this.resetStats();
    }

    // Spustí generátor; deadline (podle now()) určuje jen pořadí, výpočet sám hlídá
    // svůj čas. Vrací Promise s výsledkem generátoru.
    run(generator, deadline = Infinity) {
        return new Promise((resolve, reject) => {
            this.jobs.push({ generator, deadline, resolve, reject });
            this.wake();
        });
    }

    get pending() {
        return this.jobs.length;
    }

    resetStats() {
        // longestSliceMs: nejdelší úsek bez přerušení (min. z hodin a procesoru, viz cpuMs)
        this.stats = { turns: 0, longestSliceMs: 0, longestWallMs: 0 };
    }

    wake() {
        if (this.scheduled || this.jobs.length === 0) return;
        this.scheduled = true;
        this.defer(() => this.turn());
    }

    // Jeden úsek: nejvýš budgetMs práce, pak zpět do smyčky událostí
    turn() {
        this.scheduled = false;
        const start = this.now();
        const cpuStart = process.cpuUsage();
        const end = start + this.budgetMs;
        while (this.jobs.length > 0) {
            const now = this.now();
            if (now >= end) break;
            this.step(this.pick(now), Math.min(end, now + this.quantumMs));
        }
        const wall = this.now() - start;
        this.stats.turns++;
        this.stats.longestWallMs = Math.max(this.stats.longestWallMs, wall);
        this.stats.longestSliceMs = Math.max(this.stats.longestSliceMs, Math.min(wall, cpuMs(cpuStart)));
        this.wake();
    }

    // Hra po termínu s nejstarším termínem, jinak další v řadě
    pick(now) {
        let late = null;
        for (const job of this.jobs) {
            if (job.deadline <= now && (!late || job.deadline < late.deadline)) late = job;
        }
        if (late) return late;
        if (this.cursor >= this.jobs.length) this.cursor = 0;
        return this.jobs[this.cursor++];
    }

    step(job, until) {
        try {
            do {
                const result = job.generator.next();
                if (result.done) {
                    this.remove(job);
                    job.resolve(result.value);
                    return;
                }
            } while (this.now() < until);
        } catch (error) {
            this.remove(job);
            job.reject(error);
        }
    }

    remove(job) {
        const index = this.jobs.indexOf(job);
        if (index === -1) return;
        this.jobs.splice(index, 1);
        if (index < this.cursor) this.cursor--;
    }
}

// Jeden pro celý proces (všechny hry proti AI)
const shared = new AIScheduler();

module.exports = { AIScheduler, shared, BUDGET_MS, QUANTUM_MS };
