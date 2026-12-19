// Bezpečnost zpráv serveru: žádné HTML vytvořené serverem (kromě combat logu pro
// klienta 1.x, kde je každá dosazená hodnota escapovaná), žádný interní text chyby
// u klienta, jedna hra na účet a hledání soupeře a hra proti AI nikdy zároveň.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCardFromRow } = require('../game/cardFactory');
const { sleep, createSocket, createManager, startPvP } = require('./serverHelpers');

const HOSTILE = [
    '<img src=x onerror=alert(document.domain)>',
    '</span><span class="heal">x',
    '"><script>alert(1)</script>',
    "a&b'c"
];

// Všechny řetězce v datech zprávy i s cestou k nim
function* strings(value, path = '') {
    if (typeof value === 'string') {
        yield [path, value];
    } else if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value)) yield* strings(item, `${path}.${key}`);
    }
}

// Řetězec po odebrání nepřátelských vstupů (ty smí projít jen jako data, beze změny)
// nesmí obsahovat značku ani HTML entitu: to by bylo HTML vytvořené serverem
function assertNoServerMarkup(socket, label) {
    let checked = 0;
    for (const { event, data } of socket.received()) {
        for (const [path, text] of strings(data)) {
            const legacyLog = /^\.combatLogMessages\.\d+\.message$/.test(path) && socket.handshake.auth.protocolVersion === undefined;
            if (legacyLog) {
                // Klient 1.x: jen značky ze šablon, hodnoty escapované
                const tags = (text.match(/<[^>]*>/g) || []).filter(tag => !/^<span class="[a-z-]+">$|^<\/span>$/.test(tag));
                assert.deepEqual(tags, [], `${label} ${event}${path}: ${text}`);
                for (const hostile of HOSTILE) assert.ok(!text.includes(hostile), `${label} ${event}${path}: ${text}`);
            } else {
                const rest = HOSTILE.reduce((result, hostile) => result.split(hostile).join(''), text);
                assert.ok(!/[<>]|&(amp|lt|gt|quot|#39);/.test(rest), `${label} ${event}${path}: ${text}`);
            }
            checked++;
        }
    }
    return checked;
}

// Karta s nepřátelským jménem (engine ji nezná, chová se jako karta bez účinku)
const hostileCard = (name, type) => createCardFromRow({
    name, type, mana_cost: 1, attack: type === 'unit' ? 2 : null, health: type === 'unit' ? 2 : null,
    effect: name, image: name, rarity: 'common'
});

for (const legacy of [false, true]) {
    test(`Žádné HTML ze serveru: nepřátelská jména hráčů, karet a chat (${legacy ? 'klient 1.x' : 'klient 2.0'})`, async t => {
        const version = legacy ? { protocolVersion: null } : {};
        const { alice, bob, game, backend } = await startPvP(t, { alice: version, bob: version, connect: true });
        void backend;
        const state = game();
        state.players[0].username = HOSTILE[0];
        state.players[1].username = HOSTILE[1];
        const first = state.currentPlayer;
        const [current, other] = first === 0 ? [alice, bob] : [bob, alice];
        const player = state.players[first];
        player.mana = player.maxMana = 10;
        player.hand.unshift(hostileCard(HOSTILE[2], 'unit'), hostileCard(HOSTILE[3], 'spell'));

        current.client('playCard', { cardIndex: 0, destinationIndex: 0 });
        current.client('playCard', { cardIndex: 0 });
        current.client('chatMessage', { message: HOSTILE[0] });
        other.client('chatMessage', { message: HOSTILE[2] });
        current.client('emote', { emote: 'wow' });
        current.client('endTurn');
        other.client('attack', { attackerIndex: 0, targetIndex: 0, isHeroTarget: false });
        other.client('playCard', { cardIndex: 99 });
        other.client('endTurn');
        current.client('attack', { attackerIndex: 0, targetIndex: null, isHeroTarget: true });
        other.client('surrender');
        await sleep(20);
        assert.ok(game().gameOver);

        let checked = 0;
        for (const [socket, label] of [[alice, 'alice'], [bob, 'bob']]) checked += assertNoServerMarkup(socket, label);
        assert.ok(checked > 200, `zkontrolováno ${checked} řetězců`);
        // Nepřátelská jména opravdu prošla (jako data, ne jako HTML)
        const all = [...alice.received(), ...bob.received()].flatMap(({ data }) => [...strings(data)].map(([, text]) => text));
        assert.ok(all.some(text => text === HOSTILE[0]) && all.some(text => text.includes(HOSTILE[2])));
    });
}

// ---------------------------------------------------------------------------
// Interní text chyby nikdy ke klientovi

const INTERNAL = 'rpc get_match_loadout: TypeError: fetch failed\n    at Object.get (/app/meta/providers.js:120:15)';
const LEAK = /rpc |get_match_loadout|TypeError|fetch failed|providers\.js|\n\s+at |Player (already|cannot)|Failed to load/;

function assertNoLeak(sockets) {
    for (const socket of sockets) {
        for (const { event, data } of socket.received()) {
            for (const [path, text] of strings({ data })) {
                assert.ok(!LEAK.test(text), `${socket.userId} ${event}${path}: ${text}`);
            }
        }
    }
}

test('Interní text chyby se ke klientovi nedostane z žádné cesty do hry', async t => {
    const { manager, backend, errors } = createManager(t);
    const sockets = [];
    const socket = (id, legacy) => {
        const created = createSocket(id, legacy ? { protocolVersion: null } : {});
        sockets.push(created);
        return created;
    };
    const loadout = backend.options.loadoutProvider;
    const original = loadout.get;

    for (const legacy of [false, true]) {
        // Výjimka z loadoutu (výpadek databáze) při hledání i při hře proti AI
        loadout.get = async () => { throw new Error(INTERNAL); };
        const a = socket(`a${legacy}`, legacy);
        assert.equal((await manager.joinQueue(a)).code, 'server_error');
        assert.equal((await manager.startAIGame(a, { difficulty: 'easy' })).code, 'server_error');

        // Odmítnutí z loadoutu s textem místo kódu
        loadout.get = async () => ({ ok: false, error: INTERNAL });
        const b = socket(`b${legacy}`, legacy);
        assert.equal((await manager.joinQueue(b)).code, 'server_error');
        assert.equal((await manager.startAIGame(b, { difficulty: 'easy' })).code, 'server_error');
        // Odmítnutí se skutečným kódem projde s pevným textem
        loadout.get = async () => ({ ok: false, error: 'legal_acceptance_required' });
        assert.equal((await manager.joinQueue(b)).code, 'legal_acceptance_required');

        // Výjimka s vlastním kódem z knihovny (ne náš kód) se nepřepošle
        loadout.get = async () => { throw Object.assign(new Error(INTERNAL), { code: 'pgrst_internal' }); };
        assert.equal((await manager.startAIGame(b, { difficulty: 'easy' })).code, 'server_error');

        // Hra mezi hráči se nezaloží (balíček bez karet)
        loadout.get = async userId => ({ ...(await original(userId)), deck: { cards: [] } });
        const c = socket(`c${legacy}`, legacy);
        const d = socket(`d${legacy}`, legacy);
        await manager.joinQueue(c);
        assert.equal((await manager.joinQueue(d)).code, 'server_error');
        loadout.get = original;
    }

    // Katalog karet pro AI selže
    const catalog = backend.options.catalogProvider;
    const getCards = catalog.getCards;
    catalog.getCards = async () => { throw new Error(INTERNAL); };
    const e = socket('e', false);
    const started = await manager.startAIGame(e, { difficulty: 'hard' });
    if (started.gameId) manager.removeGame(started.gameId);
    catalog.getCards = getCards;

    assertNoLeak(sockets);
    // Podrobnosti zůstaly v logu serveru
    assert.ok(errors.mock.calls.some(call => call.arguments.some(argument => String(argument?.message || argument).includes('fetch failed'))));
    // Texty odmítnutí jsou pevné
    const messages = new Set(sockets.flatMap(s => s.of('joinGameResponse')).filter(r => r.status === 'error').map(r => r.message));
    for (const message of messages) {
        assert.ok(['The game could not be started. Please try again.', 'You cannot play right now.'].includes(message), message);
    }
});

// ---------------------------------------------------------------------------
// Jedna hra na účet

test('Účet s hrou v okně pro návrat nezačne druhou hru; vrátit se může', async t => {
    const { manager, alice, bob, game, gameId } = await startPvP(t, { connect: true });
    manager.RECONNECT_TIMEOUT = 200;
    // Převzetí relace: staré spojení skončí, Alice je v okně pro návrat
    alice.drop();
    assert.ok(manager.disconnectedPlayers.has('alice'));
    const aliceNew = createSocket('alice');
    await manager.handlePlayerConnect(aliceNew);
    assert.equal((await manager.joinQueue(aliceNew)).code, 'already_in_game');
    assert.equal((await manager.startAIGame(aliceNew, { difficulty: 'easy' })).code, 'already_in_game');
    // Ani když se mezitím uvolní zápis hry pro účet
    manager.userGames.delete('alice');
    assert.equal((await manager.joinQueue(aliceNew)).code, 'already_in_game');
    assert.equal((await manager.startAIGame(aliceNew, { difficulty: 'easy' })).code, 'already_in_game');
    assert.equal(manager.games.size, 1);
    assert.equal(manager.queue.size, 0);
    // Návrat do původní hry funguje a hra pokračuje
    assert.equal(await manager.handleReconnect(aliceNew, 'alice', 0), true);
    assert.equal(game().players[0].socket, aliceNew);
    assert.ok(!manager.disconnectedPlayers.has('alice'));
    void bob;
    void gameId;
});

test('Okno pro návrat vyprší: soupeř vyhraje a účet hned může hrát dál', async t => {
    const { manager, alice, bob, game } = await startPvP(t, { connect: true });
    manager.RECONNECT_TIMEOUT = 20;
    alice.drop();
    await sleep(60);
    assert.ok(game().gameOver);
    assert.equal(game().winner, 1);
    assert.ok(!manager.hasGame('alice'));
    void bob;
    const aliceNew = createSocket('alice');
    const next = await manager.startAIGame(aliceNew, { difficulty: 'easy' });
    t.after(() => manager.removeGame(next.gameId));
    assert.equal(next.status, 'joined');
});

test('Hledání soupeře a hra proti AI nikdy zároveň (ani z jiného spojení)', async t => {
    const { manager } = createManager(t);
    const alice = createSocket('alice');
    const aliceTab2 = createSocket('alice');
    const bob = createSocket('bob');
    assert.equal((await manager.joinQueue(alice)).status, 'waiting');
    assert.deepEqual(await manager.startAIGame(alice, { difficulty: 'easy' }), { status: 'error', code: 'already_searching' });
    assert.deepEqual(alice.of('joinGameResponse').at(-1),
        { status: 'error', code: 'already_searching', message: 'You are already searching for a game.', isAIGame: true });
    assert.equal((await manager.startAIGame(aliceTab2, { difficulty: 'easy' })).code, 'already_searching');
    assert.equal(manager.games.size, 0);
    assert.ok(manager.queue.has('alice'), 'hledání běží dál');

    // Ani během načítání balíčku
    const loadout = manager.loadoutProvider;
    const get = loadout.get.bind(loadout);
    let release;
    loadout.get = userId => new Promise(resolve => { release = () => resolve(get(userId)); });
    manager.cancelSearch(alice);
    const pending = manager.joinQueue(alice);
    assert.equal((await manager.startAIGame(aliceTab2, { difficulty: 'easy' })).code, 'already_searching');
    release();
    await pending;
    loadout.get = get;

    // Po zrušení hledání hra proti AI jde; pak zase nejde hledat
    manager.cancelSearch(alice);
    const ai = await manager.startAIGame(alice, { difficulty: 'easy' });
    t.after(() => manager.removeGame(ai.gameId));
    assert.equal(ai.status, 'joined');
    assert.equal((await manager.joinQueue(aliceTab2)).code, 'already_in_game');
    await manager.joinQueue(bob);
    assert.equal(manager.games.size, 1, 'Bob se s Alicí nespojí');
    const seats = [...manager.games.values()].flatMap(g => g.players.map(p => p.userId)).filter(Boolean);
    assert.deepEqual(seats, ['alice']);
});
