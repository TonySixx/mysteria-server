// Protokol pro klienta 2.0: odpovědi na žádosti (requestId/replyTo), notifikace,
// remíza, odpojení, fronta a jedna hra na účet, hráči online, chat a emoce,
// nápovědy ve stavu hry a zápis výsledku přes vlastní rozhraní
const test = require('node:test');
const assert = require('node:assert/strict');
const { cards } = require('./helpers');
const { sleep, waitFor, createSocket, createManager, startPvP } = require('./serverHelpers');
const { HUMAN, AI } = require('../game/ai/seats');

// Alice je na tahu a má čím hrát
function arm(game, { hand = ['Earth Golem'], field = ['Stone Guardian'], enemy = ['Shield Bearer'] } = {}) {
    const state = game();
    state.players[0].mana = state.players[0].maxMana = 10;
    state.players[0].hand.unshift(...cards(hand));
    state.players[0].field = cards(field);
    state.players[1].field = cards(enemy);
}

const countViews = socket => socket.of('gameState').length;

// ---------------------------------------------------------------------------
// Odpovědi na žádosti

test('Úspěšná žádost: odesílatel dostane replyTo se stavem, soupeř ne', async t => {
    const { alice, bob, game } = await startPvP(t);
    arm(game, { enemy: [] });

    alice.client('playCard', { cardIndex: 0, destinationIndex: 0, requestId: 7 });
    assert.equal(alice.last().replyTo, 7);
    assert.deepEqual(alice.last().replies, [{ requestId: 7, ok: true }]);
    assert.ok(alice.last().events.some(event => event.type === 'cardPlayed'));
    assert.ok(!('replyTo' in bob.last()) && !('replies' in bob.last()));

    alice.client('attack', { attackerIndex: 1, targetIndex: null, isHeroTarget: true, requestId: 8 });
    assert.equal(alice.last().replyTo, 8);
    alice.client('useHeroAbility', { requestId: 9 });
    assert.equal(alice.last().replyTo, 9);
    alice.client('endTurn', { requestId: 10 });
    assert.equal(alice.last().replyTo, 10);
    assert.ok(!('replyTo' in bob.last()));

    // Další stav už odpověď nenese
    bob.client('endTurn', { requestId: 1 });
    assert.equal(bob.last().replyTo, 1);
    assert.ok(!('replyTo' in alice.last()) && alice.last().replies === undefined);
});

test('Odmítnutí: stálý kód, anglický text a notifikace jen odesílateli, jednou', async t => {
    const { alice, bob, game } = await startPvP(t);
    arm(game, { hand: ['Earth Golem', 'Arcane Storm'], field: Array(7).fill('Stone Guardian'), enemy: ['Shield Bearer'] });
    const bobViews = countViews(bob);

    const expectRejected = (socket, requestId, code) => {
        const view = socket.last();
        assert.deepEqual(view.events, []);
        assert.equal(view.animation, null);
        const reply = view.replies.at(-1);
        assert.deepEqual([reply.requestId, reply.ok, reply.code], [requestId, false, code]);
        assert.equal(typeof reply.text, 'string');
        assert.equal(view.notification.code, code);
        assert.equal(view.notification.text, reply.text);
        assert.ok(Number.isInteger(view.notification.id));
        if (requestId !== null) assert.equal(view.replyTo, requestId);
        else assert.ok(!('replyTo' in view));
    };

    alice.client('playCard', { cardIndex: 0, destinationIndex: 0, requestId: 1 });
    expectRejected(alice, 1, 'BOARD_FULL');
    game().players[0].mana = 3;
    alice.client('playCard', { cardIndex: 1, requestId: 2 });
    expectRejected(alice, 2, 'NOT_ENOUGH_MANA');
    game().players[0].mana = 10;
    game().players[0].field[0].frozen = true;
    alice.client('attack', { attackerIndex: 0, targetIndex: 0, isHeroTarget: false, requestId: 3 });
    expectRejected(alice, 3, 'UNIT_FROZEN');
    game().players[0].field[1].hasAttacked = true;
    alice.client('attack', { attackerIndex: 1, targetIndex: 0, isHeroTarget: false, requestId: 4 });
    expectRejected(alice, 4, 'UNIT_CANNOT_ATTACK');
    alice.client('attack', { attackerIndex: 2, targetIndex: null, isHeroTarget: true, requestId: 5 });
    expectRejected(alice, 5, 'TAUNT_BLOCKS');
    // Klient 2.0 musí cíl schopnosti Warriora zvolit sám, a to platný
    alice.client('useHeroAbility', { requestId: 6 });
    expectRejected(alice, 6, 'TARGET_REQUIRED');
    assert.equal(alice.last().notification.text, 'Choose a target.');
    const enemyUnit = { kind: 'unit', owner: 'opponent', instanceId: game().players[1].field[0].instanceId };
    alice.client('useHeroAbility', { requestId: 60, target: enemyUnit });
    expectRejected(alice, 60, 'INVALID_TARGET');
    const ownUnit = { kind: 'unit', owner: 'self', instanceId: game().players[0].field[0].instanceId };
    alice.client('useHeroAbility', { requestId: 61, target: ownUnit });
    assert.deepEqual(alice.last().replies, [{ requestId: 61, ok: true }]);
    alice.client('useHeroAbility', { requestId: 7, target: ownUnit });
    expectRejected(alice, 7, 'ABILITY_ALREADY_USED');
    alice.client('playCard', { cardIndex: 'x', requestId: 8 });
    expectRejected(alice, 8, 'INVALID_REQUEST');
    alice.client('playCard', { cardIndex: 0, requestId: 'osm' });
    expectRejected(alice, null, 'INVALID_REQUEST');
    for (const requestId of [-1, 1.5, '1', {}, [1], 2 ** 53]) {
        alice.client('endTurn', { requestId });
        expectRejected(alice, null, 'INVALID_REQUEST');
    }

    bob.client('playCard', { cardIndex: 0, requestId: 11 });
    expectRejected(bob, 11, 'NOT_YOUR_TURN');
    bob.client('endTurn', { requestId: 12 });
    expectRejected(bob, 12, 'NOT_YOUR_TURN');
    bob.client('useHeroAbility', { requestId: 13 });
    expectRejected(bob, 13, 'NOT_YOUR_TURN');
    // Bob dostal jen stav po Alicině schopnosti hrdiny a odpovědi na své tři žádosti
    assert.equal(countViews(bob), bobViews + 4);

    // Notifikace přijde jen jednou: další stav ji už nenese
    alice.client('endTurn', { requestId: 20 });
    assert.equal(alice.last().notification, null);
    assert.equal(bob.last().notification, null);
    // Každá notifikace má jiné id
    const ids = alice.of('gameState').map(view => view.notification?.id).filter(Boolean);
    assert.equal(new Set(ids).size, ids.length);
});

test('Zahlcení: odmítnutí se sloučí do jedné odpovědi, která pojmenuje všechny žádosti', async t => {
    const { manager, alice, bob, game } = await startPvP(t);
    manager.replyInterval = 50;
    arm(game);
    const before = countViews(alice);
    const bobBefore = countViews(bob);
    for (let requestId = 1; requestId <= 5; requestId++) alice.client('playCard', { cardIndex: 99, requestId });
    assert.equal(countViews(alice) - before, 1);
    assert.equal(alice.last().replyTo, 1);
    await sleep(80);
    assert.equal(countViews(alice) - before, 2);
    assert.deepEqual(alice.last().replies.map(reply => reply.requestId), [2, 3, 4, 5]);
    assert.equal(alice.last().replyTo, 5);
    assert.equal(countViews(bob), bobBefore);
    await sleep(60);

    // Úspěšná akce mezitím vezme čekající odmítnutí s sebou; odložená odpověď už nepřijde
    alice.client('playCard', { cardIndex: 99, requestId: 6 });
    alice.client('playCard', { cardIndex: 99, requestId: 7 });
    alice.client('playCard', { cardIndex: 0, destinationIndex: 0, requestId: 8 });
    assert.deepEqual(alice.last().replies.map(reply => [reply.requestId, reply.ok]), [[7, false], [8, true]]);
    assert.equal(alice.last().replyTo, 8);
    const views = countViews(alice);
    await sleep(80);
    assert.equal(countViews(alice), views);
});

test('Po konci hry: klient 2.0 dostane GAME_OVER, klient 1.x jako dřív nic', async t => {
    const { alice, bob } = await startPvP(t, { bob: { protocolVersion: null } });
    alice.client('surrender', { requestId: 3 });
    await waitFor(() => alice.last().gameOver, 'hra neskončila');
    assert.equal(alice.last().replyTo, 3);
    assert.equal(alice.of('gameState').filter(view => view.gameOver).length, 1);

    alice.client('endTurn', { requestId: 4 });
    assert.deepEqual([alice.last().replyTo, alice.last().replies[0].code], [4, 'GAME_OVER']);
    const bobViews = countViews(bob);
    bob.client('endTurn');
    bob.client('surrender');
    bob.client('playCard', { cardIndex: 0 });
    assert.equal(countViews(bob), bobViews);
});

// ---------------------------------------------------------------------------
// Konec hry a zápis výsledku

test('Remíza: vítěz null, isDraw, důvod draw; zapíše se jako remíza z heroDefeated', async t => {
    const { alice, bob, game, backend } = await startPvP(t);
    arm(game, { hand: ['Arcane Storm'], field: [], enemy: [] });
    game().players[0].hero.health = 5;
    game().players[1].hero.health = 5;
    alice.client('playCard', { cardIndex: 0, requestId: 1 });
    await waitFor(() => alice.of('rewardEarned').length && bob.of('rewardEarned').length, 'chybí rewardEarned');

    for (const socket of [alice, bob]) {
        const view = socket.last();
        assert.deepEqual([view.gameOver, view.winner, view.isDraw, view.gameOverReason], [true, null, true, 'draw']);
        const over = view.events.at(-1);
        assert.deepEqual(over, { seq: over.seq, type: 'gameOver', winner: null, isDraw: true, reason: 'draw', surrenderedBy: null });
        assert.equal(socket.of('rewardEarned')[0].result, 'draw');
    }
    assert.equal(alice.last().replyTo, 1);
    assert.equal(backend.results.length, 1);
    assert.deepEqual([backend.results[0].outcome, backend.results[0].endReason, backend.results[0].mode], ['draw', 'heroDefeated', 'pvp']);
});

test('Výsledek: jeden úplný záznam na hru, i když konec spustí víc věcí najednou', async t => {
    const { manager, alice, bob, game, gameId, backend } = await startPvP(t);
    manager.RECONNECT_TIMEOUT = 5;
    arm(game, { enemy: [] });
    game().players[1].hero.health = 1;
    bob.drop();
    alice.client('attack', { attackerIndex: 0, targetIndex: null, isHeroTarget: true, requestId: 1 });
    alice.client('surrender', { requestId: 2 });
    manager.handleGameEnd(gameId, { winnerIndex: 1, reason: 'surrender', surrenderedBy: 0 });
    await sleep(30);
    assert.equal(backend.results.length, 1);
    const [result] = backend.results;
    assert.deepEqual(Object.keys(result).sort(), ['aiDifficulty', 'aiReward', 'durationSeconds', 'endReason', 'endedAt', 'gameId',
        'mode', 'outcome', 'player1', 'player1Deck', 'player2', 'player2Deck', 'startedAt', 'turns']);
    assert.deepEqual([result.gameId, result.mode, result.player1, result.player2, result.outcome, result.endReason, result.turns],
        [gameId, 'pvp', 'alice', 'bob', 'player1', 'heroDefeated', 1]);
    assert.equal(result.player1Deck.length, 30);
    assert.equal(game().eventLog.entries.filter(event => event.type === 'gameOver').length, 1);
    assert.equal(alice.of('rewardEarned').length, 1);
    assert.deepEqual([alice.of('rewardEarned')[0].result, alice.of('rewardEarned')[0].gold], ['win', 50]);
});

test('Odpojení bez návratu je prohra a zapíše se; dvojí ohlášení odpojení se nezdvojí', async t => {
    const { manager, alice, bob, gameId, backend } = await startPvP(t);
    manager.RECONNECT_TIMEOUT = 15;
    bob.drop();
    bob.client('disconnect');
    manager.handleDisconnect(gameId, 1);
    manager.handleSocketDisconnect(bob);
    assert.equal(alice.of('opponentDisconnected').length, 1);
    assert.equal(manager.disconnectedPlayers.size, 1);
    await waitFor(() => alice.of('rewardEarned').length === 1, 'výsledek se nezapsal');
    assert.deepEqual([alice.last().winner, alice.last().gameOverReason], [0, 'disconnect']);
    assert.deepEqual([backend.results.length, backend.results[0].outcome, backend.results[0].endReason], [1, 'player1', 'disconnect']);
    // Klient 2.0 nedostane starou zprávu gameOver
    assert.deepEqual(alice.of('gameOver'), []);
    assert.equal(manager.disconnectedPlayers.size, 0);
});

test('Když odejdou oba, prohrává ten, kdo odešel dřív', async t => {
    const { manager, alice, bob, backend } = await startPvP(t);
    manager.RECONNECT_TIMEOUT = 20;
    bob.drop();
    await sleep(8);
    alice.drop();
    await waitFor(() => backend.results.length === 1, 'výsledek se nezapsal');
    assert.deepEqual([backend.results[0].outcome, backend.results[0].endReason], ['player1', 'disconnect']);
});

test('Když zápis výsledku selže, klient 2.0 se to dozví (recorded: false)', async t => {
    const { alice, bob, errors } = await startPvP(t, { backend: { failRecord: true }, bob: { protocolVersion: null } });
    alice.client('surrender');
    await waitFor(() => alice.of('rewardEarned').length === 1, 'chybí rewardEarned');
    assert.deepEqual([alice.of('rewardEarned')[0].recorded, alice.of('rewardEarned')[0].result, alice.of('rewardEarned')[0].gold], [false, 'loss', 0]);
    // Klient 1.x bez zápisu nedostane nic (jako dřív)
    assert.deepEqual(bob.of('rewardEarned'), []);
    assert.equal(errors.mock.callCount(), 1);
});

test('rewardEarned dostane klient 2.0 vždy, i bez odměny; PvP s rankem', async t => {
    const { alice, bob } = await startPvP(t);
    bob.client('surrender', { requestId: 1 });
    await waitFor(() => alice.of('rewardEarned').length && bob.of('rewardEarned').length, 'chybí rewardEarned');
    const [won] = alice.of('rewardEarned');
    const [lost] = bob.of('rewardEarned');
    assert.deepEqual([won.result, won.gold, won.recorded], ['win', 50, true]);
    assert.deepEqual([lost.result, lost.gold, lost.message], ['loss', 0, 'No gold this time.']);
    for (const key of ['goldBalance', 'countsForRewards', 'rewardBlockedReason', 'rankBefore', 'rankAfter', 'rankDelta',
        'completedChallenges', 'challengeProgress', 'unlockedCardBacks']) assert.ok(key in lost, key);
});

// ---------------------------------------------------------------------------
// Fronta, jedna hra na účet, hráči online

test('Fronta: účet nehraje sám se sebou ani ve dvou hrách, po konci hry hned může dál', async t => {
    const { manager } = createManager(t);
    const aliceTab1 = createSocket('alice');
    const aliceTab2 = createSocket('alice');
    const bob = createSocket('bob');

    await manager.joinQueue(aliceTab1);
    await manager.joinQueue(aliceTab2);
    assert.equal(manager.games.size, 0, 'dva sockety téhož účtu se nespojí');
    assert.deepEqual(aliceTab1.of('searchCancelled'), [undefined]);
    await manager.joinQueue(aliceTab2);
    assert.equal(aliceTab2.of('joinGameResponse').at(-1).code, 'already_searching');

    const started = await manager.joinQueue(bob);
    assert.equal(started.status, 'joined');
    const { gameId } = started;
    t.after(() => manager.removeGame(gameId));
    assert.equal(typeof gameId, 'string');
    for (const socket of [aliceTab2, bob]) {
        assert.deepEqual(socket.of('joinGameResponse').at(-1), { status: 'joined', gameId });
        // Odpověď přijde před prvním stavem hry; klient 2.0 nedostane starou zprávu gameStarted
        assert.ok(socket.names().indexOf('joinGameResponse') < socket.names().indexOf('gameState'));
        assert.deepEqual(socket.of('gameStarted'), []);
    }
    assert.equal(manager.games.get(gameId).players[0].username, 'alice');

    // Účet ve hře nezačne jinou: ani PvP, ani AI, ani z jiného socketu
    await manager.joinQueue(createSocket('bob'));
    const refusedAI = await manager.startAIGame(aliceTab1, { difficulty: 'easy' });
    assert.deepEqual(refusedAI, { status: 'error', code: 'already_in_game' });
    assert.deepEqual(aliceTab1.of('joinGameResponse').at(-1), { status: 'error', code: 'already_in_game', message: 'You are already in a game.', isAIGame: true });
    assert.equal(manager.games.size, 1);

    // Po konci hry jde hned hrát dál (dřív až za pět sekund)
    aliceTab2.client('surrender');
    await sleep(5);
    assert.equal(manager.userGames.size, 0);
    const next = await manager.startAIGame(aliceTab2, { difficulty: 'easy' });
    t.after(() => manager.removeGame(next.gameId));
    assert.equal(next.status, 'joined');
    assert.deepEqual(aliceTab2.of('joinGameResponse').at(-1), { status: 'joined', gameId: next.gameId, isAIGame: true });
    const names = aliceTab2.names();
    assert.ok(names.lastIndexOf('joinGameResponse') < names.lastIndexOf('gameState'));
});

test('Hledání: zrušení během načítání balíčku a odmítnutí podle loadoutu', async t => {
    const { manager, backend } = createManager(t);
    backend.refuse.set('carol', 'legal_acceptance_required');
    const carol = createSocket('carol');
    await manager.joinQueue(carol);
    assert.deepEqual(carol.of('joinGameResponse'), [{ status: 'error', code: 'legal_acceptance_required', message: 'You cannot play right now.' }]);
    assert.equal(manager.queue.size, 0);

    const dave = createSocket('dave');
    const pending = manager.joinQueue(dave);
    manager.cancelSearch(dave);
    assert.equal((await pending).status, 'cancelled');
    assert.equal(manager.queue.size, 0);

    // Starý klient chybu dostane jako 'error', ne jako joinGameResponse (to by bral jako nalezenou hru)
    const legacy = createSocket('carol', { protocolVersion: null });
    await manager.joinQueue(legacy);
    assert.deepEqual(legacy.of('joinGameResponse'), []);
    assert.equal(legacy.of('error').length, 1);
});

// Seznam online, jak ho zná klient 2.0: poslední úplný seznam plus rozdíly
function presenceModel(socket) {
    const list = new Map();
    for (const { event, data } of socket.received()) {
        if (event === 'online_players_update') {
            list.clear();
            data.forEach(player => list.set(player.id, player.status));
        } else if (event === 'online_players_delta') {
            data.changed.forEach(player => list.set(player.id, player.status));
            data.removed.forEach(id => list.delete(id));
        }
    }
    return Object.fromEntries(list);
}

test('Hráči online: seznam jen tazateli, rozesílá se jen skutečná změna, klient 2.0 dostane rozdíl', async t => {
    const { manager } = createManager(t);
    const alice = createSocket('alice');
    const bob = createSocket('bob', { protocolVersion: null });
    await manager.handlePlayerConnect(alice);
    await manager.handlePlayerConnect(bob);
    const presence = socket => socket.of('online_players_delta').length + socket.of('online_players_update').length;
    // Klient 2.0 dostává rozdíly, klient 1.x celý seznam
    assert.deepEqual(alice.of('online_players_delta').at(-1), { changed: [{ id: 'bob', username: 'bob', rank: 1000, status: 'online' }], removed: [] });
    assert.deepEqual(bob.of('online_players_update').at(-1).map(player => [player.id, player.status]), [['alice', 'online'], ['bob', 'online']]);
    assert.deepEqual(bob.of('online_players_delta'), []);

    // Žádost o seznam: odpověď jen tazateli
    const before = [presence(alice), presence(bob)];
    alice.client('request_online_players');
    assert.deepEqual(alice.of('online_players_update').at(-1).map(player => [player.id, player.status]), [['alice', 'online'], ['bob', 'online']]);
    assert.equal(presence(bob), before[1], 'žádost o seznam se nerozesílá');
    // Zprávy klienta, které dřív spouštěly rozeslání, už nic nerozešlou
    for (let i = 0; i < 20; i++) {
        alice.client(i % 2 ? 'gameStarted' : 'gameEnded', 'cokoli');
    }
    assert.equal(presence(bob), before[1]);

    // Druhé spojení téhož účtu není změna
    const aliceTab2 = createSocket('alice');
    await manager.handlePlayerConnect(aliceTab2);
    assert.equal(presence(bob), before[1], 'druhé spojení se nerozesílá');

    const gameId = await manager.createGame(alice, bob);
    t.after(() => manager.removeGame(gameId));
    assert.deepEqual(presenceModel(alice), { alice: 'in_game', bob: 'in_game' });
    assert.deepEqual(presenceModel(bob), { alice: 'in_game', bob: 'in_game' });

    // Konec jednoho ze dvou spojení: Alice zůstává online, nic se nerozesílá
    const sent = presence(bob);
    aliceTab2.drop();
    assert.ok(manager.onlinePlayers.has('alice'));
    assert.equal(presence(bob), sent);

    // Návrat z jiného spojení a vzdání
    const aliceAgain = createSocket('alice');
    await manager.handlePlayerConnect(aliceAgain);
    alice.drop();
    assert.ok(manager.onlinePlayers.has('alice'));
    assert.equal(await manager.handleReconnect(aliceAgain, 'alice', 0), true);
    aliceAgain.client('surrender');
    await sleep(5);
    assert.deepEqual(presenceModel(aliceAgain), { alice: 'online', bob: 'online' });
    assert.deepEqual(presenceModel(bob), { alice: 'online', bob: 'online' });
    aliceAgain.drop();
    assert.ok(!manager.onlinePlayers.has('alice'));
    assert.deepEqual(presenceModel(bob), { bob: 'online' });
});

test('Hráči online: změny se slučují; hledání a jeho zrušení v jednom intervalu nic nerozešle', async t => {
    const { manager } = createManager(t);
    const sockets = ['alice', 'bob', 'carol'].map(id => createSocket(id));
    for (const socket of sockets) await manager.handlePlayerConnect(socket);
    const [alice, , carol] = sockets;
    manager.presenceInterval = 30;
    const deliveries = () => sockets.reduce((sum, socket) => sum + socket.of('online_players_delta').length, 0);
    const before = deliveries();
    for (let i = 0; i < 10; i++) {
        await manager.joinQueue(carol);
        manager.cancelSearch(carol);
    }
    await sleep(60);
    assert.equal(deliveries(), before, 'stav se vrátil, není co rozeslat');
    // Víc změn v jednom intervalu: jedna zpráva na socket
    await manager.joinQueue(carol);
    await manager.joinQueue(alice);
    await sleep(60);
    assert.equal(deliveries(), before + sockets.length);
    t.after(() => [...manager.games.keys()].forEach(id => manager.removeGame(id)));
    assert.deepEqual(sockets[1].of('online_players_delta').at(-1).changed.map(player => [player.id, player.status]),
        [['carol', 'in_game'], ['alice', 'in_game']]);
});

test('Návrat do hry: i dřív, než server postřehne konec starého spojení; ne ze socketu jiné živé hry', async t => {
    const { manager, alice, bob, game, gameId } = await startPvP(t);
    // Alice otevře hru znovu a staré spojení ještě "žije"
    const aliceAgain = createSocket('alice');
    assert.equal(await manager.handleReconnect(aliceAgain, 'alice', 0), true);
    assert.equal(game().players[0].socket, aliceAgain);
    assert.equal(alice.listenerCount('endTurn'), 0);
    assert.equal(manager.playerGameMap.has(alice.id), false);
    assert.equal(aliceAgain.of('reconnectedToGame')[0].gameId, gameId);
    // Soupeř o výpadku nevěděl, nic nedostane
    assert.deepEqual(bob.of('opponentReconnected'), []);
    alice.drop();
    assert.equal(manager.disconnectedPlayers.size, 0, 'odpojení starého socketu hru nezastaví');

    // Socket navázaný na jinou živou hru se do této nevrátí
    const carol = createSocket('carol');
    const aiGame = await manager.createAIGame(carol, 'easy');
    t.after(() => manager.removeGame(aiGame));
    bob.drop();
    assert.equal(await manager.handleReconnect(carol, 'bob', 0), false);
    assert.equal(manager.games.get(aiGame).players[HUMAN].socket, carol);
});

// ---------------------------------------------------------------------------
// Chat a emoce

test('Chat nese senderSide z pohledu příjemce', async t => {
    const { alice, bob } = await startPvP(t);
    alice.client('chatMessage', { message: ' ahoj ', sender: 'Admin' });
    assert.deepEqual([alice.of('chatMessage')[0].sender, alice.of('chatMessage')[0].message, alice.of('chatMessage')[0].senderSide], ['alice', 'ahoj', 'self']);
    assert.equal(bob.of('chatMessage')[0].senderSide, 'opponent');
});

test('Emoce: jen ze seznamu, omezený počet, odesílatel dostane replyTo', async t => {
    const { alice, bob } = await startPvP(t);
    alice.client('emote', { emote: 'well_played', requestId: 5 });
    assert.deepEqual(alice.of('emote'), [{ player: 'self', emote: 'well_played', replyTo: 5 }]);
    assert.deepEqual(bob.of('emote'), [{ player: 'opponent', emote: 'well_played' }]);

    const bobViews = countViews(bob);
    for (const emote of ['<script>', 'toString', '__proto__', '', 5, null]) {
        alice.client('emote', { emote, requestId: 6 });
        assert.equal(alice.last().replies.at(-1).code, 'EMOTE_UNKNOWN');
    }
    alice.client('emote', 'wow');
    assert.equal(alice.last().replies.at(-1).code, 'EMOTE_UNKNOWN');
    assert.equal(countViews(bob), bobViews);
    assert.equal(bob.of('emote').length, 1);

    // Nejvýš tři rychle za sebou (jedna už odešla)
    alice.client('emote', { emote: 'wow', requestId: 7 });
    alice.client('emote', { emote: 'wow', requestId: 8 });
    alice.client('emote', { emote: 'wow', requestId: 9 });
    assert.deepEqual([alice.last().replyTo, alice.last().replies.at(-1).code], [9, 'RATE_LIMITED']);
    assert.equal(bob.of('emote').length, 3);
});

// ---------------------------------------------------------------------------
// Nápovědy a pole stavu

test('Stav hry: playable, abilityUsable, připravenost jednotek, únava a ruby karet', async t => {
    const { manager, alice, bob, game, backend } = await startPvP(t);
    void manager;
    void backend;
    const state = game();
    state.players[0].mana = state.players[0].maxMana = 4;
    state.players[0].hand = cards(['Stone Guardian', 'Sleeping Giant']);
    state.players[0].field = cards(['Ancient Guardian', 'Shield Bearer']);
    state.players[0].field[0].hasAttacked = true;
    state.players[1].field = cards(['Earth Golem']);
    alice.client('resync', { lastEventSeq: 0 });
    let view = alice.last();
    assert.deepEqual(view.player.hand.map(card => card.playable), [true, false]);
    assert.equal(view.player.hero.abilityUsable, true);
    // Nápověda k cílení: Warrior cílí na vlastní jednotku, karty v ruce cíl nemají
    const ownRefs = game().players[0].field.map(unit => ({ kind: 'unit', owner: 'self', instanceId: unit.instanceId }));
    assert.deepEqual(view.player.hero.abilityTargeting, { mode: 'chosen', required: true, targetClass: 'FRIENDLY_MINION', validTargets: ownRefs });
    assert.deepEqual(view.player.hand.map(card => card.targeting.mode), ['none', 'none']);
    assert.ok(!('abilityTargeting' in view.opponent.hero));
    assert.ok(view.player.hand.every(card => !('printedAttack' in card) && !('printedHealth' in card)));
    assert.ok(view.player.field.every(unit => !('printedAttack' in unit)));
    assert.deepEqual(view.player.field.map(unit => [unit.cannotAttack, unit.sleeping, unit.attackReady]), [[true, false, false], [false, false, true]]);
    // Soupeřovy jednotky nejsou na tahu
    assert.deepEqual(view.opponent.field.map(unit => [unit.cannotAttack, unit.sleeping, unit.attackReady]), [[false, false, false]]);
    // U soupeřovy ruky žádné nápovědy
    assert.ok(bob.last().opponent.hand.every(card => !('playable' in card)));
    assert.ok(!('abilityUsable' in bob.last().opponent.hero) && !('abilityUsable' in view.opponent.hero));
    assert.ok(bob.last().player.hand.every(card => card.playable === false), 'mimo tah nejde hrát nic');
    assert.equal(bob.last().player.hero.abilityUsable, false);
    assert.deepEqual([view.player.cardBack, view.opponent.cardBack], ['sanctum-seal', 'sanctum-seal']);
    assert.deepEqual([view.isAIGame, view.aiDifficulty, view.isDraw], [false, null, false]);

    // Útok: jednotka už není připravená, ale ani "spí"
    alice.client('attack', { attackerIndex: 1, targetIndex: 0, isHeroTarget: false, requestId: 1 });
    view = alice.last();
    assert.deepEqual([view.player.field[1].attackReady, view.player.field[1].sleeping], [false, false]);
    // Sleeping Giant v tahu vyložení útočit nemůže
    game().players[0].mana = 10;
    alice.client('playCard', { cardIndex: 1, destinationIndex: 2, requestId: 2 });
    view = alice.last();
    assert.deepEqual(view.replies, [{ requestId: 2, ok: true }]);
    const giant = view.player.field.find(unit => unit.name === 'Sleeping Giant');
    assert.deepEqual([giant.sleeping, giant.attackReady], [true, false]);
    assert.equal(view.player.hero.abilityUsable, true);
    alice.client('useHeroAbility', { requestId: 3, target: { kind: 'unit', owner: 'self', instanceId: giant.instanceId } });
    assert.deepEqual(alice.last().replies, [{ requestId: 3, ok: true }]);
    assert.equal(alice.last().player.hero.abilityUsable, false);

    // Únava: Bob nemá z čeho líznout
    game().players[1].deck = [];
    alice.client('endTurn', { requestId: 4 });
    assert.deepEqual([alice.last().opponent.fatigueDamage, bob.last().player.fatigueDamage], [1, 1]);
});

test('Hra proti AI: isAIGame, obtížnost, rub hráče z loadoutu a AI s výchozím', async t => {
    const { manager, backend } = createManager(t);
    backend.cardBacks.set('alice', 'crown-of-the-sanctum');
    const alice = createSocket('alice');
    const { gameId } = await manager.startAIGame(alice, { difficulty: 'hard' });
    t.after(() => manager.removeGame(gameId));
    const [view] = alice.of('gameState');
    assert.deepEqual([view.isAIGame, view.aiDifficulty], [true, 'hard']);
    assert.deepEqual([view.player.cardBack, view.opponent.cardBack], ['crown-of-the-sanctum', 'sanctum-seal']);
    assert.match(view.opponent.username, /\(AI\)$/);
    // Tempo AI pro klienta 2.0: 0,6–0,9 s mezi akcemi, klient 1.x pomaleji
    manager.aiPace = 1;
    for (let i = 0; i < 50; i++) {
        const pause = manager.aiPause(gameId, 'attack') - Date.now();
        assert.ok(pause >= 590 && pause <= 900, `pauza ${pause}`);
    }
    alice.handshake.auth = {};
    for (let i = 0; i < 20; i++) {
        const pause = manager.aiPause(gameId, 'attack') - Date.now();
        assert.ok(pause >= 1780 && pause <= 2630, `pauza 1.x ${pause}`);
    }
});

test('Hra proti AI přes vlastní rozhraní: výsledek se zapíše s obtížností', async t => {
    const { manager, backend } = createManager(t);
    const alice = createSocket('alice');
    const { gameId } = await manager.startAIGame(alice, { difficulty: 'medium' });
    // Engine stav hry po každé akci nahradí, proto vždy aktuální objekt
    const game = () => manager.games.get(gameId);
    await waitFor(() => game().currentPlayer === HUMAN, 'AI neukončila tah', 20000);
    game().players[AI].hero.health = 1;
    game().players[HUMAN].field = cards(['Earth Golem']);
    alice.client('attack', { attackerIndex: 0, targetIndex: null, isHeroTarget: true, requestId: 1 });
    await game().resultRecording;
    assert.deepEqual([backend.results[0].mode, backend.results[0].player2, backend.results[0].outcome, backend.results[0].aiDifficulty],
        ['ai', null, 'player1', 'medium']);
    const [reward] = alice.of('rewardEarned');
    assert.equal(reward.result, 'win');
    assert.ok(!('rankDelta' in reward), 'hra proti AI rank nemění');
});

// ---------------------------------------------------------------------------
// Pozice na stole, combat log

test('Pozice na stole za koncem znamená konec; kouzlo pozici nepoužívá', async t => {
    const { alice, game } = await startPvP(t, { alice: { protocolVersion: null } });
    arm(game, { hand: ['Earth Golem', 'Arcane Intellect'], field: ['Stone Guardian', 'Shield Bearer'], enemy: [] });
    alice.client('playCard', { cardIndex: 0, destinationIndex: 7 });
    assert.deepEqual(game().players[0].field.map(unit => unit.name), ['Stone Guardian', 'Shield Bearer', 'Earth Golem']);
    alice.client('playCard', { cardIndex: 0, destinationIndex: '__proto__' });
    assert.ok(alice.events().some(event => event.type === 'spellCast' && event.card.name === 'Arcane Intellect'));
    // Nesmysl u jednotky je pořád chyba
    game().players[0].hand.unshift(...cards(['Earth Golem']));
    const head = game().eventLog.head;
    alice.client('playCard', { cardIndex: 0, destinationIndex: 8 });
    assert.equal(game().eventLog.head, head);
});

test('Combat log: klient 2.0 dostane prostý text a úseky, klient 1.x escapované HTML', async t => {
    const { alice, bob, game } = await startPvP(t, { bob: { protocolVersion: null } });
    const hostile = '<img src=x onerror="alert(1)">&';
    const spoof = '</span><span class="heal">Bob';
    game().players[0].username = hostile;
    game().players[1].username = spoof;
    arm(game, { enemy: [] });
    alice.client('attack', { attackerIndex: 0, targetIndex: null, isHeroTarget: true, requestId: 1 });
    alice.client('endTurn', { requestId: 2 });
    bob.client('endTurn');

    // Klient 2.0: žádné HTML, jména jako text v úsecích z pohledu příjemce
    const entries = alice.of('gameState').flatMap(view => view.combatLogMessages);
    assert.ok(entries.length >= 2);
    for (const entry of entries) {
        assert.equal(entry.message, entry.segments.map(segment => segment.text).join(''));
        const rest = entry.message.split(hostile).join('').split(spoof).join('');
        assert.ok(!/[<>]|&(amp|lt|gt|quot|#39);/.test(rest), entry.message);
    }
    const segments = entries.flatMap(entry => entry.segments);
    assert.ok(segments.some(segment => segment.text === hostile && segment.style === 'self-name'));
    assert.ok(segments.some(segment => segment.text.startsWith(spoof) && segment.style === 'opponent-name'));
    const styles = new Set([null, ...Object.values(require('../game/logHtml').SEGMENT_STYLES)]);
    assert.ok(segments.every(segment => styles.has(segment.style)));

    // Klient 1.x: HTML, ve kterém jsou jen značky ze šablon; jména escapovaná
    const html = bob.of('gameState').flatMap(view => view.combatLogMessages).map(entry => entry.message);
    assert.ok(html.length >= 2);
    for (const message of html) {
        assert.ok(!message.includes('<img') && !message.includes(spoof), message);
        assert.deepEqual((message.match(/<[^>]*>/g) || []).filter(tag => !/^<span class="[a-z-]+">$|^<\/span>$/.test(tag)), []);
    }
    const log = html.join('\n');
    assert.ok(log.includes('<span class="enemy-name">&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;</span>'), log);
    assert.ok(log.includes('<span class="player-name">&lt;/span&gt;&lt;span class=&quot;heal&quot;&gt;Bob'), log);
});

test('Odložená odpověď na odmítnutí nevyprázdní soupeři combat log konce hry', async t => {
    const { manager, alice, bob, game } = await startPvP(t);
    manager.replyInterval = 40;
    arm(game, { enemy: [] });
    game().players[1].hero.health = 1;
    alice.client('playCard', { cardIndex: 99, requestId: 1 });
    alice.client('playCard', { cardIndex: 99, requestId: 2 }); // odložená
    alice.client('attack', { attackerIndex: 0, targetIndex: null, isHeroTarget: true, requestId: 3 });
    await sleep(80);
    assert.ok(bob.last().gameOver);
    assert.ok(bob.last().combatLogMessages.length > 0);
    assert.equal(alice.of('gameState').filter(view => view.gameOver).length, 1, 'odložená odpověď už nepřišla');
    assert.deepEqual(alice.last().replies.map(reply => reply.requestId), [2, 3]);
});
