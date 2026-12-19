// Karty, se kterými AI pracuje. Ve hře se berou z databáze, aby měla AI vždy
// stejné hodnoty karet jako hráči. Uložený snímek slouží testům a jako záloha,
// když databáze neodpovídá.

const snapshot = require('./cardSnapshot.json');

// Karty, které zkušení hráči do balíčku spíš nedávají (nejslabší polovina podle
// měření v aréně). Při odhadu soupeřovy ruky s nimi AI nepočítá.
const RARELY_PLAYED = new Set([
    'Ancient Colossus',
    'Aggressive Warrior', 'Ambush', 'Ancient Guardian', 'Arcane Explosion', 'Arcane Guardian',
    'Arcane Intellect', 'Arcane Protector', 'Arcane Scholar', 'Arcane Storm', 'Arcane Summoner', 'Battle Cry',
    'Battle Mage', 'Blind Assassin', 'Chaos Imp', 'Chaos Lord', 'Counterspell', 'Divine Formation',
    'Echo Warrior', 'Elven Commander', 'Eternal Wanderer', 'Explosive Trap', 'Fire Dragon', 'Fireball',
    'Frost Giant', 'Frost Overseer', 'Frost Warden', 'Frostbolt', 'Glacial Burst', 'Healing Acolyte',
    'Healing Sentinel', 'Healing Touch', 'Hellfire', 'Holy Nova', 'Holy Strike', 'Legion Commander',
    'Light Champion', 'Lightning Bolt', 'Lone Protector', 'Magic Arrows', 'Mana Collector', 'Mana Fusion',
    'Mana Golem', 'Mana Leech', 'Mass Dispel', 'Mass Fortification', 'Mind Copy', 'Mind Mimic', 'Mind Theft',
    'Mirror Image', 'Mystic Reversal', 'Phantom Mirage', 'Polymorph Wave', 'Runic Warden', 'Sacred Dragon',
    'Sacrifice Pact', 'Shadow Priest', 'Shield Breaker', 'Silence Assassin', 'Sleeping Giant',
    'Soothing Return', 'Soul Collector', 'Soul Guardian', 'Soul Harvester', 'Source Healing', 'Spell Breaker',
    'Spell Reflector', 'Spell Weaver', 'Spirit Healer', 'Stone Guardian', 'Taunt Collector', 'Time Weaver',
    'Twilight Guardian', 'Unity Strike', 'Wisdom Seeker', 'Wolf Warrior'
]);

function buildCatalog(rows) {
    return {
        byName: new Map(rows.map(row => [row.name, row])),
        secrets: rows.filter(row => row.type === 'secret'),
        sampling: rows.filter(row => row.type !== 'secret' && !RARELY_PLAYED.has(row.name))
    };
}

const snapshotCatalog = buildCatalog(snapshot);

const REFRESH_INTERVAL = 10 * 60 * 1000;
let cached = null;
let cachedAt = 0;

// getCards: async () => řádky tabulky cards (catalogProvider.getCards z GameManageru)
async function loadCatalog(getCards) {
    if (cached && Date.now() - cachedAt < REFRESH_INTERVAL) return cached;
    try {
        const data = await getCards();
        if (!Array.isArray(data)) throw new Error('karty nepřišly jako seznam');
        const missing = snapshot.filter(row => !data.some(card => card.name === row.name));
        if (missing.length > 0) {
            throw new Error(`v databázi chybí karty: ${missing.map(row => row.name).join(', ')}`);
        }
        cached = buildCatalog(data);
        cachedAt = Date.now();
        return cached;
    } catch (error) {
        console.error('AI: karty z databáze se nepodařilo načíst, používám uložené hodnoty:', error.message);
        return cached || snapshotCatalog;
    }
}

module.exports = { loadCatalog, snapshotCatalog, buildCatalog };
