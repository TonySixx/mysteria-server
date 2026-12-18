// Stav hry tak, jak ho smí vidět jeden hráč (zpráva gameState, viz docs/PROTOCOL.md).
//
// Soupeřova ruka, balíček a neodhalené tajné karty se posílají jen jako rub:
// instanceId (náhodné, nic neprozradí) a počet. Události z game.eventLog se
// sem nepřidávají; ty přidává GameManager, který ví, co už hráč dostal.

// Hráč z pohledu viewer: 'self' / 'opponent'
const sideOf = (index, viewer) => (index === null || index === undefined ? null : index === viewer ? 'self' : 'opponent');

function notificationFor(game, playerIndex) {
    if (!game.notification) return null;
    // Notifikace pro konkrétního hráče, nebo text pro oba
    if (typeof game.notification === 'object') {
        return game.notification.forPlayer === playerIndex ? game.notification.message : null;
    }
    return game.notification;
}

function createPlayerView(game, playerIndex) {
    const player = game.players[playerIndex];
    const opponent = game.players[1 - playerIndex];

    return {
        gameId: game.gameId,
        currentPlayer: game.currentPlayer,
        turn: game.turn,
        // Pořadové číslo tahu (turn se v enginu nikdy nezvyšuje)
        turnNumber: game.turnNumber || 1,
        gameOver: game.gameOver,
        winner: game.winner,
        gameOverReason: game.gameOver ? game.endReason || null : null,
        surrenderedBy: game.gameOver ? sideOf(game.surrenderedBy, playerIndex) : null,
        playerIndex,
        // Stav odpovídá všem událostem až po toto číslo včetně
        eventSeq: game.eventLog ? game.eventLog.head : 0,
        events: [],
        player: {
            hero: player.hero,
            hand: player.hand,
            field: player.field,
            deck: player.deck.length,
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
            field: opponent.field,
            deckSize: opponent.deck.length,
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
        notification: notificationFor(game, playerIndex),
        combatLogMessages: game.combatLogMessages || [],
        animation: game.animation
    };
}

module.exports = { createPlayerView, sideOf };
