// Chat AI soupeře: reaguje na dění ve hře i na zprávy hráče.

const { HUMAN, AI } = require('./seats');

const COMMENT_COOLDOWN = 18000;
const MAX_COMMENTS = 9;
const WAITING_AFTER = 50000;
const BIG_HIT = 7;
const LOW_HEALTH = 10;

// Kolik odpovědí AI napíše v krátkém čase, než si spamování přestane všímat
const REPLY_WINDOW = 20000;
const MAX_REPLIES_IN_WINDOW = 4;

// Zprávy se porovnávají bez diakritiky a malými písmeny. Záleží na pořadí.
const INTENTS = [
    ['bot', /\b(bot|robot|ai|human|computer|chatgpt|real (person|player)|clovek|pocitac|umela inteligence)\b/],
    ['insult', /\b(noob|idiot|stupid|dumb|suck|sucks|trash|loser|moron|cheat|cheater|cheating|pathetic|blb\w*|debil\w*|kret[ei]n\w*|hlup\w*|lama|podvadi\w*|podvodni\w*|kurv\w*|shit|fuck\w*)\b/],
    ['gg', /\b(gg|ggwp|good game|well played|wp|dobra hra|hezka hra|pekna hra)\b/],
    ['hello', /\b(good luck|gl|glhf|have fun|hodne stesti)\b/],
    ['howAreYou', /\b(how are you|how are u|how is it going|hows it going|whats up|what is up|sup|jak se mas|jak se vede|jak je|jak se dari)\b/],
    ['hurry', /\b(hurry|slow|faster|come on|quick|pospes|rychle\w*|delej|pomal\w*|tak hraj)\b/],
    ['luck', /\b(luck|lucky|unlucky|rng|unfair|stesti|stastn\w*|klika|nahoda|nefer|neni fer)\b/],
    ['compliment', /\b(nice|good (move|play|one|job)|great|wow|awesome|impressive|amazing|clever|smart|dobry tah|dobre|pekn\w*|hezk\w*|super|parada|skvel\w*|chytr\w*)\b/],
    ['thanks', /\b(thanks|thank you|thx|ty|dik|diky|dekuj\w*)\b/],
    ['hello', /\b(hi|hello|hey|heya|hola|yo|greetings|good (morning|evening|afternoon)|ahoj|cau|cus|nazdar|zdar|zdravim|dobry den|dobry vecer|servus)\b/],
    ['bye', /\b(bye|goodbye|cya|see you|gotta go|nashle\w*|sbohem|mej se)\b/],
    ['laugh', /\b(lol|lmao|rofl|xd+|(ha){2,}h?|(he){2,}h?)\b|:d|😂|🤣|😄/]
];

const normalize = text => text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '');

function detectIntent(text) {
    const normalized = normalize(text);
    const match = INTENTS.find(([, pattern]) => pattern.test(normalized));
    if (match) return match[0];
    return normalized.includes('?') ? 'question' : 'other';
}

class AIChat {
    /**
     * @param {object} personality postava z personalities.js
     * @param {(message: string) => void} send doručí zprávu hráči
     */
    constructor(personality, send, { random = Math.random, now = Date.now } = {}) {
        this.personality = personality;
        this.send = send;
        this.random = random;
        this.now = now;
        this.used = new Map();
        this.timers = new Set();
        this.seenEvents = new Set();
        this.replyTimes = [];
        this.comments = 0;
        this.lastCommentAt = -Infinity;
        this.waitingTimer = null;
        this.snapshot = null;
        this.finished = false;
    }

    greet() {
        this.write('greeting', 1200);
    }

    // Volá se po každé změně hry
    onStateChange(game) {
        if (this.finished) return;
        const before = this.snapshot;
        const after = {
            currentPlayer: game.currentPlayer,
            health: game.players.map(player => player.hero.health),
            units: game.players.map(player => player.field.filter(Boolean).length),
            turnDamage: [0, 0],
            turnLosses: [0, 0]
        };
        this.snapshot = after;

        if (game.gameOver) {
            this.stop();
            this.write(game.winner === AI ? 'win' : 'loss', 300);
            return;
        }

        this.watchForWaiting(game);
        if (!before) return;

        // Poškození a ztráty sčítáme za celý tah
        const sameTurn = before.currentPlayer === after.currentPlayer;
        for (const side of [HUMAN, AI]) {
            after.turnDamage[side] = (sameTurn ? before.turnDamage[side] : 0) + Math.max(0, before.health[side] - after.health[side]);
            after.turnLosses[side] = (sameTurn ? before.turnLosses[side] : 0) + Math.max(0, before.units[side] - after.units[side]);
        }

        const event = this.findEvent(game, before, after);
        if (event) this.comment(event);
    }

    findEvent(game, before, after) {
        const dropped = side => before.health[side] > LOW_HEALTH && after.health[side] <= LOW_HEALTH;
        if (dropped(AI)) return 'lowHealth';
        if (dropped(HUMAN)) return 'playerLowHealth';

        const cleared = side => before.units[side] > 0 && after.units[side] === 0 && after.turnLosses[side] >= 3;
        if (cleared(HUMAN) && game.currentPlayer === AI) return 'boardCleared';
        if (cleared(AI) && game.currentPlayer === HUMAN) return 'boardLost';

        if (after.turnDamage[AI] >= BIG_HIT && game.currentPlayer === HUMAN) return 'bigHitTaken';
        if (after.turnDamage[HUMAN] >= BIG_HIT && game.currentPlayer === AI) return 'bigHitDealt';

        const { animation } = game;
        if (animation?.type === 'playCard' && animation.card?.rarity === 'legendary' && animation.card.name !== 'Hand of Fate') {
            return animation.playerIndex === AI ? 'legendaryPlayed' : 'legendarySeen';
        }
        return null;
    }

    // Komentář z vlastní iniciativy: každá událost nejvýš jednou a ne moc často
    comment(event) {
        if (this.seenEvents.has(event) || this.comments >= MAX_COMMENTS) return;
        if (this.now() - this.lastCommentAt < COMMENT_COOLDOWN) return;
        if (this.random() > this.personality.chattiness) return;
        this.seenEvents.add(event);
        this.comments++;
        this.lastCommentAt = this.now();
        this.write(event, 600);
    }

    watchForWaiting(game) {
        this.clearTimer(this.waitingTimer);
        this.waitingTimer = null;
        if (game.currentPlayer === HUMAN) {
            this.waitingTimer = this.later(WAITING_AFTER, () => this.comment('waiting'));
        }
    }

    onPlayerMessage(text) {
        if (this.finished) return;
        const now = this.now();
        this.replyTimes = this.replyTimes.filter(time => now - time < REPLY_WINDOW);
        if (this.replyTimes.length >= MAX_REPLIES_IN_WINDOW) return;

        const intent = detectIntent(text);
        // Na každou poznámku by neodpovídal ani člověk
        if (intent === 'other' && this.random() > 0.65) return;
        this.replyTimes.push(now);
        this.write(intent, 900);
    }

    // Napíše zprávu se zpožděním, které odpovídá její délce
    write(category, reactionTime) {
        const text = this.pickLine(category);
        const typingTime = Math.min(3500, text.length * 45);
        this.later(reactionTime + typingTime + this.random() * 700, () => this.send(text));
    }

    // Střídá hlášky tak, aby se neopakovaly, dokud nezazní všechny
    pickLine(category) {
        const lines = this.personality.lines[category];
        let used = this.used.get(category);
        if (!used || used.size === lines.length) {
            used = new Set();
            this.used.set(category, used);
        }
        const unused = lines.filter(line => !used.has(line));
        const line = unused[Math.floor(this.random() * unused.length)];
        used.add(line);
        return line;
    }

    later(delay, callback) {
        const timer = setTimeout(() => {
            this.timers.delete(timer);
            callback();
        }, delay);
        this.timers.add(timer);
        return timer;
    }

    clearTimer(timer) {
        clearTimeout(timer);
        this.timers.delete(timer);
    }

    stop() {
        this.finished = true;
        for (const timer of this.timers) clearTimeout(timer);
        this.timers.clear();
    }
}

module.exports = { AIChat, detectIntent };
