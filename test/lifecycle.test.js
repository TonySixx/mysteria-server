// Životní cyklus hry v okrajových situacích (nezávislá kontrola dodávky 1,
// remake-design/handover/review-srv2.md: H1, M1, M2, LOW-1 až LOW-9)
const test = require('node:test');
const assert = require('node:assert/strict');
const { cards, createState } = require('./helpers');
const { attack, getAttackError } = require('../game/combatLogic');
const { createPlayerView } = require('../game/playerView');
const { sleep, waitFor, createSocket, createManager, startPvP } = require('./serverHelpers');

// Načítání loadoutu, které skončí, až když ho test pustí
function holdLoadouts(manager) {
    const loadout = manager.loadoutProvider;
    const get = loadout.get.bind(loadout);
    const waiting = [];
    loadout.get = userId => new Promise(resolve => waiting.push(() => resolve(get(userId))));
    return {
        release: async () => {
            while (waiting.length) waiting.shift()();
            await sleep(5);
        },
        restore: () => { loadout.get = get; }
    };
}

test('H1: odpojení během zakládání hry proti AI: hra nevznikne, účet je volný, nic se nezapíše', async t => {
    for (const protocolVersion of [2, null]) {
        const { manager, backend } = createManager(t);
        const alice = createSocket('alice', { protocolVersion });
        await manager.handlePlayerConnect(alice);
        const hold = holdLoadouts(manager);
        const starting = manager.startAIGame(alice, { difficulty: 'easy' });
        alice.drop();
        await hold.release();
        assert.deepEqual(await starting, { status: 'cancelled' });
        assert.equal(manager.games.size, 0);
        assert.ok(!manager.hasGame('alice') && manager.playerGameMap.size === 0);
        assert.equal(backend.results.length, 0);
        hold.restore();
        // Účet může hned hrát z nového spojení (i klient 1.x, který attemptReconnect z menu neposílá)
        const again = createSocket('alice', { protocolVersion });
        const next = await manager.startAIGame(again, { difficulty: 'easy' });
        t.after(() => manager.removeGame(next.gameId));
        assert.equal(next.status, 'joined');
    }
});

test('H1: převzetí relace během zakládání hry proti AI: hra pro staré spojení nevznikne', async t => {
    const { manager } = createManager(t);
    const tab1 = createSocket('alice');
    await manager.handlePlayerConnect(tab1);
    const hold = holdLoadouts(manager);
    const first = manager.startAIGame(tab1, { difficulty: 'easy' });
    // Druhá karta: meta/app.js odpojí staré spojení
    tab1.drop();
    const tab2 = createSocket('alice');
    await manager.handlePlayerConnect(tab2);
    const second = manager.startAIGame(tab2, { difficulty: 'easy' });
    await hold.release();
    hold.restore();
    assert.deepEqual(await first, { status: 'cancelled' });
    const started = await second;
    t.after(() => manager.removeGame(started.gameId));
    assert.equal(started.status, 'joined');
    assert.equal(manager.games.size, 1);
    assert.equal(manager.games.get(started.gameId).players.find(p => p.userId === 'alice').socket, tab2);
});

test('H1 (PvP): kdo se odpojí během zakládání, dostane okno pro návrat a prohra se zapíše', async t => {
    const { manager, backend } = createManager(t);
    manager.RECONNECT_TIMEOUT = 20;
    const alice = createSocket('alice');
    const bob = createSocket('bob');
    for (const socket of [alice, bob]) await manager.handlePlayerConnect(socket);
    const hold = holdLoadouts(manager);
    const creating = manager.createGame(alice, bob);
    alice.drop();
    await hold.release();
    hold.restore();
    const gameId = await creating;
    t.after(() => manager.removeGame(gameId));
    await waitFor(() => backend.results.length === 1, 'prohra se nezapsala');
    assert.deepEqual([backend.results[0].outcome, backend.results[0].endReason], ['player2', 'disconnect']);
    assert.ok(!manager.hasGame('alice') && !manager.hasGame('bob'));
});

test('M1: výjimka při odeslání konečného stavu nezastaví zápis ani odebrání hry', async t => {
    const { manager, alice, bob, backend, game, gameId, errors } = await startPvP(t);
    manager.gameRemoveDelay = 10;
    const emit = bob.emit;
    bob.emit = (event, data) => {
        if (event === 'gameState') throw new Error('emit failed');
        return emit(event, data);
    };
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));
    alice.client('surrender');
    await sleep(40);
    assert.equal(backend.results.length, 1);
    assert.equal(manager.games.has(gameId), false, 'hra zůstala v paměti');
    assert.ok(game() === undefined);
    assert.ok(alice.of('gameState').at(-1).gameOver, 'druhý hráč konečný stav dostal');
    assert.equal(alice.of('rewardEarned').length, 1);
    assert.deepEqual(unhandled, []);
    assert.ok(errors.mock.calls.some(call => String(call.arguments[1]?.message).includes('emit failed')));
});

test('M1: chyba v obsluze herní zprávy skončí v logu, ne jako nezachycená výjimka', async t => {
    const { manager, alice, errors } = await startPvP(t);
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => process.off('unhandledRejection', onUnhandled));
    manager.handleEndTurn = async () => { throw new Error('bug v obsluze'); };
    manager.handleChat = () => { throw new Error('bug synchronně'); };
    // Listenery se vážou při založení hry; tahle hra je má s původními metodami, proto nová
    const carol = createSocket('carol');
    const dave = createSocket('dave');
    const gameId = await manager.createGame(carol, dave);
    t.after(() => manager.removeGame(gameId));
    carol.client('endTurn');
    carol.client('chatMessage', { message: 'ahoj' });
    await sleep(10);
    assert.deepEqual(unhandled, []);
    assert.equal(errors.mock.calls.filter(call => /bug (v obsluze|synchronně)/.test(String(call.arguments[1]?.message))).length, 2);
    void alice;
});

test('M2: jednotka, která podle své schopnosti neútočí, neútočí nikdy; nápověda to říká stejně', () => {
    // Ancient Guardian vrácený z Phantom Mirage na začátku tahu má hasAttacked false
    const state = createState({ field: ['Ancient Guardian', 'Stone Guardian'] }, {});
    state.players[0].field.forEach(unit => { unit.hasAttacked = false; });
    assert.deepEqual(getAttackError(state, 0, 0, null, true), { code: 'UNIT_CANNOT_ATTACK', message: 'This unit cannot attack!' });
    const next = attack(0, null, true)(state);
    assert.equal(next.notification.code, 'UNIT_CANNOT_ATTACK');
    assert.equal(next.players[1].hero.health, 30);
    const view = createPlayerView(state, 0);
    assert.deepEqual(view.player.field.map(unit => [unit.cannotAttack, unit.attackReady]), [[true, false], [false, true]]);
    // Podle schopnosti, ne podle jména
    const renamed = createState({ field: ['Ancient Guardian'] }, {});
    renamed.players[0].field[0].name = 'Something Else';
    renamed.players[0].field[0].hasAttacked = false;
    assert.equal(getAttackError(renamed, 0, 0, null, true).code, 'UNIT_CANNOT_ATTACK');
    // „Cannot attack the turn it is played" je jiná schopnost
    const giant = createState({ field: ['Sleeping Giant'] }, {});
    assert.equal(getAttackError(giant, 0, 0, null, true), null);
});

test('LOW-1: účet ve hře se nespojí do další hry, ani když je ve frontě z jiného spojení', async t => {
    const { manager } = createManager(t);
    const aliceQueue = createSocket('alice');
    await manager.joinQueue(aliceQueue);
    // Mimo meta/app.js: druhé spojení téhož účtu založí hru proti AI (meta by staré odpojilo)
    manager.queue.delete('alice');
    const ai = await manager.startAIGame(createSocket('alice'), { difficulty: 'easy' });
    t.after(() => manager.removeGame(ai.gameId));
    manager.queue.set('alice', { socket: aliceQueue, userId: 'alice', loadout: await manager.loadoutProvider.get('alice') });
    const bob = createSocket('bob');
    const result = await manager.joinQueue(bob);
    assert.equal(result.status, 'waiting', 'Alice ve hře se do dvojice nevezme');
    assert.equal(manager.games.size, 1);
    // Rezervace jiné hry účtu se odmítne
    assert.throws(() => manager.reserve('alice', null, 'jina-hra'), { code: 'already_in_game' });
});

test('LOW-2: návrat krátce po konci hry dostane konečný stav a odměnu', async t => {
    const { manager, alice, bob, backend, gameId } = await startPvP(t);
    manager.RECONNECT_TIMEOUT = 60000;
    alice.drop();
    bob.client('surrender');
    await waitFor(() => backend.results.length === 1, 'výsledek se nezapsal');
    const aliceAgain = createSocket('alice');
    assert.equal(await manager.handleReconnect(aliceAgain, 'alice', 0), true);
    const [reconnected] = aliceAgain.of('reconnectedToGame');
    assert.equal(reconnected.gameId, gameId);
    assert.deepEqual([reconnected.gameState.gameOver, reconnected.gameState.winner, reconnected.gameState.gameOverReason], [true, 0, 'surrender']);
    assert.equal(aliceAgain.of('rewardEarned').at(-1).result, 'win');
    // Účet se znovu nerezervuje: hned může hrát dál
    assert.ok(!manager.hasGame('alice'));
    // Klient 1.x stejně
    const legacy = createSocket('alice', { protocolVersion: null });
    assert.equal(await manager.handleReconnect(legacy, 'alice', 0), true);
    assert.equal(legacy.of('reconnectedToGame').length, 1);
});

test('LOW-3: každá žádost dostane právě jednu odpověď, i při zahlcení', async t => {
    const { manager, alice } = await startPvP(t);
    manager.replyInterval = 40;
    for (let requestId = 1; requestId <= 30; requestId++) alice.client('playCard', { cardIndex: 99, requestId });
    await sleep(80);
    const answered = alice.of('gameState').flatMap(view => view.replies || []).map(reply => reply.requestId);
    assert.deepEqual(answered.sort((a, b) => a - b), Array.from({ length: 30 }, (_, i) => i + 1));
});

test('LOW-4: sloučená odmítnutí nepřepíšou čekající notifikaci', async t => {
    const { manager, alice, game } = await startPvP(t);
    manager.replyInterval = 40;
    alice.client('playCard', { cardIndex: 99, requestId: 1 }); // odpověď hned
    game().players[0].mana = 0;
    game().players[0].hand = cards(['Earth Golem', 'Fireball']);
    alice.client('playCard', { cardIndex: 0, requestId: 2 }); // čeká: NOT_ENOUGH_MANA
    alice.client('attack', { attackerIndex: 5, targetIndex: 0, isHeroTarget: true, requestId: 3 }); // čeká: INVALID_REQUEST
    await sleep(80);
    const views = alice.of('gameState');
    const last = views.at(-1);
    assert.deepEqual(last.replies.map(reply => [reply.requestId, reply.code]), [[2, 'NOT_ENOUGH_MANA'], [3, 'INVALID_REQUEST']]);
    assert.equal(last.notification.code, 'NOT_ENOUGH_MANA');
});

test('LOW-6: limit emocí přežije návrat do hry z nového spojení', async t => {
    const { manager, bob } = await startPvP(t);
    let socket = null;
    for (let round = 0; round < 5; round++) {
        socket = createSocket('alice');
        assert.equal(await manager.handleReconnect(socket, 'alice', 0), true);
        for (let i = 0; i < 3; i++) socket.client('emote', { emote: 'wow' });
    }
    assert.equal(bob.of('emote').length, 3);
    assert.equal(socket.of('gameState').at(-1).replies.at(-1).code, 'RATE_LIMITED');
});

test('LOW-7: převzetí relace nezpůsobí, že hráč ostatním zmizí a objeví se', async t => {
    const { manager } = createManager(t);
    const bystander = createSocket('carol');
    const alice = createSocket('alice');
    await manager.handlePlayerConnect(bystander);
    await manager.handlePlayerConnect(alice);
    manager.presenceInterval = 20;
    const before = bystander.of('online_players_delta').length;
    // meta/app.js: staré spojení skončí, nové se ohlásí
    alice.drop();
    const aliceNew = createSocket('alice');
    await manager.handlePlayerConnect(aliceNew);
    await sleep(40);
    assert.equal(bystander.of('online_players_delta').length, before);
    assert.ok(manager.onlinePlayers.has('alice'));
});

test('LOW-8: když dvojice nejde založit kvůli jednomu hráči, druhý hledá dál', async t => {
    const { manager, backend } = createManager(t);
    const loadout = manager.loadoutProvider;
    const get = loadout.get.bind(loadout);
    loadout.get = async userId => (userId === 'bob' ? { ...(await get(userId)), deck: { cards: [] } } : get(userId));
    const alice = createSocket('alice');
    const bob = createSocket('bob');
    await manager.joinQueue(alice);
    const result = await manager.joinQueue(bob);
    assert.equal(result.code, 'server_error');
    assert.equal(bob.of('joinGameResponse').at(-1).status, 'error');
    assert.deepEqual(alice.of('joinGameResponse').map(response => response.status), ['waiting', 'waiting']);
    assert.ok(manager.queue.has('alice') && !manager.queue.has('bob'));
    // Další soupeř Alici najde
    loadout.get = get;
    const carol = createSocket('carol');
    const started = await manager.joinQueue(carol);
    t.after(() => manager.removeGame(started.gameId));
    assert.equal(started.status, 'joined');
    void backend;
});

test('LOW-9: klient 1.x nikdy nedostane joinGameResponse { status: waiting }', async t => {
    const { manager } = createManager(t);
    const alice = createSocket('alice', { protocolVersion: null });
    await manager.joinQueue(alice);
    assert.deepEqual(alice.of('joinGameResponse'), []);
    const bob = createSocket('bob', { protocolVersion: null });
    const started = await manager.joinQueue(bob);
    t.after(() => manager.removeGame(started.gameId));
    assert.deepEqual(alice.of('joinGameResponse').map(response => response.status), ['joined']);
});

test('Klient 1.x nedostane v odpovědi na emoci replyTo', async t => {
    const { alice, bob } = await startPvP(t, { alice: { protocolVersion: null }, bob: { protocolVersion: null } });
    alice.client('emote', { emote: 'wow', requestId: 5 });
    assert.deepEqual(alice.of('emote'), [{ player: 'self', emote: 'wow' }]);
    assert.deepEqual(bob.of('emote'), [{ player: 'opponent', emote: 'wow' }]);
});

test('LOW-A: zrušené hledání a nepovedený start hry proti AI nenechají hráče "ve hře"', async t => {
    for (const failure of ['refused', 'throws']) {
        const { manager, backend } = createManager(t);
        const bystander = createSocket('carol');
        const alice = createSocket('alice');
        await manager.handlePlayerConnect(bystander);
        await manager.handlePlayerConnect(alice);
        const hold = holdLoadouts(manager);
        if (failure === 'refused') backend.refuse.set('alice', 'profile_missing');
        else manager.loadoutProvider.get = () => new Promise((resolve, reject) => hold.waitingReject = reject);
        const starting = manager.startAIGame(alice, { difficulty: 'easy' });
        manager.cancelSearch(alice);
        if (failure === 'throws') hold.waitingReject(new Error('loadout down'));
        await hold.release();
        await starting;
        await sleep(5);
        assert.equal(manager.onlinePlayers.get('alice').status, 'online', failure);
        const seen = bystander.of('online_players_delta').flatMap(delta => delta.changed).filter(entry => entry.id === 'alice');
        assert.equal(seen.at(-1)?.status ?? 'online', 'online', failure);
        assert.ok(!manager.hasGame('alice'));
        hold.restore();
    }
});

test('LOW-B: návrat po konci pošle odměnu s gameId jen jednou a nikdy starší stav po novějším', async t => {
    const { manager, alice, bob, backend, gameId } = await startPvP(t, { backend: { failRecord: true } });
    manager.RECONNECT_TIMEOUT = 60000;
    // Jako meta/recorder.js + meta/rewards.js: výsledek zapsaný později doručí recorder sám
    const late = [];
    manager.matchRecorder.onLateSummary = (result, summary) => {
        late.push(result.gameId);
        const socket = manager.games.get(result.gameId)?.players[0].socket;
        if (socket && socket.connected) socket.emit('rewardEarned', { ...summary.player1, gameId: result.gameId, delayed: true });
    };
    manager.watchLateSummaries(manager.matchRecorder);
    alice.drop();
    bob.client('surrender');
    await waitFor(() => backend.results.length === 1, 'výsledek se nezapsal');
    // Bob dostal odměnu (zatím nezapsanou) s gameId
    assert.deepEqual(bob.of('rewardEarned').map(reward => [reward.gameId, reward.recorded]), [[gameId, false]]);
    // Alice se vrátí, dvakrát ze stejného spojení: odměna jednou
    const alice2 = createSocket('alice');
    assert.equal(await manager.handleReconnect(alice2, 'alice', 0), true);
    assert.equal(await manager.handleReconnect(alice2, 'alice', 0), true);
    assert.deepEqual(alice2.of('rewardEarned').map(reward => [reward.gameId, reward.recorded]), [[gameId, false]]);
    // Databáze se vrátí: recorder doručí zapsaný výsledek
    const summary = { player1: { playerId: 'alice', result: 'win', gold: 50, goldBalance: 1050, countsForRewards: true }, player2: null };
    manager.matchRecorder.onLateSummary(backend.results[0], summary);
    assert.deepEqual(late, [gameId]);
    assert.equal(alice2.of('rewardEarned').at(-1).recorded, undefined, 'pozdější odměna od recorderu');
    // Další návrat ze stejného spojení nepošle nic, z nového spojení jen zapsaný stav
    assert.equal(await manager.handleReconnect(alice2, 'alice', 0), true);
    assert.equal(alice2.of('rewardEarned').length, 2);
    const alice3 = createSocket('alice');
    assert.equal(await manager.handleReconnect(alice3, 'alice', 0), true);
    const [reward] = alice3.of('rewardEarned');
    assert.deepEqual([alice3.of('rewardEarned').length, reward.gameId, reward.recorded, reward.delayed, reward.gold], [1, gameId, true, true, 50]);
});

test('Návrat po konci: ze dvou skončených her v paměti platí ta novější', async t => {
    const { manager, backend } = createManager(t);
    manager.gameRemoveDelay = 60000;
    const alice = createSocket('alice');
    const games = [];
    for (const opponent of ['bob', 'carol']) {
        const other = createSocket(opponent);
        const gameId = await manager.createGame(alice, other);
        t.after(() => manager.removeGame(gameId));
        games.push(gameId);
        other.client('surrender');
        await waitFor(() => backend.results.length === games.length, 'výsledek se nezapsal');
    }
    const again = createSocket('alice');
    assert.equal(await manager.handleReconnect(again, 'alice', 0), true);
    assert.equal(again.of('reconnectedToGame')[0].gameId, games[1]);
});

test('Po konci hry se emoce nepřeposílají', async t => {
    const { alice, bob } = await startPvP(t);
    bob.client('surrender');
    await sleep(5);
    alice.client('emote', { emote: 'wow', requestId: 3 });
    assert.deepEqual(bob.of('emote'), []);
    assert.deepEqual(alice.of('emote'), []);
    assert.equal(alice.last().replies.at(-1).code, 'GAME_OVER');
});

test('Klient 1.x dostane i odmítnutí opakovaného útoku anglicky', async t => {
    const { alice, game } = await startPvP(t, { alice: { protocolVersion: null } });
    game().players[0].field = cards(['Stone Guardian']);
    game().players[0].field[0].hasAttacked = true;
    alice.client('attack', { attackerIndex: 0, targetIndex: 0, isHeroTarget: true });
    assert.equal(alice.last().notification, 'This unit has already attacked this turn!');
});
