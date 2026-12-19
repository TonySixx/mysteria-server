const { UnitCard, SpellCard, SecretCard } = require('./CardClasses');
const { random, uniqueId, shuffle, debugLog } = require('./engineUtils');
const E = require('./events');
const { sanitizeLogHtml, html, joinHtml } = require('./logHtml');
const T = require('./targeting');

// Cíl enginu jako entita pro události
const targetEntity = target => (target.kind === 'hero' ? E.heroEntity(target.player) : E.unitEntity(target.unit, target.player));
const refusal = (state, playerIndex, error) => ({
    ...state,
    notification: { message: error.text, code: error.code, forPlayer: playerIndex }
});

// Helper funkce pro přidání combat log zprávy
function addCombatLogMessage(state, message) {
    if (!state.combatLogMessages) {
        state.combatLogMessages = [];
    }
    state.combatLogMessages.push({
        // Zpráva ze šablony html`…` (dosazené hodnoty jsou escapované); sanitizace
        // je pojistka pro cokoli jiného (viz game/logHtml.js)
        message: sanitizeLogHtml(message),
        timestamp: Date.now()
    });
}

// Hand of Fate se v ruce změnila na Fate Token (obojí vidí oba hráči)
function recordFateTokenCreated(state, owner, handOfFate, fateToken) {
    if (!state.eventLog) return;
    E.record(state, 'cardTransformed', {
        player: E.SIDES[owner],
        from: E.cardView(handOfFate, owner),
        to: E.cardView(fateToken, owner),
        handIndex: E.handPosition(state, state.players[owner].hand, fateToken)
    });
}

// Jednotka přešla na stranu hráče `to` (unit.owner v události je už nový vlastník)
function recordControlChanged(state, unit, from, to, reason, temporary, source) {
    if (!state.eventLog) return;
    E.record(state, 'controlChanged', {
        unit: E.unitEntity(unit, to),
        from: E.SIDES[from],
        to: E.SIDES[to],
        position: E.boardPosition(state, state.players[to].field, unit),
        temporary,
        reason,
        source: source || null
    });
}

// Hráči bude v příštím tahu zablokováno `amount` many
function recordOverload(state, owner, amount, source) {
    if (!state.eventLog) return;
    E.record(state, 'overloadScheduled', {
        player: E.SIDES[owner], amount, total: state.players[owner].overloadedMana, source: source || null
    });
}

// Jednotka byla nahrazena jinou na stejné pozici (Polymorph Wave apod.)
function recordTransform(state, unit, into, owner, source) {
    if (!state.eventLog) return;
    E.record(state, 'unitTransformed', {
        unit: E.unitEntity(unit, owner),
        into: E.cardView(into, owner),
        position: E.boardPosition(state, state.players[owner].field, into),
        source: source || null
    });
}

// Karta opouští ruku jako zahraná (volá se, dokud je ještě v ruce)
function recordCardPlayed(state, owner, card, cost, visibility = 'public', extraCost = 0, extra = {}) {
    if (!state.eventLog) return;
    const hints = visibility === 'public' ? undefined : { type: card.type };
    E.record(state, 'cardPlayed', {
        player: E.SIDES[owner],
        card: E.cardView(card, owner, visibility, hints),
        handIndex: E.handPosition(state, state.players[owner].hand, card),
        cost,
        ...(extraCost ? { extraCost } : {}),
        ...extra
    });
}

function startNextTurn(state, nextPlayer) {
    const newState = { ...state };
    newState.currentPlayer = nextPlayer;

    // Získáme předchozího hráče (ten, kdo právě končí tah)
    const previousPlayer = 1 - nextPlayer;

    // Počítadlo tahů pro klienta (pole turn se historicky nemění). Jen ve skutečné
    // hře: v simulaci AI by nové pole měnilo tvar stavu a kopírování stavů by se zpomalilo.
    if (newState.eventLog) newState.turnNumber = (state.turnNumber || 1) + 1;
    E.record(newState, 'turnEnded', { player: E.SIDES[previousPlayer] });
    E.record(newState, 'turnStarted', { player: E.SIDES[nextPlayer], turnNumber: newState.turnNumber });

    const player = newState.players[nextPlayer];
    const manaBefore = player.mana;
    player.maxMana = Math.min(10, player.maxMana + 1);
    player.mana = player.maxMana;
    E.manaChanged(newState, nextPlayer, manaBefore, 'turnStart', null, true);

    // Reset schopnosti hrdinů
    newState.players.forEach(p => p.hero.hasUsedAbility = false);

    // Reset útoků jednotek a kontrola zmražení
    player.field.forEach(card => {
        if (card.name === 'Ancient Guardian') {
            card.hasAttacked = true;
            card.canAttack = false;
        } else {
            card.hasAttacked = false;
            card.attacksThisTurn = 0;
            card.canAttack = true; // Výchozí hodnota
        }

        // Přidáme reset útoku pro Battle Mage
        if (card.name === 'Battle Mage') {
            const attackBefore = card.attack;
            card.attack = card.baseAttack || 3; // Reset na základní útok (3)
            E.statsChanged(newState, card, nextPlayer, attackBefore, card.health, card.maxHealth, null, 'reset');
        }
    });

    // Rozmrazíme jednotky protivníka, které byly zmražené během jeho tahu
    const opponent = newState.players[1 - nextPlayer];
    opponent.field.forEach(card => {
        if (card.frozen && card.frozenLastTurn) {
            card.frozen = false;
            delete card.frozenLastTurn;
            E.keywordChanged(newState, card, previousPlayer, 'frozen', true, null);
        }
        // Přidáme reset útoku pro Battle Mage
        if (card.name === 'Battle Mage') {
            const attackBefore = card.attack;
            card.attack = card.baseAttack || 3; // Reset na základní útok (3)
            E.statsChanged(newState, card, previousPlayer, attackBefore, card.health, card.maxHealth, null, 'reset');
        }
    });

    // Označíme vlastní zmražené jednotky jako již zmražené během svého tahu
    player.field.forEach(card => {
        if (card.frozen && !card.frozenLastTurn) {
            card.frozenLastTurn = true;
            card.canAttack = false;
        }
    });

    // Zpracování jednotek s dočasnou změnou vlastníka (pro kartu Phantom Mirage)
    // Musíme projít pole obou hráčů, protože ukradené jednotky mohou být kdekoliv
    const unitsToReturn = [];
    
    // Funkce pro zpracování pole s jednotkami
    const processField = (field, currentOwnerIndex) => {
        field.forEach(unit => {
            if (unit && unit.temporaryOwnerChange) {
                unit.turnsUntilReturn--;
                
                // Pokud je čas na vrácení, přidáme jednotku do seznamu s informací o současném vlastníkovi
                if (unit.turnsUntilReturn <= 0) {
                    unitsToReturn.push({
                        unit: unit,
                        currentOwnerIndex: currentOwnerIndex
                    });
                }
            }
        });
    };
    
    // Zpracujeme pole obou hráčů
    processField(player.field, nextPlayer);
    processField(opponent.field, 1 - nextPlayer);

    if (unitsToReturn.length > 0) {
        for (const item of unitsToReturn) {
            const { unit, currentOwnerIndex } = item;
            const currentOwner = newState.players[currentOwnerIndex];
            const originalOwner = newState.players[unit.originalOwner];
            
            // Odstraníme jednotku z pole současného vlastníka
            const unitIndex = currentOwner.field.indexOf(unit);
            if (unitIndex !== -1) {
                const returnedUnit = currentOwner.field.splice(unitIndex, 1)[0];
                
                // Resetujeme příznaky dočasné změny vlastníka
                delete returnedUnit.temporaryOwnerChange;
                delete returnedUnit.originalOwner;
                delete returnedUnit.turnsUntilReturn;
                
                // Vrátíme jednotku původnímu majiteli, pokud má místo
                const originalOwnerIndex = newState.players.indexOf(originalOwner);
                if (originalOwner.field.length < 7) {
                    originalOwner.field.push(returnedUnit);
                    returnedUnit.hasAttacked = false;
                    returnedUnit.attacksThisTurn = 0;
                    returnedUnit.canAttack = true; // Výchozí hodnota
                    recordControlChanged(newState, returnedUnit, currentOwnerIndex, originalOwnerIndex, 'mirageExpired', false, null);
                    addCombatLogMessage(newState, html`<span class="spell-name">${returnedUnit.name}</span> returned to <span class="${originalOwnerIndex === 0 ? 'player-name' : 'enemy-name'}">${originalOwner.username}</span>'s control`);
                } else {
                    E.record(newState, 'unitRemoved', newState.eventLog && {
                        unit: E.unitEntity(returnedUnit, currentOwnerIndex),
                        card: E.cardView(returnedUnit, currentOwnerIndex),
                        reason: 'noSpaceToReturn'
                    });
                    addCombatLogMessage(newState, html`<span class="spell-name">${returnedUnit.name}</span> was destroyed - no space on <span class="${originalOwnerIndex === 0 ? 'player-name' : 'enemy-name'}">${originalOwner.username}</span>'s board`);
                }
            }
        }
    }


    if (player.deck.length > 0) {
        const drawnCard = player.deck.pop();
        if (player.hand.length < 10) {
            // Najdeme pozici Hand Of Fate v ruce, pokud existuje
            const handOfFateIndex = player.hand.findIndex(card => card.name === 'Hand of Fate');
            if (handOfFateIndex !== -1) {
                // Vložíme novou kartu před Hand Of Fate
                player.hand.splice(handOfFateIndex, 0, drawnCard);
            } else {
                // Pokud Hand Of Fate není v ruce, vložíme kartu na konec
                player.hand.push(drawnCard);
            }
        } else {
            // Přidáme notifikaci o spálení karty
            newState.notification = {
                message: `Card "${drawnCard.name}" was burned because your hand was full!`,
                forPlayer: nextPlayer
            };
        }
        E.cardTaken(newState, nextPlayer, drawnCard, null);
    } else {
        // Fatigue damage
        if (!player.fatigueDamage) {
            player.fatigueDamage = 1;
        } else {
            player.fatigueDamage++;
        }

        // Aplikujeme fatigue damage
        player.hero.health -= player.fatigueDamage;
        E.record(newState, 'fatigue', { player: E.SIDES[nextPlayer], amount: player.fatigueDamage });
        E.heroDamaged(newState, nextPlayer, player.fatigueDamage, null, { cause: 'fatigue' });

        // Přidáme zprávu do combat logu
        addCombatLogMessage(newState, html`<span class="${nextPlayer === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> took <span class="damage">${player.fatigueDamage} fatigue damage</span> from an empty deck`);
        
        // Použijeme checkGameOver místo přímé kontroly
        const gameOverState = checkGameOver(newState);
        if (gameOverState.gameOver) {
            return gameOverState;
        }
    }

    const playerName = newState.players[nextPlayer].username;
    addCombatLogMessage(newState, html`<span class="${nextPlayer === 0 ? 'player-name' : 'enemy-name'}">${playerName}'s</span> turn begins`);

    // Inicializujeme pole pro efekty, pokud neexistuje
    if (!newState.endTurnEffects) {
        newState.endTurnEffects = [];
    }

    // Přidáme efekty pro všechny Time Weavery na poli předchozího hráče
    const previousPlayerState = newState.players[previousPlayer];
    previousPlayerState.field.forEach(card => {
        if (card.name === 'Time Weaver') {
            newState.endTurnEffects.push({
                type: 'heal',
                amount: 2,
                owner: previousPlayer,
                unitId: card.id
            });
        }
        else if (card.name === 'Twilight Guardian') {
            newState.endTurnEffects.push({
                type: 'twilightGuardian',
                owner: previousPlayer,
                unitId: card.id
            });
        }
        else if (card.name === 'Frost Overseer') {
            newState.endTurnEffects.push({
                type: 'frostOverseer',
                owner: previousPlayer,
                unitId: card.id
            });
        }
        else if (card.name === 'Spirit Summoner') {
            newState.endTurnEffects.push({
                type: 'spiritSummoner',
                owner: previousPlayer,
                unitId: card.id
            });
        }
        else if (card.name === 'Angel Guardian') {
           newState.endTurnEffects.push({
            type: 'angelGuardian',
            owner: previousPlayer,
            unitId: card.id
           });
        }
        else if (card.name === 'Zoxus') {
            newState.endTurnEffects.push({
                type: 'zoxus',
                owner: previousPlayer,
                unitId: card.id
            });
        }
        else if (card.name === 'Healing Acolyte') {
            newState.endTurnEffects.push({
                type: 'healingAcolyte',
                owner: previousPlayer,
                unitId: card.id
            });
        }
        else if (card.name === 'Mystic Chronicler') {
            newState.endTurnEffects.push({
                type: 'mysticChronicler',
                owner: previousPlayer,
                unitId: card.id
            });
        }
    });

    // Přidáme efekty pro všechny Wolf Warriory na poli OBOU hráčů
    newState.players.forEach((player, playerIndex) => {
        player.field.forEach(card => {
            if (card.name === 'Wolf Warrior') {
                newState.endTurnEffects.push({
                    type: 'wolfAttack',
                    unitId: card.id,
                    owner: playerIndex
                });
            }
        });
    });



    // Zpracování extra many z Mana Benefactor
    if (newState.players[nextPlayer].nextTurnExtraMana) {
        const extraMana = newState.players[nextPlayer].nextTurnExtraMana;
        const bonusManaBefore = newState.players[nextPlayer].mana;
        newState.players[nextPlayer].mana += extraMana;
        newState.players[nextPlayer].mana = Math.min(10, newState.players[nextPlayer].mana);
        newState.players[nextPlayer].nextTurnExtraMana = 0;
        E.manaChanged(newState, nextPlayer, bonusManaBefore, 'bonusMana', null);
        addCombatLogMessage(newState, html`<span class="${nextPlayer === 0 ? 'player-name' : 'enemy-name'}">${newState.players[nextPlayer].username}</span> gained <span class="mana">${extraMana} bonus mana crystal</span> from Mana Benefactor`);
    }
    if (newState.players[nextPlayer].overloadedMana > 0) {
        var playerMana = newState.players[nextPlayer].mana;
        newState.players[nextPlayer].mana = Math.max(0, playerMana - newState.players[nextPlayer].overloadedMana);
        newState.players[nextPlayer].overloadedMana = 0;
        E.manaChanged(newState, nextPlayer, playerMana, 'overload', null, true);
    }

    // Zdroj efektu na konci tahu (jednotka podle ID na poli vlastníka)
    const effectSource = effect => newState.players[effect.owner].field.find(unit => unit && unit.id === effect.unitId);

    // Zpracování end-turn efektů
    if (newState.endTurnEffects && newState.endTurnEffects.length > 0) {
        newState.endTurnEffects.forEach(effect => {
            const sourceUnit = newState.eventLog && effect.unitId !== undefined ? effectSource(effect) : null;
            const source = sourceUnit ? E.unitEntity(sourceUnit, effect.owner) : null;

            if (effect.type === 'heal' && effect.owner === previousPlayer) {
                const effectOwner = newState.players[previousPlayer];
                if (sourceUnit) E.triggered(newState, sourceUnit, previousPlayer, 'endOfTurn');
                const heroBefore = effectOwner.hero.health;
                effectOwner.hero.health = Math.min(30, effectOwner.hero.health + effect.amount);
                E.heroHealed(newState, previousPlayer, heroBefore, source);
                effectOwner.field.forEach(unit => {
                    if (unit) {
                        const healthBefore = unit.health;
                        unit.health = healedHealth(unit, effect.amount);
                        E.unitHealed(newState, unit, previousPlayer, healthBefore, source);
                    }
                });

                const effectOwnerName = effectOwner.username;
                addCombatLogMessage(newState, html`<span class="${previousPlayer === 0 ? 'player-name' : 'enemy-name'}">${effectOwnerName}'s</span> <span class="spell-name">Time Weaver</span> restored <span class="heal">${effect.amount} health</span> to all friendly characters`);
            }
            // Wolf Warrior efekt se nyní zpracuje pro oba hráče
            else if (effect.type === 'wolfAttack') {
                const effectOwner = newState.players[effect.owner];
                const wolfWarrior = effectOwner.field.find(unit => unit && unit.id === effect.unitId);
                if (wolfWarrior) {
                    E.triggered(newState, wolfWarrior, effect.owner, 'endOfTurn');
                    wolfWarrior.attack += 1;
                    E.statsChanged(newState, wolfWarrior, effect.owner, wolfWarrior.attack - 1, wolfWarrior.health, wolfWarrior.maxHealth, source);
                    const effectOwnerName = effectOwner.username;
                    addCombatLogMessage(newState, html`<span class="${effect.owner === 0 ? 'player-name' : 'enemy-name'}">${effectOwnerName}'s</span> <span class="spell-name">Wolf Warrior</span> gained <span class="attack">+1 attack</span>`);
                }
            }

            if (effect.type === 'twilightGuardian' && effect.owner === previousPlayer) {
                var owner = newState.players[previousPlayer];
                var availableTargets = owner.field.filter(unit =>
                    unit && !unit.hasDivineShield && unit.id !== effect.unitId
                );

                if (availableTargets.length > 0) {
                    const randomTarget = availableTargets[Math.floor(random() * availableTargets.length)];
                    if (sourceUnit) E.triggered(newState, sourceUnit, previousPlayer, 'endOfTurn');
                    randomTarget.hasDivineShield = true;
                    randomTarget.divineShieldProcessed = false;
                    E.keywordChanged(newState, randomTarget, previousPlayer, 'divineShield', false, source);
                    addCombatLogMessage(newState, html`<span class="${previousPlayer === 0 ? 'player-name' : 'enemy-name'}">${owner.username}'s</span> <span class="spell-name">Twilight Guardian</span> gave <span class="buff">Divine Shield</span> to <span class="spell-name">${randomTarget.name}</span>`);
                }
            }

            else if (effect.type === 'frostOverseer' && effect.owner === previousPlayer) {
                var owner = newState.players[previousPlayer];
                var opponent_local = newState.players[1 - effect.owner];
                var availableTargets = opponent_local.field.filter(unit => unit &&!unit.frozen);

                if (availableTargets.length > 0) {
                    const randomTarget = availableTargets[Math.floor(random() * availableTargets.length)];
                    if (sourceUnit) E.triggered(newState, sourceUnit, previousPlayer, 'endOfTurn');
                    randomTarget.frozen = true;
                    randomTarget.frozenLastTurn = true;
                    E.freezeApplied(newState, randomTarget, 1 - effect.owner, false, source);
                    addCombatLogMessage(newState, html`<span class="${effect.owner === 0 ? 'player-name' : 'enemy-name'}">${owner.username}'s</span> <span class="spell-name">Frost Overseer</span> <span class="freeze">froze</span> enemy <span class="spell-name">${randomTarget.name}</span>`);
                }
            }

            else if (effect.type === 'angelGuardian' && effect.owner === previousPlayer) {
                var owner = newState.players[previousPlayer];
                if (owner.hero.health === 30) {
                    var angelGuardian = owner.field.find(unit => unit && unit.id === effect.unitId);
                    E.triggered(newState, angelGuardian, previousPlayer, 'endOfTurn');
                    angelGuardian.attack += 1;
                    angelGuardian.health += 1;
                    angelGuardian.maxHealth += 1;
                    E.statsChanged(newState, angelGuardian, previousPlayer, angelGuardian.attack - 1, angelGuardian.health - 1, angelGuardian.maxHealth - 1, source);
                    addCombatLogMessage(newState, html`<span class="${previousPlayer === 0 ? 'player-name' : 'enemy-name'}">${owner.username}'s</span> <span class="spell-name">Angel Guardian</span> gained <span class="buff">+1/+1</span>`);
                }
            }

            else if (effect.type === 'zoxus' && effect.owner === previousPlayer) {
                var owner = newState.players[previousPlayer];
                var zoxus = owner.field.find(unit => unit && unit.id === effect.unitId);
                E.triggered(newState, zoxus, previousPlayer, 'endOfTurn');
                zoxus.attack += 1;
                zoxus.health += 1;
                zoxus.maxHealth += 1;
                E.statsChanged(newState, zoxus, previousPlayer, zoxus.attack - 1, zoxus.health - 1, zoxus.maxHealth - 1, source);
                addCombatLogMessage(newState, html`<span class="${previousPlayer === 0 ? 'player-name' : 'enemy-name'}">${owner.username}'s</span> <span class="spell-name">Zoxus</span> gained <span class="buff">+1/+1</span>`);
            }

            else if (effect.type === "healingAcolyte" && effect.owner === previousPlayer) {
                var owner = newState.players[previousPlayer];
                if (sourceUnit) E.triggered(newState, sourceUnit, previousPlayer, 'endOfTurn');
                const heroBefore = owner.hero.health;
                owner.hero.health = Math.min(30, owner.hero.health + 1);
                E.heroHealed(newState, previousPlayer, heroBefore, source);
                addCombatLogMessage(newState, html`<span class="${previousPlayer === 0 ? 'player-name' : 'enemy-name'}">${owner.username}'s</span> <span class="spell-name">Healing Acolyte</span> restored <span class="heal">1 health</span> to their hero`);
            }

            else if (effect.type === 'mysticChronicler' && effect.owner === previousPlayer) {
                var owner = newState.players[previousPlayer];
                if (owner.deck.length > 0) {
                    if (sourceUnit) E.triggered(newState, sourceUnit, previousPlayer, 'endOfTurn');
                    var drawnCard = owner.deck.pop();
                    if (owner.hand.length < 10) {
                        owner.hand.push(drawnCard);
                        addCombatLogMessage(newState, html`<span class="${previousPlayer === 0 ? 'player-name' : 'enemy-name'}">${owner.username}'s</span> <span class="spell-name">Mystic Chronicler</span> <span class="draw">drew a card</span>`);
                    } else {
                        addCombatLogMessage(newState, html`<span class="${previousPlayer === 0 ? 'player-name' : 'enemy-name'}">${owner.username}'s</span> <span class="spell-name">Mystic Chronicler</span> <span class="draw">burned a card</span> because their hand was full`);
                    }
                    E.cardTaken(newState, previousPlayer, drawnCard, source);
                }
            }

            else if (effect.type === 'spiritSummoner' && effect.owner === previousPlayer) {
                var owner = newState.players[previousPlayer];
                if (owner.field.length < 7) {
                    const spirit = new UnitCard(
                        uniqueId('spirit'),
                        'Spirit',
                        1,
                        1,
                        1,
                        '',
                        'spirit',
                        'rare'
                    );
                    if (sourceUnit) E.triggered(newState, sourceUnit, previousPlayer, 'endOfTurn');
                    owner.field.push(spirit);
                    E.unitSummoned(newState, spirit, previousPlayer, 'summoned', source);
                    addCombatLogMessage(newState, html`<span class="${effect.owner === 0 ? 'player-name' : 'enemy-name'}">${owner.username}'s</span> <span class="spell-name">Spirit Summoner</span> summoned a <span class="spell-name">Spirit</span>`);
                }
            }
        });
        // Vyčistíme efekty po zpracování
        newState.endTurnEffects = [];
    }

    // Inicializujeme pole pro start-turn efekty, pokud neexistuje
    if (!newState.startTurnEffects) {
        newState.startTurnEffects = [];
    }

    // Přidáme efekty pro všechny Mana Collector jednotky na poli aktuálního hráče
    const currentPlayer = newState.players[nextPlayer];
    currentPlayer.field.forEach(card => {
        if (card.name === 'Mana Collector') {
            newState.startTurnEffects.push({
                type: 'mana',
                owner: nextPlayer,
                unitId: card.id
            });
        }
    });

    // Zpracování start-turn efektů
    if (newState.startTurnEffects && newState.startTurnEffects.length > 0) {
        newState.startTurnEffects.forEach(effect => {
            if (effect.type === 'mana' && effect.owner === nextPlayer) {
                const currentPlayer = newState.players[nextPlayer];
                // Efekt je zařazen zvlášť pro každou jednotku, zpracujeme tedy jen tu jednu
                currentPlayer.field.forEach(unit => {
                    if (unit.id === effect.unitId) {
                        const manaGain = unit.attack;
                        const collectorManaBefore = currentPlayer.mana;
                        E.triggered(newState, unit, nextPlayer, 'startOfTurn');
                        currentPlayer.mana = Math.min(10, currentPlayer.mana + manaGain);
                        if (newState.eventLog) E.manaChanged(newState, nextPlayer, collectorManaBefore, 'effect', E.unitEntity(unit, nextPlayer));
                        addCombatLogMessage(newState, html`<span class="${nextPlayer === 0 ? 'player-name' : 'enemy-name'}">${currentPlayer.username}'s</span> <span class="spell-name">Mana Collector</span> granted <span class="mana">${manaGain} mana</span>`);
                    }
                });
            }
        });
        // Vyčistíme efekty po zpracování
        newState.startTurnEffects = [];
    }

    // Spojíme efekty Raging Berserker a Friendly Spirit do jednoho průchodu
    newState.players.forEach((player, playerIndex) => {
        player.field.forEach(card => {
            if (card) {
                if (card.name === 'Raging Berserker' && card.attack > 1) {
                    E.triggered(newState, card, playerIndex, 'startOfTurn');
                    card.attack -= 1;
                    E.statsChanged(newState, card, playerIndex, card.attack + 1, card.health, card.maxHealth, null, 'debuff');
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Raging Berserker</span> lost <span class="attack">1 attack</span>`);
                }
                else if (card.name === 'Friendly Spirit') {
                    E.triggered(newState, card, playerIndex, 'startOfTurn');
                    card.health += 1;
                    card.maxHealth += 1;
                    E.statsChanged(newState, card, playerIndex, card.attack, card.health - 1, card.maxHealth - 1, null);
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Friendly Spirit</span> gained <span class="health">+1 health</span>`);
                }
            }
        });
    });

    if (previousPlayerState.maxMana === 1) {
        const handOfFateIndex = previousPlayerState.hand.findIndex(card => card.name === 'Hand of Fate');
        if (handOfFateIndex !== -1) {
            const handOfFate = previousPlayerState.hand.splice(handOfFateIndex, 1)[0];
                  // Vytvoříme a přidáme Fate Token
                  const fateToken = new SpellCard(
                    uniqueId('fateToken'),
                    'Fate Token',
                    99,
                    'Unplayable. At the start of your next turn, draw a random card from your deck.',
                    'fateToken',
                    'legendary'
                );
                previousPlayerState.hand.push(fateToken);
                recordFateTokenCreated(newState, previousPlayer, handOfFate, fateToken);
                addCombatLogMessage(newState, html`<span class="${previousPlayer === 0 ? 'player-name' : 'enemy-name'}">${previousPlayerState.username}'s</span> <span class="spell-name">Hand of Fate</span> was transformed into a <span class="spell-name">Fate Token</span>`);
        }
    }

        // Kontrola a zpracování Fate Token
        const fateTokenIndex = player.hand.findIndex(card => card.name === 'Fate Token');
        if (fateTokenIndex !== -1) {
            // Odstraníme Fate Token
            const fateToken = player.hand.splice(fateTokenIndex, 1)[0];
            E.record(newState, 'cardRemovedFromHand', newState.eventLog && {
                player: E.SIDES[nextPlayer], card: E.cardView(fateToken, nextPlayer), reason: 'expired'
            });

            // Přidáme náhodnou kartu z balíčku
            if (player.deck.length > 0) {
                var randomIndex = Math.floor(random() * player.deck.length);
                const bonusCard = player.deck.splice(randomIndex, 1)[0];
                player.hand.push(bonusCard);
                if (newState.eventLog) E.cardTaken(newState, nextPlayer, bonusCard, E.cardEntity(fateToken, nextPlayer));
                addCombatLogMessage(newState, html`<span class="${nextPlayer === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Fate Token</span> granted them a random card from their deck`);
            }
        }


    return newState;
}

/**
 * Kontroluje, zda hra neskončila (některý z hrdinů má 0 nebo méně životů)
 * @param {Object} state - Aktuální stav hry
 * @returns {Object} - Aktualizovaný stav hry s informací o konci hry
 */
function checkGameOver(state) {
    if (!state || !state.players) return state;

    const newState = { ...state };

    // Kontrola životů hrdinů
    const player1Dead = newState.players[0]?.hero?.health <= 0;
    const player2Dead = newState.players[1]?.hero?.health <= 0;

    if (player1Dead || player2Dead) {
        debugLog('Detekován konec hry - životy hrdinů:', {
            player1Health: newState.players[0]?.hero?.health,
            player2Health: newState.players[1]?.hero?.health
        });

        newState.gameOver = true;

        if (player1Dead && player2Dead) {
            newState.winner = 'draw';
        } else if (player1Dead) {
            newState.winner = 1;
        } else {
            newState.winner = 0;
        }

        // Deaktivujeme vechny karty
        newState.players.forEach(player => {
            if (player.field) {
                player.field.forEach(card => {
                    if (card) {
                        card.canAttack = false;
                        card.hasAttacked = true;
                    }
                });
            }
        });

        debugLog('Hra končí, stav:', {
            gameOver: newState.gameOver,
            winner: newState.winner
        });
    }

    return newState;
}

// Pomocná funkce pro zpracování poškození jednotky a její efekty.
// source je odkaz na původce zranění pro události (např. E.cardEntity kouzla).
function handleUnitDamage(unit, damage, opponent, playerIndex, newState,ingoreDivineShield = false, source = null) {
    if (!unit) return;
    var afterEffectFunc = null;

    const oldHealth = unit.health;
    const hadDivineShield = unit.hasDivineShield;
    // Vlastník jednotky
    const owner = 1 - playerIndex;
    const self = newState.eventLog ? E.unitEntity(unit, owner) : null;

    if (unit.hasDivineShield && !ingoreDivineShield) {
        unit.hasDivineShield = false;
        E.shieldBroken(newState, unit, owner, source);

        // Efekt Crystal Guardian při ztrátě Divine Shield
        if (unit.name === 'Crystal Guardian' && !unit.divineShieldProcessed) {
            const player = newState.players[1 - playerIndex];
            E.triggered(newState, unit, owner, 'onDivineShieldLost');
            const heroBefore = player.hero.health;
            player.hero.health = Math.min(30, player.hero.health + 3);
            E.heroHealed(newState, owner, heroBefore, self);
            unit.divineShieldProcessed = true;
            addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Crystal Guardian</span> restored <span class="heal">3 health</span> to their hero`);
        }

        // Efekt Spirit Guardian při ztrátě Divine Shield
        if (unit.name === 'Spirit Guardian' && !unit.divineShieldProcessed) {
            unit.divineShieldProcessed = true;
            const player = newState.players[1 - playerIndex];
            const availableTargets = player.field.filter(target =>
                target && !target.hasDivineShield && target.id !== unit.id
            );
            afterEffectFunc = () => {
                if (availableTargets.length > 0) {
                    const randomTarget = availableTargets[Math.floor(random() * availableTargets.length)];
                    const hadShield = randomTarget.hasDivineShield;
                    E.triggered(newState, unit, owner, 'onDivineShieldLost');
                    randomTarget.hasDivineShield = true;
                    randomTarget.divineShieldProcessed = false;
                    E.keywordChanged(newState, randomTarget, owner, 'divineShield', hadShield, self);
                    addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Spirit Guardian</span> gave <span class="buff">Divine Shield</span> to <span class="spell-name">${randomTarget.name}</span>`);
                }
            }
        }
    } else {
        // Použijeme applySpellDamage místo přímého poškození
        if (unit.isCursed) {
            const cursedDamage = damage * 2;
            unit.health -= cursedDamage;
            E.unitDamaged(newState, unit, owner, cursedDamage, source, { cursed: true, ...(ingoreDivineShield ? { ignoresDivineShield: true } : {}) });
            if (cursedDamage > 0) addCombatLogMessage(newState, html`<span class="spell-name">${unit.name}</span> takes <span class="damage">double damage (${cursedDamage})</span> due to curse`);
        } else {
            unit.health -= damage;
            E.unitDamaged(newState, unit, owner, damage, source, ingoreDivineShield ? { ignoresDivineShield: true } : undefined);
        }
        E.unitDeath(newState, unit, owner);
    }

    // Kontrola pro Arcane Wisp při smrti od poškození kouzlem
    if (unit.name === 'Arcane Wisp' && unit.health <= 0) {
        const player = newState.players[1 - playerIndex];
        if (player.hand.length < 10) {
            const coin = new SpellCard(uniqueId('coin'), 'The Coin', 0, 'Gain 1 Mana Crystal', 'coinImage');
            E.triggered(newState, unit, owner, 'onDeath');
            player.hand.push(coin);
            E.cardAddedToHand(newState, owner, coin, 'generated', self);
            addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Arcane Wisp</span> added <span class="spell-name">The Coin</span> to their hand`);
        }
    }

    // Kontrola pro Defensive Scout
    if (unit.name === 'Defensive Scout' && oldHealth > unit.health) {
        if (opponent.deck.length > 0 && opponent.hand.length < 10) {
            E.triggered(newState, unit, owner, 'onDamageTaken');
            var drawnCard = opponent.deck.pop();
            opponent.hand.push(drawnCard);
            E.cardTaken(newState, owner, drawnCard, self);

            newState.notification = {
                message: 'Defensive Scout drew a card!',
                forPlayer: 1 - playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Defensive Scout</span> <span class="draw">drew a card</span>`);
        }
    }

    // Kontrola death efektů pokud jednotka zemřela
    if (unit.health <= 0) {
        // Death Prophet efekt
        if (unit.name === 'Death Prophet') {
            if (opponent.deck.length > 0 && opponent.hand.length < 10) {
                E.triggered(newState, unit, owner, 'onDeath');
                var drawnCard = opponent.deck.pop();
                opponent.hand.push(drawnCard);
                E.cardTaken(newState, owner, drawnCard, self);
                addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Death Prophet</span> <span class="draw">drew a card</span> on death`);
            }
        }

        // Ice Revenant efekt
        if (unit.name === 'Ice Revenant') {
            const enemyPlayer = newState.players[playerIndex];
            var availableTargets = enemyPlayer.field.filter(unit => unit && unit.health > 0);

            if (availableTargets.length > 0) {
                const randomTarget = availableTargets[Math.floor(random() * availableTargets.length)];
                const wasFrozen = randomTarget.frozen;
                E.triggered(newState, unit, owner, 'onDeath');
                randomTarget.frozen = true;
                randomTarget.frozenLastTurn = false;
                E.freezeApplied(newState, randomTarget, playerIndex, wasFrozen, self);
                addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Ice Revenant</span> <span class="freeze">froze</span> enemy <span class="spell-name">${randomTarget.name}</span>`);
            }
        }

        // Efekt gainAttackOnDeath pro Blood Cultist a Soul Harvester
        newState.players.forEach((player, pIndex) => {
            player.field.forEach(unit => {
                if (unit && unit.gainAttackOnDeath) {
                    if (!E.isDead(newState, unit)) E.triggered(newState, unit, pIndex, 'onUnitDeath');
                    unit.attack += 1;
                    // Zdrojem je jednotka, která na smrt reaguje, ne ta, která umřela
                    E.statsChanged(newState, unit, pIndex, unit.attack - 1, unit.health, unit.maxHealth, newState.eventLog && E.unitEntity(unit, pIndex));
                    addCombatLogMessage(newState, html`<span class="${pIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">${unit.name}</span> gained <span class="attack">+1 attack</span>`);
                }
            });
        });

        // Přidáme efekt pro Phoenix
        if (unit.name === 'Phoenix') {
            const player = newState.players[1 - playerIndex];
            const fieldIndex = player.field.findIndex(card => card && card.id === unit.id);
            if (fieldIndex !== -1) {
                // Vytvoříme Phoenix Hatchling
                const hatchling = new UnitCard(
                    uniqueId('hatchling'),
                    'Phoenix Hatchling',
                    2,
                    2,
                    2,
                    '',
                    'phoenixHatchling',
                    'legendary'
                );
                E.triggered(newState, unit, owner, 'onDeath');
                player.field[fieldIndex] = hatchling;
                E.unitSummoned(newState, hatchling, owner, 'summoned', self);
                addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Phoenix</span> was reborn as a Phoenix Hatchling`);
            }
        }

        // Přidáme efekt pro Cursed Imp
        if (unit.name === 'Cursed Imp') {
            const player = newState.players[1 - playerIndex];
            E.triggered(newState, unit, owner, 'onDeath');
            player.hero.health = Math.max(0, player.hero.health - 3);
            E.heroDamaged(newState, owner, 3, self);
            addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Cursed Imp</span> dealt <span class="damage">3 damage</span> to their hero`);
        }

        // Přidáme efekt pro Fire Dragon
        if (unit.name === 'Fire Dragon') {
            let owner = opponent;
            const fireball = new SpellCard(
                uniqueId('fireball'),
                'Fireball',
                4,
                'Deal 6 damage to enemy hero',
                'fireball',
                'uncommon'
            );

            // Vložíme Fireball do balíčku vlastníka
            const randomIndex = Math.floor(random() * (owner.deck.length + 1));
            E.triggered(newState, unit, 1 - playerIndex, 'onDeath');
            owner.deck.splice(randomIndex, 0, fireball);
            E.cardsShuffledIntoDeck(newState, 1 - playerIndex, [fireball], self);

            addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${owner.username}'s</span> <span class="spell-name">Fire Dragon</span> shuffled a <span class="spell-name">Fireball</span> into their deck`);
        }

        // Přidáme efekt pro Sacred Dragon
        if (unit.name === 'Sacred Dragon') {
            let owner = opponent;
            const heroBefore = owner.hero.health;
            E.triggered(newState, unit, 1 - playerIndex, 'onDeath');
            owner.hero.health = 30;
            E.heroHealed(newState, 1 - playerIndex, heroBefore, self);
            addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${owner.username}'s</span> <span class="spell-name">Sacred Dragon</span> restored their hero to <span class="heal">full health</span>`);
        }

        // Přidáme efekt pro Arcane Summoner
        if (unit.name === 'Arcane Summoner') {
            const player = newState.players[1 - playerIndex];
            const shuffledWisps = [];
            E.triggered(newState, unit, owner, 'onDeath');
            for (let i = 0; i < 2; i++) {
                const arcaneWisp = new UnitCard(
                    uniqueId('wisp'),
                    'Arcane Wisp',
                    1,
                    1,
                    1,
                    'When this minion dies, add a copy of The Coin to your hand',
                    'arcaneWisp',
                    'uncommon'
                );
                // Vložíme Arcane Wisp na náhodnou pozici v balíčku
                const randomIndex = Math.floor(random() * (player.deck.length + 1));
                player.deck.splice(randomIndex, 0, arcaneWisp);
                shuffledWisps.push(arcaneWisp);
            }
            E.cardsShuffledIntoDeck(newState, owner, shuffledWisps, self);
            addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Arcane Summoner</span> shuffled two <span class="spell-name">Arcane Wisps</span> into their deck`);
        }

        // Přidáme efekt pro Eternal Wanderer
        if (unit.name === 'Eternal Wanderer') {
            const player = newState.players[1 - playerIndex];
            if (player.hand.length < 10) {
                const wanderer = new UnitCard(
                    uniqueId('wanderer'),
                    'Eternal Wanderer',
                    6,
                    5,
                    5,
                    'Cannot attack the turn it is played. When this minion dies, return it to your hand',
                    'eternalWanderer',
                    'epic'
                );
                E.triggered(newState, unit, owner, 'onDeath');
                player.hand.push(wanderer);
                E.cardAddedToHand(newState, owner, wanderer, 'generated', self);
                addCombatLogMessage(newState, html`<span class="${(1 - playerIndex) === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Eternal Wanderer</span> returned to their hand`);
            }
        }

        // Frost Spirit efekt
        if (unit.name === 'Frost Spirit') {
            const enemyPlayer = newState.players[playerIndex];
            var availableTargets = enemyPlayer.field.filter(target => target && target.health > 0);
            if (availableTargets.length > 0) {
                var randomTarget = availableTargets[Math.floor(random() * availableTargets.length)];
                const wasFrozen = randomTarget.frozen;
                E.triggered(newState, unit, owner, 'onDeath');
                randomTarget.frozen = true;
                randomTarget.frozenLastTurn = false;
                E.freezeApplied(newState, randomTarget, playerIndex, wasFrozen, self);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${unit.name}</span> <span class="freeze">froze</span> enemy <span class="spell-name">${randomTarget.name}</span>`);
            }
        }

        // Bee Guardian efekt
        if (unit.name === 'Bee Guardian') {
            const enemyPlayer = newState.players[playerIndex];
            if (enemyPlayer.deck.length > 0 && enemyPlayer.hand.length < 10) {
                E.triggered(newState, unit, owner, 'onDeath');
                var drawnCard = enemyPlayer.deck.pop();
                enemyPlayer.hand.push(drawnCard);
                E.cardTaken(newState, playerIndex, drawnCard, self);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'enemy-name' : 'player-name'}">${opponent.username}</span> drew a card from <span class="spell-name">Bee Guardian's</span> death effect`);
            }
        }
    }
    return afterEffectFunc;
}

// Vrátí důvod, proč kouzlo nejde seslat, nebo null
function getSpellCastError(card, player, opponent) {
    if (card.name === 'Mind Control') {
        if (player.field.length >= 7) return 'Your field is full! Cannot take control of enemy minion.';
        if (!opponent.field.some(unit => unit)) return 'No enemy minions to control!';
    }
    if (card.name === 'Mirror Image' && player.field.length >= 7) return 'Your field is full!';
    return null;
}

// Proč kouzlo nejde seslat i s cenou (daň Spell Breaker): { code, text } nebo null
function getSpellError(card, player, opponent) {
    const castError = getSpellCastError(card, player, opponent);
    if (castError) return { code: /full/.test(castError) ? 'BOARD_FULL' : 'NO_VALID_TARGET', text: castError };
    const extraCost = getSpellTax(opponent);
    if (player.mana < card.manaCost + extraCost) {
        return { code: 'NOT_ENOUGH_MANA', text: `Spell costs ${extraCost} more due to enemy Spell Breaker!` };
    }
    return null;
}

// Proč by engine kartu z ruky teď nezahrál: { code, text } nebo null. Stejné
// kontroly jako playCardCommon, bez změny stavu (nápověda playable v pohledu hráče).
// target: undefined = jen nápověda (jde kartu zahrát s nějakým cílem?), jinak cíl
// žádosti (null nebo Ref z pohledu hráče).
function getPlayError(state, playerIndex, cardIndex, target = undefined) {
    const player = state.players[playerIndex];
    const opponent = state.players[1 - playerIndex];
    const card = player.hand[cardIndex];
    if (!card) return { code: 'INVALID_REQUEST', text: 'Invalid request.' };
    if (card.name === 'Hand of Fate') return null;
    if (player.mana < card.manaCost) return { code: 'NOT_ENOUGH_MANA', text: 'Not enough mana!' };
    if (card.type === 'secret') {
        return player.secrets.some(secret => secret.name === card.name && !secret.isRevealed)
            ? { code: 'SECRET_ALREADY_ACTIVE', text: 'You already have this secret active!' }
            : null;
    }
    if (card instanceof UnitCard) {
        if (player.field.length >= 7) return { code: 'BOARD_FULL', text: 'No space on the field!' };
        return T.checkTarget(state, playerIndex, T.cardTargeting(card), target).error || null;
    }
    if (card instanceof SpellCard) {
        return getSpellError(card, player, opponent)
            || T.checkTarget(state, playerIndex, T.cardTargeting(card), target).error
            || null;
    }
    return null;
}

// Proč by engine schopnost hrdiny teď nepoužil: { code, text } nebo null
// (target jako u getPlayError)
function getHeroAbilityError(state, playerIndex, target = undefined) {
    const player = state.players[playerIndex];
    if (!player.hero || player.hero.hasUsedAbility) return { code: 'ABILITY_ALREADY_USED', text: 'Hero ability already used this turn!' };
    if (player.mana < player.hero.abilityCost) return { code: 'NOT_ENOUGH_MANA', text: 'Not enough mana!' };
    if (!(player.hero.id >= 1 && player.hero.id <= 6)) return { code: 'INVALID_REQUEST', text: 'This hero has no ability.' };
    return T.checkTarget(state, playerIndex, T.abilityTargeting(state, playerIndex), target).error || null;
}

// O kolik many jsou kouzla dražší kvůli soupeřovým Spell Breakerům
function getSpellTax(opponent) {
    return opponent.field.filter(unit => unit && unit.name === 'Spell Breaker').length;
}

// Kopie karty z ruky soupeře. SecretCard dědí ze SpellCard, proto se testuje dřív.
function copyCard(card) {
    const id = uniqueId('copy');
    if (card instanceof UnitCard) {
        return new UnitCard(id, card.name, card.manaCost, card.attack, card.health, card.effect, card.image, card.rarity);
    }
    if (card instanceof SecretCard) {
        return new SecretCard(id, card.name, card.manaCost, card.effect, card.image, card.rarity, card.triggerType);
    }
    return new SpellCard(id, card.name, card.manaCost, card.effect, card.image, card.rarity);
}

// Hand of Fate a Fate Token kopírovat nejde
function getCopyableCards(hand) {
    return hand.filter(card => card.name !== 'Hand of Fate' && card.name !== 'Fate Token');
}

// Zdraví jednotky po léčení: nejvýš maximum, ale nikdy méně než teď. Bonusy
// „+X Health" (Taunt Collector, Zoxus…) zvyšují jen zdraví, ne maximum; léčení
// dřív takové jednotce zdraví bez jakékoli události snížilo.
function healedHealth(unit, amount) {
    return Math.max(unit.health, Math.min(unit.maxHealth, unit.health + amount));
}

// Vyléčí jednotku nejvýš na její maximum; vrátí, kolik zdraví přibylo
function healUnit(state, unit, owner, amount, source) {
    const before = unit.health;
    unit.health = healedHealth(unit, amount);
    E.unitHealed(state, unit, owner, before, source);
    return unit.health - before;
}

// Úklid po účincích, které mohly zabít jednotky: ohlásí smrti, započítá je
// (Ancient Colossus zlevní) a odebere mrtvé ze stolu
function removeDeadUnits(newState) {
    E.sweepDeaths(newState);
    newState.players.forEach(player => {
        const deadUnits = player.field.filter(unit => unit && unit.health <= 0).length;
        newState.deadMinionsCount += deadUnits;

        // Aktualizujeme cenu Ancient Colossus ve všech místech
        newState.players.forEach(p => {
            // V ruce
            p.hand.forEach(card => {
                if (card.name === 'Ancient Colossus') {
                    card.manaCost = Math.max(1, 30 - newState.deadMinionsCount);
                }
            });
            // V balíčku
            p.deck.forEach(card => {
                if (card.name === 'Ancient Colossus') {
                    card.manaCost = Math.max(1, 30 - newState.deadMinionsCount);
                }
            });
        });

        // Odstraníme mrtvé jednotky
        player.field = player.field.filter(unit => unit && unit.health > 0);
    });
}

// Jednotka vrácená do ruky je karta ve výchozím stavu (bez poškození, buffů a
// zmrazení), se stejným instanceId kvůli animaci
function freshUnitCard(unit) {
    const fresh = new UnitCard(unit.id, unit.name, unit.manaCost,
        unit.printedAttack ?? unit.attack, unit.printedHealth ?? unit.maxHealth,
        unit.effect, unit.image, unit.rarity);
    fresh.instanceId = unit.instanceId;
    return fresh;
}

// target: cíl zvolený při zahrání (TARGETING-PROPOSAL), rule: pravidlo cílení karty
function handleSpellEffects(card, player, opponent, state, playerIndex, target = null, rule = null) {
    debugLog('Začátek aplikace kouzla:', {
        cardName: card.name,
        playerMana: player.mana,
        playerHealth: player.hero.health,
        opponentHealth: opponent.hero.health
    });

    const newState = { ...state };
    // Kouzlo jako původce efektů a index soupeře pro události
    const src = newState.eventLog ? E.cardEntity(card, playerIndex) : null;
    const opponentIndex = 1 - playerIndex;
    // Jednotka reagující na seslání kouzla: událost triggered a změna statistik
    const onSpellCast = (unit, attackBefore, healthBefore, maxHealthBefore) => {
        if (!newState.eventLog) return;
        E.statsChanged(newState, unit, playerIndex, attackBefore, healthBefore, maxHealthBefore, E.unitEntity(unit, playerIndex));
    };

    // Přidáme efekt Arcane Protector k existujcí kontrole
    player.field.forEach(unit => {
        if (unit.name === 'Arcane Familiar' || unit.name === 'Arcane Protector' || unit.name === 'Mana Wyrm') {
            E.triggered(newState, unit, playerIndex, 'onSpellCast');
            unit.attack += 1;
            onSpellCast(unit, unit.attack - 1, unit.health, unit.maxHealth);
            debugLog(`${unit.name} posílen:`, {
                unitName: unit.name,
                newAttack: unit.attack
            });
            // Přidáme notifikaci o posílení
            if (!newState.notification) {
                newState.notification = {
                    message: `${unit.name} gained +1 attack!`,
                    forPlayer: playerIndex
                };
            }
        }
    });

    const playerName = player.username;
    const opponentName = opponent.username;

    // Přidáme efekt Battle Mage
    player.field.forEach(unit => {
        if (unit.name === 'Battle Mage') {
            E.triggered(newState, unit, playerIndex, 'onSpellCast');
            unit.attack += 2;
            onSpellCast(unit, unit.attack - 2, unit.health, unit.maxHealth);
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}'s</span> <span class="spell-name">Battle Mage</span> gained <span class="attack">+2 attack</span>`);
        }
    });

    // Přidáme efekt Arcane Berserker
    player.field.forEach(unit => {
        if (unit.name === 'Arcane Berserker') {
            E.triggered(newState, unit, playerIndex, 'onSpellCast');
            unit.attack += 2;
            onSpellCast(unit, unit.attack - 2, unit.health, unit.maxHealth);
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}'s</span> <span class="spell-name">Arcane Berserker</span> gained <span class="attack">+2 attack</span>`);
        }
    });

    // Přidáme efekt Runic Warden
    player.field.forEach(unit => {
        if (unit.name === 'Runic Warden') {
            E.triggered(newState, unit, playerIndex, 'onSpellCast');
            unit.health += 2;
            unit.maxHealth += 2;
            onSpellCast(unit, unit.attack, unit.health - 2, unit.maxHealth - 2);
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}'s</span> <span class="spell-name">Runic Warden</span> gained <span class="health">+2 health</span>`);
        }
    });

    // Cíl zvolený při zahrání musí platit i těsně před účinkem; jinak cílená část
    // propadne a proběhne jen pevná část (ve v1 to žádná karta nezpůsobí)
    const aimed = target && rule && T.stillValid(newState, playerIndex, rule, target) ? target : null;
    // Poškození zvolené jednotce (Divine Shield, kletba, smrt a deathrattly jako u ostatních kouzel)
    const damageUnit = (unit, amount, ignoreDivineShield = false) => {
        const afterEffect = handleUnitDamage(unit, amount, opponent, playerIndex, newState, ignoreDivineShield, src);
        if (afterEffect) afterEffect();
    };
    const spellOnUnit = (name, amount) => {
        damageUnit(aimed.unit, amount);
        newState.notification = { message: `${name} dealt ${amount} damage to ${aimed.unit.name}!`, forPlayer: playerIndex };
        addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">${name}</span> dealing <span class="damage">${amount} damage</span> to <span class="spell-name">${aimed.unit.name}</span>`);
    };
    // Kouzla, která cílí na postavu, ale nemají zvolený platný cíl, neudělají nic
    // (Holy Strike a Soothing Return mají pevnou část, ta proběhne vždy)
    if (T.SPELLS[card.name] && !aimed && card.name !== 'Holy Strike' && card.name !== 'Soothing Return') {
        addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">${card.name}</span> but the target was gone`);
        return checkGameOver(newState);
    }

    switch (card.name) {
        case 'Fireball':
            if (aimed.kind === 'unit') {
                spellOnUnit('Fireball', 6);
                break;
            }
            // Fireball nyní působí pouze 6 poškození nepřátelskému hrdinovi
            opponent.hero.health = Math.max(0, opponent.hero.health - 6);
            E.heroDamaged(newState, opponentIndex, 6, src);
            debugLog('Fireball zasáhl hrdinu:', {
                damage: 6,
                newHealth: opponent.hero.health
            });
            newState.notification = {
                message: `Fireball dealt 6 damage to the ${opponentName}'s hero!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Fireball</span> dealing <span class="damage">6 damage</span> to ${opponentName}'s hero`);
            break;

        case 'Hellfire':
            if (aimed.kind === 'unit') {
                spellOnUnit('Hellfire', 10);
                break;
            }
            opponent.hero.health = Math.max(0, opponent.hero.health - 10);
            E.heroDamaged(newState, opponentIndex, 10, src);
            newState.notification = {
                message: `Hellfire dealt 10 damage to the ${opponentName}'s hero!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Hellfire</span> dealing <span class="damage">10 damage</span> to ${opponentName}'s hero`);
            break;

        case 'Lightning Bolt':
            if (aimed.kind === 'unit') {
                spellOnUnit('Lightning Bolt', 3);
                break;
            }
            opponent.hero.health = Math.max(0, opponent.hero.health - 3);
            E.heroDamaged(newState, opponentIndex, 3, src);
            newState.notification = {
                message: `Lightning Bolt dealt 3 damage to the ${opponentName}'s hero!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Lightning Bolt</span> dealing <span class="damage">3 damage</span> to ${opponentName}'s hero`);
            break;

        case 'Healing Touch':
            if (aimed.kind === 'unit') {
                const healed = healUnit(newState, aimed.unit, playerIndex, 8, src);
                newState.notification = { message: `Healing Touch restored ${healed} health to ${aimed.unit.name}!`, forPlayer: playerIndex };
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Healing Touch</span> restoring <span class="heal">${healed} health</span> to <span class="spell-name">${aimed.unit.name}</span>`);
                break;
            }
            const oldHealth = player.hero.health;
            player.hero.health = Math.min(player.hero.health + 8, 30);
            var healAmount = player.hero.health - oldHealth;
            E.heroHealed(newState, playerIndex, oldHealth, src);

            debugLog('Healing Touch vyléčil:', {
                healAmount,
                newHealth: player.hero.health
            });
            newState.notification = {
                message: `Healing Touch restored ${healAmount} health to your hero!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Healing Touch</span> restoring <span class="heal">${healAmount} health</span>`);
            break;

        case 'Glacial Burst':
            opponent.field.forEach(unit => {
                if (unit) {
                    const wasFrozen = unit.frozen;
                    unit.frozen = true;
                    unit.frozenLastTurn = false;
                    E.freezeApplied(newState, unit, opponentIndex, wasFrozen, src);
                }
            });
            newState.notification = {
                message: 'All enemy units were frozen!',
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Glacial Burst</span> and <span class="freeze">froze all enemy units</span>`);
            break;

        case 'Inferno Wave':
            const damagedUnits = opponent.field.filter(unit => unit).length;
            var afterEffectFuncs = [];
            opponent.field.forEach(unit => {
                let afterEffectFunc = handleUnitDamage(unit, 4, opponent, playerIndex, newState, false, src);
                if (afterEffectFunc) {
                    afterEffectFuncs.push(afterEffectFunc);
                }
            });
            afterEffectFuncs.forEach(func => func());
            newState.notification = {
                message: 'Inferno Wave dealt 4 damage to all enemy units!',
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Inferno Wave</span> dealing <span class="damage">4 damage</span> to ${damagedUnits} enemy units`);
            break;

        case 'The Coin':
            var manaBefore = player.mana;
            player.mana = Math.min(player.mana + 1, 10);
            E.manaChanged(newState, playerIndex, manaBefore, 'effect', src);
            newState.notification = {
                message: 'Gained 1 mana crystal!',
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> used <span class="spell-name">The Coin</span> and gained <span class="mana">1 mana crystal</span>`);
            break;

        case 'Arcane Intellect':
            const cardsDrawn = [];
            for (let i = 0; i < 2; i++) {
                if (player.deck.length > 0) {
                    const drawnCard = player.deck.pop();
                    if (player.hand.length < 10) {
                        player.hand.push(drawnCard);
                        cardsDrawn.push(drawnCard.name);
                    }
                    E.cardTaken(newState, playerIndex, drawnCard, src);
                }
            }
            newState.notification = {
                message: `Drew ${cardsDrawn.length} cards!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Arcane Intellect</span> and <span class="draw">drew ${cardsDrawn.length} cards</span>`);
            break;

        case 'Mind Control':
            // Vybraná nepřátelská jednotka (místo na stole hlídá getSpellCastError)
            const targetUnit = aimed.unit;

            // Najdeme původní index jednotky v poli protivníka
            const originalIndex = opponent.field.indexOf(targetUnit);
            opponent.field[originalIndex] = null; // Odstraníme jednotku z původní pozice

            // Převzetí je trvalé, i když jednotku soupeř ukradl jen dočasně (Phantom Mirage)
            delete targetUnit.temporaryOwnerChange;
            delete targetUnit.originalOwner;
            delete targetUnit.turnsUntilReturn;

            // Přidáme jednotku do pole hráče
            targetUnit.hasAttacked = true; // Nemůže útočit v tomto kole
            player.field.push(targetUnit);
            recordControlChanged(newState, targetUnit, opponentIndex, playerIndex, 'mindControl', false, src);

            newState.notification = {
                message: `Took control of enemy ${targetUnit.name}!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mind Control</span> and took control of <span class="spell-name">${targetUnit.name}</span>`);
            break;

        case 'Arcane Explosion':
            let damagedCount = 0;
            var afterEffectFuncs = [];
            opponent.field.forEach(unit => {
                if (unit) {
                    var afterEffectFunc = handleUnitDamage(unit, 1, opponent, playerIndex, newState, false, src);
                    if (afterEffectFunc) {
                        afterEffectFuncs.push(afterEffectFunc);
                    }
                    damagedCount++;
                }
            });
            afterEffectFuncs.forEach(func => func());
            newState.notification = {
                message: `Dealt 1 damage to ${damagedCount} enemy minions!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Arcane Explosion</span> dealing <span class="damage">1 damage</span> to ${damagedCount} enemy minions`);
            break;

        case 'Holy Nova':
            let healedCount = 0;
            let damagedEnemies = 0;
            var afterEffectFuncs = [];
            // Poškození nepřátel
            opponent.field.forEach(unit => {
                if (unit) {
                    var afterEffectFunc = handleUnitDamage(unit, 2, opponent, playerIndex, newState, false, src);
                    if (afterEffectFunc) {
                        afterEffectFuncs.push(afterEffectFunc);
                    }
                    damagedEnemies++;
                }
            });
            afterEffectFuncs.forEach(func => func());
            opponent.hero.health = Math.max(0, opponent.hero.health - 2);
            E.heroDamaged(newState, opponentIndex, 2, src);

            // Léčení přátel
            player.field.forEach(unit => {
                if (unit) {
                    const oldHealth = unit.health;
                    unit.health = healedHealth(unit, 2);
                    E.unitHealed(newState, unit, playerIndex, oldHealth, src);
                    if (unit.health > oldHealth) healedCount++;
                }
            });
            const oldHeroHealth = player.hero.health;
            player.hero.health = Math.min(30, player.hero.health + 2);
            E.heroHealed(newState, playerIndex, oldHeroHealth, src);
            if (player.hero.health > oldHeroHealth) healedCount++;

            newState.notification = {
                message: `Dealt 2 damage to all enemies and restored 2 health to all friendly characters!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Holy Nova</span> dealing <span class="damage">2 damage</span> to enemies and restoring <span class="heal">2 health</span> to friendly characters`);
            break;

        case 'Mana Surge':
            var manaBefore = player.mana;
            // Nejprve vrátíme manu za kouzlo (protože jsme ji odečetli na začátku)
            player.mana += card.manaCost;
            // Doplníme manu na maximum dostupné v tomto kole
            player.mana = player.maxMana;
            E.manaChanged(newState, playerIndex, manaBefore, 'effect', src);

            newState.notification = {
                message: `Restored mana to maximum (${player.maxMana})!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mana Surge</span> and restored mana to <span class="mana">${player.maxMana}</span>`);
            break;

        case 'Mana Fusion':
            var manaBefore = player.mana;
            player.mana = Math.min(player.mana + 2, 10);
            E.manaChanged(newState, playerIndex, manaBefore, 'effect', src);
            player.overloadedMana = (player.overloadedMana || 0) + 2;
            recordOverload(newState, playerIndex, 2, src);
            addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> gained <span class="mana">2 temporary mana</span> but will be overloaded next turn`);
            break;

        case 'Soul Exchange':
            const playerHealth = player.hero.health;
            player.hero.health = opponent.hero.health;
            opponent.hero.health = playerHealth;
            E.record(newState, 'heroHealthSwapped', newState.eventLog && {
                heroes: [
                    { hero: E.heroEntity(playerIndex), health: player.hero.health, previousHealth: playerHealth },
                    { hero: E.heroEntity(opponentIndex), health: opponent.hero.health, previousHealth: player.hero.health }
                ],
                source: src
            });
            newState.notification = {
                message: `Swapped hero health with opponent!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Soul Exchange</span> and swapped hero health values`);
            break;

        case 'Arcane Storm':
           var damage = 8;

            // Poškození všech postav
            player.hero.health = Math.max(0, player.hero.health - damage);
            E.heroDamaged(newState, playerIndex, damage, src);
            opponent.hero.health = Math.max(0, opponent.hero.health - damage);
            E.heroDamaged(newState, opponentIndex, damage, src);
            var afterEffectFuncs = [];
            // Upravené zpracování poškození jednotek

            player.field.forEach(unit => {
                var afterEffectFunc = handleUnitDamage(unit, damage, player, 1 - playerIndex, newState, false, src);
                if (afterEffectFunc) {
                    afterEffectFuncs.push(afterEffectFunc);
                }
            });

            //var afterEffectFunc = handleUnitDamage(unit, 1, opponent, playerIndex, newState);
            opponent.field.forEach(unit => {
                var afterEffectFunc = handleUnitDamage(unit, damage, opponent, playerIndex, newState, false, src);
                if (afterEffectFunc) {
                    afterEffectFuncs.push(afterEffectFunc);
                }
            });
            afterEffectFuncs.forEach(func => func());

            newState.notification = {
                message: `Arcane Storm dealt ${damage} damage to all characters!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Arcane Storm</span> dealing <span class="damage">${damage} damage</span> to all characters`);
            break;

        case 'Mirror Image':
            const maxNewImages = Math.min(2, 7 - player.field.length);

            const mirrorImages = [];
            for (let i = 0; i < maxNewImages; i++) {
                mirrorImages.push(new UnitCard(
                    uniqueId('mirror'),
                    'Mirror Image',
                    0,
                    0,
                    2,
                    'Taunt',
                    'mirrorImage',
                    'common'
                ));
            }

            player.field.push(...mirrorImages);
            mirrorImages.forEach(image => E.unitSummoned(newState, image, playerIndex, 'summoned', src));
            newState.notification = {
                message: `Created ${mirrorImages.length} Mirror Images with Taunt!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mirror Image</span> and summoned ${mirrorImages.length} Mirror Images`);
            break;

        case 'Sacrifice Pact':
            // Způsobí 3 poškození vlastnímu hrdinovi
            player.hero.health = Math.max(0, player.hero.health - 3);
            E.heroDamaged(newState, playerIndex, 3, src);
            // Lízneme 2 karty
            for (let i = 0; i < 2; i++) {
                if (player.deck.length > 0 && player.hand.length < 10) {
                    const drawnCard = player.deck.pop();
                    player.hand.push(drawnCard);
                    E.cardTaken(newState, playerIndex, drawnCard, src);
                }
            }
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Sacrifice Pact</span> taking <span class="damage">3 damage</span> and drawing cards`);
            break;

        case 'Mass Fortification':
            let buffedCount = 0;
            player.field.forEach(unit => {
                if (unit) {
                    const hadTaunt = unit.hasTaunt;
                    unit.hasTaunt = true;
                    E.keywordChanged(newState, unit, playerIndex, 'taunt', hadTaunt, src);
                    unit.health += 2;
                    unit.maxHealth += 2;
                    E.statsChanged(newState, unit, playerIndex, unit.attack, unit.health - 2, unit.maxHealth - 2, src);
                    buffedCount++;
                }
            });
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mass Fortification</span> buffing ${buffedCount} minions`);
            break;

        case 'Magic Arrows':
            let arrowsShot = 0;
            let damageLog = [];

            while (arrowsShot < 3) {
                // Vytvoříme seznam všech možných cílů (hrdina + minioni)
                const targets = [...opponent.field.filter(unit => unit !== null && unit.health > 0)];
                if (opponent.hero.health > 0) {
                    targets.push(opponent.hero);
                }

                if (targets.length === 0) break;

                // Vybereme náhodný cíl
                const target = targets[Math.floor(random() * targets.length)];
                
                if (target === opponent.hero) {
                    opponent.hero.health = Math.max(0, opponent.hero.health - 1);
                    E.heroDamaged(newState, opponentIndex, 1, src);
                    damageLog.push('hero');
                } else {
                    handleUnitDamage(target, 1, opponent, playerIndex, newState, false, src);
                    damageLog.push(target.name);
                }

                arrowsShot++;
            }

            // Vytvoříme zprávu pro combat log
            const arrowsMessage = joinHtml(damageLog.map(target => (target === 'hero'
                ? html`enemy hero`
                : html`<span class="spell-name">${target}</span>`)), ', ');

            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Magic Arrows</span> hitting ${arrowsMessage}`);
            break;

        case 'Divine Formation':
            let tauntsGiven = 0;
            player.field.forEach(unit => {
                if (unit && unit.hasDivineShield && !unit.hasTaunt) {
                    unit.hasTaunt = true;
                    E.keywordChanged(newState, unit, playerIndex, 'taunt', false, src);
                    tauntsGiven++;
                }
            });
            
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Divine Formation</span> giving <span class="buff">Taunt</span> to ${tauntsGiven} Divine Shield minions`);
            break;

        case 'Mind Theft':
            if (opponent.hand.length === 0) {
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mind Theft</span> but opponent's hand was empty`);
                break;
            }
            
            var randomIndex = Math.floor(random() * opponent.hand.length);
            const stolenCard = opponent.hand[randomIndex];
            opponent.hand.splice(randomIndex, 1);

            if (player.hand.length < 10) {
                player.hand.push(stolenCard);
                E.record(newState, 'cardStolen', newState.eventLog && {
                    from: E.SIDES[opponentIndex], to: E.SIDES[playerIndex],
                    card: E.cardView(stolenCard, playerIndex), handIndex: E.handPosition(newState, player.hand, stolenCard), burned: false, source: src
                });
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mind Theft</span> and stole a card from opponent's hand`);
            } else {
                // Ukradená karta se do plné ruky nevejde a zmizí; zloděj ji neuvidí
                E.record(newState, 'cardStolen', newState.eventLog && {
                    from: E.SIDES[opponentIndex], to: E.SIDES[playerIndex],
                    card: E.cardView(stolenCard, opponentIndex, 'owner'), handIndex: null, burned: true, source: src
                });
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mind Theft</span> but their hand was full`);
            }
            break;

        case 'Shield Breaker':
            let shieldsDestroyed = 0;
            var afterEffectFuncs = [];
            opponent.field.forEach(unit => {
                if (unit && unit.hasDivineShield) {
                    // Použijeme handleUnitDamage s nulovým poškozením, aby se spustily efekty ztráty Divine Shield
                    var afterEffectFunc = handleUnitDamage(unit, 0, opponent, playerIndex, newState, false, src);
                    if (afterEffectFunc) {
                        afterEffectFuncs.push(afterEffectFunc);
                    }
                    shieldsDestroyed++;
                }
            });
            afterEffectFuncs.forEach(func => func());
            if (shieldsDestroyed > 0) {
                var heroBefore = player.hero.health;
                player.hero.health = Math.min(30, player.hero.health + shieldsDestroyed);
                E.heroHealed(newState, playerIndex, heroBefore, src);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Shield Breaker</span> destroying <span class="buff">${shieldsDestroyed} Divine Shields</span> and restoring <span class="heal">${shieldsDestroyed} health</span>`);
            } else {
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Shield Breaker</span> but found no Divine Shields`);
            }
            break;

        case 'Mind Copy':
            // Vybereme náhodnou kartu z ruky protivníka, která není Hand of Fate ani Fate Token
            var validCardsToCopy = getCopyableCards(opponent.hand);

            if (validCardsToCopy.length === 0) {
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mind Copy</span> but there was nothing to copy`);
                break;
            }

            if (player.hand.length < 10) {
                const copiedCard = copyCard(validCardsToCopy[Math.floor(random() * validCardsToCopy.length)]);
                player.hand.push(copiedCard);
                // Kopii vidí jen sesílající; soupeř neví, kterou kartu ztratil z dohledu
                E.cardAddedToHand(newState, playerIndex, copiedCard, 'copied', src, 'owner');
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mind Copy</span> and copied a card from opponent's hand`);
            } else {
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mind Copy</span> but their hand was full`);
            }
            break;

        case 'Mass Dispel':
            let tauntsRemoved = 0;
            // Odstraníme Taunt všem jednotkám na poli
            player.field.forEach(unit => {
                if (unit && unit.hasTaunt) {
                    unit.hasTaunt = false;
                    E.keywordChanged(newState, unit, playerIndex, 'taunt', true, src);
                    tauntsRemoved++;
                }
            });
            opponent.field.forEach(unit => {
                if (unit && unit.hasTaunt) {
                    unit.hasTaunt = false;
                    E.keywordChanged(newState, unit, opponentIndex, 'taunt', true, src);
                    tauntsRemoved++;
                }
            });
            
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mass Dispel</span> removing <span class="buff">Taunt</span> from ${tauntsRemoved} minions`);
            break;

        case 'Frostbolt':
            var randomTarget = aimed.unit;
            var afterEffectFunc = handleUnitDamage(randomTarget, 3, opponent, playerIndex, newState, false, src);
            if (afterEffectFunc) afterEffectFunc();

            var wasFrozen = randomTarget.frozen;
            randomTarget.frozen = true;
            randomTarget.frozenLastTurn = false;
            randomTarget.canAttack = false;
            E.freezeApplied(newState, randomTarget, opponentIndex, wasFrozen, src);
            
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Frostbolt</span> dealing <span class="damage">3 damage</span> and <span class="freeze">freezing</span> <span class="spell-name">${randomTarget.name}</span>`);
            break;

        case 'Polymorph Wave':
            // Transformujeme všechny jednotky na obou stranách pole
            [...player.field, ...opponent.field].forEach((unit, index) => {
                if (unit) {
                    const isDuck = new UnitCard(
                        uniqueId('duck'),
                        'Duck',
                        1,
                        1,
                        1,
                        'Quack! I used to be something more majestic...',
                        'duck',
                        'common'
                    );
                    const duckOwner = index < player.field.length ? playerIndex : opponentIndex;
                    if (index < player.field.length) {
                        player.field[index] = isDuck;
                    } else {
                        opponent.field[index - player.field.length] = isDuck;
                    }
                    recordTransform(newState, unit, isDuck, duckOwner, src);
                }
            });
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Polymorph Wave</span> transforming all minions into Ducks`);
            break;

        case 'Holy Strike':
            // 3 poškození vybrané nepřátelské jednotce, léčení hrdiny proběhne vždy
            if (aimed) {
                var randomTarget = aimed.unit;
                damageUnit(randomTarget, 3);

                // Léčení hrdiny
                var healAmount = 2;
                var heroBefore = player.hero.health;
                player.hero.health = Math.min(30, player.hero.health + healAmount);
                E.heroHealed(newState, playerIndex, heroBefore, src);

                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Holy Strike</span> dealing <span class="damage">3 damage</span> to <span class="spell-name">${randomTarget.name}</span> and restoring <span class="heal">2 health</span>`);
            } else {
                // Pokud nejsou cíle, stále vyléčíme hrdinu
                var heroBefore = player.hero.health;
                player.hero.health = Math.min(30, player.hero.health + 2);
                E.heroHealed(newState, playerIndex, heroBefore, src);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Holy Strike</span> restoring <span class="heal">2 health</span>`);
            }
            break;

        case 'Battle Cry':
            let buffedUnits = 0;
            player.field.forEach(unit => {
                if (unit) {
                    unit.attack += 1;
                    if (unit.baseAttack !== undefined) {
                        unit.baseAttack += 1;
                    }
                    E.statsChanged(newState, unit, playerIndex, unit.attack - 1, unit.health, unit.maxHealth, src);
                    buffedUnits++;
                }
            });
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Battle Cry</span> giving <span class="buff">+1 Attack</span> to ${buffedUnits} minions`);
            break;

        case 'Soothing Return':
            // Vybraná nepřátelská jednotka se vrátí do ruky svého původního vlastníka
            // (i když ji soupeř jen dočasně ukradl) jako karta ve výchozím stavu.
            // Do plné ruky se nevejde: zničí se. Léčení hrdiny proběhne vždy.
            if (aimed) {
                const returned = aimed.unit;
                const ownerIndex = returned.temporaryOwnerChange ? returned.originalOwner : opponentIndex;
                const owner = newState.players[ownerIndex];
                if (owner.hand.length < 10) {
                    const card = freshUnitCard(returned);
                    owner.hand.push(card);
                    opponent.field = opponent.field.filter(unit => unit !== returned);
                    E.record(newState, 'unitReturnedToHand', newState.eventLog && {
                        unit: E.unitEntity(returned, opponentIndex),
                        player: E.SIDES[ownerIndex],
                        card: E.cardView(card, ownerIndex),
                        handIndex: E.handPosition(newState, owner.hand, card),
                        source: src
                    });
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Soothing Return</span>, returning <span class="spell-name">${returned.name}</span> to hand and restoring <span class="heal">3 health</span>`);
                } else {
                    damageUnit(returned, returned.health, true);
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Soothing Return</span>; <span class="spell-name">${returned.name}</span> was destroyed because the hand was full`);
                }
            }
            var heroBefore = player.hero.health;
            player.hero.health = Math.min(30, player.hero.health + 3);
            E.heroHealed(newState, playerIndex, heroBefore, src);
            break;

        case 'Death Touch':
            if (aimed) {
                var randomTarget = aimed.unit;
                // Odstraníme kartu z pole
                var afterEffectFunc = handleUnitDamage(randomTarget, randomTarget.health, opponent, playerIndex, newState,true, src);
                if (afterEffectFunc) afterEffectFunc();             
                
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Death Touch</span>, destroying <span class="spell-name">${randomTarget.name}</span>`);
            }
            break;

        case 'Unity Strike':
            var friendlyMinions = player.field.filter(unit => unit !== null).length;
            var damage = friendlyMinions;
            if (aimed.kind === 'unit') {
                spellOnUnit('Unity Strike', damage);
                break;
            }
            opponent.hero.health = Math.max(0, opponent.hero.health - damage);
            E.heroDamaged(newState, opponentIndex, damage, src);
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Unity Strike</span> dealing <span class="damage">${damage} damage</span> based on friendly minions`);
            break;

        case 'Source Healing':
            var totalMinions = player.field.filter(unit => unit !== null).length + 
                               opponent.field.filter(unit => unit !== null).length;
            var healAmount = totalMinions;
            if (aimed.kind === 'unit') {
                const healed = healUnit(newState, aimed.unit, playerIndex, healAmount, src);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Source Healing</span> restoring <span class="heal">${healed} health</span> to <span class="spell-name">${aimed.unit.name}</span>`);
                break;
            }
            var heroBefore = player.hero.health;
            player.hero.health = Math.min(30, player.hero.health + healAmount);
            E.heroHealed(newState, playerIndex, heroBefore, src);
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Source Healing</span> restoring <span class="heal">${healAmount} health</span> based on total minions`);
            break;

        case 'Mystic Reversal':
            let swappedUnits = 0;
            let destroyedUnits = [];
            
            // Projdeme všechny přátelské jednotky a prohodíme jim útok a zdraví
            player.field.forEach((unit, index) => {
                if (unit) {
                    const tempAttack = unit.attack;
                    const tempHealth = unit.health;
                    
                    const tempMaxHealth = unit.maxHealth;
                    // Prohodíme hodnoty
                    unit.attack = tempHealth;
                    unit.health = tempAttack;
                    unit.maxHealth = tempAttack;
                    E.statsChanged(newState, unit, playerIndex, tempAttack, tempHealth, tempMaxHealth, src, 'swap');

                    swappedUnits++;
                    
                    // Pokud má jednotka po prohození 0 nebo méně zdraví, označíme ji ke zničení
                    if (unit.health <= 0) {
                        destroyedUnits.push({unit, index});
                    }
                }
            });
            
            // Zničíme jednotky s 0 nebo méně zdraví
            destroyedUnits.forEach(({unit}) => {
                addCombatLogMessage(newState, html`<span class="spell-name">${unit.name}</span> was destroyed after stat swap`);
            });
            
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> cast <span class="spell-name">Mystic Reversal</span> swapping attack and health of ${swappedUnits} friendly minions`);
            break;
    }

    // Odstranění mrtvých jednotek
    removeDeadUnits(newState);

    debugLog('Konec aplikace kouzla');
    return checkGameOver(newState);
}

// summonEvent: událost unitSummoned této jednotky (jen při záznamu událostí)
// target, rule: cíl battlecry zvolený při zahrání (TARGETING-PROPOSAL), null = bez cíle
function handleUnitEffects(card, player, opponent, state, playerIndex, summonEvent = null, target = null, rule = null) {
    const newState = { ...state };
    const playerName = player.username;
    const opponentName = opponent.username;

    // Události: jednotka je původcem všech efektů. Její vlastní statistiky a klíčová
    // slova se porovnají až po efektu (viz konec funkce).
    const recording = Boolean(newState.eventLog);
    const opponentIndex = 1 - playerIndex;
    let cardOwner = playerIndex;
    let src = null;
    let before = null;
    let announced = false;
    if (recording) {
        const owner = E.ownerOf(newState, card);
        if (owner !== -1) cardOwner = owner;
        src = E.unitEntity(card, cardOwner);
        before = {
            attack: card.attack, health: card.health, maxHealth: card.maxHealth,
            taunt: Boolean(card.hasTaunt), divineShield: Boolean(card.hasDivineShield), frozen: Boolean(card.frozen)
        };
    }
    // Zvolený cíl battlecry musí platit i těsně před účinkem (pojistka „fizzle")
    const aimed = target && rule && T.stillValid(newState, playerIndex, rule, target) ? target : null;
    let killedByBattlecry = false;
    // Ohlásí spuštění efektu při vyložení (jednou, před prvním viditelným účinkem)
    const announce = () => {
        if (!recording || announced) return;
        announced = true;
        E.triggered(newState, card, cardOwner, 'onPlay', T.targetFields(rule, aimed, targetEntity));
    };
    // Poškození zvolené nepřátelské jednotce; smrti se uklidí na konci
    const damageUnit = (unit, amount) => {
        announce();
        const afterEffect = handleUnitDamage(unit, amount, opponent, playerIndex, newState, false, src);
        if (afterEffect) afterEffect();
        killedByBattlecry = true;
    };
    const drawFor = (owner, drawnCard) => {
        announce();
        E.cardTaken(newState, owner, drawnCard, src);
    };
    const heroDamage = (owner, amount) => {
        announce();
        E.heroDamaged(newState, owner, amount, src);
    };
    const heroHeal = (owner, healthBefore) => {
        if (!recording || newState.players[owner].hero.health <= healthBefore) return;
        announce();
        E.heroHealed(newState, owner, healthBefore, src);
    };
    const freeze = (unit, owner, wasFrozen) => {
        announce();
        E.freezeApplied(newState, unit, owner, wasFrozen, src);
    };
    const keyword = (unit, owner, name, hadBefore) => {
        if (!recording) return;
        announce();
        E.keywordChanged(newState, unit, owner, name, hadBefore, src);
    };
    const discard = (discardedCard) => {
        if (!recording) return;
        announce();
        E.record(newState, 'cardDiscarded', { player: E.SIDES[playerIndex], card: E.cardView(discardedCard, playerIndex), source: src });
    };
    let heroBefore;

    switch (card.name) {
        case 'Fire Elemental':
            if (!aimed) break;
            if (aimed.kind === 'unit') {
                damageUnit(aimed.unit, 2);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Fire Elemental</span> dealing <span class="damage">2 damage</span> to <span class="spell-name">${aimed.unit.name}</span>`);
                break;
            }
            opponent.hero.health -= 2;
            heroDamage(opponentIndex, 2);
            newState.notification = {
                message: `Fire Elemental dealt 2 damage to the ${opponentName}'s hero!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Fire Elemental</span> dealing <span class="damage">2 damage</span> to ${opponentName}'s hero`);
            break;

        case 'Water Elemental':
            if (aimed) {
                const targetUnit = aimed.unit;
                const wasFrozen = targetUnit.frozen;
                targetUnit.frozen = true;
                targetUnit.frozenLastTurn = false;
                freeze(targetUnit, opponentIndex, wasFrozen);
                newState.notification = {
                    message: `Water Elemental froze enemy ${targetUnit.name}!`,
                    forPlayer: playerIndex
                };
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Water Elemental</span> and <span class="freeze">froze</span> enemy <span class="spell-name">${targetUnit.name}</span>`);
            }
            break;

        case 'Nimble Sprite':
            if (player.deck.length > 0) {
                const drawnCard = player.deck.pop();
                if (player.hand.length < 10) {
                    player.hand.push(drawnCard);
                }
                drawFor(playerIndex, drawnCard);
                if (player.hand.includes(drawnCard)) {
                    newState.notification = {
                        message: 'Nimble Sprite allowed you to draw a card!',
                        forPlayer: playerIndex
                    };
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Nimble Sprite</span> and <span class="draw">drew a card</span>`);
                }
            }
            break;

        case 'Shadow Assassin':
            if (!aimed) break;
            if (aimed.kind === 'unit') {
                damageUnit(aimed.unit, 2);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Shadow Assassin</span> dealing <span class="damage">2 damage</span> to <span class="spell-name">${aimed.unit.name}</span>`);
                break;
            }
            // Způsobí 2 poškození nepřátelskému hrdinovi při vyložení
            opponent.hero.health = Math.max(0, opponent.hero.health - 2);
            heroDamage(opponentIndex, 2);
            newState.notification = {
                message: 'Shadow Assassin dealt 2 damage to enemy hero!',
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Shadow Assassin</span> dealing <span class="damage">2 damage</span> to ${opponentName}'s hero`);
            break;

        case 'Mana Wyrm':
            // Efekt je implementován v handleSpellEffects - když je zahráno kouzlo
            break;

        case 'Soul Collector':
            // Efekt je implementován v combat logice - když jednotka zabije nepřítele
            break;

        case 'Time Weaver':
            // Logika se zpracuje ve funkci startNextTurn
            newState.notification = {
                message: 'Time Weaver will heal all friendly characters at the end of your turn!',
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Time Weaver</span> with end of turn healing effect`);
            break;

        case 'Mana Leech':
            // Efekt se zpracuje při útoku v combat logice
            break;

        case 'Mirror Entity':
            if (aimed) {
                announce();
                const randomUnit = aimed.unit;
                card.attack = randomUnit.attack;
                card.health = randomUnit.health;
                card.maxHealth = randomUnit.health;
                newState.notification = {
                    message: `Mirror Entity copied ${randomUnit.name}'s stats!`,
                    forPlayer: playerIndex
                };
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Mirror Entity</span> copying enemy <span class="spell-name">${randomUnit.name}</span>`);
            }
            break;

        case 'Mana Golem':
            card.attack = player.mana;
            newState.notification = {
                message: `Mana Golem's attack set to ${card.attack}!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Mana Golem</span> with <span class="attack">${card.attack} attack</span>`);
            break;

        case 'Spirit Healer':
            // Efekt se zpracuje při seslání kouzla
            break;

        case 'Spell Seeker':
            const spells = player.deck.filter(card => card.type === 'spell');
            if (spells.length > 0) {
                const randomSpell = spells[Math.floor(random() * spells.length)];
                const spellIndex = player.deck.indexOf(randomSpell);
                player.deck.splice(spellIndex, 1);
                if (player.hand.length < 10) {
                    player.hand.push(randomSpell);
                }
                drawFor(playerIndex, randomSpell);
                if (player.hand.includes(randomSpell)) {
                    newState.notification = {
                        message: `Drew ${randomSpell.name}!`,
                        forPlayer: playerIndex
                    };
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Spell Seeker</span> and <span class="draw">drew a spell</span>`);
                }
            }
            break;

        case 'Arcane Guardian':
            // Spočítáme počet kouzel v ruce
            var spellsInHand = player.hand.filter(c => c.type === 'spell').length;
            card.health += spellsInHand;
            card.maxHealth = card.health; // Aktualizujeme i maxHealth

            newState.notification = {
                message: `Arcane Guardian gained +${spellsInHand} health from spells in hand!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Arcane Guardian</span> with <span class="health">+${spellsInHand} bonus health</span>`);
            break;

        case 'Healing Wisp':
            // Efekt se zpracuje v combat logice
            break;

        case 'Mana Crystal':
            // Efekt se zpracuje při smrti jednotky
            break;

        case 'Spell Breaker':
            // Efekt se zpracuje při hraní kouzel protivníkem
            break;

        case 'Twin Blade':
            // Nastavíme speciální vlastnost pro dvojitý útok
            card.canAttackTwice = true;
            card.attacksThisTurn = 0;
            break;

        case 'Overloading Giant':
            player.overloadedMana = (player.overloadedMana || 0) + 2;
            announce();
            recordOverload(newState, playerIndex, 2, src);
            addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> will be overloaded by <span class="mana">2</span> next turn`);
            break;

        case 'Swift Guardian':
            card.hasDivineShield = true;
            card.canAttackTwice = true;
            card.attacksThisTurn = 0;
            break;

        case 'Mana Collector':
            // Logika se zpracuje v startNextTurn
            break;

        case 'Mana Siphon':
        case 'Defensive Scout':
            // Efekty se zpracují v combat logice
            break;

        case 'Ancient Guardian':
            // Nastavíme kartu tak, aby nemohla útočit
            card.hasAttacked = true;
            card.canAttack = false;
            break;

        case 'Arcane Protector':
            // Využijeme stejnou logiku jako u Arcane Familiar
            // Efekt se zpracuje v handleSpellEffects při seslání kouzla
            break;

        case 'Freezing Dragon':
                // Zmrazí všechny nepřátelské jednotky
            opponent.field.forEach(unit => {
                if (unit) {
                    const wasFrozen = unit.frozen;
                    unit.frozen = true;
                    unit.frozenLastTurn = false;
                    unit.canAttack = false;
                    freeze(unit, opponentIndex, wasFrozen);
                }
            });
            newState.notification = {
                message: 'Freezing Dragon froze all enemy units!',
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Freezing Dragon</span> and <span class="freeze">froze all enemy units</span>`);
            break;

        case 'Celestial Healer':
            heroBefore = player.hero.health;
            player.hero.health = Math.min(30, player.hero.health + 10);
            heroHeal(playerIndex, heroBefore);
            newState.notification = {
                message: 'Celestial Healer restored 10 health to your hero!',
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Celestial Healer</span> restoring <span class="heal">10 health</span> to their hero`);
            break;

        case 'Arcane Scholar':
            const arcaneScholarSpells = player.deck.filter(card => card.type === 'spell');
            if (arcaneScholarSpells.length > 0) {
                const randomSpell = arcaneScholarSpells[Math.floor(random() * arcaneScholarSpells.length)];
                const spellIndex = player.deck.indexOf(randomSpell);
                player.deck.splice(spellIndex, 1);
                if (player.hand.length < 10) {
                    player.hand.push(randomSpell);
                }
                drawFor(playerIndex, randomSpell);
                if (player.hand.includes(randomSpell)) {
                    newState.notification = {
                        message: `Drew ${randomSpell.name}!`,
                        forPlayer: playerIndex
                    };
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Arcane Scholar</span> and <span class="draw">drew a random spell</span>`);
                }
            }
            break;

        case 'Elven Commander':
            // Přidá +1/+1 všem přátelským jednotkám
            let buffedUnits = 0;
            player.field.forEach(unit => {
                if (unit && unit.id !== card.id) { // Nepočítáme samotného Elven Commandera
                    unit.attack += 1;
                    unit.baseAttack = unit.attack;
                    unit.health += 1;
                    unit.maxHealth += 1;
                    if (recording) {
                        announce();
                        E.statsChanged(newState, unit, playerIndex, unit.attack - 1, unit.health - 1, unit.maxHealth - 1, src);
                    }
                    buffedUnits++;
                }
            });
            newState.notification = {
                message: `Elven Commander buffed ${buffedUnits} friendly units!`,
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Elven Commander</span> giving <span class="buff">+1/+1</span> to ${buffedUnits} units`);
            break;

        case 'Lava Golem':
            if (!aimed) break;
            if (aimed.kind === 'unit') {
                damageUnit(aimed.unit, 3);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Lava Golem</span> dealing <span class="damage">3 damage</span> to <span class="spell-name">${aimed.unit.name}</span>`);
                break;
            }
            // Způsobí 3 poškození nepřátelskému hrdinovi
            opponent.hero.health = Math.max(0, opponent.hero.health - 3);
            heroDamage(opponentIndex, 3);
            newState.notification = {
                message: 'Lava Golem dealt 3 damage to enemy hero!',
                forPlayer: playerIndex
            };
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Lava Golem</span> dealing <span class="damage">3 damage</span> to enemy hero`);
            break;

        case 'Wolf Warrior':
            // Logika se zpracuje ve funkci startNextTurn
            break;

        case 'Blind Assassin':
            // Nastavíme speciální vlastnost pro kontrolu v combat logice
            card.isBlind = true;
            break;

        case 'Sleeping Giant':
        case 'Rookie Guard':
        case 'Sacred Defender':
            // Nastavíme, že nemůže útočit v tomto kole
            card.hasAttacked = true;
            card.canAttack = false;
            break;

        case 'Battle Mage':
            card.baseAttack = card.attack;
            // Efekt se zpracuje v handleSpellEffects při seslání kouzla
            break;

        case 'Ancient Protector':
            // Najdeme sousední jednotky a dáme jim Divine Shield
            var fieldIndex = player.field.findIndex(unit => unit.id === card.id);
            if (fieldIndex > 0 && player.field[fieldIndex - 1]) {
                let unit = player.field[fieldIndex - 1];
                const hadShield = unit.hasDivineShield;
                unit.hasDivineShield = true;
                unit.divineShieldProcessed = false;
                keyword(unit, playerIndex, 'divineShield', hadShield);
            }
            if (fieldIndex < player.field.length - 1 && player.field[fieldIndex + 1]) {
                let otherUnit = player.field[fieldIndex + 1];
                const hadShield = otherUnit.hasDivineShield;
                otherUnit.hasDivineShield = true;
                otherUnit.divineShieldProcessed = false;
                keyword(otherUnit, playerIndex, 'divineShield', hadShield);
            }
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Ancient Protector</span> granting <span class="buff">Divine Shield</span> to adjacent minions`);
            break;

        case 'Mana Golem Elite':
            card.attack = player.maxMana;
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Mana Golem Elite</span> with <span class="attack">${card.attack} attack</span>`);
            break;

        case 'Crystal Guardian':
            // Efekt se zpracuje při ztrátě Divine Shield v combat logice
            break;

        case 'Frost Giant':
            // Efekt se zpracuje v combat logice
            break;

        case 'Cursed Warrior':
            card.isCursed = true; // Označíme pro zpracování v combat logice
            break;

        case 'Spell Weaver':
            var spellsInHand = player.hand.filter(c => c.type === 'spell').length;
            card.attack += spellsInHand;
            card.health += spellsInHand;
            card.maxHealth = card.health;
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Spell Weaver</span> gaining <span class="buff">+${spellsInHand}/+${spellsInHand}</span>`);
            break;

        case 'Unity Warrior':
            const friendlyMinions = player.field.length-1;
            if (friendlyMinions > 0) {
                const bonus = friendlyMinions;
                card.attack += bonus;
                card.health += bonus;
                card.maxHealth = card.health;
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Unity Warrior</span> gaining <span class="buff">+${bonus}/+${bonus}</span>`);
            }
            break;

        case 'Twilight Guardian':
            card.hasDivineShield = false;
            // logika se zpracuje v startNextTurn
            break;

        case 'Blood Cultist':
            // Způsobí 5 poškození vlastnímu hrdinovi při vyložení
            player.hero.health = Math.max(0, player.hero.health - 5);
            heroDamage(playerIndex, 5);
            // Nastavíme vlastnost pro sledování úmrtí jednotek
            card.gainAttackOnDeath = true;
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Blood Cultist</span> dealing <span class="damage">5 damage</span> to their hero`);
            break;

        case 'Guardian Totem':
            // Najdeme sousední jednotky a dáme jim Taunt
            var fieldIndex = player.field.findIndex(unit => unit.id === card.id);
            if (fieldIndex > 0 && player.field[fieldIndex - 1]) {
                const hadTaunt = player.field[fieldIndex - 1].hasTaunt;
                player.field[fieldIndex - 1].hasTaunt = true;
                keyword(player.field[fieldIndex - 1], playerIndex, 'taunt', hadTaunt);
            }
            if (fieldIndex < player.field.length - 1 && player.field[fieldIndex + 1]) {
                const hadTaunt = player.field[fieldIndex + 1].hasTaunt;
                player.field[fieldIndex + 1].hasTaunt = true;
                keyword(player.field[fieldIndex + 1], playerIndex, 'taunt', hadTaunt);
            }
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Guardian Totem</span> granting <span class="buff">Taunt</span> to adjacent minions`);
            break;

        case 'Soul Harvester':
            // Nastavíme vlastnost pro sledování úmrtí jednotek
            card.gainAttackOnDeath = true;
            break;

        case 'Death Prophet':
            // Efekt se zpracuje při smrti jednotky v handleCombat
            break;

        case 'Holy Elemental':
            var healAmount = 2;
            heroBefore = player.hero.health;
            player.hero.health = Math.min(30, player.hero.health + healAmount);
            heroHeal(playerIndex, heroBefore);
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}'s</span> <span class="spell-name">Holy Elemental</span> restored <span class="heal">${healAmount} health</span> to their hero`);
            break;

        case 'Divine Healer':
            const healValue = 3;
            // Léčení hrdiny
            heroBefore = player.hero.health;
            player.hero.health = Math.min(30, player.hero.health + healValue);
            heroHeal(playerIndex, heroBefore);

            // Léčení minionů
            player.field.forEach(unit => {
                if (unit) {
                    const unitBefore = unit.health;
                    unit.health = healedHealth(unit, healValue);
                    if (recording && unit !== card && unit.health > unitBefore) {
                        announce();
                        E.unitHealed(newState, unit, playerIndex, unitBefore, src);
                    }
                }
            });
            
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}'s</span> <span class="spell-name">Divine Healer</span> restored <span class="heal">${healValue} health</span> to all friendly characters`);
            break;

        case 'Wise Oracle':
            let cardsDrawn = 0;
            let cardsBurned = 0;
            
            for (let i = 0; i < 2; i++) {
                if (player.deck.length > 0) {
                    const drawnCard = player.deck.pop();
                    if (player.hand.length < 10) {
                        player.hand.push(drawnCard);
                        cardsDrawn++;
                    } else {
                        cardsBurned++;
                        addCombatLogMessage(newState, html`<span class="spell-name">${drawnCard.name}</span> was burned because hand was full`);
                    }
                    drawFor(playerIndex, drawnCard);
                }
            }
            
            // Přidáme zprávu do combat logu
            if (cardsDrawn > 0) {
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Wise Oracle</span> and <span class="draw">drew ${cardsDrawn} cards</span>`);
            }
            if (cardsBurned > 0) {
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> burned ${cardsBurned} cards due to full hand`);
            }
            break;

            case 'Divine Protector':
                if (player.hero.health === 30) {
                    card.hasDivineShield = true;
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Divine Protector</span> gained <span class="buff">Divine Shield</span>`);
                }
                else {card.hasDivineShield = false;}
                break;
    
            case 'Elendralis':
                if (player.hero.health < 10) {
                    card.hasTaunt = true;
                    heroBefore = player.hero.health;
                    player.hero.health = Math.min(30, player.hero.health + 3);
                    heroHeal(playerIndex, heroBefore);
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Elendralis</span> gained <span class="buff">Taunt</span> and restored <span class="heal">3 health</span>`);
                }
                else {card.hasTaunt = false;}
                break;
    
            case 'Pride Hunter':
                if (opponent.hero.health === 30) {
                    card.attack += 1;
                    card.health += 1;
                    card.maxHealth += 1;
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Pride Hunter</span> gained <span class="buff">+1/+1</span>`);
                }
                break;

            case 'Sneaky Infiltrator':
                    // Efekt se zpracuje v combat logice
                    break;
        
            case 'Silence Assassin':
                    // Nastavíme, že nemůže útočit v tomto kole
                    card.hasTaunt = false;
                    card.hasAttacked = true;
                    card.canAttack = false;
                    break;          

        case 'Frost Warden':
            if (aimed) {
                const randomTarget = aimed.unit;
                const wasFrozen = randomTarget.frozen;
                randomTarget.frozen = true;
                randomTarget.frozenLastTurn = false;
                freeze(randomTarget, opponentIndex, wasFrozen);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Frost Warden</span> <span class="freeze">froze</span> enemy <span class="spell-name">${randomTarget.name}</span>`);
            }
            break;

        case 'Chaos Lord':
            if (player.hand.length > 0) {
                const randomIndex = Math.floor(random() * player.hand.length);
                const discardedCard = player.hand.splice(randomIndex, 1)[0];
                discard(discardedCard);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Chaos Lord</span> discarded <span class="spell-name">${discardedCard.name}</span>`);
            }
            break;

        case 'Blood Knight':
            player.hero.health = Math.max(0, player.hero.health - 2);
            heroDamage(playerIndex, 2);
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Blood Knight</span> dealt <span class="damage">2 damage</span> to their hero`);
            break;
            
        case 'Desperate Scout':
            // Poškození vlastního hrdiny
            player.hero.health = Math.max(0, player.hero.health - 1);
            heroDamage(playerIndex, 1);

            // Líznutí karty
            if (player.deck.length > 0) {
                const drawnCard = player.deck.pop();
                if (player.hand.length < 10) {
                    player.hand.push(drawnCard);
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Desperate Scout</span> <span class="draw">drew a card</span>`);
                } else {
                    addCombatLogMessage(newState, html`<span class="spell-name">${drawnCard.name}</span> was burned because hand was full`);
                }
                drawFor(playerIndex, drawnCard);
            }

            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Desperate Scout</span> dealt <span class="damage">1 damage</span> to their hero`);
            break;

        case 'Healing Sentinel':
            var healAmount = 4;
            heroBefore = player.hero.health;
            player.hero.health = Math.min(30, player.hero.health + healAmount);
            heroHeal(playerIndex, heroBefore);
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Healing Sentinel</span> restoring <span class="heal">${healAmount} health</span> to their hero`);
            break;

        case 'Legion Commander':
            const emptySpaces = 7 - player.field.length;
            for (let i = 0; i < emptySpaces; i++) {
                const recruit = new UnitCard(
                    uniqueId('recruit'),
                    'Recruit',
                    1,
                    1,
                    1,
                    '',
                    'recruit',
                    'common'
                );
                recruit.hasAttacked = true;
                recruit.canAttack = false;
                player.field.push(recruit);
                if (recording) {
                    announce();
                    E.unitSummoned(newState, recruit, playerIndex, 'summoned', src);
                }
            }
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Legion Commander</span> summoning ${emptySpaces} <span class="spell-name">Recruits</span>`);
            break;

        case 'Mind Mimic':
            var mimicTargets = getCopyableCards(opponent.hand);
            if (mimicTargets.length > 0 && player.hand.length < 10) {
                const mimicCopy = copyCard(mimicTargets[Math.floor(random() * mimicTargets.length)]);
                player.hand.push(mimicCopy);
                if (recording) {
                    announce();
                    E.cardAddedToHand(newState, playerIndex, mimicCopy, 'copied', src, 'owner');
                }
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}</span> played <span class="spell-name">Mind Mimic</span> copying a card from opponent's hand`);
            }
            break;

        case 'Eternal Wanderer':
            // Nastavíme, že nemůže útočit v tomto kole
            card.hasAttacked = true;
            card.canAttack = false;
            break;

        case 'Rune Defender':
            if (player.hero.health === 30) {
                card.hasTaunt = true;
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${playerName}'s</span> <span class="spell-name">Rune Defender</span> gained <span class="buff">Taunt</span>`);
            }
            else {card.hasTaunt = false;}
            break;

        // Growing Guardian - přidání efektu na konci kola
        case 'Zoxus':
            card.hasDivineShield = true;
            break;

        // Merciful Protector - obnovení HP nepříteli při vyložení
        case 'Merciful Protector':
            card.hasDivineShield = true;
            heroBefore = opponent.hero.health;
            opponent.hero.health = Math.min(30, opponent.hero.health + 5);
            heroHeal(opponentIndex, heroBefore);
            addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Merciful Protector</span> restored <span class="heal">5 health</span> to enemy hero`);
            break;

        // Mana Benefactor - přidání many nepříteli v příštím kole
        case 'Mana Benefactor':
            opponent.nextTurnExtraMana = (opponent.nextTurnExtraMana || 0) + 1;
            if (recording) {
                announce();
                E.record(newState, 'bonusManaScheduled', {
                    player: E.SIDES[opponentIndex], amount: 1, total: opponent.nextTurnExtraMana, source: src
                });
            }
            addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Mana Benefactor</span> will grant enemy <span class="mana">1 extra mana crystal</span> next turn`);
            break;

        // Tactical Scout - Draw a card when played if your hero has more health than opponent's hero
        case 'Tactical Scout':
            if (player.hero.health > opponent.hero.health && player.deck.length > 0 ) {
                var drawnCard = player.deck.pop();
                if (player.hand.length < 10) {
                    player.hand.push(drawnCard);
                    addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Tactical Scout</span> <span class="draw">drew a card</span>`);
                } else {
                    addCombatLogMessage(newState, html`<span class="spell-name">${drawnCard.name}</span> was burned because hand was full`);
                }
                drawFor(playerIndex, drawnCard);
            }
            break;

        // Frost Harvester - Gain +1/+1 for each frozen enemy minion
        case 'Frost Harvester':
            const frozenCount = opponent.field.filter(unit => unit && unit.frozen).length;
            if (frozenCount > 0) {
                card.attack += frozenCount;
                card.health += frozenCount;
                card.maxHealth = card.health;
                addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Frost Harvester</span> gained <span class="buff">+${frozenCount}/+${frozenCount}</span>`);
            }
            break;

        // Taunt Collector - Remove Taunt from all other minions and gain +1 Health for each
        case 'Taunt Collector':
            let tauntCount = 0;
            
            // Počítáme a odebíráme Taunt z vlastních minionů
            player.field.forEach(unit => {
                if (unit && unit.hasTaunt && unit.id !== card.id) {
                    unit.hasTaunt = false;
                    keyword(unit, playerIndex, 'taunt', true);
                    tauntCount++;
                }
            });

            // Počítáme a odebíráme Taunt z nepřátelských minionů
            opponent.field.forEach(unit => {
                if (unit && unit.hasTaunt) {
                    unit.hasTaunt = false;
                    keyword(unit, opponentIndex, 'taunt', true);
                    tauntCount++;
                }
            });

            if (tauntCount > 0) {
                card.health += tauntCount;
                addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Taunt Collector</span> removed <span class="buff">${tauntCount} Taunts</span> and gained <span class="buff">+${tauntCount} Health</span>`);
            }
            break;

        // Dark Scholar efekt
        case 'Dark Scholar':
            player.hero.health = Math.max(0, player.hero.health - 2);
            heroDamage(playerIndex, 2);
            if (player.deck.length > 0) {
                const drawnCard = player.deck.pop();
                if (player.hand.length < 10) {
                    player.hand.push(drawnCard);
                }
                drawFor(playerIndex, drawnCard);
                if (player.hand.includes(drawnCard)) {
                    addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Dark Scholar</span> dealt <span class="damage">2 damage</span> to their hero and <span class="draw">drew a card</span>`);
                }
                else {
                    addCombatLogMessage(newState, html`<span class="spell-name">${drawnCard.name}</span> was burned because hand was full`);
                }
            }
            break;

        // Vigilant Guard efekt
        case 'Vigilant Guard':
            if (player.deck.length > 0) {
                const drawnCard = player.deck.pop();
                if (player.hand.length < 10) {
                    player.hand.push(drawnCard);
                }
                drawFor(playerIndex, drawnCard);
                if (player.hand.includes(drawnCard)) {
                    addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Vigilant Guard</span> <span class="draw">drew a card</span>`);
                }
                else {
                    addCombatLogMessage(newState, html`<span class="spell-name">${drawnCard.name}</span> was burned because hand was full`);
                }
            }
            break;

        // Lone Protector efekt
        case 'Lone Protector':
            const totalMinions = player.field.filter(unit => unit && unit.id !== card.id).length +
                opponent.field.filter(unit => unit).length;

            if (totalMinions === 0) {
                card.hasDivineShield = true;
                card.hasTaunt = true;
                addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Lone Protector</span> gained <span class="buff">Divine Shield</span> and <span class="buff">Taunt</span>`);
            }
            else {
                card.hasDivineShield = false;
                card.hasTaunt = false;
            }
            break;
               // Wisdom Seeker efekt
            case 'Wisdom Seeker':
            if (player.hero.health === 30) {
                card.hasTaunt = false
                if (player.deck.length > 0) {
                    const drawnCard = player.deck.pop();
                    if (player.hand.length < 10) {
                        player.hand.push(drawnCard);
                    }
                    drawFor(playerIndex, drawnCard);
                    if (player.hand.includes(drawnCard)) {
                        addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Wisdom Seeker</span> <span class="draw">drew a card</span>`);
                    } else {
                        addCombatLogMessage(state, html`<span class="spell-name">${drawnCard.name}</span> was burned because hand was full`);
                    }
                }
            } else {
                card.hasTaunt = true;
                addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Wisdom Seeker</span> gained <span class="buff">Taunt</span>`);
            }
            break;
            
            // Echo Warrior efekt
            case 'Echo Warrior':
            // Musí to být opravdová UnitCard v základní podobě, obyčejný objekt by nešel zahrát
            const echoWarriorCopy = new UnitCard(uniqueId('echo'), card.name, card.manaCost, card.attack, card.health, card.effect, card.image, card.rarity);
            const randomIndex = Math.floor(random() * (player.deck.length + 1));
            player.deck.splice(randomIndex, 0, echoWarriorCopy);
            if (recording) {
                announce();
                E.cardsShuffledIntoDeck(newState, playerIndex, [echoWarriorCopy], src);
            }
            addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Echo Warrior</span> shuffled a copy of itself into their deck`);
            break;

        // Chaos Imp efekt
        case 'Chaos Imp':
            if (player.hand.length > 0) {
                const randomCardIndex = Math.floor(random() * player.hand.length);
                const destroyedCard = player.hand.splice(randomCardIndex, 1)[0];
                discard(destroyedCard);
                addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Chaos Imp</span> destroyed <span class="spell-name">${destroyedCard.name}</span> from their hand`);
            }
            break;
        }

    if (recording) recordSelfChanges(newState, card, cardOwner, before, summonEvent, announce, src);
    // Battlecry mohl zabít nepřátelskou jednotku
    if (killedByBattlecry) removeDeadUnits(newState);

    return newState;
}

// Změny, které si jednotka při vyložení udělala sama sobě (Mana Golem, Lone Protector...).
// Odebrání klíčového slova je jen nastavení karty (podmínka nesplněna), proto se
// rovnou promítne do události unitSummoned a jednotka se bez něj objeví.
// Zisk klíčového slova a změny statistik jsou viditelný efekt.
function recordSelfChanges(state, card, owner, before, summonEvent, announce, source) {
    const summoned = summonEvent && summonEvent.unit && summonEvent.unit.data;
    // Kletba a slepota jsou vlastnosti jednotky nastavené při vyložení, ne viditelný
    // efekt: patří rovnou do unitSummoned
    if (summoned && summoned.instanceId === card.instanceId) {
        summoned.isCursed = Boolean(card.isCursed);
        summoned.isBlind = Boolean(card.isBlind);
    }
    if (E.isDead(state, card) || E.ownerOf(state, card) === -1) return;
    const flags = { taunt: 'hasTaunt', divineShield: 'hasDivineShield', frozen: 'frozen' };
    for (const keyword of Object.keys(flags)) {
        const has = Boolean(card[flags[keyword]]);
        if (has === before[keyword]) continue;
        if (!has && summoned && summoned.instanceId === card.instanceId) {
            summoned[flags[keyword]] = false;
            continue;
        }
        announce();
        E.keywordChanged(state, card, owner, keyword, before[keyword], source);
    }
    if (card.attack !== before.attack || card.health !== before.health || card.maxHealth !== before.maxHealth) {
        announce();
        const gained = card.attack >= before.attack && card.health >= before.health;
        E.statsChanged(state, card, owner, before.attack, before.health, before.maxHealth, source, gained ? 'buff' : 'debuff');
    }
}

function playCardCommon(state, playerIndex, cardIndex, target = null, destinationIndex = null) {
    const newState = { ...state };
    const player = newState.players[playerIndex];
    const opponent = newState.players[1 - playerIndex];
    const card = player.hand[cardIndex];

    // Speciální logika pro Hand of Fate
    if (card.name === 'Hand of Fate') {

        recordCardPlayed(newState, playerIndex, card, 0);
        // Odstraníme kartu z ruky
        player.hand.splice(cardIndex, 1);

        // Aplikujeme efekt
        return handleHandOfFate(state, playerIndex);
    }

    // Karta s vybraným cílem: všechno (i cíl) se ověří dřív, než se cokoli změní
    // nebo zaplatí. Ostatní karty se kontrolují jako dřív níže.
    const rule = T.cardTargeting(card);
    let chosenTarget = null;
    if (rule && rule.mode === 'chosen') {
        const playError = getPlayError(newState, playerIndex, cardIndex, target ?? null);
        if (playError) return refusal(newState, playerIndex, playError);
        chosenTarget = T.checkTarget(newState, playerIndex, rule, target ?? null).target;
    }
    const targetInfo = T.targetFields(rule, chosenTarget, targetEntity);

    // Pokud hráč zahrál jinou kartu než Hand of Fate ve svém prvním tahu,
    // odstraníme Hand of Fate z jeho ruky a přidáme Fate Token
    // (nezdařený pokus o kartu, na kterou nemá manu, se nepočítá)
    if (player.maxMana === 1 && player.mana >= card.manaCost) {
        const handOfFateIndex = player.hand.findIndex(c => c.name === 'Hand of Fate');
        if (handOfFateIndex !== -1) {
            const handOfFate = player.hand.splice(handOfFateIndex, 1)[0];
            addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Hand of Fate</span> was transformed into a <span class="spell-name">Fate Token</span>`);
            const fateToken = new SpellCard(
                uniqueId('fateToken'),
                'Fate Token',
                99,
                'At the start of your next turn, draw a random card from your deck.',
                'fateToken',
                'legendary'
            );
            player.hand.push(fateToken);
            recordFateTokenCreated(newState, playerIndex, handOfFate, fateToken);
        }
    }

    if (!card || player.mana < card.manaCost) {
        return {
            ...newState,
            notification: {
                message: 'Not enough mana!',
                code: 'NOT_ENOUGH_MANA',
                forPlayer: playerIndex
            }
        };
    }

     // Přidáme novou logiku pro tajné karty
     if (card.type === 'secret') {
        // Kontrola, zda již nemáme aktivní tajnou kartu stejného jména
        if (player.secrets.some(secret => secret.name === card.name && !secret.isRevealed)) {
            return {
                ...newState,
                notification: {
                    message: 'You already have this secret active!',
                    code: 'SECRET_ALREADY_ACTIVE',
                    forPlayer: playerIndex
                }
            };
        }

        // Odečteme manu a přidáme kartu do secrets
        const manaBefore = player.mana;
        player.mana -= card.manaCost;
        recordCardPlayed(newState, playerIndex, card, card.manaCost, 'owner');
        player.hand.splice(cardIndex, 1);
        player.secrets.push(card);
        if (newState.eventLog) {
            E.manaChanged(newState, playerIndex, manaBefore, 'cardPlayed', E.cardEntity(card, playerIndex));
            E.record(newState, 'secretSet', {
                player: E.SIDES[playerIndex], secret: E.cardView(card, playerIndex, 'owner', { type: 'secret' })
            });
        }

        // Přidáme log zprávu
        addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> played a <span class="spell-name">Secret</span>`);

        return newState;
    }


    if (card instanceof UnitCard) {
        // Nejdřív zkontrolujeme, jestli je místo na poli
        if (player.field.length >= 7) {
            return {
                ...newState,
                notification: {
                    message: 'No space on the field!',
                    code: 'BOARD_FULL',
                    forPlayer: playerIndex
                }
            };
        }

        // Pokud je místo, teprve pak odečteme manu a zahrajeme kartu
        const manaBefore = player.mana;
        player.mana -= card.manaCost;
        recordCardPlayed(newState, playerIndex, card, card.manaCost, 'public', 0, targetInfo);
        player.hand.splice(cardIndex, 1);
        E.manaChanged(newState, playerIndex, manaBefore, 'cardPlayed', newState.eventLog && E.cardEntity(card, playerIndex));

        card.canAttack = false;
        card.hasAttacked = false;

        // Vložíme kartu na specifickou pozici nebo na konec
        if (typeof destinationIndex === 'number') {
            player.field.splice(destinationIndex, 0, card);
        } else {
            player.field.push(card);
        }
        const summonEvent = E.unitSummoned(newState, card, playerIndex, 'played', null);

        // Přidáme log zprávu o vyložení jednotky
        addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> played <span class="spell-name">${card.name}</span> (${card.attack}/${card.health})`);

        let {updatedState, shouldContinue} = checkAndActivateSecrets(newState, 'unit_played', {
            playerIndex,
            cardIndex,
            card
        });

        if (!shouldContinue) {
            return updatedState;
        }

        // Aplikujeme efekty jednotky při vyložení
        const stateWithEffects = handleUnitEffects(card, player, opponent, updatedState, playerIndex, summonEvent, chosenTarget, rule);
        
        return checkGameOver(stateWithEffects);
    } else if (card instanceof SpellCard) {
        // Vše ověříme dřív, než hráč zaplatí a než na kouzlo zareagují tajné karty
        // a jednotky. Jinak by nesesílatelné kouzlo stálo manu nebo zdarma
        // posilovalo jednotky, které reagují na seslání.
        const castError = getSpellError(card, player, opponent);
        if (castError) {
            return {
                ...newState,
                notification: {
                    message: castError.text,
                    code: castError.code,
                    forPlayer: playerIndex
                }
            };
        }
        const extraCost = getSpellTax(opponent);

        // Mana Surge doplňuje manu na maximum, její cena se proto neodečítá
        const manaBefore = player.mana;
        player.mana -= extraCost + (card.name === 'Mana Surge' ? 0 : card.manaCost);
        if (newState.eventLog) {
            recordCardPlayed(newState, playerIndex, card, manaBefore - player.mana, 'public', extraCost, targetInfo);
            // Kouzlo leží v ruce enginu, dokud se nevyhodnotí; klient ho už v ruce nemá
            newState.eventLog.limbo.add(card);
            E.manaChanged(newState, playerIndex, manaBefore, 'cardPlayed', E.cardEntity(card, playerIndex));
        }

        const spiritHealers = player.field.filter(unit => unit.name === 'Spirit Healer');

        let {updatedState, shouldContinue} = checkAndActivateSecrets(newState, 'spell_played', {
            playerIndex,
            cardIndex,
            card
        });

        if (!shouldContinue) {
            return updatedState;
        }
        // Spell Reflector zabil sesílajícího: hra končí dřív, než kouzlo dopadne
        if (updatedState.gameOver) {
            player.hand.splice(cardIndex, 1);
            return updatedState;
        }

        E.record(newState, 'spellCast', newState.eventLog && { player: E.SIDES[playerIndex], card: E.cardView(card, playerIndex), ...targetInfo });

        // Aplikujeme efekt kouzla
        const spellResult = handleSpellEffects(card, player, opponent, updatedState, playerIndex, chosenTarget, rule);

        // Po úspěšném seslání kouzla aplikujeme efekt Spirit Healera
        if (spiritHealers.length > 0) {
            var healAmount = 2 * spiritHealers.length;
            // Každý Spirit Healer léčí zvlášť, aby událost nesla svůj zdroj
            // (výsledek je stejný jako jedno léčení o součet, strop 30 platí v obou případech)
            spiritHealers.forEach(healer => {
                const heroBefore = player.hero.health;
                player.hero.health = Math.min(30, player.hero.health + 2);
                E.triggered(newState, healer, playerIndex, 'onSpellCast');
                E.heroHealed(newState, playerIndex, heroBefore, newState.eventLog && E.unitEntity(healer, playerIndex));
            });

            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}'s</span> <span class="spell-name">Spirit Healer</span> restored <span class="heal">${healAmount} health</span>`);
        }

        player.hand.splice(cardIndex, 1);
        return spellResult;
    }

    return checkGameOver(newState);
}

// Přidáme novou funkci pro použití hrdinské schopnosti
function useHeroAbility(state, playerIndex, target = null) {
    debugLog('Začátek useHeroAbility:', {
        playerIndex,
        currentMana: state.players[playerIndex].mana,
        heroType: state.players[playerIndex].hero.id,
        hasUsedAbility: state.players[playerIndex].hero.hasUsedAbility
    });

    const newState = { ...state };
    const player = newState.players[playerIndex];
    const opponent = newState.players[1 - playerIndex];

    debugLog('Kontrola podmínek:', {
        hasHero: !!player.hero,
        hasUsedAbility: player.hero?.hasUsedAbility,
        currentMana: player.mana,
        abilityCost: player.hero?.abilityCost,
        heroId: player.hero?.id
    });

    // Kontroly
    if (!player.hero || player.hero.hasUsedAbility) {
        debugLog('Schopnost nelze použít - již byla použita nebo chybí hrdina');
        return {
            ...newState,
            notification: {
                message: 'Hero ability already used this turn!',
                code: 'ABILITY_ALREADY_USED',
                forPlayer: playerIndex
            }
        };
    }

    if (player.mana < player.hero.abilityCost) {
        debugLog('Schopnost nelze použít - nedostatek many');
        return {
            ...newState,
            notification: {
                message: 'Not enough mana!',
                code: 'NOT_ENOUGH_MANA',
                forPlayer: playerIndex
            }
        };
    }


    // Schopnost s vybraným cílem: cíl se ověří před zaplacením (bez platného cíle
    // schopnost nejde použít)
    const rule = T.abilityTargeting(newState, playerIndex);
    let chosenTarget = null;
    if (rule) {
        const checked = T.checkTarget(newState, playerIndex, rule, target ?? null);
        if (checked.error) return refusal(newState, playerIndex, checked.error);
        chosenTarget = checked.target;
    }

    // Události: ohlášení schopnosti (jen u známých hrdinů, neznámý nic neudělá)
    const abilitySource = newState.eventLog ? E.heroEntity(playerIndex) : null;
    if (newState.eventLog && player.hero.id >= 1 && player.hero.id <= 6) {
        E.record(newState, 'heroAbilityUsed', {
            player: E.SIDES[playerIndex],
            heroId: player.hero.id,
            abilityName: player.hero.abilityName || null,
            cost: player.hero.abilityCost,
            ...T.targetFields(rule, chosenTarget, targetEntity)
        });
    }

    // Použití schopnosti podle ID hrdiny (1 = Mage, 2 = Priest)
    switch (player.hero.id) {
        case 1: // Mage
            opponent.hero.health = Math.max(0, opponent.hero.health - 2);
            E.heroDamaged(newState, 1 - playerIndex, 2, abilitySource);
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Fireblast</span> dealing <span class="damage">2 damage</span> to enemy hero`);
            break;
        case 2: // Priest: 2 zdraví vlastní postavě
            if (chosenTarget.kind === 'unit') {
                const healed = healUnit(newState, chosenTarget.unit, playerIndex, 2, abilitySource);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Lesser Heal</span> restoring <span class="heal">${healed} health</span> to <span class="spell-name">${chosenTarget.unit.name}</span>`);
                break;
            }
            var heroBefore = player.hero.health;
            player.hero.health = Math.min(30, player.hero.health + 2);
            E.heroHealed(newState, playerIndex, heroBefore, abilitySource);
            addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Lesser Heal</span> restoring <span class="heal">2 health</span>`);
            break;
        case 3: // Seer
            if (player.deck.length > 0) {
                const drawnCard = player.deck.pop();
                if (player.hand.length < 10) {
                    player.hand.push(drawnCard);
                }
                E.cardTaken(newState, playerIndex, drawnCard, abilitySource);
                if (player.hand.includes(drawnCard)) {
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Fortune Draw</span> and <span class="draw">drew a card</span>`);
                } else {
                    addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Fortune Draw</span> but their hand was full`);
                }
            } else {
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Fortune Draw</span> but their deck was empty`);
            }
            break;
        case 4: // Defender: Taunt vybrané vlastní jednotce bez Tauntu
            if (chosenTarget) {
                const randomMinion = chosenTarget.unit;
                randomMinion.hasTaunt = true;
                E.keywordChanged(newState, randomMinion, playerIndex, 'taunt', false, abilitySource);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Protect</span> giving <span class="buff">Taunt</span> to <span class="spell-name">${randomMinion.name}</span>`);
            } else {
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Protect</span> but had no valid targets`);
            }
            break;
        case 5: // Warrior: +1 útok vybrané vlastní jednotce
            if (chosenTarget) {
                const randomMinion = chosenTarget.unit;
                randomMinion.attack += 1;
                if (randomMinion.baseAttack !== undefined) {
                    randomMinion.baseAttack += 1;
                }
                E.statsChanged(newState, randomMinion, playerIndex, randomMinion.attack - 1, randomMinion.health, randomMinion.maxHealth, abilitySource);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Battle Command</span> giving <span class="buff">+1 Attack</span> to <span class="spell-name">${randomMinion.name}</span>`);
            } else {
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Battle Command</span> but had no valid targets`);
            }
            break;
        case 6: // Frost Mage: zmrazí vybranou nezmraženou nepřátelskou jednotku
            if (chosenTarget) {
                const randomMinion = chosenTarget.unit;
                const wasFrozen = randomMinion.frozen;
                randomMinion.frozen = true;
                E.freezeApplied(newState, randomMinion, 1 - playerIndex, wasFrozen, abilitySource);
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Frost Nova</span> freezing <span class="spell-name">${randomMinion.name}</span>`);
            } else {
                addCombatLogMessage(newState, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Frost Nova</span> but had no valid targets`);
            }
            break;
        default:
            debugLog('Neznámý hrdina ID:', player.hero.id);
            return newState;
    }

    // Aktualizace stavu
    const manaBefore = player.mana;
    player.mana -= player.hero.abilityCost;
    player.hero.hasUsedAbility = true;
    E.manaChanged(newState, playerIndex, manaBefore, 'heroAbility', abilitySource);

    // Kontrola konce hry
    return checkGameOver(newState);
}

function handleHandOfFate(state, playerIndex) {
    const player = state.players[playerIndex];
    
    // Uložíme si The Coin karty
    const coinCards = player.hand.filter(card => card.name === 'The Coin');
    
    // Vrátíme všechny ostatní karty do balíčku
    const nonCoinCards = player.hand.filter(card => card.name !== 'The Coin');
    const cardCount = nonCoinCards.length;
    // Vrácené karty jsou pro klienta pryč; dostanou nové instanceId, aby soupeř
    // nepoznal, kterou z nich si hráč znovu lízl
    const returned = state.eventLog ? nonCoinCards.map(card => E.cardView(card, playerIndex, 'owner')) : null;
    if (state.eventLog) nonCoinCards.forEach(card => { card.instanceId = E.createInstanceId(); });
    player.deck = shuffle([...player.deck, ...nonCoinCards]);
    
    // Vyprázdníme ruku a vrátíme The Coin
    player.hand = [...coinCards];
    
    // Doberte nové karty
    const cardsToDraw = Math.min(cardCount, player.deck.length);
    for (let i = 0; i < cardsToDraw; i++) {
        player.hand.push(player.deck.pop());
    }
    if (state.eventLog) {
        E.record(state, 'handRedrawn', {
            player: E.SIDES[playerIndex],
            returned,
            kept: coinCards.map(card => card.instanceId),
            drawn: player.hand.slice(coinCards.length).map(card => E.cardView(card, playerIndex, 'owner')),
            deckSize: player.deck.length
        });
    }
    
    addCombatLogMessage(state, html`<span class="${playerIndex === 0 ? 'player-name' : 'enemy-name'}">${player.username}</span> used <span class="spell-name">Hand of Fate</span> to shuffle their hand back into their deck and draw new cards`);
    
    return state;
}

// Exportujeme novou funkci
module.exports = {
    startNextTurn,
    checkGameOver,
    playCardCommon,
    handleSpellEffects,
    handleUnitEffects,
    addCombatLogMessage,
    useHeroAbility,
    checkAndActivateSecrets,
    updateAncientColossusManaCost,
    getSpellCastError,
    getSpellTax,
    getPlayError,
    getHeroAbilityError
};

// Přidám novou funkci pro kontrolu a aktivaci tajných karet
// Názvy spouštěčů tajných karet v událostech
const SECRET_TRIGGER_NAMES = { spell_played: 'spellPlayed', unit_played: 'unitPlayed', hero_attack: 'heroAttacked' };

function checkAndActivateSecrets(state, triggerType, data) {
    const newState = { ...state };
    const { playerIndex, cardIndex } = data;
    const opponentIndex = 1 - playerIndex;
    const opponent = newState.players[opponentIndex];
    const player = newState.players[playerIndex];

    var shouldContinue = true;
    var attackerIsDead = false;
    
    // Najdeme tajné karty protihráče podle typu triggeru, ale aktivujeme jen jednu
    const potentialSecrets = opponent.secrets.filter(
        secret => !secret.isRevealed && secret.triggerType === triggerType
    );
    
    if (potentialSecrets.length === 0) {
        return {updatedState: newState, shouldContinue: shouldContinue};
    }

    // Filtrujeme secrets podle všech podmínek (nejen triggerType)
    const matchingSecrets = [];
    
    for (const secret of potentialSecrets) {
        let meetsAllConditions = true;
        
        // Kontrola specifických podmínek pro jednotlivé karty
        switch (secret.name) {
            case 'Soul Guardian':
                // Secret se aktivuje pouze když má hrdina méně než 10 životů
                if (triggerType === 'hero_attack' && opponent.hero.health >= 10) {
                    meetsAllConditions = false;
                }
                break;
            // Zde můžeme přidat další specifické podmínky pro jiné karty
            // case 'OtherSecret':
            //     if (someCondition) {
            //         meetsAllConditions = false;
            //     }
            //     break;
        }
        
        if (meetsAllConditions) {
            matchingSecrets.push(secret);
        }
    }
    
    if (matchingSecrets.length === 0) {
        return {updatedState: newState, shouldContinue: shouldContinue};
    }
    
    // Aktivujeme pouze první odpovídající tajnou kartu (FIFO)
    const secret = matchingSecrets[0];
    secret.isRevealed = true;

    // Události: tajná karta se odhalí a opustí zónu tajných karet, pak následují její účinky
    const secretSource = newState.eventLog ? E.cardEntity(secret, opponentIndex) : null;
    if (newState.eventLog) {
        let triggeredBy = null;
        if (triggerType === 'spell_played' && data.card) triggeredBy = E.cardEntity(data.card, playerIndex);
        else if (triggerType === 'unit_played' && data.card) triggeredBy = E.unitEntity(data.card, playerIndex);
        else if (triggerType === 'hero_attack' && player.field[data.attackerIndex]) triggeredBy = E.unitEntity(player.field[data.attackerIndex], playerIndex);
        E.record(newState, 'secretTriggered', {
            player: E.SIDES[opponentIndex],
            secret: E.cardView(secret, opponentIndex),
            trigger: SECRET_TRIGGER_NAMES[triggerType] || triggerType,
            triggeredBy
        });
    }
    
    // Přidáme log zprávu o odhalení tajné karty
    addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Secret</span> was revealed: <span class="spell-name">${secret.name}</span>!`);
    
    // Přidáme animaci pro aktivaci secret karty
    newState.secretAnimation = {
        type: 'secretActivation',
        secret: { ...secret },
        owner: opponentIndex  // Nastavíme správně vlastníka jako opponentIndex
    };
    
    // Aplikujeme efekt tajné karty podle jejího jména
    switch (secret.name) {
        case 'Counterspell':
            if (triggerType === 'spell_played') {
                // Pokud je to kouzlo, zrušíme jeho efekt
                addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Counterspell</span> negated the spell!`);
                shouldContinue = false;
                E.record(newState, 'spellCountered', newState.eventLog && {
                    player: E.SIDES[playerIndex], card: E.cardEntity(data.card, playerIndex), source: secretSource
                });
                player.hand.splice(cardIndex, 1);
                // Přidáme notifikaci
                newState.notification = {
                    message: 'Your spell was countered!',
                    forPlayer: playerIndex
                };
            }
            break;
            
        case 'Explosive Trap':
            if (triggerType === 'hero_attack') {
                // Pokud někdo zaútočí na hrdinu, způsobíme 2 poškození všem nepřátelským jednotkám
                // Způsobíme 2 poškození hrdinovi
                player.hero.health = Math.max(0, player.hero.health - 2);
                E.heroDamaged(newState, playerIndex, 2, secretSource);
                
                var afterEffectFuncs = [];
                player.field.forEach(unit => {
                    var afterEffectFunc = handleUnitDamage(unit, 2, player, 1 - playerIndex, newState, false, secretSource);
                    if (afterEffectFunc) {
                        afterEffectFuncs.push(afterEffectFunc);
                    }
                });
                afterEffectFuncs.forEach(func => func());
                
                addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Explosive Trap</span> dealt <span class="damage">2 damage</span> to enemy hero and all enemy minions`);
                
                if (player.field[data.attackerIndex] && player.field[data.attackerIndex].health <= 0) {
                    attackerIsDead = true;
                }
                // Před odstraněním mrtvých jednotek spočítáme jejich počet
                E.sweepDeaths(newState);
                newState.players.forEach(player => {
                    const deadUnits = player.field.filter(unit => unit && unit.health <= 0).length;
                    newState.deadMinionsCount = (newState.deadMinionsCount || 0) + deadUnits;

                    // Aktualizujeme cenu Ancient Colossus ve všech místech
                    updateAncientColossusManaCost(newState);

                    // Odstraníme mrtvé jednotky
                    player.field = player.field.filter(card => card.health > 0);
                });
            }
            break;
            
        case 'Ambush':
            if (triggerType === 'unit_played') {
                // Pokud protihráč zahraje jednotku, přidáme na pole 2/1 jednotku s Stealth
                if (opponent.field.length < 7) {
                    const { UnitCard } = require('./CardClasses');
                    const ambusher = new UnitCard(
                        uniqueId('ambusher'),
                        'Ambusher',
                        0,
                        3,
                        2,
                        'Taunt',
                        'ambusher',
                        'rare'
                    );
                    ambusher.hasTaunt = true;
                    // Přidáme jednotku na pole
                    opponent.field.push(ambusher);
                    E.unitSummoned(newState, ambusher, opponentIndex, 'summoned', secretSource);
                    
                    addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Ambush</span> summoned a <span class="spell-name">3/2 Ambusher</span>`);
                } else {
                    addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Ambush</span> failed to summon a minion - board is full`);
                }
            }
            break;

        case 'Soul Guardian':
            if (triggerType === 'hero_attack') {
                // Pokud někdo zaútočí na hrdinu a hrdina má méně jak 10 životů, obnoví se mu 10 životů
                // Tuto podmínku jsme již ověřili, takže víme, že opponent.hero.health < 10
                const oldHealth = opponent.hero.health;
                opponent.hero.health = Math.min(30, opponent.hero.health + 10);
                const healAmount = opponent.hero.health - oldHealth;
                E.heroHealed(newState, opponentIndex, oldHealth, secretSource);
                
                addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Soul Guardian</span> restored <span class="heal">${healAmount} health</span> to their hero`);
            }
            break;

        case 'Phantom Mirage':
            if (triggerType === 'unit_played') {
                // Jednotka mohla být vyložena kamkoliv, nejen na konec pole
                const playedUnit = data.card;
                if (playedUnit) {
                    // Přemístíme jednotku na pole protihráče a označíme ji pro návrat zpět
                    const unitIndex = player.field.indexOf(playedUnit);
                    if (unitIndex !== -1 && opponent.field.length < 7) {
                        const stolenUnit = player.field.splice(unitIndex, 1)[0];
                        stolenUnit.temporaryOwnerChange = true;
                        stolenUnit.originalOwner = playerIndex;
                        stolenUnit.turnsUntilReturn = 2; // Vrátí se za 1 kolo
                        opponent.field.push(stolenUnit);
                        recordControlChanged(newState, stolenUnit, playerIndex, opponentIndex, 'phantomMirage', true, secretSource);
                        
                        addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Phantom Mirage</span> took control of <span class="spell-name">${stolenUnit.name}</span> until the end of their next turn`);
                    } else {
                        addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Phantom Mirage</span> failed to take control - board is full`);
                    }
                }
            }
            break;

        case 'Spell Reflector':
            if (triggerType === 'spell_played') {
                // Způsobíme 3 poškození hrdinovi, který zahrál kouzlo, a táhneme kartu
                player.hero.health = Math.max(0, player.hero.health - 3);
                E.heroDamaged(newState, playerIndex, 3, secretSource);
                
                // Táhneme kartu pro majitele tajné karty
                if (opponent.deck.length > 0) {
                    const drawnCard = opponent.deck.shift();
                    if (opponent.hand.length < 10) {
                        opponent.hand.push(drawnCard);
                    }
                    E.cardTaken(newState, opponentIndex, drawnCard, secretSource);
                    if (opponent.hand.includes(drawnCard)) {
                        addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}</span> drew a card`);
                    } else {
                        addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}</span> burned a card - hand is full`);
                    }
                }
                
                addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">Spell Reflector</span> dealt <span class="damage">3 damage</span> to the enemy hero and drew a card`);
            }
            break;
            
        default:
            addCombatLogMessage(newState, html`<span class="${opponentIndex === 0 ? 'player-name' : 'enemy-name'}">${opponent.username}'s</span> <span class="spell-name">${secret.name}</span> was activated`);
            break;
    }
    
    // Odstraníme tajnou kartu po aktivaci
    const secretIndex = opponent.secrets.findIndex(s => s.id === secret.id);
    if (secretIndex !== -1) {
        opponent.secrets.splice(secretIndex, 1);
    }
    
    return {updatedState: checkGameOver(newState), shouldContinue: shouldContinue,attackerIsDead: attackerIsDead};
}

/**
 * Aktualizuje mana cost karty Ancient Colossus ve všech místech (ruce a balíčky všech hráčů)
 * na základě počtu mrtvých jednotek
 * @param {Object} state - Herní stav
 */
function updateAncientColossusManaCost(state) {
    state.players.forEach(p => {
        // V ruce
        p.hand.forEach(card => {
            if (card.name === 'Ancient Colossus') {
                card.manaCost = Math.max(1, 30 - state.deadMinionsCount);
            }
        });
        // V balíčku
        p.deck.forEach(card => {
            if (card.name === 'Ancient Colossus') {
                card.manaCost = Math.max(1, 30 - state.deadMinionsCount);
            }
        });
    });
}
