// Hrdinové, za které AI hraje (odpovídá tabulce heroes)
const HEROES = {
    fireMage: { id: 1, name: 'Fire Mage', ability_name: 'Fireblast', ability_description: 'Deal 2 damage to enemy hero', ability_cost: 2, image: 'mage' },
    priest: { id: 2, name: 'Priest', ability_name: 'Lesser Heal', ability_description: 'Restore 2 health to your hero', ability_cost: 2, image: 'priest' },
    seer: { id: 3, name: 'Seer', ability_name: 'Fortune Draw', ability_description: 'Draw a random card from your deck', ability_cost: 2, image: 'seer' },
    defender: { id: 4, name: 'Defender', ability_name: 'Protect', ability_description: 'Give a random friendly minion Taunt', ability_cost: 2, image: 'defender' },
    warrior: { id: 5, name: 'Warrior', ability_name: 'Battle Command', ability_description: 'Give a random friendly minion +1 Attack', ability_cost: 2, image: 'warrior' },
    frostMage: { id: 6, name: 'Frost Mage', ability_name: 'Frost Nova', ability_description: 'Freeze a random enemy minion', ability_cost: 2, image: 'frostmage' }
};

module.exports = { HEROES };
