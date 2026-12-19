// Nápovědy ve stavu hry (playable, abilityUsable) odpovídají tomu, co engine opravdu
// přijme, a combat log je bezpečné HTML se správnými barvami jmen
const test = require('node:test');
const assert = require('node:assert/strict');
const { playCardCommon, useHeroAbility, startNextTurn, getPlayError, getHeroAbilityError, updateAncientColossusManaCost } = require('../game/gameLogic');
const { attack } = require('../game/combatLogic');
const { withRandom } = require('../game/engineUtils');
const { snapshotCatalog } = require('../game/ai/catalog');
const { createRandom, getActions, toMove } = require('../game/ai/simulator');
const { HEROES } = require('../game/ai/heroes');
const { createGame } = require('../scripts/arena-lib');
const { EventLog } = require('../game/events');
const { sanitizeLogHtml, logForViewer } = require('../game/logHtml');

const HERO_KEYS = Object.keys(HEROES);
const NAMES = ['Zed0', 'Kim1'];

function randomDeck(random, hero) {
    const pool = [...snapshotCatalog.byName.keys()].sort();
    const deck = {};
    while (Object.keys(deck).length < 30) deck[pool[Math.floor(random() * pool.length)]] = 1;
    return { hero, cards: deck };
}

// Hluboká kopie se zachovanými třídami karet (engine se ptá instanceof)
function deepClone(value, seen = new Map()) {
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Date) return new Date(value);
    const copy = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
    seen.set(value, copy);
    for (const key of Object.keys(value)) copy[key] = deepClone(value[key], seen);
    return copy;
}

// Kopie stavu, na které jde zkusit tah bez vlivu na skutečnou hru
const clone = game => {
    const copy = deepClone({ ...game, eventLog: null });
    copy.eventLog = new EventLog();
    return copy;
};

// Hraje náhodné hry; každou akci nejdřív projde visitor(game), který smí zkoušet tahy na kopiích
function playRandomGames(count, seedBase, visitor) {
    for (let seed = 1; seed <= count; seed++) {
        const random = createRandom(seed * seedBase);
        withRandom(random, () => {
            const sides = [0, 1].map(i => ({ deck: randomDeck(random, HERO_KEYS[(seed + i) % HERO_KEYS.length]) }));
            let game = createGame(sides);
            game.players.forEach((player, index) => { player.username = NAMES[index]; player.hero.name = NAMES[index]; });
            game.eventLog = new EventLog();
            game.turnNumber = 1;
            for (let turn = 1; turn <= 60 && !game.gameOver; turn++) {
                for (let step = 0; step < 30 && !game.gameOver; step++) {
                    updateAncientColossusManaCost(game);
                    visitor(game);
                    const actions = getActions(game);
                    if (actions.length === 0 || random() < 0.1) break;
                    const move = toMove(game, actions[Math.floor(random() * actions.length)]);
                    const index = game.currentPlayer;
                    if (move.type === 'playCard') game = playCardCommon(game, index, move.cardIndex, null, move.destinationIndex);
                    else if (move.type === 'attack') game = attack(move.attackerIndex, move.targetIndex, move.isHeroTarget)(game);
                    else game = useHeroAbility(game, index);
                    visitor.afterAction?.(game);
                    game.notification = null;
                }
                if (game.gameOver) break;
                game = startNextTurn(game, 1 - game.currentPlayer);
                visitor.afterAction?.(game);
            }
        });
    }
}

test('playable a abilityUsable přesně odpovídají tomu, co engine přijme', { timeout: 120000 }, () => {
    let checkedCards = 0;
    let playable = 0;
    playRandomGames(60, 104729, game => {
        const index = game.currentPlayer;
        game.players[index].hand.forEach((card, cardIndex) => {
            const error = getPlayError(game, index, cardIndex);
            const copy = clone(game);
            const copyCard = copy.players[index].hand[cardIndex];
            // Zkoušíme vždy s hratelnou pozicí na konci stolu
            const next = playCardCommon(copy, index, cardIndex, null, null);
            const accepted = next.eventLog.entries.some(entry => entry.type === 'cardPlayed' && entry.card.data.instanceId === copyCard.instanceId);
            assert.equal(!error, accepted, `${card.name}: playable ${!error}, engine ${accepted} (${error?.code})`);
            if (error) assert.ok(typeof error.code === 'string' && typeof error.text === 'string');
            checkedCards++;
            if (accepted) playable++;
        });
        const abilityError = getHeroAbilityError(game, index);
        const copy = clone(game);
        const next = useHeroAbility(copy, index);
        const used = next.eventLog.entries.some(entry => entry.type === 'heroAbilityUsed');
        assert.equal(!abilityError, used, `schopnost: usable ${!abilityError}, engine ${used}`);
    });
    assert.ok(checkedCards > 2000 && playable > 300, `${checkedCards} karet, ${playable} hratelných`);
});

test('Combat log: barva jména odpovídá místu u stolu, z pohledu hráče 1 prohozená', { timeout: 120000 }, () => {
    let names = 0;
    const visitor = () => {};
    visitor.afterAction = game => {
        for (const { message } of game.combatLogMessages || []) {
            for (const viewer of [0, 1]) {
                const html = logForViewer(message, viewer);
                for (const [, cls, text] of html.matchAll(/<span class="(player-name|enemy-name)">([^<]*)<\/span>/g)) {
                    if (!/^(Zed0|Kim1)/.test(text)) continue;
                    const own = text.startsWith(NAMES[viewer]);
                    assert.equal(cls, own ? 'player-name' : 'enemy-name', `hráč ${viewer}: ${html}`);
                    names++;
                }
            }
        }
        game.combatLogMessages = [];
    };
    playRandomGames(150, 7919, visitor);
    assert.ok(names > 1000, `jmen: ${names}`);
});

test('Combat log propustí jen <span class="…"> a </span>, ostatní escapuje', () => {
    const cases = [
        ['<span class="player-name">A</span>', '<span class="player-name">A</span>'],
        ['<img src=x onerror=alert(1)>', '&lt;img src=x onerror=alert(1)&gt;'],
        ['<span class="x" onclick="y">', '&lt;span class=&quot;x&quot; onclick=&quot;y&quot;&gt;'],
        ['<span class="a b">', '&lt;span class=&quot;a b&quot;&gt;'],
        ['<script>alert(1)</script>', '&lt;script&gt;alert(1)&lt;/script&gt;'],
        ['a < b & c > "d" \'e\'', 'a &lt; b &amp; c &gt; &quot;d&quot; &#39;e&#39;'],
        ['<span class="heal">2</span><', '<span class="heal">2</span>&lt;'],
        ['</span ><SPAN CLASS="heal">', '&lt;/span &gt;&lt;SPAN CLASS=&quot;heal&quot;&gt;']
    ];
    for (const [input, output] of cases) assert.equal(sanitizeLogHtml(input), output, input);
    assert.equal(logForViewer('<span class="player-name">a</span> <span class="enemy-name">b</span>', 1),
        '<span class="enemy-name">a</span> <span class="player-name">b</span>');
    assert.equal(logForViewer('<span class="player-name">a</span>', 0), '<span class="player-name">a</span>');
});
