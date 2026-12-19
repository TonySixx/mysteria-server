const { UnitCard, SpellCard, Hero, SecretCard } = require('./game/CardClasses');
const { startNextTurn, playCardCommon, useHeroAbility } = require('./game/gameLogic');
const { attack } = require('./game/combatLogic');
const { createCardFromRow, createCoin, createHandOfFate } = require('./game/cardFactory');
const { shuffle } = require('./game/engineUtils');
const { createClient } = require('@supabase/supabase-js');
const AIOpponent = require('./game/ai/AIOpponent');
const { getSignature } = require('./game/ai/simulator');
const { HUMAN, AI } = require('./game/ai/seats');
const { EventLog, SIDES } = require('./game/events');
const { createPlayerView } = require('./game/playerView');
const { readPlayCard, readAttack, readHeroAbility, readLastEventSeq } = require('./game/requests');

const CHAT_MAX_LENGTH = 200;

// Nejkratší odstup odpovědí jednomu hráči na resync a na odmítnuté žádosti (ms)
const REPLY_INTERVAL = 250;

// Jak dlouho AI čeká po své akci, aby hráč stihl sledovat, co se děje (ms)
const AI_PAUSES = { playCard: 1900, attack: 2100, heroAbility: 1900 };

// Pojistka proti nekonečnému tahu
const AI_MAX_ACTIONS = 60;

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

class GameManager {
    constructor(io) {  // Přidáme io parametr do konstruktoru
        this.games = new Map(); // Map pro ukládání aktivních her
        this.searchingPlayers = new Set(); // Nový Set pro aktivně hledající hráče
        this.playerGameMap = new Map(); // Nová mapa pro sledování, ve které hře je který hráč
        this.onlinePlayers = new Map(); // userId -> {status, socketId, ...playerData}
        this.disconnectedPlayers = new Map(); // userId -> {gameId, disconnectTime}
        this.RECONNECT_TIMEOUT = 30000; // 30 sekund v milisekundách
        this.aiPace = 1; // Násobek pauz mezi akcemi AI, testy ho nastavují na 0
        this.replyInterval = REPLY_INTERVAL;
        // socket -> navázání na hru (listenery a odpovědi, které čekají na odeslání)
        this.bindings = new WeakMap();

        // Inicializace Supabase klienta se service_role klíčem
        this.supabase = createClient(
            process.env.SUPABASE_URL,
            process.env.SUPABASE_SERVICE_KEY,
            {
                auth: {
                    autoRefreshToken: false,
                    persistSession: false
                }
            }
        );
        this.io = io;  // Uložme io instanci
    }

    // Vytvoření nebo připojení ke hře
    handlePlayerJoin(socket) {
        console.log(`Zpracování připojení hráče ${socket.id}`);

        // Kontrola, zda hráč již není v nějaké hře
        if (this.playerGameMap.has(socket.id)) {
            console.log(`Hráč ${socket.id} je již ve hře`);
            return { status: 'already_in_game' };
        }

        // Kontrola, zda hráč již nehledá hru
        if (this.searchingPlayers.has(socket.id)) {
            console.log(`Hráč ${socket.id} již hledá hru`);
            return { status: 'already_searching' };
        }

        // Přidáme hráče mezi hledajcí
        this.searchingPlayers.add(socket.id);
        console.log(`Hráč ${socket.id} začal hledat hru. Počet hledajících: ${this.searchingPlayers.size}`);
        console.log('Aktuální hledající hráči:', Array.from(this.searchingPlayers));

        // Pokud jsou k dispozici alespoň dva hledající hráči
        if (this.searchingPlayers.size >= 2) {
            const players = Array.from(this.searchingPlayers);
            const player1Id = players[0];
            const player2Id = players[1];

            console.log(`Pokus o vytvoření hry mezi hráči ${player1Id} a ${player2Id}`);

            // Najdeme odpovídající socket objekty
            const player1Socket = this.findSocketById(socket, player1Id);
            const player2Socket = this.findSocketById(socket, player2Id);

            if (!player1Socket || !player2Socket) {
                console.error('Nepodařilo se najít sockety pro oba hráče');
                console.log('Player1 socket:', player1Socket ? 'nalezen' : 'nenalezen');
                console.log('Player2 socket:', player2Socket ? 'nalezen' : 'nenalezen');

                // Vrátíme hráče zpět do fronty
                if (player1Socket) {
                    this.searchingPlayers.add(player1Id);
                    console.log(`Hráč ${player1Id} vrácen do fronty`);
                }
                if (player2Socket) {
                    this.searchingPlayers.add(player2Id);
                    console.log(`Hráč ${player2Id} vrácen do fronty`);
                }
                return { status: 'error', message: 'Nepodařilo se spojit hráče' };
            }

            // Odebereme oba hráče z hledajících
            this.searchingPlayers.delete(player1Id);
            this.searchingPlayers.delete(player2Id);
            console.log('Hráči odebráni z fronty hledajících');

            // Vytvoříme novou hru
            const gameId = this.createGame(player1Socket, player2Socket);
            console.log(`Vytvořena nov hra s ID: ${gameId}`);

            // Zaregistrujeme hráče do hry
            this.playerGameMap.set(player1Id, gameId);
            this.playerGameMap.set(player2Id, gameId);
            console.log('Hráči zaregistrováni do hry');

            // Odešleme odpověď oběma hráčům
            const response = { status: 'joined', gameId };
            player1Socket.emit('joinGameResponse', response);
            player2Socket.emit('joinGameResponse', response);

            return response;
        }

        // Pokud není dostatek hráčů, vrátíme status čekán
        console.log(`Hráč ${socket.id} čeká na protihráče`);
        return { status: 'waiting' };
    }

    findSocketById(currentSocket, socketId) {
        // Nejprve zkontrolujeme aktuální socket
        if (currentSocket.id === socketId) {
            console.log(`Socket nalezen (stejný): ${socketId}`);
            return currentSocket;
        }

        // Získáme io instanci
        const io = currentSocket.server;
        if (!io) {
            console.error('Nelze získat přístup k io instanci');
            return null;
        }

        // Získáme socket ze všech připojených socketů
        const socket = io.sockets.sockets.get(socketId);
        if (socket) {
            console.log(`Socket nalezen: ${socketId}`);
            return socket;
        }

        console.error(`Socket nenalezen: ${socketId}`);
        return null;
    }

    // Vytvoření nové hry
    async createGame(player1Socket, player2Socket) {
        const gameId = this.generateGameId();

        // Načteme data hrdinů pro oba hráče
        const [player1Hero, player2Hero] = await Promise.all([
            this.loadHeroData(player1Socket.userId),
            this.loadHeroData(player2Socket.userId)
        ]);

        // Inicializace balíčků pro oba hráče
        const [player1Deck, player2Deck] = await this.initializeDecks(
            player1Socket.userId,
            player2Socket.userId
        );

           // Vytvoříme kartu Hand of Fate pro oba hráče
           const handOfFate = new SpellCard(
            `handOfFate-${Date.now()}-1`,
            'Hand of Fate',
            0,
            'Redraw hand when played, otherwise becomes Fate Token.',
            'handOfFate',
            'legendary'
        );

        const handOfFate2 = new SpellCard(
            `handOfFate-${Date.now()}-2`,
            'Hand of Fate',
            0,
            'Redraw hand when played, otherwise becomes Fate Token.',
            'handOfFate',
            'legendary'
        );

        const gameState = {
            gameId,
            players: [
                {
                    socket: player1Socket,
                    username: player1Socket.username,
                    hero: new Hero(player1Socket.username, 30, player1Hero),
                    deck: player1Deck,
                    hand: [...player1Deck.splice(0, 3), handOfFate],
                    field: [],
                    mana: 1,
                    maxMana: 1,
                    originalDeck: [...player1Deck],
                    fatigueDamage: 0,
                    secrets: []
                },
                {
                    socket: player2Socket,
                    username: player2Socket.username,
                    hero: new Hero(player2Socket.username, 30, player2Hero),
                    deck: player2Deck,
                    hand: [...player2Deck.splice(0, 3), new SpellCard('coin', 'The Coin', 0, 'Gain 1 Mana Crystal', 'coinImage'),handOfFate2],
                    field: [],
                    mana: 0,
                    maxMana: 0,
                    originalDeck: [...player2Deck],
                    fatigueDamage: 0,
                    secrets: []
                }
            ],
            currentPlayer: 0,
            turn: 1,
            gameOver: false,
            winner: null,
            startTime: new Date(),
            endTurnEffects: [],
            startTurnEffects: [],
            combatLogMessages: [],
            deadMinionsCount: 0,  // Přidáme počítadlo mrtvých minionů
            turnNumber: 1,
            eventLog: new EventLog()
        };
        this.recordGameStart(gameState);

        this.games.set(gameId, gameState);
        this.setupGameListeners(gameId, player1Socket, 0);
        this.setupGameListeners(gameId, player2Socket, 1);

        // Aktualizujeme status obou hráčů na "in_game"
        this.updatePlayerStatus(player1Socket.userId, 'in_game');
        this.updatePlayerStatus(player2Socket.userId, 'in_game');

        // Odešleme oběma hráčům informaci o začátku hry
        player1Socket.emit('gameStarted', gameId);
        player2Socket.emit('gameStarted', gameId);

        this.broadcastGameState(gameId);

        return gameId;
    }

    async initializeDecks(player1Id, player2Id) {
        const player1Deck = await this.loadPlayerDeck(player1Id);
        const player2Deck = await this.loadPlayerDeck(player2Id);
        return [player1Deck, player2Deck];
    }

    async loadPlayerDeck(userId) {
        try {
            // Načteme aktivní balíček hráe
            const { data: deck, error: deckError } = await this.supabase
                .from('decks')
                .select(`
                    id,
                    deck_cards (
                        card_id,
                        quantity,
                        cards (*)
                    )
                `)
                .eq('user_id', userId)
                .eq('is_active', true)
                .single();

            if (deckError) throw deckError;

            // Pokud hráč nemá aktivní balíček, vrátíme výchozí
            if (!deck) {
                console.log(`No active deck found for user ${userId}, using default`);
                return this.createDefaultDeck();
            }

            // Vytvoříme balíček karet podle dat z databáze
            const playerDeck = deck.deck_cards.flatMap(({ cards: card, quantity }) =>
                Array.from({ length: quantity }, () => createCardFromRow(card))
            );

            return shuffle(playerDeck);
        } catch (error) {
            console.error('Error loading player deck:', error);
            return this.createDefaultDeck();
        }
    }

    createDefaultDeck() {
        // Přesuneme původní logiku vytvření balíčku sem
        const baseDeck = [
            // Základní jednotky (2 kopie každé)
            ...Array(2).fill({ id: 1, name: 'Fire Elemental', manaCost: 4, attack: 5, health: 6, effect: 'Deals 2 damage to enemy hero when played', image: 'fireElemental', rarity: 'rare' }),
            ...Array(2).fill({ id: 2, name: 'Shield Bearer', manaCost: 2, attack: 1, health: 7, effect: 'Taunt', image: 'shieldBearer', rarity: 'common' }),
            ...Array(2).fill({ id: 5, name: 'Water Elemental', manaCost: 3, attack: 3, health: 5, effect: 'Freeze ramdom enemy minion when played', image: 'waterElemental', rarity: 'rare' }),
            ...Array(2).fill({ id: 6, name: 'Earth Golem', manaCost: 5, attack: 4, health: 8, effect: 'Taunt', image: 'earthGolem', rarity: 'uncommon' }),
            ...Array(2).fill({ id: 9, name: 'Nimble Sprite', manaCost: 1, attack: 1, health: 2, effect: 'Draw a card when played', image: 'nimbleSprite', rarity: 'common' }),
            ...Array(2).fill({ id: 10, name: 'Arcane Familiar', manaCost: 1, attack: 1, health: 3, effect: 'Gain +1 attack when you cast a spell', image: 'arcaneFamiliar', rarity: 'epic' }),
            ...Array(2).fill({ id: 15, name: 'Mana Wyrm', manaCost: 2, attack: 2, health: 3, effect: 'Gain +1 attack when you cast a spell', image: 'manaWyrm', rarity: 'rare' }),
            ...Array(2).fill({ id: 16, name: 'Shadow Assassin', manaCost: 3, attack: 4, health: 2, effect: 'Deal 2 damage to enemy hero when played', image: 'shadowAssassin', rarity: 'rare' }),
            ...Array(2).fill({ id: 43, name: 'Mountain Giant', manaCost: 7, attack: 6, health: 9, effect: 'Taunt', image: 'mountainGiant', rarity: 'rare' }),
            ...Array(1).fill({ id: 44, name: 'Light Champion', manaCost: 6, attack: 5, health: 5, effect: 'Divine Shield', image: 'lightChampion', rarity: 'uncommon' }),
            ...Array(1).fill({ id: 45, name: 'Radiant Protector', manaCost: 6, attack: 4, health: 5, effect: 'Taunt, Divine Shield', image: 'radiantProtector', rarity: 'legendary' }),


            // Běžná kouzla (2 kopie každého)
            ...Array(2).fill({ id: 3, name: 'Fireball', manaCost: 4, effect: 'Deal 6 damage to enemy hero', image: 'fireball', rarity: 'uncommon' }),
            ...Array(2).fill({ id: 7, name: 'Lightning Bolt', manaCost: 2, effect: 'Deal 3 damage to enemy hero', image: 'lightningBolt', rarity: 'common' }),

            // Vzácná kouzla (2 kopie každého)
            ...Array(2).fill({ id: 4, name: 'Healing Touch', manaCost: 3, effect: 'Restore 8 health', image: 'healingTouch', rarity: 'common' }),
            ...Array(2).fill({ id: 8, name: 'Arcane Intellect', manaCost: 3, effect: 'Draw 2 cards', image: 'arcaneIntellect', rarity: 'rare' }),

            // Epická kouzla (1 kopie každého)
            { id: 11, name: 'Glacial Burst', manaCost: 3, effect: 'Freeze all enemy minions', image: 'glacialBurst', rarity: 'epic' },
            { id: 13, name: 'Inferno Wave', manaCost: 7, effect: 'Deal 4 damage to all enemy minions', image: 'infernoWave', rarity: 'epic' }
        ];

        return shuffle(baseDeck.map(card => {
            const uniqueId = `default-${card.id}-${Math.random()}`;
            if (card.attack !== undefined) {
                return new UnitCard(
                    uniqueId,
                    card.name,
                    card.manaCost,
                    card.attack,
                    card.health,
                    card.effect,
                    card.image,
                    card.rarity
                );
            } else if (card.type === 'secret') {
                return new SecretCard(
                    uniqueId,
                    card.name,
                    card.manaCost,
                    card.effect,
                    card.image,
                    card.rarity,
                    card.triggerType
                );
            } else {
                return new SpellCard(
                    uniqueId,
                    card.name,
                    card.manaCost,
                    card.effect,
                    card.image,
                    card.rarity
                );
            }
        }));
    }

    // Nastavení event listenerů pro hráče
    setupGameListeners(gameId, socket, playerIndex) {
        console.log(`Nastavuji listenery pro hráče ${socket.id} v game ${gameId}`);

        // Socket může být ještě navázaný na předchozí hru (třeba skončenou před chvílí);
        // její listenery odebereme, aby zprávy nešly do dvou her najednou
        this.unbindSocket(socket);
        const binding = { gameId, playerIndex, socket, listeners: [], replies: new Map() };
        this.bindings.set(socket, binding);
        const on = (event, listener) => {
            socket.on(event, listener);
            binding.listeners.push([event, listener]);
        };

        socket.join(gameId);
        console.log(`Hráč ${socket.id} připojen do místnosti ${gameId}`);

        on('playCard', (data) => {
            console.log(`Hráč ${socket.id} hraje kartu:`, data);
            this.handlePlayCard(gameId, playerIndex, data);
        });

        on('attack', (data) => {
            console.log(`Hráč ${socket.id} útočí:`, data);
            const game = this.games.get(gameId);

            // Po konci hry se herní akce tiše ignorují
            if (!game || game.gameOver) {
                console.log('Hra neexistuje nebo skončila');
                return;
            }

            if (game.currentPlayer !== playerIndex) {
                console.log('Hráč není na tahu');
                socket.emit('error', 'Nejste na tahu!');
                return;
            }

            this.handleAttack(gameId, playerIndex, data);
        });

        // Přidáme listener pro použití hrdinské schopnosti
        on('useHeroAbility', (data) => {
            console.log(`Hráč ${socket.id} používá hrdinskou schopnost`);
            const game = this.games.get(gameId);

            // Po konci hry se herní akce tiše ignorují
            if (!game || game.gameOver) {
                console.log('Hra neexistuje nebo skončila');
                return;
            }

            if (!readHeroAbility(data)) {
                this.rejectRequest(gameId, playerIndex);
                return;
            }

            if (game.currentPlayer !== playerIndex) {
                console.log('Hráč není na tahu');
                socket.emit('error', 'Not your turn!');
                return;
            }

            const player = game.players[playerIndex];
            if (player.hero.hasUsedAbility) {
                console.log('Hrdinská schopnost již byla použita v tomto tahu');
                socket.emit('error', 'Hero ability already used this turn!');
                return;
            }

            if (player.mana < player.hero.abilityCost) {
                console.log('Nedostatek many pro použití schopnosti');
                socket.emit('error', 'Not enough mana!');
                return;
            }

            this.handleHeroAbility(gameId, playerIndex);
        });

        on('endTurn', () => {
            console.log(`Hráč ${socket.id} končí tah`);
            this.handleEndTurn(gameId, playerIndex);
        });

        // Hráč se vzdává; hra končí hned a vyhrává soupeř
        on('surrender', () => {
            console.log(`Hráč ${socket.id} se vzdává ve hře ${gameId}`);
            this.handleSurrender(gameId, playerIndex);
        });

        // Klient zjistil, že mu chybí události, a chce je poslat znovu. Odpověď je
        // omezená (viz throttledReply), aby zahlcení žádostmi nestálo server výkon.
        on('resync', (data) => {
            const lastEventSeq = readLastEventSeq(data);
            this.throttledReply(binding, 'resync', () => this.handleResync(gameId, playerIndex, socket, { lastEventSeq }));
        });

        on('disconnect', () => {
            console.log(`Hráč ${socket.id} se odpojil z game ${gameId}`);
            this.handleDisconnect(gameId, playerIndex);
        });

        on('chatMessage', (data) => {
            const game = this.games.get(gameId);
            if (!game) return;

            const message = typeof data?.message === 'string' ? data.message.trim().slice(0, CHAT_MAX_LENGTH) : '';
            if (!message) return;

            // Odešleme zprávu oběma hráčům. Odesílatele určuje server, aby se nikdo
            // nemohl vydávat za někoho jiného.
            game.players.forEach(player => {
                player.socket.emit('chatMessage', {
                    sender: game.players[playerIndex].username,
                    message,
                    timestamp: Date.now()
                });
            });

            if (game.ai) {
                game.ai.chat.onPlayerMessage(message);
            }
        });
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

    // Odmítnutá žádost (neplatná data, cizí tah, pravidla enginu): ve hře se nic
    // nezměnilo, proto stav a důvod dostane jen hráč, který žádost poslal, a soupeř
    // nedostane nic. Odpovědi jsou omezené stejně jako resync.
    rejectRequest(gameId, playerIndex, message = null) {
        const game = this.games.get(gameId);
        const socket = game?.players[playerIndex]?.socket;
        if (!socket || socket.isAI) return;

        const send = () => {
            const current = this.games.get(gameId);
            if (!current) return;
            const view = this.viewWithEvents(current, playerIndex);
            if (message) view.notification = message;
            socket.emit('gameState', view);
            // Zprávy do combat logu by jinak s příštím stavem dostal i soupeř
            current.combatLogMessages = [];
        };
        const binding = this.bindings.get(socket);
        if (binding && binding.gameId === gameId) this.throttledReply(binding, 'rejected', send);
        else send();
    }

    // Generování unikátního ID hry
    generateGameId() {
        const timestamp = Date.now().toString(36); // Převedeme aktuální čas na base36
        const randomPart = Math.random().toString(36).substring(2, 8); // Náhodná část
        return `${timestamp}-${randomPart}`; // Kombinace času a náhodného řetězce
    }

    // Broadcast aktuálního stavu hry oběma hráčům
    broadcastGameState(gameId) {
        const game = this.games.get(gameId);
        if (!game) return;

        // AI v chatu komentuje dění ve hře
        if (game.ai) {
            game.ai.chat.onStateChange(game);
        }

        // Rozešleme aktuální stav hry oběma hráčům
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
                playerView.secretAnimation = {
                    ...game.secretAnimation,
                    // Předáme vlastnictví bez úpravy, aby klient sám mohl rozhodnout správný text
                    owner: game.secretAnimation.owner
                };
            }

            player.socket.emit('gameState', playerView);
        });

        // Vyčistíme combat log zprávy a animace
        game.combatLogMessages = [];
        game.animation = null;
        game.secretAnimation = null;
    }

    // Stav hry z pohledu hráče, bez událostí (viz game/playerView.js)
    createPlayerView(game, playerIndex) {
        return createPlayerView(game, playerIndex);
    }

    // Stav hry s událostmi, které hráč ještě nedostal
    viewWithEvents(game, playerIndex) {
        const view = createPlayerView(game, playerIndex);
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
        const view = createPlayerView(game, playerIndex);
        view.events = this.eventsSince(game, playerIndex, data?.lastEventSeq);
        socket.emit('gameState', view);
    }

    // Vzdání hry: stejný konec jako každý jiný, vítězem je soupeř
    handleSurrender(gameId, playerIndex) {
        const game = this.games.get(gameId);
        if (!game || game.gameOver || game.resultRecorded) return;
        if (playerIndex !== 0 && playerIndex !== 1) return;
        const winnerIndex = 1 - playerIndex;
        console.log(`Hráč ${playerIndex} se ve hře ${gameId} vzdal`);
        return this.handleGameEnd(gameId, game.players[winnerIndex].socket.userId, false, {
            reason: 'surrender',
            surrenderedBy: playerIndex,
            winnerIndex
        });
    }

    // Zpracování herních akcí
    async handlePlayCard(gameId, playerIndex, data) {
        const game = this.games.get(gameId);
        if (!game || game.gameOver) return;

        if (game.currentPlayer !== playerIndex) {
            this.rejectRequest(gameId, playerIndex, 'Not your turn!');
            return;
        }

        // Neplatné indexy, nebo karta, kterou hráč v ruce už nemá
        const request = readPlayCard(game, playerIndex, data);
        if (!request) {
            this.rejectRequest(gameId, playerIndex);
            return;
        }
        const { cardIndex, destinationIndex, target } = request;
        const card = game.players[playerIndex].hand[cardIndex];

        // Speciální logika pro Ancient Colossus
        if (card.name === 'Ancient Colossus') {
            // Upravíme cenu podle počtu mrtvých minionů
            card.manaCost = Math.max(1, 30 - game.deadMinionsCount);
        }

        const eventsBefore = game.eventLog.head;
        const updatedState = playCardCommon(game, playerIndex, cardIndex, target, destinationIndex);

        if (updatedState.notification) {
            game.notification = updatedState.notification;
        }

        // Animace jen u karty, která opravdu odešla z ruky. Dřív se nastavila
        // před kontrolou pravidel a soupeř se z ní dozvěděl i kartu, kterou hráč
        // zahrát nesměl a která mu zůstala v ruce.
        if (!updatedState.players[playerIndex].hand.includes(card)) {
            game.animation = updatedState.animation = this.playCardAnimation(game, playerIndex, card, cardIndex, destinationIndex);
        }

        if (updatedState.gameOver) {
            await this.finishGame(gameId, game, updatedState);
        } else if (updatedState.eventLog.head === eventsBefore) {
            // Engine tah odmítl a nic se nestalo: odpověď jen hráči
            this.games.set(gameId, updatedState);
            this.rejectRequest(gameId, playerIndex);
        } else {
            this.games.set(gameId, updatedState);
            this.broadcastGameState(gameId);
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

    async handleAttack(gameId, playerIndex, data) {
        const game = this.games.get(gameId);
        if (!game || game.gameOver) return;

        if (game.currentPlayer !== playerIndex) {
            this.rejectRequest(gameId, playerIndex, 'Not your turn!');
            return;
        }

        // Neplatné indexy, nebo jednotka mezitím ze stolu zmizela
        const request = readAttack(game, playerIndex, data);
        const attacker = request && game.players[playerIndex].field[request.attackerIndex];
        const target = request && (request.isHeroTarget
            ? { type: 'hero', name: game.players[1 - playerIndex].username }
            : game.players[1 - playerIndex].field[request.targetIndex]);
        if (!attacker || !target) {
            this.rejectRequest(gameId, playerIndex);
            return;
        }
        const { attackerIndex, targetIndex, isHeroTarget } = request;

        if (attacker.hasAttacked) {
            console.log('Jednotka již útočila v tomto kole');
            this.rejectRequest(gameId, playerIndex, 'Tato jednotka již v tomto kole útočila!');
            return;
        }

        const eventsBefore = game.eventLog.head;
        const updatedState = attack(
            attackerIndex,
            targetIndex,
            isHeroTarget,
            false
        )(game);

        if (updatedState.notification) {
            game.notification = updatedState.notification;
        }

        // Odmítnutý útok (zmražená jednotka, Taunt...) nic nezměnil: odpověď jen hráči
        if (!updatedState.gameOver && updatedState.eventLog.head === eventsBefore) {
            this.games.set(gameId, updatedState);
            this.rejectRequest(gameId, playerIndex);
            return;
        }

        game.animation = updatedState.animation = {
            type: 'attack',
            player: game.players[playerIndex].username,
            card: attacker,
            target: target,
            sourceIndex: attackerIndex,
            targetIndex: targetIndex,
            isHeroTarget: isHeroTarget
        };

        if (updatedState.gameOver) {
            await this.finishGame(gameId, game, updatedState);
        } else {
            this.games.set(gameId, updatedState);
            this.broadcastGameState(gameId);
        }
    }

    handleEndTurn(gameId, playerIndex) {
        const game = this.games.get(gameId);
        if (!game || game.gameOver || game.currentPlayer !== playerIndex) return;

        // Vyčistíme animaci před změnou tahu
        game.animation = null;

        const nextPlayer = (playerIndex + 1) % 2;
        const updatedState = startNextTurn(game, nextPlayer);

        // Hru může ukončit i přechod tahu, třeba únava z prázdného balíčku
        if (updatedState.gameOver) {
            this.finishGame(gameId, game, updatedState);
            return;
        }

        this.games.set(gameId, updatedState);
        this.broadcastGameState(gameId);

        // Pokud je další hráč AI, spustíme jeho tah
        if (updatedState.ai && nextPlayer === AI) {
            this.playAITurn(gameId);
        }
    }

    // Zapíše výsledek dohrané hry a pošle hráčům její konečný stav
    async finishGame(gameId, game, finalState) {
        // Zachováme poslední animaci
        finalState.animation = game.animation;

        // Remíza se počítá jako výhra prvního hráče, stejně to musí vidět i klient
        const draw = finalState.winner === 'draw';
        if (draw) {
            finalState.winner = 0;
        }
        console.log('Hra skončila, vítěz:', finalState.winner);

        // Konečný stav se uloží, aby ho handleGameEnd rozeslal (dřív se posílal
        // nejdřív stav před poslední akcí a teprve pak konečný)
        if (this.games.get(gameId) === game) {
            this.games.set(gameId, finalState);
        }

        await this.handleGameEnd(gameId, finalState.players[finalState.winner].socket.userId, false, {
            reason: 'heroDefeated',
            winnerIndex: finalState.winner,
            draw
        });
    }

    // Odstraní hru z paměti
    removeGame(gameId) {
        const game = this.games.get(gameId);
        if (!game) return;

        game.players.forEach(player => {
            // Hráč mohl mezitím začít novou hru; její záznam necháme. (handlePlayerJoin
            // sem ukládá Promise z createGame místo id, takový záznam patří této hře.)
            const mapped = this.playerGameMap.get(player.socket.id);
            if (mapped === gameId || typeof mapped !== 'string') this.playerGameMap.delete(player.socket.id);
            // Listenery hry na socketu by jinak zůstaly navždy (a s každou hrou přibývaly)
            this.unbindSocket(player.socket, gameId);
        });
        if (game.ai) {
            game.ai.chat.stop();
        }
        this.games.delete(gameId);
    }

    handleDisconnect(gameId, playerIndex) {
        console.log(`Hráč se odpojil: GameID ${gameId}, PlayerIndex ${playerIndex}`);
        const game = this.games.get(gameId);
        if (!game) return;

        const player = game.players[playerIndex];
        const userId = player.socket.userId;

        // Uložíme informace o odpojeném hráči
        this.disconnectedPlayers.set(userId, {
            gameId,
            playerIndex,
            disconnectTime: Date.now()
        });

        // Informujeme protihráče
        const opponent = game.players[1 - playerIndex];
        if (opponent && opponent.socket) {
            opponent.socket.emit('opponentDisconnected', {
                message: 'Opponent disconnected. Waiting for reconnect...',
                remainingTime: this.RECONNECT_TIMEOUT / 1000
            });
        }

        // Nastavíme časovač pro ukončení hry
        setTimeout(() => {
            const disconnectInfo = this.disconnectedPlayers.get(userId);
            if (disconnectInfo) {
                // Hráč se nevrátil včas
                this.handleGameTimeout(gameId, playerIndex);
                this.disconnectedPlayers.delete(userId);
            }
        }, this.RECONNECT_TIMEOUT);
    }

    // Přidáme metodu pro zpracování timeoutu hry
    handleGameTimeout(gameId, playerIndex) {
        const game = this.games.get(gameId);
        // Hra mezitím skončila jinak (třeba vzdáním); nic dalšího se neposílá
        if (!game || game.gameOver) return;

        // Zkontrolujeme, zda jsou oba hráči odpojeni
        const bothDisconnected = game.players.every(player => 
            this.disconnectedPlayers.has(player.socket.userId)
        );

        if (bothDisconnected) {
            // Uklidíme hru
            this.cleanupGame(gameId);
        } else {
            const winner = 1 - playerIndex;
            // Ukončíme hru ve prospěch připojeného hráče
            this.handleGameEnd(gameId, game.players[winner].socket.userId, true, { reason: 'disconnect', winnerIndex: winner });
            
            // Informujeme připojeného hráče
            const opponent = game.players[winner];
            if (opponent && opponent.socket) {
                opponent.socket.emit('gameOver', {
                    winner: winner,
                    reason: 'opponent_disconnected'
                });
            }
        }
    }

    // Přidáme metodu pro úklid hry
    cleanupGame(gameId) {
        const game = this.games.get(gameId);
        if (!game) return;

        // Odstraníme všechny reference na hru
        game.players.forEach(player => this.disconnectedPlayers.delete(player.socket.userId));
        this.removeGame(gameId);
    }

    // Přidáme metodu pro reconnect
    // lastEventSeq: poslední událost, kterou klient zpracoval (nepovinné)
    async handleReconnect(socket, userId, lastEventSeq) {
        const disconnectInfo = this.disconnectedPlayers.get(userId);
        if (!disconnectInfo) return false;

        const { gameId, playerIndex } = disconnectInfo;
        const game = this.games.get(gameId);
        if (!game) return false;

        // Aktualizujeme socket v game state; starý socket už hru ovládat nesmí
        this.unbindSocket(game.players[playerIndex].socket, gameId);
        game.players[playerIndex].socket = socket;
        this.playerGameMap.set(socket.id, gameId);
        this.disconnectedPlayers.delete(userId);

        // Nastavíme event listenery pro nový socket
        this.setupGameListeners(gameId, socket, playerIndex);

        // Informujeme oba hráče
        const opponent = game.players[1 - playerIndex];
        if (opponent && opponent.socket) {
            opponent.socket.emit('opponentReconnected');
        }
        const gameState = createPlayerView(game, playerIndex);
        gameState.events = this.eventsSince(game, playerIndex, lastEventSeq);
        socket.emit('reconnectedToGame', {
            gameId,
            gameState
        });

        return true;
    }

    // Přidat do třídy GameManager
    getPlayerIndex(gameId, socketId) {
        const game = this.games.get(gameId);
        if (!game) return -1;

        return game.players.findIndex(player => player.socket.id === socketId);
    }

    // Přidáme metodu pro zrušení hledání hry
    cancelSearch(socket) {
        this.searchingPlayers.delete(socket.id);
        console.log(`Hráč ${socket.id} zrušil hledání. Počet hledajících: ${this.searchingPlayers.size}`);
    }

    // details: { reason: 'heroDefeated' | 'surrender' | 'disconnect', winnerIndex, surrenderedBy, draw }
    async handleGameEnd(gameId, winnerId, endedByDisconnect, details = {}) {
        const game = this.games.get(gameId);
        // Výsledek se smí zapsat jen jednou, jinak by šlo odměnu získat opakovaně
        if (!game || game.resultRecorded) return;
        game.resultRecorded = true;

        try {
            // Nastavíme gameOver před zpracováním konce hry
            game.gameOver = true;
            game.winner = Number.isInteger(details.winnerIndex)
                ? details.winnerIndex
                : game.players.findIndex(p => p.socket.userId === winnerId);
            game.endReason = details.reason || 'heroDefeated';
            game.surrenderedBy = Number.isInteger(details.surrenderedBy) ? details.surrenderedBy : null;
            if (game.eventLog) {
                game.eventLog.push('gameOver', {
                    winner: SIDES[game.winner],
                    reason: game.endReason,
                    surrenderedBy: game.surrenderedBy === null ? null : SIDES[game.surrenderedBy],
                    ...(details.draw ? { draw: true } : {})
                });
            }

            // Rozdělíme logiku pro PvP a AI hry
            if (game.isAIGame) {
                await this.handleAIGameEnd(game, winnerId);
            } else {
                await this.handlePvPGameEnd(game, winnerId,endedByDisconnect);
            }
            console.log('Úspěšně zpracován konec hry');

        } catch (error) {
            console.error('Error handling game end:', error);
        } finally {
            // Odešleme finální stav hry (i když zápis výsledku selhal)
            this.broadcastGameState(gameId);
            // Počkáme 5 sekund před vyčištěním
            setTimeout(() => this.removeGame(gameId), 5000);
        }
    }

    // Nová metoda pro zpracování odměn a výzev
    async processRewardsAndChallenges(playerId, isWinner, isAIGame, winReward = 50) {
        // Objekt pro ukládání odměn a progressu
        const rewards = {
            gold: 0,
            completedChallenges: [],
            challengeProgress: []
        };

        // Odměna za výhru (u her proti AI závisí na obtížnosti)
        if (isWinner) {
            rewards.gold = winReward;
        }

        // Aktualizace výzev
        const { data: playerChallenges } = await this.supabase
            .from('player_challenges')
            .select('*, challenge:challenges(*)')
            .eq('player_id', playerId)
            .eq('completed', false);

        if (playerChallenges) {
            for (const pc of playerChallenges) {
                let newProgress = pc.progress;
                let wasCompleted = false;
                let progressMade = false;

                // Některé výzvy nezapočítáváme pro AI hry
                if (isAIGame && pc.challenge.condition_type === 'win_streak') {
                    continue;
                }

                switch (pc.challenge.condition_type) {
                    case 'win_streak':
                        if (isWinner) {
                            newProgress += 1;
                            progressMade = true;
                        } else {
                            newProgress = 0;
                        }
                        break;
                    case 'games_played':
                        newProgress += 1;
                        progressMade = true;
                        break;
                    case 'games_won':
                        if (isWinner) {
                            newProgress += 1;
                            progressMade = true;
                        }
                        break;
                }

                if (newProgress >= pc.challenge.condition_value) {
                    wasCompleted = true;
                    rewards.completedChallenges.push({
                        challengeName: pc.challenge.name,
                        reward: pc.challenge.reward_gold
                    });
                } else if (progressMade) {
                    rewards.challengeProgress.push({
                        challengeName: pc.challenge.name,
                        currentProgress: newProgress,
                        targetProgress: pc.challenge.condition_value
                    });
                }

                // Aktualizace progressu výzvy
                await this.supabase
                    .from('player_challenges')
                    .update({
                        progress: newProgress,
                        completed: wasCompleted
                    })
                    .eq('player_id', playerId)
                    .eq('challenge_id', pc.challenge.id);
            }
        }

        // Aktualizace měny hráče
        if (rewards.gold > 0) {
            const { data: currency } = await this.supabase
                .from('player_currency')
                .select('gold_amount')
                .eq('player_id', playerId)
                .single();

            await this.supabase
                .from('player_currency')
                .update({
                    gold_amount: currency.gold_amount + rewards.gold
                })
                .eq('player_id', playerId);
        }

        return rewards;
    }

    async handleAIGameEnd(game, winnerId) {
        const playerId = game.players[HUMAN].socket.userId;
        const isWinner = winnerId === playerId;

        // Zpracujeme odměny a výzvy
        const rewards = await this.processRewardsAndChallenges(playerId, isWinner, true, game.ai.settings.reward);

        // Odešleme notifikaci o odměnách
        if (rewards.gold > 0 || rewards.completedChallenges.length > 0 || rewards.challengeProgress.length > 0) {
            game.players[0].socket.emit('rewardEarned', {
                gold: rewards.gold,
                message: `You earned ${rewards.gold} gold!`,
                completedChallenges: rewards.completedChallenges,
                challengeProgress: rewards.challengeProgress
            });
        }
    }

    async handlePvPGameEnd(game, winnerId,endedByDisconnect) {
        if (endedByDisconnect) {
            return;
        }
        const player1Id = game.players[0].socket.userId;
        const player2Id = game.players[1].socket.userId;

           // Uložíme originální balíčky
        const player1Deck = game.players[0].originalDeck || [];
        const player2Deck = game.players[1].originalDeck || [];

        // Vypočítáme délku hry
        const gameDuration = game.startTime ? new Date() - game.startTime : 0;

        // Uložíme historii hry
        await this.supabase
            .from('game_history')
            .insert([{
                player_id: player1Id,
                opponent_id: player2Id,
                winner_id: winnerId,
                game_duration: `${Math.floor(gameDuration / 1000)} seconds`,
                player_deck: player1Deck,
                opponent_deck: player2Deck,
                created_at: new Date().toISOString()
            }]);

        // Aktualizujeme statistiky hráčů
        await this.updatePlayerStats(player1Id, winnerId === player1Id);
        await this.updatePlayerStats(player2Id, winnerId === player2Id);

        // Zpracujeme odměny a výzvy pro oba hráče
        const player1Rewards = await this.processRewardsAndChallenges(player1Id, winnerId === player1Id, false);
        const player2Rewards = await this.processRewardsAndChallenges(player2Id, winnerId === player2Id, false);

        // Odešleme notifikace oběma hráčům
        game.players.forEach((player, index) => {
            const rewards = index === 0 ? player1Rewards : player2Rewards;
            if (rewards.gold > 0 || rewards.completedChallenges.length > 0 || rewards.challengeProgress.length > 0) {
                player.socket.emit('rewardEarned', {
                    gold: rewards.gold,
                    message: `You earned ${rewards.gold} gold!`,
                    completedChallenges: rewards.completedChallenges,
                    challengeProgress: rewards.challengeProgress
                });
            }
        });
    }

    async updatePlayerStats(userId, isWinner) {
        try {
            // Použijeme this.supabase místo globálního supabase
            const { data: profile, error: profileError } = await this.supabase
                .from('profiles')
                .select('*')
                .eq('id', userId)
                .single();

            if (profileError) throw profileError;

            const updates = {
                total_games: profile.total_games + 1,
                wins: profile.wins + (isWinner ? 1 : 0),
                losses: profile.losses + (isWinner ? 0 : 1),
                rank: this.calculateNewRank(profile.rank, isWinner)
            };

            const { error: updateError } = await this.supabase
                .from('profiles')
                .update(updates)
                .eq('id', userId);

            if (updateError) throw updateError;

        } catch (error) {
            console.error('Chyba při aktualizaci statistik hráče:', error);
        }
    }

    calculateNewRank(currentRank, isWinner) {
        const RANK_CHANGE = 25;
        return isWinner ? currentRank + RANK_CHANGE : Math.max(0, currentRank - RANK_CHANGE);
    }

    async handlePlayerConnect(socket, userId) {
        try {
            // Získáme data hráče z databáze
            const { data: playerData, error } = await this.supabase
                .from('profiles')
                .select('*')
                .eq('id', userId)
                .single();

            if (error) throw error;

            // Aktualizujeme nebo přidáme hráče do mapy
            this.onlinePlayers.set(userId, {
                id: userId,
                username: playerData.username,
                rank: playerData.rank,
                status: 'online',
                socketId: socket.id
            });

            // Přidáme handler pro požadavek na seznam hráčů
            socket.on('request_online_players', () => {
                this.broadcastOnlinePlayers();
            });

            this.broadcastOnlinePlayers();
        } catch (error) {
            console.error('Error handling player connect:', error);
        }
    }

    handlePlayerDisconnect(userId) {
        this.onlinePlayers.delete(userId);
        this.broadcastOnlinePlayers();
    }

    updatePlayerStatus(userId, status) {
        const player = this.onlinePlayers.get(userId);
        if (player) {
            player.status = status;
            this.broadcastOnlinePlayers();
        }
    }

    broadcastOnlinePlayers() {
        try {
            const players = Array.from(this.onlinePlayers.values()).map(player => ({
                id: player.id,
                username: player.username,
                rank: player.rank,
                status: player.status
            }));

            console.log('Broadcasting online players:', {
                playerCount: players.length,
                connectedSockets: this.io.sockets.sockets.size,
                players: players.map(p => ({
                    username: p.username,
                    status: p.status
                }))
            });

            // Broadcast všem připojeným klientům
            this.io.emit('online_players_update', players);

            // Pro ověření projdeme všechny připojené sockety
            this.io.sockets.sockets.forEach((socket) => {
                console.log('Sending to socket:', {
                    socketId: socket.id,
                    userId: socket.userId,
                    username: socket.username
                });
            });
        } catch (error) {
            console.error('Error broadcasting online players:', error);
        }
    }

    // Pomocná metoda pro převrácení indexů pole
    invertFieldIndex(index) {
        if (index === null || index === undefined) return index;
        return 6 - index; // Pro pole velikosti 7 (0-6)
    }

    // Přidáme novou metodu pro načtení dat hrdiny
    async loadHeroData(userId) {
        try {
            const { data: profile, error: profileError } = await this.supabase
                .from('profiles')
                .select(`
                    hero_id,
                    heroes (*)
                `)
                .eq('id', userId)
                .single();

            if (profileError) throw profileError;
            return profile.heroes;
        } catch (error) {
            console.error('Error loading hero data:', error);
            // Vrátíme výchozího hrdinu (Mage)
            return {
                id: 1,
                name: 'Mage',
                ability_name: 'Fireblast',
                ability_description: 'Deal 2 damage to enemy hero',
                ability_cost: 2,
                image: 'mage'
            };
        }
    }

    // Přidáme novou metodu pro zpracování hrdinské schopnosti
    async handleHeroAbility(gameId, playerIndex) {
        console.log('Zpracování použití hrdinské schopnosti:', { gameId, playerIndex });
        
        const game = this.games.get(gameId);
        if (!game || game.gameOver) {
            console.log('Hra neexistuje nebo už skončila');
            return;
        }

        // Vytvoříme nový stav pomocí funkce useHeroAbility
        const eventsBefore = game.eventLog.head;
        const newState = useHeroAbility(game, playerIndex);

        // Pokud funkce vrátila false nebo undefined, něco se nepovedlo
        if (!newState) {
            console.log('Použití schopnosti se nezdařilo');
            return;
        }

        // Schopnost se nepoužila (už použitá, málo many): odpověď jen hráči
        if (!newState.gameOver && newState.eventLog.head === eventsBefore) {
            this.games.set(gameId, newState);
            this.rejectRequest(gameId, playerIndex);
            return;
        }

        // Animační data jen pro použitou schopnost
        game.animation = newState.animation = {
            type: 'heroAbility',
            player: game.players[playerIndex].username,
            hero: game.players[playerIndex].hero,
            target: game.players[1 - playerIndex].hero, // Pro Mage
            isHealing: game.players[playerIndex].hero.id === 2 // Pro Priest
        };

        // Kontrola konce hry
        if (newState.gameOver) {
            await this.finishGame(gameId, game, newState);
        } else {
            // Aktualizujeme stav hry a odešleme ho hráčům
            this.games.set(gameId, newState);           
            this.broadcastGameState(gameId);
        }
    }

    // Vytvoří hru proti AI; difficulty je easy, medium nebo hard
    async createAIGame(playerSocket, difficulty) {
        const gameId = this.generateGameId();

        // Zapíšeme hned, aby dvojité kliknutí nezaložilo dvě hry
        this.playerGameMap.set(playerSocket.id, gameId);

        try {
            const sendChat = message => {
                const game = this.games.get(gameId);
                if (!game) return;
                game.players[HUMAN].socket.emit('chatMessage', {
                    sender: game.players[AI].username,
                    message,
                    timestamp: Date.now()
                });
            };

            const [ai, playerHero, playerDeck] = await Promise.all([
                AIOpponent.create(difficulty, this.supabase, sendChat),
                this.loadHeroData(playerSocket.userId),
                this.loadPlayerDeck(playerSocket.userId)
            ]);
            if (!playerHero || playerDeck.length === 0) {
                throw new Error('Failed to load player hero or deck');
            }

            // AI nemá připojení, potřebuje ale stejné rozhraní jako socket hráče
            const aiSocket = { id: `ai-${gameId}`, isAI: true, emit: () => {}, join: () => {}, on: () => {} };

            const firstPlayer = Math.random() < 0.5 ? HUMAN : AI;
            const createPlayer = (seat, socket, username, hero, deck) => {
                const isFirst = seat === firstPlayer;
                const originalDeck = [...deck];
                const hand = deck.splice(0, 3);
                // Kdo začíná druhý, dostane jako náhradu minci
                if (!isFirst) hand.push(createCoin());
                hand.push(createHandOfFate());
                return {
                    socket,
                    username,
                    hero,
                    deck,
                    hand,
                    field: [],
                    mana: isFirst ? 1 : 0,
                    maxMana: isFirst ? 1 : 0,
                    originalDeck,
                    fatigueDamage: 0,
                    secrets: []
                };
            };

            this.games.set(gameId, {
                gameId,
                players: [
                    createPlayer(HUMAN, playerSocket, playerSocket.username, new Hero(playerSocket.username, 30, playerHero), playerDeck),
                    createPlayer(AI, aiSocket, ai.name, ai.createHero(), ai.createDeck())
                ],
                currentPlayer: firstPlayer,
                turn: 1,
                gameOver: false,
                winner: null,
                startTime: new Date(),
                endTurnEffects: [],
                startTurnEffects: [],
                combatLogMessages: [],
                deadMinionsCount: 0,
                isAIGame: true,
                ai,
                turnNumber: 1,
                eventLog: new EventLog()
            });
            this.recordGameStart(this.games.get(gameId));
            this.setupGameListeners(gameId, playerSocket, HUMAN);
            console.log(`Hra proti AI ${gameId}: ${ai.name}, obtížnost ${ai.difficulty}`);

            this.broadcastGameState(gameId);
            ai.chat.greet();

            if (firstPlayer === AI) {
                // Necháme klientovi čas hru zobrazit
                setTimeout(() => this.playAITurn(gameId), 2500 * this.aiPace);
            }

            return gameId;
        } catch (error) {
            this.playerGameMap.delete(playerSocket.id);
            this.games.delete(gameId);
            throw error;
        }
    }

    // Odehraje celý tah AI s pauzami, aby se dal sledovat
    async playAITurn(gameId) {
        const getActiveGame = () => {
            const game = this.games.get(gameId);
            return game && !game.gameOver && game.currentPlayer === AI ? game : null;
        };
        const pause = (min, max) => Date.now() + (min + Math.random() * (max - min)) * this.aiPace;

        try {
            let readyAt = pause(1200, 2200);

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
                    await this.handleHeroAbility(gameId, AI);
                }

                game = getActiveGame();
                if (!game) return;
                if (getSignature(game, AI) === before) {
                    console.error('AI: akce nic nezměnila, končím tah:', move);
                    break;
                }
                readyAt = pause(AI_PAUSES[move.type] * 0.85, AI_PAUSES[move.type] * 1.25);
            }
        } catch (error) {
            console.error('Chyba během tahu AI, končím tah:', error);
        }

        this.handleEndTurn(gameId, AI);
    }
}

module.exports = GameManager;
