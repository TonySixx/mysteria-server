// Stav hry tak, jak ho smí vidět jeden hráč (zpráva gameState, viz docs/PROTOCOL.md).
//
// Soupeřova ruka, balíček a neodhalené tajné karty se posílají jen jako rub:
// instanceId (náhodné, nic neprozradí) a počet. Události z game.eventLog se
// sem nepřidávají; ty přidává GameManager, který ví, co už hráč dostal.

const { getPlayError, getHeroAbilityError } = require('./gameLogic');
const { cardTargeting, abilityTargeting, targetingHint } = require('./targeting');
const { getAttackerError, neverAttacks } = require('./combatLogic');
const { logForViewer, logSegments } = require('./logHtml');

// Hráč z pohledu viewer: 'self' / 'opponent'
const sideOf = (index, viewer) => (index === null || index === undefined ? null : index === viewer ? 'self' : 'opponent');

// Rub karet, když hráč žádný nemá nebo ho nelze načíst (a vždy u AI)
const DEFAULT_CARD_BACK = 'sanctum-seal';


// Jednotka na stole s nápovědou k útoku, kterou spočítá server (klient nehádá):
// cannotAttack  nikdy neútočí;
// sleeping      je tah majitele a v tomto tahu útočit nemůže, i když ještě neútočila
//               (Sleeping Giant, převzetí Mind Control…);
// attackReady   je tah majitele a engine by útok této jednotky teď přijal.
// Interní pole enginu, která klient nepotřebuje
function withoutEngineFields(card) {
    const { printedAttack, printedHealth, ...rest } = card;
    void printedAttack;
    void printedHealth;
    return rest;
}

// cannotAttack a attackReady počítá stejná funkce jako engine (combatLogic.getAttackerError)
function unitView(game, unit, owner, index) {
    const ownersTurn = !game.gameOver && game.currentPlayer === owner;
    const cannotAttack = neverAttacks(unit);
    return {
        ...withoutEngineFields(unit),
        cannotAttack,
        sleeping: ownersTurn && !cannotAttack && Boolean(unit.hasAttacked) && unit.attackedOnTurn !== game.turnNumber,
        attackReady: ownersTurn && !getAttackerError(game, owner, index)
    };
}

// Zpráva combat logu pro příjemce: klient 1.x HTML (jen <span class="…">),
// klient 2.0 prostý text a úseky { text, style }, žádné HTML
function logEntryView(entry, playerIndex, legacy) {
    const message = logForViewer(entry.message, playerIndex);
    if (legacy) return { ...entry, message };
    const { text, segments } = logSegments(message);
    return { ...entry, message: text, segments };
}

// legacy: příjemce je klient 1.x (combat log jako HTML)
function createPlayerView(game, playerIndex, { legacy = false } = {}) {
    const player = game.players[playerIndex];
    const opponent = game.players[1 - playerIndex];
    const ownTurn = !game.gameOver && game.currentPlayer === playerIndex;
    const isDraw = Boolean(game.isDraw);

    return {
        gameId: game.gameId,
        currentPlayer: game.currentPlayer,
        turn: game.turn,
        // Pořadové číslo tahu (turn se v enginu nikdy nezvyšuje)
        turnNumber: game.turnNumber || 1,
        gameOver: game.gameOver,
        // Remíza nemá vítěze
        winner: isDraw ? null : game.winner,
        isDraw,
        gameOverReason: game.gameOver ? game.endReason || null : null,
        surrenderedBy: game.gameOver ? sideOf(game.surrenderedBy, playerIndex) : null,
        isAIGame: Boolean(game.isAIGame),
        aiDifficulty: game.isAIGame ? game.aiDifficulty || null : null,
        playerIndex,
        // Stav odpovídá všem událostem až po toto číslo včetně
        eventSeq: game.eventLog ? game.eventLog.head : 0,
        events: [],
        player: {
            // Nápovědy jen pro vlastní stranu: co jde teď zahrát a na jaké cíle (game/targeting.js)
            hero: {
                ...player.hero,
                abilityUsable: ownTurn && !getHeroAbilityError(game, playerIndex),
                abilityTargeting: targetingHint(game, playerIndex, abilityTargeting(game, playerIndex))
            },
            hand: player.hand.map((card, index) => ({
                ...withoutEngineFields(card),
                playable: ownTurn && !getPlayError(game, playerIndex, index),
                targeting: targetingHint(game, playerIndex, cardTargeting(card))
            })),
            field: player.field.map((unit, index) => unitView(game, unit, playerIndex, index)),
            deck: player.deck.length,
            fatigueDamage: player.fatigueDamage || 0,
            cardBack: player.cardBack || DEFAULT_CARD_BACK,
            mana: player.mana,
            maxMana: player.maxMana,
            overloadedMana: player.overloadedMana || 0,
            nextTurnExtraMana: player.nextTurnExtraMana || 0,
            username: player.username,
            secrets: player.secrets
        },
        opponent: {
            hero: opponent.hero,
            hand: opponent.hand.map(card => ({
                // id zůstává náhodné jako dřív, instanceId je stálé pro klienta 2.0
                id: Math.random().toString(36).substr(2, 9),
                instanceId: card.instanceId,
                type: 'unknown',
                isHidden: true,
                name: 'Hidden Card',
                manaCost: 0
            })),
            field: opponent.field.map((unit, index) => unitView(game, unit, 1 - playerIndex, index)),
            deckSize: opponent.deck.length,
            fatigueDamage: opponent.fatigueDamage || 0,
            cardBack: opponent.cardBack || DEFAULT_CARD_BACK,
            mana: opponent.mana,
            maxMana: opponent.maxMana,
            overloadedMana: opponent.overloadedMana || 0,
            nextTurnExtraMana: opponent.nextTurnExtraMana || 0,
            username: opponent.username,
            secrets: opponent.secrets.map(secret => ({
                // Neodhalená tajná karta nesmí prozradit své engine id (podle něj šlo poznat, o kterou kartu jde)
                id: secret.isRevealed ? secret.id : secret.instanceId,
                instanceId: secret.instanceId,
                type: 'secret',
                isSecret: true,
                isRevealed: secret.isRevealed,
                triggerType: secret.isRevealed ? secret.triggerType : null,
                name: secret.isRevealed ? secret.name : 'Secret',
                image: secret.isRevealed ? secret.image : 'secretCard'
            }))
        },
        // Notifikaci a odpověď na žádost doplňuje GameManager (každá jde jen jednou a jen adresátovi)
        notification: null,
        combatLogMessages: (game.combatLogMessages || []).map(entry => logEntryView(entry, playerIndex, legacy)),
        animation: game.animation
    };
}

module.exports = { createPlayerView, sideOf, DEFAULT_CARD_BACK };
