// Úrovně obtížnosti. Všechny hrají podle stejných pravidel jako člověk a vidí
// jen to, co by na jejich místě viděl i on. Liší se balíčkem a tím, jak dobře myslí.

const { TUNED_DECKS, SIMPLE_DECKS } = require('./decks');

const DIFFICULTIES = {
    easy: {
        reward: 15,
        decks: SIMPLE_DECKS,
        // Myslí jen na svůj tah a plány hodnotí nepřesně, takže dělá chyby
        profile: { beamWidth: 3, candidates: 6, searchWorlds: 1, evaluationWorlds: 0, noise: 6, timeLimit: 500 }
    },
    medium: {
        reward: 25,
        decks: TUNED_DECKS,
        // Hraje svůj tah dobře, ale nepřemýšlí nad odpovědí soupeře
        profile: { beamWidth: 6, candidates: 6, searchWorlds: 1, evaluationWorlds: 0, noise: 3.5, timeLimit: 800 }
    },
    hard: {
        reward: 40,
        decks: TUNED_DECKS,
        // Každý plán prověří proti nejlepším odpovědím, které může soupeř mít
        profile: { beamWidth: 12, candidates: 10, searchWorlds: 2, evaluationWorlds: 12, lookahead: [2], timeLimit: 1800 }
    }
};

const DEFAULT_DIFFICULTY = 'medium';

// Starší verze klienta obtížnost neposílá
function resolveDifficulty(name) {
    return Object.prototype.hasOwnProperty.call(DIFFICULTIES, name) ? name : DEFAULT_DIFFICULTY;
}

module.exports = { DIFFICULTIES, DEFAULT_DIFFICULTY, resolveDifficulty };
