// Balíčky AI. Platí pro ně stejná pravidla jako pro hráče: 30 karet,
// nejvýš 2 kopie jedné karty a legendární karta jen jednou (hlídají to testy).
//
// Sílu a vyváženost měří `npm run ai:arena`. Karty jsou po řádcích podle ceny.

// Pro střední a těžkou obtížnost: doladěné na desítkách tisíc her AI proti AI
const TUNED_DECKS = {
    fireMage: {
        hero: 'fireMage',
        cards: {
            'Desperate Scout': 2,
            'Cursed Imp': 1, 'Death Prophet': 2, 'Nimble Sprite': 2, 'Sneaky Infiltrator': 2,
            'Cursed Warrior': 2, 'Dark Scholar': 2, 'Zoxus': 1,
            'Assassin Scout': 2, 'Blood Cultist': 1, 'Shadow Assassin': 2,
            'Fire Elemental': 2, 'Flame Warrior': 2, 'Charging Knight': 2, 'Phoenix': 1,
            'Soul Exchange': 1,
            'Lava Golem': 2,
            'Fire Dragon': 1
        }
    },
    priest: {
        hero: 'priest',
        cards: {
            'Desperate Scout': 2,
            'Death Prophet': 2, 'Nimble Sprite': 2,
            'Mystic Chronicler': 1, 'Shield Bearer': 2, 'Spirit Guardian': 1, 'Tactical Scout': 2, 'Zoxus': 1,
            'Blood Cultist': 1, 'Holy Elemental': 2, 'Vigilant Guard': 2, 'Water Elemental': 1,
            'Divine Protector': 1, 'Phoenix': 1, 'Rune Defender': 2,
            'Crystal Guardian': 2, 'Holy Defender': 2, 'Soul Exchange': 1, 'Wise Oracle': 1,
            'Celestial Healer': 1
        }
    },
    seer: {
        hero: 'seer',
        cards: {
            'Desperate Scout': 2,
            'Death Prophet': 2, 'Nimble Sprite': 2,
            'Dark Scholar': 2, 'Mystic Chronicler': 1, 'Spell Seeker': 2, 'Tactical Scout': 2, 'Zoxus': 1,
            'Arcane Intellect': 1, 'Blood Cultist': 1, 'Death Touch': 1, 'Vigilant Guard': 2, 'Water Elemental': 2,
            'Fire Elemental': 2, 'Charging Knight': 2, 'Phoenix': 1,
            'Crystal Guardian': 2, 'Soul Exchange': 1, 'Wise Oracle': 1
        }
    },
    defender: {
        hero: 'defender',
        cards: {
            'Desperate Scout': 2,
            'Cursed Imp': 1, 'Death Prophet': 2, 'Nimble Sprite': 2,
            'Dark Scholar': 1, 'Mystic Chronicler': 1, 'Shield Bearer': 2, 'Spirit Guardian': 1, 'Tactical Scout': 2, 'Zoxus': 1,
            'Blood Cultist': 1, 'Friendly Spirit': 1, 'Sacred Defender': 1, 'Vigilant Guard': 2,
            'Charging Knight': 2, 'Rune Defender': 2,
            'Crystal Guardian': 2, 'Holy Defender': 2,
            'Radiant Protector': 1,
            'Ancient Protector': 1
        }
    },
    warrior: {
        hero: 'warrior',
        cards: {
            'Cursed Imp': 1, 'Death Prophet': 2, 'Nimble Sprite': 2, 'Sneaky Infiltrator': 2,
            'Cursed Warrior': 2, 'Dark Scholar': 2, 'Pride Hunter': 2, 'Shield Bearer': 2, 'Tactical Scout': 2, 'Zoxus': 1,
            'Blood Cultist': 1, 'Merciful Protector': 1,
            'Divine Protector': 1, 'Fire Elemental': 2, 'Flame Warrior': 1, 'Charging Knight': 2, 'Overloading Giant': 2, 'Swift Guardian': 2
        }
    },
    frostMage: {
        hero: 'frostMage',
        cards: {
            'Desperate Scout': 2,
            'Cursed Imp': 1, 'Death Prophet': 2, 'Frost Spirit': 1, 'Nimble Sprite': 2,
            'Dark Scholar': 2, 'Mystic Chronicler': 1, 'Shield Bearer': 2, 'Tactical Scout': 2, 'Zoxus': 1,
            'Blood Cultist': 1, 'Frost Knight': 2, 'Vigilant Guard': 2, 'Water Elemental': 2,
            'Charging Knight': 2, 'Phoenix': 1,
            'Crystal Guardian': 1, 'Holy Defender': 1,
            'Frost Warden': 1,
            'Freezing Dragon': 1
        }
    }
};

// Pro lehkou obtížnost: jednoduché balíčky, na kterých se dá hra dobře naučit
const SIMPLE_DECKS = {
    fireMage: {
        hero: 'fireMage',
        cards: {
            'Nimble Sprite': 2, 'Sneaky Infiltrator': 2,
            'Cursed Warrior': 2, 'Lightning Bolt': 1, 'Mana Wyrm': 2, 'Shield Bearer': 2,
            'Assassin Scout': 2, 'Shadow Assassin': 2, 'Stone Guardian': 1, 'Vigilant Guard': 2,
            'Aggressive Warrior': 2, 'Fire Elemental': 2, 'Fireball': 2, 'Charging Knight': 1,
            'Balanced Warrior': 2,
            'Lava Golem': 2,
            'Mountain Giant': 1
        }
    },
    priest: {
        hero: 'priest',
        cards: {
            'Nimble Sprite': 2,
            'Healing Acolyte': 2, 'Healing Wisp': 2, 'Holy Strike': 1, 'Rookie Guard': 2, 'Shield Bearer': 2,
            'Healing Touch': 1, 'Holy Elemental': 2, 'Shadow Priest': 2, 'Vigilant Guard': 2,
            'Armored Elephant': 1, 'Divine Healer': 2, 'Rune Defender': 2,
            'Earth Golem': 2, 'Healing Sentinel': 2, 'Life Drainer': 1,
            'Light Champion': 1,
            'Celestial Healer': 1
        }
    },
    seer: {
        hero: 'seer',
        cards: {
            'Arcane Wisp': 2, 'Death Prophet': 2, 'Nimble Sprite': 2,
            'Healing Wisp': 2, 'Tactical Scout': 1,
            'Arcane Intellect': 2, 'Defensive Scout': 2, 'Stone Guardian': 1, 'Twin Blade': 2, 'Vigilant Guard': 2,
            'Aggressive Warrior': 2, 'Flame Warrior': 1,
            'Arcane Scholar': 1, 'Balanced Warrior': 2, 'Earth Golem': 1, 'Mind Mimic': 2, 'Soul Collector': 1,
            'Wisdom Seeker': 1,
            'Mountain Giant': 1
        }
    },
    defender: {
        hero: 'defender',
        cards: {
            'Tiny Protector': 2,
            'Rookie Guard': 2, 'Shield Bearer': 2,
            'Ancient Guardian': 1, 'Defensive Scout': 2, 'Sacred Defender': 2, 'Stone Guardian': 2, 'Vigilant Guard': 2,
            'Aggressive Warrior': 2, 'Armored Elephant': 2, 'Rune Defender': 2,
            'Angel Guardian': 1, 'Balanced Warrior': 2, 'Earth Golem': 2,
            'Light Champion': 2,
            'Mountain Giant': 2
        }
    },
    warrior: {
        hero: 'warrior',
        cards: {
            'Mana Crystal': 1, 'Nimble Sprite': 1, 'Sneaky Infiltrator': 2,
            'Battle Cry': 1, 'Cursed Warrior': 2, 'Pride Hunter': 2, 'Rookie Guard': 2,
            'Assassin Scout': 2, 'Raging Berserker': 2, 'Twin Blade': 2,
            'Aggressive Warrior': 2, 'Flame Warrior': 2, 'Unity Warrior': 2,
            'Balanced Warrior': 2, 'Elven Commander': 1,
            'Blood Knight': 1, 'Light Champion': 2,
            'Sleeping Giant': 1
        }
    },
    frostMage: {
        hero: 'frostMage',
        cards: {
            'Frost Spirit': 2, 'Nimble Sprite': 2,
            'Frostbolt': 2, 'Healing Wisp': 2, 'Shield Bearer': 2,
            'Frost Harvester': 1, 'Frost Knight': 1, 'Glacial Burst': 1, 'Stone Guardian': 2, 'Vigilant Guard': 1, 'Water Elemental': 2,
            'Aggressive Warrior': 2, 'Charging Knight': 1, 'Ice Revenant': 2,
            'Balanced Warrior': 2, 'Earth Golem': 1, 'Frost Overseer': 1,
            'Frost Warden': 2,
            'Frost Giant': 1
        }
    }
};

module.exports = { TUNED_DECKS, SIMPLE_DECKS };
