const { UnitCard, SpellCard, SecretCard } = require('./CardClasses');
const { uniqueId } = require('./engineUtils');

// Kdy se která tajná karta spouští
const SECRET_TRIGGERS = {
    'Counterspell': 'spell_played',
    'Spell Reflector': 'spell_played',
    'Ambush': 'unit_played',
    'Phantom Mirage': 'unit_played',
    'Explosive Trap': 'hero_attack',
    'Soul Guardian': 'hero_attack'
};

// Vytvoří herní kartu z řádku databázové tabulky cards
function createCardFromRow(row, id = uniqueId('card')) {
    if (row.type === 'unit') {
        return new UnitCard(id, row.name, row.mana_cost, row.attack, row.health, row.effect, row.image, row.rarity);
    }
    if (row.type === 'secret') {
        return new SecretCard(id, row.name, row.mana_cost, row.effect, row.image, row.rarity, SECRET_TRIGGERS[row.name] || '');
    }
    return new SpellCard(id, row.name, row.mana_cost, row.effect, row.image, row.rarity);
}

const createCoin = () => new SpellCard(uniqueId('coin'), 'The Coin', 0, 'Gain 1 Mana Crystal', 'coinImage');

const createHandOfFate = () => new SpellCard(
    uniqueId('handOfFate'),
    'Hand of Fate',
    0,
    'Redraw hand when played, otherwise becomes Fate Token.',
    'handOfFate',
    'legendary'
);

module.exports = { createCardFromRow, createCoin, createHandOfFate, SECRET_TRIGGERS };
