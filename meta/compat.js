'use strict';

// =============================================================================
// COMPAT — for GameManager as it is on remake-2.0 @ b2c036a, which has neither the
// injected providers nor the server hooks (joinQueue, startAIGame,
// handleSocketDisconnect). DELETE THIS FILE when WP-SRV-GAME's GameManager is merged;
// meta/app.js then calls the hooks directly (it detects them).
// =============================================================================
// Behaviour = the 1.x server.js handlers, except:
//   * the in-game name is the username from `profiles`, never the handshake one;
//   * `gameStarted`/`gameEnded` from the client only re-sync the sender's own
//     presence from the server's state (they used to switch any game's players);
//   * one disconnect path (the game's own listener handles in-game disconnects);
//   * request_online_players is answered to the requester only.

function createCompatHandlers({ gameManager, providers, log = console }) {
    // Database username for the old GameManager, which reads socket.username.
    function loadUsername(socket) {
        if (!socket.data.usernameReady) {
            socket.data.usernameReady = providers.profileProvider.get(socket.userId)
                .then(profile => {
                    socket.username = profile ? profile.username : 'Player';
                })
                .catch(error => {
                    log.error(`[meta] COMPAT profile read failed: ${error.message}`);
                    socket.username = 'Player';
                });
        }
        return socket.data.usernameReady;
    }

    function onlinePlayersList() {
        return Array.from(gameManager.onlinePlayers.values()).map(player => ({
            id: player.id, username: player.username, rank: player.rank, status: player.status
        }));
    }

    function inGame(socket) {
        return gameManager.playerGameMap.has(socket.id);
    }

    return {
        connected(socket) {
            loadUsername(socket);
            // The old GameManager answers request_online_players by broadcasting the
            // list to everybody; answer only the requester instead.
            socket.use((packet, next) => {
                if (packet[0] !== 'request_online_players') return next();
                socket.emit('online_players_update', onlinePlayersList());
                return undefined;
            });
            gameManager.handlePlayerConnect(socket, socket.userId);
            // The old GameManager never resets presence after a game; the 1.x client
            // reports it. Only the sender's own status may change, and only to what
            // the server's own state says (the old handlers trusted any gameId).
            const syncOwnStatus = () => {
                gameManager.updatePlayerStatus(socket.userId, inGame(socket) ? 'in_game' : 'online');
            };
            socket.on('gameStarted', syncOwnStatus);
            socket.on('gameEnded', syncOwnStatus);
        },

        async joinGame(socket) {
            await loadUsername(socket);
            if (!socket.connected) return;
            gameManager.updatePlayerStatus(socket.userId, 'searching');
            const response = gameManager.handlePlayerJoin(socket);
            if (response && (response.status === 'already_in_game' || response.status === 'error')) {
                gameManager.updatePlayerStatus(socket.userId, inGame(socket) ? 'in_game' : 'online');
                socket.emit('error', response.message || 'You are already in a game.');
            }
        },

        async startAIGame(socket, data) {
            await loadUsername(socket);
            if (!socket.connected) return;
            if (inGame(socket) || gameManager.disconnectedPlayers.has(socket.userId)) {
                socket.emit('error', { message: 'Failed to start AI game', details: 'Player already in game' });
                return;
            }
            try {
                const difficulty = data && typeof data === 'object' ? data.difficulty : undefined;
                const gameId = await gameManager.createAIGame(socket, difficulty);
                gameManager.updatePlayerStatus(socket.userId, 'in_game');
                socket.emit('joinGameResponse', { status: 'joined', gameId, isAIGame: true });
            } catch (error) {
                log.error(`[meta] COMPAT AI game start failed: ${error.message}`);
                socket.emit('error', { message: 'Failed to start AI game' });
            }
        },

        cancelSearch(socket) {
            gameManager.cancelSearch(socket);
            gameManager.updatePlayerStatus(socket.userId, 'online');
        },

        disconnect(socket) {
            // An in-game disconnect is handled by the game's own 'disconnect' listener
            // (setupGameListeners); calling handleDisconnect here too would start a second timer.
            if (!gameManager.playerGameMap.has(socket.id)) gameManager.cancelSearch(socket);
            // A newer socket of the same user keeps the user online.
            const online = gameManager.onlinePlayers.get(socket.userId);
            if (!online || online.socketId === socket.id) gameManager.handlePlayerDisconnect(socket.userId);
        }
    };
}

module.exports = { createCompatHandlers };
