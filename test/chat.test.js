const test = require('node:test');
const assert = require('node:assert/strict');
const { AIChat, detectIntent } = require('../game/ai/chat');
const { PERSONALITIES } = require('../game/ai/personalities');
const { HEROES } = require('../game/ai/heroes');
const { createState } = require('./helpers');

const { lines: ignisLines } = PERSONALITIES.fireMage;

function createChat(t) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const sent = [];
    const chat = new AIChat(PERSONALITIES.fireMage, message => sent.push(message), { random: () => 0 });
    return { sent, chat };
}

test('Každý hrdina má postavu označenou jako AI a stejnou sadu hlášek', () => {
    assert.deepEqual(Object.keys(PERSONALITIES).sort(), Object.keys(HEROES).sort());
    const categories = Object.keys(ignisLines).sort();
    for (const { name, lines } of Object.values(PERSONALITIES)) {
        assert.match(name, /\(AI\)$/);
        assert.deepEqual(Object.keys(lines).sort(), categories);
        for (const options of Object.values(lines)) {
            assert.ok(options.length >= 2);
            for (const line of options) assert.ok(line.length <= 100, line);
        }
    }
    assert.equal(new Set(Object.values(PERSONALITIES).map(({ name }) => name)).size, 6);
});

test('Rozpozná běžné zprávy anglicky i česky', () => {
    const expected = {
        hello: ['hi', 'Hello!', 'ahoj', 'Čau', 'Dobrý den', 'good luck', 'glhf', 'Hodně štěstí!'],
        gg: ['gg', 'GG WP', 'good game', 'well played', 'dobrá hra'],
        bot: ['are you a bot?', 'are you human', 'jsi člověk?', 'is this AI?'],
        insult: ['noob', 'you suck', 'jsi debil', 'cheater!'],
        compliment: ['nice move', 'wow', 'dobrý tah', 'super!'],
        thanks: ['thanks', 'thx', 'díky', 'Děkuji'],
        luck: ['so lucky', 'máš štěstí', "that's unfair"],
        hurry: ['hurry up', 'pospěš si', 'come on'],
        howAreYou: ['how are you?', "what's up", 'jak se máš?'],
        laugh: ['lol', 'haha', 'xD', '😂'],
        bye: ['bye', 'nashledanou'],
        question: ['what is your favourite card?', 'kolik je hodin?'],
        other: ['banana', 'hmm', 'this is shiny', 'email me']
    };
    for (const [intent, messages] of Object.entries(expected)) {
        for (const message of messages) assert.equal(detectIntent(message), intent, message);
    }
});

test('Na pozdrav odpoví s prodlevou jako při psaní', t => {
    const { chat, sent } = createChat(t);
    chat.onPlayerMessage('ahoj');
    t.mock.timers.tick(500);
    assert.equal(sent.length, 0);
    t.mock.timers.tick(6000);
    assert.equal(sent.length, 1);
    assert.ok(ignisLines.hello.includes(sent[0]));
});

test('Na otázku, jestli je bot, každá postava přizná, že je AI', t => {
    for (const { lines } of Object.values(PERSONALITIES)) {
        for (const line of lines.bot) assert.match(line, /\bAI\b/i);
    }
    const { chat, sent } = createChat(t);
    chat.onPlayerMessage('are you a bot?');
    t.mock.timers.tick(6000);
    assert.match(sent[0], /\bAI\b/);
});

test('Hlášky se neopakují, dokud nezazní všechny', t => {
    const { chat } = createChat(t);
    const count = ignisLines.greeting.length;
    assert.equal(new Set(Array.from({ length: count }, () => chat.pickLine('greeting'))).size, count);
});

test('Na spam přestane reagovat', t => {
    const { chat, sent } = createChat(t);
    for (let i = 0; i < 30; i++) chat.onPlayerMessage('hi');
    t.mock.timers.tick(10000);
    assert.equal(sent.length, 4);
});

test('Komentuje velké poškození, ale ne každou maličkost', t => {
    const { chat, sent } = createChat(t);
    const state = createState({}, {});
    chat.onStateChange(state);
    state.players[1].hero.health = 28;
    chat.onStateChange(state);
    t.mock.timers.tick(6000);
    assert.equal(sent.length, 0);
    state.players[1].hero.health = 22;
    chat.onStateChange(state);
    t.mock.timers.tick(6000);
    assert.equal(sent.length, 1);
    assert.ok(ignisLines.bigHitTaken.includes(sent[0]));
    chat.stop();
});

test('Na konci hry se rozloučí a pak už mlčí', t => {
    for (const [winner, category] of [[1, 'win'], [0, 'loss']]) {
        const { chat, sent } = createChat(t);
        const state = createState({}, {});
        chat.onStateChange(state);
        chat.onStateChange({ ...state, gameOver: true, winner });
        chat.onStateChange({ ...state, gameOver: true, winner });
        chat.onPlayerMessage('gg');
        t.mock.timers.tick(120000);
        assert.equal(sent.length, 1);
        assert.ok(ignisLines[category].includes(sent[0]));
        t.mock.timers.reset();
    }
});

test('Ozve se, když hráč dlouho nehraje', t => {
    const { chat, sent } = createChat(t);
    chat.onStateChange(createState({}, {}));
    t.mock.timers.tick(49000);
    assert.equal(sent.length, 0);
    t.mock.timers.tick(2000);
    t.mock.timers.tick(8000);
    assert.equal(sent.length, 1);
    assert.ok(ignisLines.waiting.includes(sent[0]));
    chat.stop();
});
