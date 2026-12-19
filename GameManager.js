const { Hero } = require('./game/CardClasses');
const {
    startNextTurn, playCardCommon, useHeroAbility, getPlayError, getHeroAbilityError, updateAncientColossusManaCost
} = require('./game/gameLogic');
const { attack } = require('./game/combatLogic');
const { createCardFromRow, createCoin, createHandOfFate } = require('./game/cardFactory');
const { shuffle } = require('./game/engineUtils');
const { createClient } = require('@supabase/supabase-js');
const AIOpponent = require('./game/ai/AIOpponent');
const { getSignature } = require('./game/ai/simulator');
const { HUMAN, AI } = require('./game/ai/seats');
const { EventLog, SIDES } = require('./game/events');
const { createPlayerView, DEFAULT_CARD_BACK } = require('./game/playerView');
const requests = require('./game/requests');
const { createLegacyBackend } = require('./game/backend/legacy');
const { rewardEarnedPayload } = require('./meta/rewards');
const { legacyTarget } = require('./game/legacyTargeting');

const CHAT_MAX_LENGTH = 200;

// Nejkratší odstup odpovědí jednomu hráči na resync a na odmítnuté žádosti (ms)
const REPLY_INTERVAL = 250;

// Verze protokolu klienta 2.0 (posílá ji v handshake: auth.protocolVersion)
const PROTOCOL_V2 = 2;

// Jak dlouho AI čeká po své akci, aby hráč stihl sledovat, co se děje (ms).
// Klient 1.x ukazuje každou akci překryvnou animací, klient 2.0 je vykreslí
// z událostí sám a stačí mu kratší odstup.
const AI_PAUSES = { playCard: 1900, attack: 2100, heroAbility: 1900 };
const AI_PACE_V2 = { first: [700, 1000], between: [600, 900] };
const AI_FIRST_TURN_DELAY = { legacy: 2500, v2: 1500 };

// Pojistka proti nekonečnému tahu
const AI_MAX_ACTIONS = 60;

// Jak dlouho po konci hry ještě zůstane hra v paměti (resync konečného stavu, chat)
const GAME_REMOVE_DELAY = 5000;

// Emoce: nejvýš EMOTE_BURST najednou, pak jedna za EMOTE_REFILL ms
const EMOTE_BURST = 3;
const EMOTE_REFILL = 2000;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Verze protokolu, kterou klient ohlásil v handshake (auth.protocolVersion); bez ní 1
function defaultProtocolVersionOf(socket) {
    const raw = socket?.protocolVersion ?? socket?.handshake?.auth?.protocolVersion;
    const version = typeof raw === 'string' && /^\d{1,3}$/.test(raw) ? Number(raw) : raw;
    return Number.isInteger(version) && version > 0 ? version : 1;
}

// Chyba s kódem pro klienta (joinGameResponse { status: 'error', code }). Jen tyhle
// chyby smí klientovi říct svůj kód; text klient nikdy nedostane (viz refusalCode).
function codedError(code, message) {
    return Object.assign(new Error(message), { code, refusal: true });
}

// Pevné texty odmítnutí hry. Klient dostane jen kód a jeden z těchto textů, nikdy
// text chyby (ten může obsahovat názvy funkcí, tabulek nebo kus výpisu zásobníku).
const JOIN_REFUSALS = {
    not_authenticated: 'Not authenticated.',
    already_in_game: 'You are already in a game.',
    already_searching: 'You are already searching for a game.',
    server_error: 'The game could not be started. Please try again.'
};
// Odmítnutí z loadoutu (balíček, souhlas s podmínkami…) mají kód z databáze
const LOADOUT_REFUSAL = 'You cannot play right now.';

// Kód odmítnutí, který smí ke klientovi: náš kód, jinak server_error
function refusalCode(error) {
    return error && error.refusal && isRefusalCode(error.code) ? error.code : 'server_error';
}
const isRefusalCode = code => typeof code === 'string' && /^[a-z][a-z_]{0,47}$/.test(code);

// Jak často nejvýš se rozesílá změna seznamu hráčů online (ms)
const PRESENCE_INTERVAL = 500;

// Hráč v seznamu online, jak ho vidí ostatní
const presenceView = player => ({ id: player.id, username: player.username, rank: player.rank, status: player.status });

// Schránka jednoho hráče: co dostane s nejbližším stavem hry, a to jen jednou
// emotes: limit emocí místa u stolu (při návratu do hry se nenuluje)
const createOutbox = () => ({
    replies: [], notification: null, legacyNotification: null, answerPending: false,
    emotes: { tokens: EMOTE_BURST, at: Date.now() }
});

class GameManager {
    /**
     * @param {object} io instance Socket.IO (stačí emit a sockets.sockets)
     * @param {object} [options] rozhraní k databázi a klientům, viz docs/PROTOCOL.md §12.
     *   Bez nich platí dnešní chování (game/backend/legacy.js).
     * @param {{ get(userId): Promise<object> }} [options.loadoutProvider] hrdina, balíček, rub a jméno hráče
     * @param {{ record(result): Promise<object|null> }} [options.matchRecorder] zápis výsledku hry
     * @param {{ get(userId): Promise<object|null> }} [options.profileProvider] jméno a rank pro seznam hráčů online
     * @param {{ getCards(): Promise<object[]> }} [options.catalogProvider] karty pro AI
     * @param {(socket) => number} [options.protocolVersionOf] verze protokolu klienta (1 = klient 1.x)
     * @param {object} [options.supabase] klient Supabase pro výchozí rozhraní
     */
    constructor(io, options = {}) {
        this.io = io;
        this.games = new Map(); // gameId -> stav hry
        this.playerGameMap = new Map(); // socket.id -> gameId, jen dokud hra běží
        this.userGames = new Map(); // userId -> gameId, jen dokud hra běží: jeden účet hraje nejvýš jednu hru
        this.queue = new Map(); // userId -> { socket, userId, loadout }: hráči, kteří hledají soupeře
        this.pendingJoins = new Map(); // socket.id -> { userId }: žádost o hru, která čeká na načtení balíčku
        this.pendingAIStarts = new Map(); // socket.id -> { gameId }: hra proti AI, která se zakládá
        this.onlinePlayers = new Map(); // userId -> { id, username, rank, status, socketIds }
        // Seznam online: co kdo naposled dostal, co se od té doby změnilo, a časovač rozeslání
        this.presenceSent = new Map(); // userId -> { id, username, rank, status }
        this.presenceDirty = new Set();
        this.presenceTimer = null;
        this.presenceInterval = PRESENCE_INTERVAL;
        this.disconnectedPlayers = new Map(); // userId -> { gameId, playerIndex, disconnectTime, timer }
        this.outboxes = new Map(); // gameId -> [schránka hráče 0, schránka hráče 1]
        this.notificationSeq = 0;
        this.RECONNECT_TIMEOUT = 30000; // 30 sekund v milisekundách
        this.aiPace = 1; // Násobek pauz mezi akcemi AI, testy ho nastavují na 0
        this.replyInterval = REPLY_INTERVAL;
        this.gameRemoveDelay = GAME_REMOVE_DELAY;
        // socket -> navázání na hru (listenery a odpovědi, které čekají na odeslání)
        this.bindings = new WeakMap();

        this._supabase = options.supabase || null;
        const legacy = createLegacyBackend(() => this.supabase);
        this.loadoutProvider = options.loadoutProvider || legacy.loadoutProvider;
        this.matchRecorder = options.matchRecorder || legacy.matchRecorder;
        this.profileProvider = options.profileProvider || legacy.profileProvider;
        this.catalogProvider = options.catalogProvider || legacy.catalogProvider;
        this.protocolVersionOf = options.protocolVersionOf || defaultProtocolVersionOf;
        this.watchLateSummaries(this.matchRecorder);
    }

    // Výsledek zapsaný později doručí hráčům recorder sám (meta/recorder.js onLateSummary,
    // meta/rewards.js). Hra, která je ještě v paměti, si ho zapamatuje, aby návrat do
    // ní poslal nejnovější stav odměny a ne ten starší (recorded: false).
    watchLateSummaries(recorder) {
        if (!recorder || typeof recorder.onLateSummary !== 'function' || recorder.onLateSummary.watchedBy === this) return;
        const deliver = recorder.onLateSummary;
        const watched = (result, summary) => {
            try {
                this.noteLateSummary(result, summary);
            } catch (error) {
                console.error('Pozdější výsledek se nepodařilo zapamatovat:', error);
            }
            return deliver.call(recorder, result, summary);
        };
        watched.watchedBy = this;
        recorder.onLateSummary = watched;
    }

    noteLateSummary(result, summary) {
        const game = result && this.games.get(result.gameId);
        if (!game || !game.rewards) return;
        game.players.forEach((player, index) => {
            if (player.socket.isAI) return;
            const side = summary && summary[index === 0 ? 'player1' : 'player2'];
            if (!side || typeof side !== 'object') return;
            const message = this.rewardMessage(game, index, side);
            if (!message) return;
            game.rewards[index] = { ...message, gameId: game.gameId, delayed: true };
            // recorder ho právě posílá připojenému hráči (rewardEarned s delayed: true)
            game.rewardSent[index] = new WeakSet(this.isConnected(player.socket) ? [player.socket] : []);
        });
    }

    // Klient Supabase pro výchozí (LEGACY) rozhraní; vytvoří se až při prvním použití
    get supabase() {
        if (!this._supabase) {
            this._supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
                auth: { autoRefreshToken: false, persistSession: false }
            });
        }
        return this._supabase;
    }

    set supabase(client) {
        this._supabase = client;
    }

    // ---------------------------------------------------------------------------
    // Verze klienta

    // Klient 1.x (nebo AI): stará podoba notifikací a odpovědí
    isLegacy(socket) {
        return !socket || socket.isAI === true || this.protocolVersionOf(socket) < PROTOCOL_V2;
    }

    // Pro server.js, když verzi zjistí jinak než z handshake
    setProtocolVersion(socket, version) {
        socket.protocolVersion = version;
    }

    isConnected(socket) {
        return Boolean(socket) && socket.connected !== false && socket.disconnected !== true;
    }

    // ---------------------------------------------------------------------------
    // Hledání soupeře a založení hry

    // Starý název pro server.js
    handlePlayerJoin(socket) {
        return this.joinQueue(socket);
    }

    // joinGame: zařadí hráče do fronty, a když čeká někdo jiný, založí hru.
    // Účet je ve frontě nejvýš jednou (druhý socket téhož účtu nahradí první)
    // a nikdy nehraje sám se sebou ani ve dvou hrách najednou.
    async joinQueue(socket) {
        const userId = socket?.userId;
        try {
            if (!userId) return this.refuseJoin(socket, 'not_authenticated');
            // Hra v běhu i hra, na kterou se hráč může vrátit (okno pro návrat po odpojení)
            if (this.hasGame(userId)) return this.refuseJoin(socket, 'already_in_game');
            if (this.pendingJoins.has(socket.id) || this.queue.get(userId)?.socket === socket) {
                return this.refuseJoin(socket, 'already_searching');
            }

            // Hráč smí do fronty, jen když jeho účet může hrát (balíček, podmínky...)
            const token = { userId };
            this.pendingJoins.set(socket.id, token);
            this.updatePlayerStatus(userId, 'searching');
            let loadout = null;
            try {
                loadout = await this.loadoutProvider.get(userId);
            } catch (error) {
                console.error('Balíček a hrdinu hráče se nepodařilo načíst:', error);
            }
            // Mezitím hledání zrušil nebo se odpojil
            if (this.pendingJoins.get(socket.id) !== token) return { status: 'cancelled' };
            this.pendingJoins.delete(socket.id);
            if (!loadout || !loadout.ok) {
                this.updatePlayerStatus(userId, this.statusOf(userId));
                return this.refuseJoin(socket, loadout && isRefusalCode(loadout.error) ? loadout.error : 'server_error');
            }
            if (this.hasGame(userId)) return this.refuseJoin(socket, 'already_in_game');

            const replaced = this.queue.get(userId);
            this.queue.set(userId, { socket, userId, loadout });
            if (replaced && replaced.socket !== socket) replaced.socket.emit('searchCancelled');
            console.log(`Hledání soupeře, ve frontě: ${this.queue.size}`);

            const pair = this.takeQueuePair();
            if (!pair) {
                // Klient 2.0 dostane potvrzení, že hledá (1.x by ho bral jako nalezenou hru)
                if (!this.isLegacy(socket)) socket.emit('joinGameResponse', { status: 'waiting' });
                return { status: 'waiting' };
            }
            return await this.startPvPGame(pair[0], pair[1]);
        } catch (error) {
            console.error('Chyba při hledání hry:', error);
            return this.refuseJoin(socket, 'server_error');
        }
    }

    // První dva různé účty ve frontě, jejichž spojení ještě žije
    takeQueuePair() {
        for (const [userId, entry] of this.queue) {
            if (!this.isConnected(entry.socket) || this.hasGame(userId)) this.queue.delete(userId);
        }
        if (this.queue.size < 2) return null;
        const [first, second] = this.queue.values();
        this.queue.delete(first.userId);
        this.queue.delete(second.userId);
        return [first, second];
    }

    async startPvPGame(first, second) {
        const gameId = this.generateGameId();
        try {
            // Oba účty se zapíšou hned, aby žádný mezitím nezačal jinou hru
            for (const entry of [first, second]) this.reserve(entry.userId, entry.socket, gameId);
            await this.createGame(first.socket, second.socket, { gameId, loadouts: [first.loadout, second.loadout] });
            return { status: 'joined', gameId };
        } catch (error) {
            if (!error.refusal) console.error('Hru mezi hráči se nepodařilo založit:', error);
            const code = refusalCode(error);
            for (const entry of [first, second]) {
                this.release(entry.userId, entry.socket, gameId);
                // Hráč, kvůli kterému hra nevznikla, dostane odmítnutí; druhý hledá dál
                const innocent = error.userId && error.userId !== entry.userId
                    && this.isConnected(entry.socket) && !this.hasGame(entry.userId);
                if (innocent) {
                    this.queue.set(entry.userId, entry);
                    if (!this.isLegacy(entry.socket)) entry.socket.emit('joinGameResponse', { status: 'waiting' });
                } else {
                    this.refuseJoin(entry.socket, code);
                }
                this.updatePlayerStatus(entry.userId, this.statusOf(entry.userId));
            }
            return { status: 'error', code };
        }
    }

    // Odmítnutí žádosti o hru (joinGame, startAIGame)
    // Text je vždy pevný podle kódu (JOIN_REFUSALS), nikdy z chyby
    refuseJoin(socket, code, { ai = false } = {}) {
        if (!isRefusalCode(code)) code = 'server_error';
        const message = JOIN_REFUSALS[code] || LOADOUT_REFUSAL;
        if (!socket) return { status: 'error', code };
        if (this.isLegacy(socket)) {
            // Klient 1.x bere každou joinGameResponse jako nalezenou hru
            socket.emit('error', ai ? { message: 'Failed to start AI game', details: message } : message);
        } else {
            socket.emit('joinGameResponse', { status: 'error', code, message, ...(ai ? { isAIGame: true } : {}) });
        }
        return { status: 'error', code };
    }

    // Má účet hru, ve které hraje, nebo na kterou se může vrátit (30 s po odpojení)?
    hasGame(userId) {
        return this.userGames.has(userId) || this.disconnectedPlayers.has(userId);
    }

    // Hledá účet soupeře (ve frontě, nebo se mu právě načítá balíček)?
    isSearching(userId) {
        if (this.queue.has(userId)) return true;
        for (const pending of this.pendingJoins.values()) {
            if (pending.userId === userId) return true;
        }
        return false;
    }

    // cancelSearch: hráč přestal hledat (nebo se odpojil)
    cancelSearch(socket) {
        if (!socket) return;
        this.pendingJoins.delete(socket.id);
        const userId = socket.userId;
        if (userId && this.queue.get(userId)?.socket === socket) this.queue.delete(userId);
        if (userId) this.updatePlayerStatus(userId, this.statusOf(userId));
    }

    // Účet hraje nejvýš jednu hru: rezervace jiné hry, než kterou má, se odmítne
    reserve(userId, socket, gameId) {
        const current = userId ? this.userGames.get(userId) : undefined;
        if (current !== undefined && current !== gameId) throw codedError('already_in_game', 'Player already in game');
        if (userId) this.userGames.set(userId, gameId);
        if (socket) this.playerGameMap.set(socket.id, gameId);
    }

    release(userId, socket, gameId) {
        if (userId && this.userGames.get(userId) === gameId) this.userGames.delete(userId);
        if (socket && this.playerGameMap.get(socket.id) === gameId) this.playerGameMap.delete(socket.id);
    }

    findSocketById(currentSocket, socketId) {
        if (currentSocket.id === socketId) return currentSocket;
        return this.io?.sockets?.sockets?.get(socketId) || null;
    }

    // Načte, s čím hráč hraje (jméno, hrdina, balíček, rub karet)
    async loadLoadout(userId) {
        const loadout = await this.loadoutProvider.get(userId);
        if (!loadout || !loadout.ok) throw codedError(loadout?.error || 'server_error', 'Player cannot play right now');
        return loadout;
    }

    // Balíček z loadoutu: každá karta tolikrát, kolik je quantity, zamíchaný
    deckFromLoadout(loadout) {
        const rows = Array.isArray(loadout?.deck?.cards) ? loadout.deck.cards : [];
        const deck = rows.flatMap(row => {
            const quantity = Number.isInteger(row.quantity) ? Math.min(Math.max(row.quantity, 0), 30) : 1;
            return Array.from({ length: quantity }, () => createCardFromRow(row));
        });
        if (deck.length === 0) throw codedError('server_error', 'Failed to load player hero or deck');
        return shuffle(deck);
    }

    // Hráč u stolu: tři karty do ruky, kdo nezačíná, dostane minci, oba Hand of Fate
    createPlayer({ socket, userId, username, hero, deck, cardBack, first }) {
        const originalDeck = [...deck];
        const hand = deck.splice(0, 3);
        if (!first) hand.push(createCoin());
        hand.push(createHandOfFate());
        return {
            socket,
            userId,
            username,
            hero,
            deck,
            hand,
            field: [],
            mana: first ? 1 : 0,
            maxMana: first ? 1 : 0,
            originalDeck,
            fatigueDamage: 0,
            secrets: [],
            cardBack: cardBack || DEFAULT_CARD_BACK
        };
    }

    // Chyba nese userId hráče, kvůli kterému hra nevznikne
    playerFromLoadout(socket, loadout, first) {
        try {
            const username = loadout.username || socket.username || 'Player';
            return this.createPlayer({
                socket,
                userId: socket.userId,
                username,
                hero: new Hero(username, 30, loadout.hero),
                deck: this.deckFromLoadout(loadout),
                cardBack: loadout.cardBack?.slug,
                first
            });
        } catch (error) {
            error.userId = socket.userId;
            throw error;
        }
    }

    newGameState(gameId, players, firstPlayer, extra = {}) {
        return {
            gameId,
            players,
            currentPlayer: firstPlayer,
            turn: 1,
            gameOver: false,
            winner: null,
            startTime: new Date(),
            endTurnEffects: [],
            startTurnEffects: [],
            combatLogMessages: [],
            deadMinionsCount: 0,
            turnNumber: 1,
            eventLog: new EventLog(),
            ...extra
        };
    }

    // Hra mezi dvěma hráči. Začíná hráč 0 (kdo čekal ve frontě déle).
    async createGame(player1Socket, player2Socket, { gameId = this.generateGameId(), loadouts = null } = {}) {
        this.reserve(player1Socket.userId, player1Socket, gameId);
        this.reserve(player2Socket.userId, player2Socket, gameId);
        try {
            const [first, second] = loadouts || await Promise.all([
                this.loadLoadout(player1Socket.userId),
                this.loadLoadout(player2Socket.userId)
            ]);
            const gameState = this.newGameState(gameId, [
                this.playerFromLoadout(player1Socket, first, true),
                this.playerFromLoadout(player2Socket, second, false)
            ], 0, { mode: 'pvp' });
            this.recordGameStart(gameState);
            this.games.set(gameId, gameState);
        } catch (error) {
            this.release(player1Socket.userId, player1Socket, gameId);
            this.release(player2Socket.userId, player2Socket, gameId);
            throw error;
        }

        this.setupGameListeners(gameId, player1Socket, 0);
        this.setupGameListeners(gameId, player2Socket, 1);
        this.updatePlayerStatus(player1Socket.userId, 'in_game');
        this.updatePlayerStatus(player2Socket.userId, 'in_game');
        // Kdo se během zakládání odpojil, dostane obvyklých 30 s na návrat (jinak by
        // hra nikdy neskončila: jeho odpojení už proběhlo)
        [player1Socket, player2Socket].forEach((socket, index) => {
            if (!this.isConnected(socket)) this.handleDisconnect(gameId, index, socket);
        });

        // Nejdřív odpověď na joinGame, potom první stav hry
        for (const socket of [player1Socket, player2Socket]) {
            socket.emit('joinGameResponse', { status: 'joined', gameId });
            if (this.isLegacy(socket)) socket.emit('gameStarted', gameId);
        }
        this.broadcastGameState(gameId);
        console.log(`Hra ${gameId} začala`);
        return gameId;
    }

    // startAIGame { difficulty }: založí hru proti AI a odpoví joinGameResponse
    async startAIGame(socket, data) {
        if (!socket?.userId) return this.refuseJoin(socket, 'not_authenticated', { ai: true });
        const difficulty = data !== null && typeof data === 'object' ? data.difficulty : undefined;
        try {
            const gameId = await this.createAIGame(socket, difficulty, {
                announce: id => socket.emit('joinGameResponse', { status: 'joined', gameId: id, isAIGame: true })
            });
            return { status: 'joined', gameId };
        } catch (error) {
            // Podrobnosti chyby jen do logu serveru
            if (!error.refusal) console.error('Hru proti AI se nepodařilo založit:', error);
            // Hráč, který odešel, odpověď nedostane
            if (error.code === 'cancelled' && error.refusal) return { status: 'cancelled' };
            return this.refuseJoin(socket, refusalCode(error), { ai: true });
        }
    }

    // Vytvoří hru proti AI; difficulty je easy, medium nebo hard.
    // announce(gameId) se zavolá před odesláním prvního stavu hry.
    async createAIGame(playerSocket, difficulty, { announce = null } = {}) {
        const userId = playerSocket.userId;
        if ((userId && this.hasGame(userId)) || this.playerGameMap.has(playerSocket.id)) {
            throw codedError('already_in_game', 'Player already in game');
        }
        // Kdo hledá soupeře, musí hledání nejdřív zrušit (jinak by skončil ve dvou hrách)
        if (userId && this.isSearching(userId)) throw codedError('already_searching', 'Player is searching');

        const gameId = this.generateGameId();
        // Zapíšeme hned, aby dvojité kliknutí nezaložilo dvě hry
        this.reserve(userId, playerSocket, gameId);
        // Odpojení během zakládání hru zruší (handleSocketDisconnect)
        const pending = { gameId };
        this.pendingAIStarts.set(playerSocket.id, pending);

        try {
            const sendChat = message => {
                const game = this.games.get(gameId);
                if (!game) return;
                game.players[HUMAN].socket.emit('chatMessage', {
                    sender: game.players[AI].username,
                    message,
                    timestamp: Date.now(),
                    senderSide: 'opponent'
                });
            };

            const [ai, loadout] = await Promise.all([
                AIOpponent.create(difficulty, () => this.catalogProvider.getCards(), sendChat),
                this.loadLoadout(userId)
            ]);
            // Mezitím se odpojil nebo ho nahradilo jiné spojení: hra nevznikne
            if (this.pendingAIStarts.get(playerSocket.id) !== pending || !this.isConnected(playerSocket)
                || (userId && this.userGames.get(userId) !== gameId)) {
                throw codedError('cancelled', 'Player left while the game was starting');
            }
            this.pendingAIStarts.delete(playerSocket.id);

            // AI nemá připojení, potřebuje ale stejné rozhraní jako socket hráče
            const aiSocket = { id: `ai-${gameId}`, isAI: true, emit: () => {}, join: () => {}, on: () => {} };
            const firstPlayer = Math.random() < 0.5 ? HUMAN : AI;
            const players = [];
            players[HUMAN] = this.playerFromLoadout(playerSocket, loadout, firstPlayer === HUMAN);
            players[AI] = this.createPlayer({
                socket: aiSocket,
                userId: null,
                username: ai.name,
                hero: ai.createHero(),
                deck: ai.createDeck(),
                cardBack: DEFAULT_CARD_BACK,
                first: firstPlayer === AI
            });

            const game = this.newGameState(gameId, players, firstPlayer, {
                mode: 'ai',
                isAIGame: true,
                aiDifficulty: ai.difficulty,
                ai
            });
            this.recordGameStart(game);
            this.games.set(gameId, game);
            this.setupGameListeners(gameId, playerSocket, HUMAN);
            this.updatePlayerStatus(userId, 'in_game');
            console.log(`Hra proti AI ${gameId}: ${ai.name}, obtížnost ${ai.difficulty}`);

            if (announce) announce(gameId);
            this.broadcastGameState(gameId);
            ai.chat.greet();

            if (firstPlayer === AI) {
                // Necháme klientovi čas hru zobrazit
                const delay = this.isLegacy(playerSocket) ? AI_FIRST_TURN_DELAY.legacy : AI_FIRST_TURN_DELAY.v2;
                setTimeout(() => this.playAITurn(gameId), delay * this.aiPace);
            }

            return gameId;
        } catch (error) {
            if (this.pendingAIStarts.get(playerSocket.id) === pending) this.pendingAIStarts.delete(playerSocket.id);
            if (this.games.has(gameId)) this.removeGame(gameId);
            this.release(userId, playerSocket, gameId);
            // Mezitím (cancelSearch) mohl stav ukázat rezervaci jako in_game
            if (userId) this.updatePlayerStatus(userId, this.statusOf(userId));
            throw error;
        }
    }

    // ---------------------------------------------------------------------------
    // Listenery hry na socketu hráče

    setupGameListeners(gameId, socket, playerIndex) {
        // Socket může být ještě navázaný na předchozí hru (třeba skončenou před chvílí);
        // její listenery odebereme, aby zprávy nešly do dvou her najednou
        this.unbindSocket(socket);
        const binding = { gameId, playerIndex, socket, listeners: [], replies: new Map() };
        this.bindings.set(socket, binding);
        const on = (event, handler) => {
            const listener = data => {
                try {
                    const result = handler(data);
                    if (result && typeof result.catch === 'function') {
                        result.catch(error => console.error(`Chyba při zpracování ${event} ve hře ${gameId}:`, error));
                    }
                } catch (error) {
                    console.error(`Chyba při zpracování ${event} ve hře ${gameId}:`, error);
                }
            };
            socket.on(event, listener);
            binding.listeners.push([event, listener]);
        };

        if (typeof socket.join === 'function') socket.join(gameId);

        on('playCard', data => this.handlePlayCard(gameId, playerIndex, data));
        on('attack', data => this.handleAttack(gameId, playerIndex, data));
        on('useHeroAbility', data => this.handleHeroAbility(gameId, playerIndex, data));
        on('endTurn', data => this.handleEndTurn(gameId, playerIndex, data));
        // Hráč se vzdává; hra končí hned a vyhrává soupeř
        on('surrender', data => this.handleSurrender(gameId, playerIndex, data));
        on('emote', data => this.handleEmote(gameId, playerIndex, data));
        on('chatMessage', data => this.handleChat(gameId, playerIndex, data));

        // Klient zjistil, že mu chybí události, a chce je poslat znovu. Odpověď je
        // omezená (viz throttledReply), aby zahlcení žádostmi nestálo server výkon.
        on('resync', data => {
            const lastEventSeq = requests.readLastEventSeq(data);
            this.throttledReply(binding, 'resync', () => this.handleResync(gameId, playerIndex, socket, { lastEventSeq }));
        });

        on('disconnect', () => this.handleDisconnect(gameId, playerIndex, socket));
    }

    // Odebere listenery, kterými je socket navázaný na hru, a zruší jeho čekající
    // odpovědi. S gameId jen tehdy, když je socket navázaný právě na tuto hru.
    unbindSocket(socket, gameId) {
        const binding = socket && this.bindings.get(socket);
        if (!binding || (gameId !== undefined && binding.gameId !== gameId)) return;
        this.bindings.delete(socket);
        const off = socket.off || socket.removeListener;
        if (typeof off === 'function') {
            for (const [event, listener] of binding.listeners) off.call(socket, event, listener);
        }
        for (const reply of binding.replies.values()) clearTimeout(reply.timer);
        if (typeof socket.leave === 'function') socket.leave(binding.gameId);
    }

    // Odpověď jen tomuto hráči, nejvýš jedna za replyInterval pro každý druh (kind).
    // Žádosti v kratším odstupu se sloučí: na konci intervalu se odpoví jednou,
    // podle poslední z nich a s tehdy aktuálním stavem. Klient tak odpověď dostane
    // vždy, jen nejvýš čtyřikrát za sekundu.
    throttledReply(binding, kind, send) {
        let reply = binding.replies.get(kind);
        if (!reply) {
            reply = { lastAt: -Infinity, timer: null, send: null };
            binding.replies.set(kind, reply);
        }
        reply.send = send;
        if (reply.timer) return;

        const flush = () => {
            reply.timer = null;
            // Socket mezitím mohl přejít do jiné hry nebo se odpojit
            if (this.bindings.get(binding.socket) !== binding) return;
            const pending = reply.send;
            reply.send = null;
            reply.lastAt = Date.now();
            pending();
        };
        const delay = reply.lastAt + this.replyInterval - Date.now();
        if (delay <= 0) flush();
        else reply.timer = setTimeout(flush, delay);
    }

    // ---------------------------------------------------------------------------
    // Odpovědi na žádosti a notifikace

    outboxFor(gameId, playerIndex) {
        let boxes = this.outboxes.get(gameId);
        if (!boxes) {
            boxes = [createOutbox(), createOutbox()];
            this.outboxes.set(gameId, boxes);
        }
        return boxes[playerIndex];
    }

    // Notifikace pro hráče; dostane ji jednou, s nejbližším stavem hry.
    // legacyText je text pro klienta 1.x (null = klient 1.x nic neuvidí).
    // Čekající (ještě nedoručená) notifikace se nepřepíše: ukáže se ta první; text
    // každého odmítnutí je i tak v replies.
    notify(gameId, playerIndex, { code = null, text, legacyText = text }) {
        if (playerIndex !== 0 && playerIndex !== 1) return;
        const box = this.outboxFor(gameId, playerIndex);
        if (!box.notification) box.notification = { id: ++this.notificationSeq, ...(code ? { code } : {}), text };
        if (legacyText && !box.legacyNotification) box.legacyNotification = legacyText;
    }

    // Notifikaci z enginu vyjme ze stavu hry (jinak by se posílala znovu a znovu)
    takeNotification(state) {
        const notice = state.notification;
        state.notification = null;
        if (!notice) return null;
        if (typeof notice === 'string') return { forPlayer: null, code: null, text: notice };
        return { forPlayer: notice.forPlayer, code: notice.code || null, text: notice.message };
    }

    // Notifikace z enginu doručí adresátovi (bez adresáta oběma)
    deliverNotice(gameId, notice) {
        if (!notice) return;
        const targets = notice.forPlayer === 0 || notice.forPlayer === 1 ? [notice.forPlayer] : [0, 1];
        for (const index of targets) this.notify(gameId, index, { code: notice.code, text: notice.text });
    }

    // Odpověď na žádost se zapíše do schránky odesílatele (jen klient 2.0)
    addReply(game, { playerIndex, requestId, ok = true, code, text }) {
        const socket = game.players[playerIndex]?.socket;
        if (this.isLegacy(socket)) return;
        if (ok && requestId === undefined) return; // úspěch bez čísla žádosti nemá co pojmenovat
        const box = this.outboxFor(game.gameId, playerIndex);
        // Každá žádost dostane právě jednu odpověď; počet žádostí omezuje meta/guards.js
        box.replies.push(ok ? { requestId, ok: true } : { requestId: requestId ?? null, ok: false, code, text });
    }

    // Do stavu pro hráče doplní obsah jeho schránky a schránku vyprázdní
    deliverOutbox(game, playerIndex, view) {
        const box = this.outboxFor(game.gameId, playerIndex);
        if (this.isLegacy(game.players[playerIndex].socket)) {
            view.notification = box.legacyNotification;
        } else {
            view.notification = box.notification;
            if (box.replies.length > 0) {
                view.replies = box.replies;
                const named = box.replies.filter(reply => reply.requestId !== null);
                if (named.length > 0) view.replyTo = named[named.length - 1].requestId;
            }
        }
        box.replies = [];
        box.notification = null;
        box.legacyNotification = null;
        box.answerPending = false;
        return view;
    }

    // Odmítnutá žádost (neplatná data, cizí tah, pravidla hry): ve hře se nic
    // nezměnilo, proto stav, důvod a číslo žádosti dostane jen ten, kdo ji poslal,
    // a soupeř nedostane nic. Odpovědi jsou omezené stejně jako resync.
    //   text         anglický text pro klienta 2.0 (výchozí podle kódu)
    //   legacyText   text notifikace pro klienta 1.x (null = bez notifikace)
    //   legacySilent klient 1.x nedostane vůbec nic (tak to bylo dřív)
    rejectRequest(gameId, playerIndex, requestId, code, { text = requests.REJECTIONS[code], legacyText = text, legacySilent = false } = {}) {
        const game = this.games.get(gameId);
        const socket = game?.players[playerIndex]?.socket;
        if (!socket || socket.isAI) return;
        const legacy = this.isLegacy(socket);
        if (legacy && legacySilent) return;

        const box = this.outboxFor(gameId, playerIndex);
        if (legacy) {
            if (legacyText) box.legacyNotification = legacyText;
        } else {
            this.addReply(game, { playerIndex, requestId, ok: false, code, text });
            this.notify(gameId, playerIndex, { code, text, legacyText: null });
        }
        box.answerPending = true;

        const send = () => {
            const current = this.games.get(gameId);
            // Odpověď už mohla odejít s jiným stavem (třeba po akci soupeře)
            if (!current || current.players[playerIndex].socket !== socket) return;
            if (!this.outboxFor(gameId, playerIndex).answerPending) return;
            const view = this.viewWithEvents(current, playerIndex);
            // Odpověď jen odesílateli nenese nic, co by měl vidět i soupeř
            view.combatLogMessages = [];
            view.animation = null;
            this.deliverOutbox(current, playerIndex, view);
            socket.emit('gameState', view);
        };
        const binding = this.bindings.get(socket);
        if (binding && binding.gameId === gameId) this.throttledReply(binding, 'rejected', send);
        else send();
    }

    // Generování unikátního ID hry (je i klíčem zápisu výsledku, musí být jedinečné)
    generateGameId() {
        const timestamp = Date.now().toString(36);
        const randomPart = Math.random().toString(36).substring(2, 10);
        return `${timestamp}-${randomPart}`;
    }

    // Rozešle aktuální stav hry oběma hráčům. reply: odpověď odesílateli na
    // úspěšnou žádost { playerIndex, requestId, ok?, code?, text? }.
    broadcastGameState(gameId, reply = null) {
        const game = this.games.get(gameId);
        if (!game) return;

        // Cena Ancient Colossus v ruce odpovídá aktuálnímu počtu mrtvých jednotek
        updateAncientColossusManaCost(game);

        // AI v chatu komentuje dění ve hře
        if (game.ai) {
            game.ai.chat.onStateChange(game);
        }
        if (reply) this.addReply(game, reply);

        game.players.forEach((player, index) => {
            if (player.socket.isAI) return;

            const playerView = this.viewWithEvents(game, index);

            // Přidáme animační data, pokud existují
            if (game.animation) {
                playerView.animation = {
                    ...game.animation,
                    // Převrátíme indexy pro druhého hráče
                    sourceIndex: index === 1 ? this.invertFieldIndex(game.animation.sourceIndex) : game.animation.sourceIndex,
                    targetIndex: index === 1 ? this.invertFieldIndex(game.animation.targetIndex) : game.animation.targetIndex
                };
            }

            // Přidáme animaci aktivace secret karty, pokud existuje
            if (game.secretAnimation) {
                playerView.secretAnimation = { ...game.secretAnimation, owner: game.secretAnimation.owner };
            }

            this.deliverOutbox(game, index, playerView);
            try {
                player.socket.emit('gameState', playerView);
            } catch (error) {
                console.error(`Stav hry ${gameId} se nepodařilo odeslat:`, error);
            }
        });

        // Vyčistíme combat log zprávy a animace
        game.combatLogMessages = [];
        game.animation = null;
        game.secretAnimation = null;
    }

    // Stav hry z pohledu hráče, bez událostí (viz game/playerView.js)
    // Klient 1.x dostane combat log jako HTML, klient 2.0 jako text s úseky
    createPlayerView(game, playerIndex) {
        return createPlayerView(game, playerIndex, { legacy: this.isLegacy(game.players[playerIndex].socket) });
    }

    // Stav hry s událostmi, které hráč ještě nedostal
    viewWithEvents(game, playerIndex) {
        const view = this.createPlayerView(game, playerIndex);
        if (game.eventLog) view.events = game.eventLog.take(playerIndex);
        return view;
    }

    // Úvodní události hry: kdo začíná a první tah
    recordGameStart(game) {
        game.eventLog.push('gameStarted', { firstPlayer: SIDES[game.currentPlayer] });
        game.eventLog.push('turnStarted', { player: SIDES[game.currentPlayer], turnNumber: 1 });
    }

    // Události od lastEventSeq dál, pokud je to číslo, které hráč mohl dostat; jinak žádné
    // (klient pak převezme celý stav). Kurzor hráče se posune na konec.
    eventsSince(game, playerIndex, lastEventSeq) {
        if (!game.eventLog) return [];
        const log = game.eventLog;
        const valid = Number.isInteger(lastEventSeq) && lastEventSeq >= 0 && lastEventSeq <= log.head;
        const events = valid ? log.since(lastEventSeq, playerIndex) : [];
        log.cursors[playerIndex] = log.head;
        return events;
    }

    // Znovu poslání stavu a chybějících událostí na žádost klienta
    handleResync(gameId, playerIndex, socket, data) {
        const game = this.games.get(gameId);
        if (!game) return;
        const view = this.createPlayerView(game, playerIndex);
        view.events = this.eventsSince(game, playerIndex, data?.lastEventSeq);
        view.combatLogMessages = [];
        this.deliverOutbox(game, playerIndex, view);
        socket.emit('gameState', view);
    }

    // Společné kontroly herní žádosti. Vrací { game, requestId }, nebo null,
    // když už žádost dostala odpověď (odmítnutí).
    checkTurnRequest(gameId, playerIndex, data, { endTurn = false } = {}) {
        const game = this.games.get(gameId);
        if (!game) return null;
        const requestId = requests.readRequestId(data);
        // Po konci hry dostane klient 1.x jako dřív ticho, klient 2.0 kód GAME_OVER
        if (game.gameOver) {
            this.rejectRequest(gameId, playerIndex, requestId, 'GAME_OVER', { legacySilent: true });
            return null;
        }
        if (Number.isNaN(requestId)) {
            this.rejectRequest(gameId, playerIndex, null, 'INVALID_REQUEST', { legacyText: null, legacySilent: endTurn });
            return null;
        }
        if (game.currentPlayer !== playerIndex) {
            // Konec cizího tahu klient 1.x nikdy nedostal odpověď; ostatní "Not your turn!"
            this.rejectRequest(gameId, playerIndex, requestId, 'NOT_YOUR_TURN', { legacySilent: endTurn });
            return null;
        }
        return { game, requestId };
    }

    // Vzdání hry: stejný konec jako každý jiný, vítězem je soupeř
    handleSurrender(gameId, playerIndex, data) {
        const game = this.games.get(gameId);
        if (!game || (playerIndex !== 0 && playerIndex !== 1)) return;
        const requestId = requests.readRequestId(data);
        if (game.gameOver || game.ended) {
            this.rejectRequest(gameId, playerIndex, requestId, 'GAME_OVER', { legacySilent: true });
            return;
        }
        if (Number.isNaN(requestId)) {
            this.rejectRequest(gameId, playerIndex, null, 'INVALID_REQUEST', { legacySilent: true });
            return;
        }
        console.log(`Hráč ${playerIndex} se ve hře ${gameId} vzdal`);
        return this.handleGameEnd(gameId, {
            winnerIndex: 1 - playerIndex,
            reason: 'surrender',
            surrenderedBy: playerIndex,
            reply: { playerIndex, requestId }
        });
    }

    // Zahrála se karta, o kterou hráč žádal (událost cardPlayed od eventsBefore)?
    playedSince(state, eventsBefore, card) {
        const entries = state.eventLog.entries;
        for (let i = eventsBefore; i < entries.length; i++) {
            const entry = entries[i];
            if (entry.type === 'cardPlayed' && entry.card?.data?.instanceId === card.instanceId) return true;
        }
        return false;
    }

    // Zpracování herních akcí
    async handlePlayCard(gameId, playerIndex, data) {
        const checked = this.checkTurnRequest(gameId, playerIndex, data);
        if (!checked) return;
        const { game, requestId } = checked;

        // Neplatné indexy, nebo karta, kterou hráč v ruce už nemá
        const request = requests.readPlayCard(game, playerIndex, data);
        if (!request) {
            this.rejectRequest(gameId, playerIndex, requestId, 'INVALID_REQUEST', { legacyText: null });
            return;
        }
        const { cardIndex, destinationIndex } = request;
        const card = game.players[playerIndex].hand[cardIndex];
        // LEGACY: klient 1.x cíl vybrat neumí, vybere ho server (game/legacyTargeting.js)
        const target = request.target === null && this.isLegacy(game.players[playerIndex].socket)
            ? legacyTarget(game, playerIndex, cardIndex)
            : request.target;

        // Pravidla i cíl ověříme předem, stejně jako nápovědu playable: odmítnutá
        // žádost tak nic nezmění (dřív v prvním tahu proměnila Hand of Fate ve Fate Token)
        const playError = getPlayError(game, playerIndex, cardIndex, target);
        if (playError) {
            this.rejectRequest(gameId, playerIndex, requestId, playError.code, { text: playError.text });
            return;
        }

        const eventsBefore = game.eventLog.head;
        const logBefore = this.logLength(game);
        const updatedState = playCardCommon(game, playerIndex, cardIndex, target, destinationIndex);
        const notice = this.takeNotification(updatedState);
        const played = this.playedSince(updatedState, eventsBefore, card);
        const changed = updatedState.eventLog.head !== eventsBefore || updatedState.gameOver;

        if (!changed) {
            // Engine tah odmítl a nic se nestalo: odpověď jen hráči
            this.discardRefusal(game, logBefore);
            this.rejectRequest(gameId, playerIndex, requestId, notice?.code || 'INVALID_REQUEST', { text: notice?.text || requests.REJECTIONS.INVALID_REQUEST });
            return;
        }
        this.deliverNotice(gameId, notice);

        // Animace jen u karty, která opravdu odešla z ruky
        if (played) {
            updatedState.animation = this.playCardAnimation(game, playerIndex, card, cardIndex, destinationIndex);
        }
        const reply = played
            ? { playerIndex, requestId }
            : { playerIndex, requestId, ok: false, code: notice?.code || 'INVALID_REQUEST', text: notice?.text };

        this.games.set(gameId, updatedState);
        if (updatedState.gameOver) {
            await this.finishGame(gameId, updatedState, reply);
        } else {
            this.broadcastGameState(gameId, reply);
        }
    }

    // Stará animace zahrání karty pro dnešního klienta
    playCardAnimation(game, playerIndex, card, cardIndex, destinationIndex) {
        const animation = {
            type: 'playCard',
            player: game.players[playerIndex].username,
            playerIndex: playerIndex,
            card: card,
            sourceIndex: cardIndex,
            targetIndex: destinationIndex
        };
        if (card.type === 'secret') {
            // Tajná karta zůstává skrytá: žádné jméno, engine id ani instanceId
            animation.card = {
                id: `secret-${Date.now()}`,
                name: 'Secret',
                type: 'secret',
                manaCost: card.manaCost,
                image: 'secretCard'
            };
        }
        return animation;
    }

    logLength(game) {
        return Array.isArray(game.combatLogMessages) ? game.combatLogMessages.length : 0;
    }

    // Engine žádost odmítl: stav hry zůstane, jaký byl (engine pracoval na kopii, ze
    // které se nic nepřebírá), jen se zahodí zprávy, které při tom přidal do combat
    // logu (pole se s kopií sdílí). Zprávy čekající na odeslání zůstanou.
    discardRefusal(game, logLength) {
        if (Array.isArray(game.combatLogMessages) && game.combatLogMessages.length > logLength) {
            game.combatLogMessages.length = logLength;
        }
        game.notification = null;
    }

    async handleAttack(gameId, playerIndex, data) {
        const checked = this.checkTurnRequest(gameId, playerIndex, data);
        if (!checked) return;
        const { game, requestId } = checked;

        // Neplatné indexy, nebo jednotka mezitím ze stolu zmizela
        const request = requests.readAttack(game, playerIndex, data);
        const attacker = request && game.players[playerIndex].field[request.attackerIndex];
        const target = request && (request.isHeroTarget
            ? { type: 'hero', name: game.players[1 - playerIndex].username }
            : game.players[1 - playerIndex].field[request.targetIndex]);
        if (!attacker || !target) {
            this.rejectRequest(gameId, playerIndex, requestId, 'INVALID_REQUEST', { legacyText: null });
            return;
        }
        const { attackerIndex, targetIndex, isHeroTarget } = request;

        if (attacker.hasAttacked) {
            this.rejectRequest(gameId, playerIndex, requestId, 'UNIT_CANNOT_ATTACK', {
                text: 'This unit has already attacked this turn!',
                legacyText: 'This unit has already attacked this turn!'
            });
            return;
        }

        const eventsBefore = game.eventLog.head;
        const logBefore = this.logLength(game);
        const updatedState = attack(attackerIndex, targetIndex, isHeroTarget, false)(game);
        const notice = this.takeNotification(updatedState);

        // Odmítnutý útok (zmražená jednotka, Taunt...) nic nezměnil: odpověď jen hráči
        if (!updatedState.gameOver && updatedState.eventLog.head === eventsBefore) {
            this.discardRefusal(game, logBefore);
            this.rejectRequest(gameId, playerIndex, requestId, notice?.code || 'INVALID_REQUEST', { text: notice?.text || requests.REJECTIONS.INVALID_REQUEST });
            return;
        }
        this.deliverNotice(gameId, notice);

        updatedState.animation = {
            type: 'attack',
            player: game.players[playerIndex].username,
            card: attacker,
            target: target,
            sourceIndex: attackerIndex,
            targetIndex: targetIndex,
            isHeroTarget: isHeroTarget
        };

        const reply = { playerIndex, requestId };
        this.games.set(gameId, updatedState);
        if (updatedState.gameOver) {
            await this.finishGame(gameId, updatedState, reply);
        } else {
            this.broadcastGameState(gameId, reply);
        }
    }

    async handleHeroAbility(gameId, playerIndex, data) {
        const checked = this.checkTurnRequest(gameId, playerIndex, data);
        if (!checked) return;
        const { game, requestId } = checked;

        const request = requests.readHeroAbility(data);
        if (!request) {
            this.rejectRequest(gameId, playerIndex, requestId, 'INVALID_REQUEST', { legacyText: null });
            return;
        }
        // LEGACY: klient 1.x cíl vybrat neumí, vybere ho server (game/legacyTargeting.js)
        const target = request.target === null && this.isLegacy(game.players[playerIndex].socket)
            ? legacyTarget(game, playerIndex, null)
            : request.target;
        const abilityError = getHeroAbilityError(game, playerIndex, target);
        if (abilityError) {
            this.rejectRequest(gameId, playerIndex, requestId, abilityError.code, { text: abilityError.text });
            return;
        }

        const eventsBefore = game.eventLog.head;
        const logBefore = this.logLength(game);
        const newState = useHeroAbility(game, playerIndex, target);
        const notice = this.takeNotification(newState);

        // Schopnost se nepoužila: odpověď jen hráči
        if (!newState.gameOver && newState.eventLog.head === eventsBefore) {
            this.discardRefusal(game, logBefore);
            this.rejectRequest(gameId, playerIndex, requestId, notice?.code || 'INVALID_REQUEST', { text: notice?.text || requests.REJECTIONS.INVALID_REQUEST });
            return;
        }
        this.deliverNotice(gameId, notice);

        // Animační data jen pro použitou schopnost
        newState.animation = {
            type: 'heroAbility',
            player: game.players[playerIndex].username,
            hero: game.players[playerIndex].hero,
            target: game.players[1 - playerIndex].hero, // Pro Mage
            isHealing: game.players[playerIndex].hero.id === 2 // Pro Priest
        };

        const reply = { playerIndex, requestId };
        this.games.set(gameId, newState);
        if (newState.gameOver) {
            await this.finishGame(gameId, newState, reply);
        } else {
            this.broadcastGameState(gameId, reply);
        }
    }

    handleEndTurn(gameId, playerIndex, data) {
        const checked = this.checkTurnRequest(gameId, playerIndex, data, { endTurn: true });
        if (!checked) return;
        const { game, requestId } = checked;

        // Vyčistíme animaci před změnou tahu
        game.animation = null;

        const nextPlayer = 1 - playerIndex;
        const updatedState = startNextTurn(game, nextPlayer);
        this.deliverNotice(gameId, this.takeNotification(updatedState));
        const reply = { playerIndex, requestId };
        this.games.set(gameId, updatedState);

        // Hru může ukončit i přechod tahu, třeba únava z prázdného balíčku
        if (updatedState.gameOver) {
            this.finishGame(gameId, updatedState, reply)
                .catch(error => console.error(`Konec hry ${gameId} se nepodařilo zpracovat:`, error));
            return;
        }

        this.broadcastGameState(gameId, reply);

        // Pokud je další hráč AI, spustíme jeho tah
        if (updatedState.ai && nextPlayer === AI) {
            this.playAITurn(gameId);
        }
    }

    // Emoce hráče: pevný seznam (requests.EMOTES), omezený počet. Oba hráči
    // dostanou emote { player, emote }, odesílatel i s replyTo.
    handleEmote(gameId, playerIndex, data) {
        const game = this.games.get(gameId);
        if (!game) return;
        const requestId = requests.readRequestId(data);
        // Po konci hry se emoce nepřeposílají (klient 2.0 dostane GAME_OVER)
        if (game.gameOver) {
            this.rejectRequest(gameId, playerIndex, Number.isNaN(requestId) ? null : requestId, 'GAME_OVER', { legacySilent: true });
            return;
        }
        const emote = requests.readEmote(data);
        if (!emote || Number.isNaN(requestId)) {
            this.rejectRequest(gameId, playerIndex, Number.isNaN(requestId) ? null : requestId,
                Number.isNaN(requestId) ? 'INVALID_REQUEST' : 'EMOTE_UNKNOWN', { legacySilent: true });
            return;
        }
        {
            const bucket = this.outboxFor(gameId, playerIndex).emotes;
            const now = Date.now();
            bucket.tokens = Math.min(EMOTE_BURST, bucket.tokens + (now - bucket.at) / EMOTE_REFILL);
            bucket.at = now;
            if (bucket.tokens < 1) {
                this.rejectRequest(gameId, playerIndex, requestId, 'RATE_LIMITED', { legacySilent: true });
                return;
            }
            bucket.tokens -= 1;
        }
        game.players.forEach((receiver, index) => {
            if (receiver.socket.isAI) return;
            const message = { player: index === playerIndex ? 'self' : 'opponent', emote };
            // replyTo jen klientovi 2.0 (1.x žádná pole navíc nedostává)
            if (index === playerIndex && requestId !== undefined && !this.isLegacy(receiver.socket)) message.replyTo = requestId;
            receiver.socket.emit('emote', message);
        });
    }

    // Chat: zprávu dostanou oba hráči. Odesílatele určuje server, aby se nikdo
    // nemohl vydávat za někoho jiného; senderSide je z pohledu příjemce.
    handleChat(gameId, playerIndex, data) {
        const game = this.games.get(gameId);
        if (!game) return;

        const message = typeof data?.message === 'string' ? data.message.trim().slice(0, CHAT_MAX_LENGTH) : '';
        if (!message) return;

        const timestamp = Date.now();
        game.players.forEach((player, index) => {
            if (player.socket.isAI) return;
            player.socket.emit('chatMessage', {
                sender: game.players[playerIndex].username,
                message,
                timestamp,
                senderSide: index === playerIndex ? 'self' : 'opponent'
            });
        });

        if (game.ai) {
            game.ai.chat.onPlayerMessage(message);
        }
    }

    // ---------------------------------------------------------------------------
    // Konec hry

    // Hra skončila během akce (padl hrdina). Oba hrdinové najednou = remíza.
    async finishGame(gameId, finalState, reply = null) {
        if (this.games.get(gameId) !== finalState && this.games.has(gameId)) this.games.set(gameId, finalState);
        const draw = finalState.winner === 'draw';
        await this.handleGameEnd(gameId, {
            winnerIndex: draw ? null : finalState.winner,
            reason: 'heroDefeated',
            reply
        });
    }

    // Jediné místo, kde hra končí. Pořadí: událost gameOver, uvolnění hráčů
    // (mohou hned hrát další hru), konečný stav oběma, zápis výsledku, rewardEarned.
    //   winnerIndex  0 / 1, null = remíza
    //   reason       'heroDefeated' | 'surrender' | 'disconnect'
    async handleGameEnd(gameId, { winnerIndex = null, reason = 'heroDefeated', surrenderedBy = null, reply = null } = {}) {
        const game = this.games.get(gameId);
        // Výsledek se smí zapsat jen jednou, jinak by šlo odměnu získat opakovaně
        if (!game || game.ended) return;
        game.ended = true;

        const isDraw = winnerIndex !== 0 && winnerIndex !== 1;
        game.gameOver = true;
        game.winner = isDraw ? null : winnerIndex;
        game.isDraw = isDraw;
        game.endReason = isDraw ? 'draw' : reason;
        game.surrenderedBy = Number.isInteger(surrenderedBy) ? surrenderedBy : null;
        game.endedAt = new Date();
        game.eventLog.push('gameOver', {
            winner: isDraw ? null : SIDES[game.winner],
            isDraw,
            reason: game.endReason,
            surrenderedBy: game.surrenderedBy === null ? null : SIDES[game.surrenderedBy]
        });
        console.log(`Hra ${gameId} skončila: ${isDraw ? 'remíza' : `vyhrál hráč ${game.winner}`} (${game.endReason})`);

        this.clearDisconnectTimers(game);
        this.releasePlayers(game);

        // Odebrání a zápis výsledku začnou dřív než rozeslání konečného stavu: chyba
        // při odesílání (třeba jednomu socketu) je nesmí přeskočit
        const timer = setTimeout(() => this.removeGame(gameId), this.gameRemoveDelay);
        if (typeof timer.unref === 'function') timer.unref();
        // Zápis se dokončí až po odeslání konečného stavu (rewardEarned přijde po něm)
        game.resultRecording = this.recordResult(game);
        try {
            this.broadcastGameState(gameId, reply);
        } catch (error) {
            console.error(`Konečný stav hry ${gameId} se nepodařilo odeslat:`, error);
        }
        await game.resultRecording;
    }

    // Po konci hry můžou hráči hned hledat další (dřív až po pěti sekundách)
    releasePlayers(game) {
        for (const player of game.players) {
            if (player.socket.isAI) continue;
            this.release(player.userId, player.socket, game.gameId);
            this.updatePlayerStatus(player.userId, this.statusOf(player.userId));
        }
    }

    // Výsledek hry pro matchRecorder (tvar odpovídá record_match_result, docs/BACKEND-DESIGN.md §9.3)
    matchResultOf(game) {
        const [first, second] = game.players;
        const endedAt = game.endedAt || new Date();
        return {
            gameId: game.gameId,
            mode: game.isAIGame ? 'ai' : 'pvp',
            player1: first.userId,
            player2: game.isAIGame ? null : second.userId,
            outcome: game.isDraw ? 'draw' : game.winner === 0 ? 'player1' : 'player2',
            // Remíza je vždy smrt obou hrdinů
            endReason: game.isDraw ? 'heroDefeated' : game.endReason,
            turns: game.turnNumber || 1,
            durationSeconds: Math.max(0, Math.round((endedAt - game.startTime) / 1000)),
            startedAt: game.startTime.toISOString(),
            endedAt: endedAt.toISOString(),
            aiDifficulty: game.isAIGame ? game.aiDifficulty : null,
            // Jen pro LEGACY zápis (nová databáze bere odměny z game_rules)
            aiReward: game.isAIGame ? game.ai?.settings?.reward ?? null : null,
            player1Deck: first.originalDeck,
            player2Deck: game.isAIGame ? null : second.originalDeck
        };
    }

    // Zapíše výsledek (jednou za hru) a každému hráči pošle rewardEarned
    async recordResult(game) {
        let summary = null;
        try {
            summary = await this.matchRecorder.record(this.matchResultOf(game));
        } catch (error) {
            console.error(`Výsledek hry ${game.gameId} se nepodařilo zapsat:`, error);
        }
        game.rewards = [];
        // Komu už aktuální stav odměny přišel (každé spojení ho dostane nejvýš jednou)
        game.rewardSent = [];
        game.players.forEach((player, index) => {
            if (player.socket.isAI) return;
            const side = summary ? summary[index === 0 ? 'player1' : 'player2'] : null;
            const message = this.rewardMessage(game, index, side);
            game.rewards[index] = message ? { ...message, gameId: game.gameId } : null;
            game.rewardSent[index] = new WeakSet();
            if (!message) return;
            try {
                game.rewardSent[index].add(player.socket);
                player.socket.emit('rewardEarned', game.rewards[index]);
            } catch (error) {
                console.error(`rewardEarned hry ${game.gameId} se nepodařilo odeslat:`, error);
            }
        });
        return summary;
    }

    // Výsledek hry z pohledu hráče, když ho databáze nevrátí
    localResult(game, playerIndex) {
        if (game.isDraw) return 'draw';
        return game.winner === playerIndex ? 'win' : 'loss';
    }

    // rewardEarned pro hráče: klient 2.0 ho dostane vždy, klient 1.x jen když něco získal.
    // Souhrn hráče z databáze jde dál beze změny (meta/rewards.js, stejně jako u
    // výsledku zapsaného později), doplní se jen čitelná zpráva a recorded.
    rewardMessage(game, playerIndex, side) {
        const legacy = this.isLegacy(game.players[playerIndex].socket);
        const payload = side ? rewardEarnedPayload({ side }, 'side') : null;
        if (!payload) {
            // Zápis se nepovedl nebo čeká ve frontě; pozdější zápis pošle rewardEarned s delayed: true
            if (legacy) return null;
            return {
                result: this.localResult(game, playerIndex),
                recorded: false,
                gold: 0,
                message: 'Your result could not be saved yet.',
                completedChallenges: [],
                challengeProgress: [],
                unlockedCardBacks: []
            };
        }
        if (typeof payload.result !== 'string') payload.result = this.localResult(game, playerIndex);
        payload.recorded = true;
        const gold = Number.isFinite(payload.gold) ? payload.gold : 0;
        const nothing = gold <= 0 && !(payload.completedChallenges?.length > 0) && !(payload.challengeProgress?.length > 0);
        if (legacy && nothing) return null;
        return payload;
    }

    // Odstraní hru z paměti
    removeGame(gameId) {
        const game = this.games.get(gameId);
        if (!game) return;

        game.players.forEach(player => {
            // Hráč mohl mezitím začít novou hru; její záznamy necháme
            if (!player.socket.isAI) this.release(player.userId, player.socket, gameId);
            // Listenery hry na socketu by jinak zůstaly navždy (a s každou hrou přibývaly)
            this.unbindSocket(player.socket, gameId);
        });
        // Záznamy starých socketů (z doby před obnovením spojení)
        for (const [socketId, mapped] of this.playerGameMap) {
            if (mapped === gameId) this.playerGameMap.delete(socketId);
        }
        this.clearDisconnectTimers(game);
        if (game.ai) {
            game.ai.chat.stop();
        }
        this.games.delete(gameId);
        this.outboxes.delete(gameId);
    }

    // ---------------------------------------------------------------------------
    // Odpojení a návrat

    // Spojení se socketem skončilo (volá meta/app.js při události disconnect).
    // Volat ho opakovaně nevadí.
    handleSocketDisconnect(socket) {
        if (!socket) return;
        this.cancelSearch(socket);
        // Hra proti AI, která se teprve zakládá, nevznikne a účet je hned volný
        const pendingAI = this.pendingAIStarts.get(socket.id);
        if (pendingAI) {
            this.pendingAIStarts.delete(socket.id);
            this.release(socket.userId, socket, pendingAI.gameId);
            if (socket.userId) this.updatePlayerStatus(socket.userId, this.statusOf(socket.userId));
        }
        const binding = this.bindings.get(socket);
        if (binding) this.handleDisconnect(binding.gameId, binding.playerIndex, socket);
        this.removePresence(socket);
    }

    // Hráč ve hře ztratil spojení: soupeř se to dozví a hráč má RECONNECT_TIMEOUT
    // na návrat. Kdo se nevrátí, prohrává (důvod 'disconnect'). Opakované volání
    // pro stejného hráče nic nedělá; socket (nepovinný) musí být jeho aktuální.
    handleDisconnect(gameId, playerIndex, socket = null) {
        const game = this.games.get(gameId);
        if (!game || game.gameOver) return;
        const player = game.players[playerIndex];
        if (!player || player.socket.isAI) return;
        if (socket && player.socket !== socket) return;

        const userId = player.userId;
        const current = this.disconnectedPlayers.get(userId);
        if (current && current.gameId === gameId) return;

        console.log(`Hráč ve hře ${gameId} ztratil spojení`);
        const timer = setTimeout(() => {
            const info = this.disconnectedPlayers.get(userId);
            if (!info || info.timer !== timer) return;
            this.disconnectedPlayers.delete(userId);
            this.handleGameTimeout(gameId, playerIndex);
        }, this.RECONNECT_TIMEOUT);
        this.disconnectedPlayers.set(userId, { gameId, playerIndex, disconnectTime: Date.now(), timer });

        const opponent = game.players[1 - playerIndex];
        if (!opponent.socket.isAI) {
            opponent.socket.emit('opponentDisconnected', {
                message: 'Opponent disconnected. Waiting for reconnect...',
                remainingTime: this.RECONNECT_TIMEOUT / 1000
            });
        }
    }

    // Hráč se do RECONNECT_TIMEOUT nevrátil: prohrává. Když jsou pryč oba, prohrává
    // ten, komu čas vypršel první (odešel dřív), aby se prohra nedala obejít.
    handleGameTimeout(gameId, playerIndex) {
        const game = this.games.get(gameId);
        if (!game || game.gameOver) return;
        const winnerIndex = 1 - playerIndex;
        this.handleGameEnd(gameId, { winnerIndex, reason: 'disconnect' })
            .catch(error => console.error('Chyba při ukončení hry po odpojení:', error));

        // Stará zpráva pro klienta 1.x
        const winner = game.players[winnerIndex];
        if (!winner.socket.isAI && this.isLegacy(winner.socket)) {
            winner.socket.emit('gameOver', { winner: winnerIndex, reason: 'opponent_disconnected' });
        }
    }

    clearDisconnectTimers(game) {
        for (const player of game.players) {
            const info = player.userId ? this.disconnectedPlayers.get(player.userId) : null;
            if (info && info.gameId === game.gameId) {
                clearTimeout(info.timer);
                this.disconnectedPlayers.delete(player.userId);
            }
        }
    }

    // Starý název
    cleanupGame(gameId) {
        this.removeGame(gameId);
    }

    // attemptReconnect: hráč se vrací do rozehrané hry (i z jiného spojení nebo
    // zařízení, dřív než server postřehl, že staré spojení skončilo).
    // lastEventSeq: poslední událost, kterou klient zpracoval (nepovinné)
    async handleReconnect(socket, userId, lastEventSeq) {
        const seq = requests.readLastEventSeq({ lastEventSeq });
        const info = this.disconnectedPlayers.get(userId);
        const gameId = info ? info.gameId : this.userGames.get(userId);
        const game = gameId && this.games.get(gameId);
        if (!game) return this.reconnectToFinishedGame(socket, userId, seq);
        if (game.gameOver) return false;
        const playerIndex = info
            ? info.playerIndex
            : game.players.findIndex(player => !player.socket.isAI && player.userId === userId);
        if (playerIndex !== 0 && playerIndex !== 1) return false;
        // Socket, který hraje jinou živou hru, se do této nevrátí (stará by zůstala bez hráče)
        const bound = this.bindings.get(socket);
        if (bound && bound.gameId !== gameId && this.games.get(bound.gameId) && !this.games.get(bound.gameId).gameOver) return false;

        if (info) {
            clearTimeout(info.timer);
            this.disconnectedPlayers.delete(userId);
        }

        // Starý socket už hru ovládat nesmí
        const oldSocket = game.players[playerIndex].socket;
        if (oldSocket !== socket) {
            this.unbindSocket(oldSocket, gameId);
            if (this.playerGameMap.get(oldSocket.id) === gameId) this.playerGameMap.delete(oldSocket.id);
        }
        game.players[playerIndex].socket = socket;
        this.reserve(userId, socket, gameId);
        this.setupGameListeners(gameId, socket, playerIndex);
        this.updatePlayerStatus(userId, 'in_game');

        const opponent = game.players[1 - playerIndex];
        if (info && !opponent.socket.isAI) {
            opponent.socket.emit('opponentReconnected');
        }
        const gameState = this.createPlayerView(game, playerIndex);
        gameState.events = this.eventsSince(game, playerIndex, seq);
        this.deliverOutbox(game, playerIndex, gameState);
        socket.emit('reconnectedToGame', { gameId, gameState });
        return true;
    }

    // Hra skončila, ale ještě je v paměti (gameRemoveDelay): hráč, který se vrací,
    // dostane konečný stav a odměnu (ty šly na ztracené spojení). Účet se znovu
    // nerezervuje a listenery se nevážou.
    reconnectToFinishedGame(socket, userId, seq) {
        if (!userId) return false;
        // Má-li účet v paměti víc skončených her, platí ta poslední
        let game = null;
        for (const candidate of this.games.values()) {
            if (!candidate.gameOver || !candidate.players.some(player => !player.socket.isAI && player.userId === userId)) continue;
            if (!game || (candidate.endedAt || 0) >= (game.endedAt || 0)) game = candidate;
        }
        if (game) {
            const playerIndex = game.players.findIndex(player => !player.socket.isAI && player.userId === userId);
            // Socket z jiné živé hry ne
            const bound = this.bindings.get(socket);
            if (bound && bound.gameId !== game.gameId && this.games.get(bound.gameId) && !this.games.get(bound.gameId).gameOver) return false;
            const oldSocket = game.players[playerIndex].socket;
            if (oldSocket !== socket) {
                this.unbindSocket(oldSocket, game.gameId);
                if (this.playerGameMap.get(oldSocket.id) === game.gameId) this.playerGameMap.delete(oldSocket.id);
            }
            // Zápis, který ještě běží, pošle rewardEarned už na nové spojení
            game.players[playerIndex].socket = socket;
            const gameState = this.createPlayerView(game, playerIndex);
            gameState.events = this.eventsSince(game, playerIndex, seq);
            socket.emit('reconnectedToGame', { gameId: game.gameId, gameState });
            // Nejnovější známý stav odměny, každému spojení jednou
            const reward = game.rewards && game.rewards[playerIndex];
            const sent = game.rewardSent && game.rewardSent[playerIndex];
            if (reward && sent && !sent.has(socket)) {
                sent.add(socket);
                socket.emit('rewardEarned', reward);
            }
            return true;
        }
        return false;
    }

    getPlayerIndex(gameId, socketId) {
        const game = this.games.get(gameId);
        if (!game) return -1;
        return game.players.findIndex(player => player.socket.id === socketId);
    }

    // ---------------------------------------------------------------------------
    // Hráči online

    // Stav hráče v seznamu online podle toho, co právě dělá
    statusOf(userId) {
        if (this.userGames.has(userId)) return 'in_game';
        return this.isSearching(userId) ? 'searching' : 'online';
    }

    // Nové spojení: zaregistruje odpověď na request_online_players (jen tazateli)
    // a úklid po odpojení, a přidá hráče do seznamu online
    async handlePlayerConnect(socket, userId = socket?.userId) {
        socket.on('request_online_players', () => {
            socket.emit('online_players_update', this.onlinePlayersList());
        });

        // Spojení se zapíše hned, ještě před načtením profilu: při převzetí relace
        // (staré spojení skončí těsně před tímto) hráč ze seznamu nezmizí
        if (userId) {
            const known = this.onlinePlayers.get(userId) || this.presenceSent.get(userId);
            if (known) {
                const entry = this.onlinePlayers.get(userId) || { ...known, socketIds: new Set() };
                entry.socketIds = entry.socketIds || new Set();
                entry.socketIds.add(socket.id);
                entry.socketId = socket.id;
                entry.status = this.statusOf(userId);
                this.onlinePlayers.set(userId, entry);
                this.markPresence(userId);
            }
        }

        try {
            const profile = await this.profileProvider.get(userId);
            if (!profile || !this.isConnected(socket)) return;
            const entry = this.onlinePlayers.get(userId) || { id: userId, socketIds: new Set() };
            entry.username = profile.username;
            entry.rank = profile.rank;
            entry.socketIds.add(socket.id);
            entry.socketId = socket.id;
            entry.status = this.statusOf(userId);
            this.onlinePlayers.set(userId, entry);
            this.markPresence(userId);
        } catch (error) {
            console.error('Error handling player connect:', error);
        }
    }

    // Starý název pro server.js. Hráč zmizí ze seznamu, až když nemá žádné živé
    // spojení (dřív ho odpojení starého socketu smazalo i s novým spojením).
    handlePlayerDisconnect(userId, socket = null) {
        if (socket) {
            this.removePresence(socket);
            return;
        }
        const entry = this.onlinePlayers.get(userId);
        if (!entry) return;
        this.pruneSockets(entry);
        if (entry.socketIds.size === 0) {
            this.onlinePlayers.delete(userId);
            this.markPresence(userId);
        }
    }

    removePresence(socket) {
        const entry = socket?.userId && this.onlinePlayers.get(socket.userId);
        if (!entry || !entry.socketIds.has(socket.id)) return;
        entry.socketIds.delete(socket.id);
        this.pruneSockets(entry);
        if (entry.socketIds.size === 0) {
            this.onlinePlayers.delete(socket.userId);
            this.markPresence(socket.userId);
        }
    }

    // Odebere spojení, která Socket.IO už nezná (když je seznam spojení k dispozici)
    pruneSockets(entry) {
        const sockets = this.io?.sockets?.sockets;
        if (!sockets || typeof sockets.get !== 'function' || sockets.size === 0) return;
        for (const socketId of entry.socketIds) {
            if (!this.isConnected(sockets.get(socketId))) entry.socketIds.delete(socketId);
        }
    }

    updatePlayerStatus(userId, status) {
        const player = userId && this.onlinePlayers.get(userId);
        if (player && player.status !== status) {
            player.status = status;
            this.markPresence(userId);
        }
    }

    // Změna v seznamu online. Rozesílá se sloučeně, nejvýš jednou za presenceInterval,
    // a jen když se od posledního rozeslání něco viditelně změnilo. Žádná zpráva
    // klienta rozeslání přímo nespustí (request_online_players odpovídá jen tazateli).
    markPresence(userId) {
        this.presenceDirty.add(userId);
        if (this.presenceTimer) return;
        if (!(this.presenceInterval > 0)) {
            this.flushPresence();
            return;
        }
        this.presenceTimer = setTimeout(() => {
            this.presenceTimer = null;
            this.flushPresence();
        }, this.presenceInterval);
        this.presenceTimer.unref?.();
    }

    // Rozešle změny: klient 2.0 dostane online_players_delta { changed, removed },
    // klient 1.x celý seznam (online_players_update), jak je zvyklý
    flushPresence() {
        const changed = [];
        const removed = [];
        for (const userId of this.presenceDirty) {
            const entry = this.onlinePlayers.get(userId);
            const sent = this.presenceSent.get(userId);
            if (!entry) {
                if (sent) {
                    removed.push(userId);
                    this.presenceSent.delete(userId);
                }
                continue;
            }
            const view = presenceView(entry);
            if (!sent || sent.username !== view.username || sent.rank !== view.rank || sent.status !== view.status) {
                changed.push(view);
                this.presenceSent.set(userId, view);
            }
        }
        this.presenceDirty.clear();
        if (changed.length === 0 && removed.length === 0) return;
        try {
            let list = null;
            for (const socket of this.connectedSockets()) {
                if (this.isLegacy(socket)) socket.emit('online_players_update', list || (list = this.onlinePlayersList()));
                else socket.emit('online_players_delta', { changed, removed });
            }
        } catch (error) {
            console.error('Error broadcasting online players:', error);
        }
    }

    // Živá spojení serveru (Socket.IO)
    connectedSockets() {
        const sockets = this.io?.sockets?.sockets;
        if (!sockets || typeof sockets.values !== 'function') return [];
        return [...sockets.values()].filter(socket => this.isConnected(socket));
    }

    onlinePlayersList() {
        return Array.from(this.onlinePlayers.values()).map(presenceView);
    }

    // Pomocná metoda pro převrácení indexů pole
    invertFieldIndex(index) {
        if (index === null || index === undefined) return index;
        return 6 - index; // Pro pole velikosti 7 (0-6)
    }

    // ---------------------------------------------------------------------------
    // Tah AI

    // Pauza před další akcí AI: klient 2.0 dostává akce po 0,6–0,9 s, klient 1.x pomaleji
    aiPause(gameId, moveType) {
        const game = this.games.get(gameId);
        const legacy = this.isLegacy(game?.players[HUMAN].socket);
        let [min, max] = moveType
            ? (legacy ? [AI_PAUSES[moveType] * 0.85, AI_PAUSES[moveType] * 1.25] : AI_PACE_V2.between)
            : (legacy ? [1200, 2200] : AI_PACE_V2.first);
        return Date.now() + (min + Math.random() * (max - min)) * this.aiPace;
    }

    // Odehraje celý tah AI s pauzami, aby se dal sledovat. Přemýšlení AI průběžně
    // uvolňuje smyčku událostí (planTurnAsync), server mezitím obsluhuje ostatní.
    async playAITurn(gameId) {
        const getActiveGame = () => {
            const game = this.games.get(gameId);
            return game && !game.gameOver && game.currentPlayer === AI ? game : null;
        };

        try {
            let readyAt = this.aiPause(gameId, null);

            for (let i = 0; i < AI_MAX_ACTIONS; i++) {
                let game = getActiveGame();
                if (!game) return;

                const move = await game.ai.chooseMove(game);
                await wait(Math.max(0, readyAt - Date.now()));

                // Během přemýšlení mohla hra skončit, třeba odpojením hráče
                game = getActiveGame();
                if (!game) return;
                if (!move) break;

                const before = getSignature(game, AI);
                if (move.type === 'playCard') {
                    await this.handlePlayCard(gameId, AI, move);
                } else if (move.type === 'attack') {
                    await this.handleAttack(gameId, AI, move);
                } else {
                    await this.handleHeroAbility(gameId, AI, move.target ? { target: move.target } : undefined);
                }

                game = getActiveGame();
                if (!game) return;
                if (getSignature(game, AI) === before) {
                    console.error('AI: akce nic nezměnila, končím tah:', move);
                    break;
                }
                readyAt = this.aiPause(gameId, move.type);
            }
        } catch (error) {
            console.error('Chyba během tahu AI, končím tah:', error);
        }

        this.handleEndTurn(gameId, AI);
    }
}

module.exports = GameManager;
