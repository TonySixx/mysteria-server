'use strict';

// Per-socket limits for every incoming event (SECURITY-AUDIT M9, §4.9), applied with
// socket.use() before any listener — GameManager's game listeners included.
// A packet over its limit is dropped. The sender gets a RATE_LIMITED answer (ack,
// joinGameResponse or error, depending on the event): for joinGame/startAIGame
// always, so every lobby request is answered; for other events at most once per
// second per group. A socket that keeps flooding is disconnected.
// Lobby requests also need a valid (not expired) token; see socketAuth.js.

const { TokenBucket } = require('./rateLimit');
const { isExpired } = require('./socketAuth');

// capacity = burst, perSecond = sustained rate
// game: the largest legal turn is about 28 actions (7 minions, up to 4 of them
// attacking twice = 11 attacks; about 14 card plays with 0-cost cards and the Coin;
// hero power; endTurn; a resync). The burst of 40 lets a client send even that turn
// in one instant, twice in a row within a second; only scripted floods reach it.
const LIMITS = {
    game: { capacity: 40, perSecond: 20, events: ['playCard', 'attack', 'useHeroAbility', 'endTurn', 'surrender', 'resync'] },
    chat: { capacity: 5, perSecond: 0.5, events: ['chatMessage'] },
    emote: { capacity: 5, perSecond: 0.5, events: ['emote'] },
    lobby: { capacity: 3, perSecond: 1, events: ['joinGame', 'cancelSearch', 'startAIGame'] },
    reconnect: { capacity: 3, perSecond: 1, events: ['attemptReconnect'] },
    presence: { capacity: 2, perSecond: 0.2, events: ['request_online_players'] },
    auth: { capacity: 3, perSecond: 0.1, events: ['auth:refresh'] },
    other: { capacity: 10, perSecond: 1, events: [] }
};

const GROUP_OF_EVENT = new Map();
for (const [group, { events }] of Object.entries(LIMITS)) {
    for (const event of events) GROUP_OF_EVENT.set(event, group);
}

const LOBBY_STARTS = new Set(['joinGame', 'startAIGame']);
// Chat is plain text shown to the opponent. The engine trims it to 200 characters;
// anything far longer or not text is not passed on at all.
const CHAT_MAX_RAW_LENGTH = 1000;

function chatPayloadOk(packet) {
    const data = packet[1];
    return data !== null && typeof data === 'object' && !Array.isArray(data)
        && typeof data.message === 'string' && data.message.length <= CHAT_MAX_RAW_LENGTH;
}
const FLOOD_WINDOW_MS = 10 * 1000;
const FLOOD_LIMIT = 100;
const ANSWER_INTERVAL_MS = 1000;

function refuse(socket, event, packet, code, message) {
    const ack = packet.length > 1 && typeof packet[packet.length - 1] === 'function' ? packet[packet.length - 1] : null;
    if (ack) {
        ack({ ok: false, code, message });
    } else if (LOBBY_STARTS.has(event)) {
        if (socket.protocolVersion === 2) {
            socket.emit('joinGameResponse', { status: 'error', code, message, error: message });
        } else {
            socket.emit('error', message);
        }
    } else {
        socket.emit('error', socket.protocolVersion === 2 ? { code, message } : message);
    }
}

function attachPacketGuards(socket, { now = Date.now, log = console } = {}) {
    const buckets = new Map();
    const lastAnswerAt = new Map();
    let floodStart = now();
    let dropped = 0;

    // true when the socket was disconnected
    const countDrop = time => {
        if (time - floodStart > FLOOD_WINDOW_MS) {
            floodStart = time;
            dropped = 0;
        }
        dropped += 1;
        if (dropped > FLOOD_LIMIT) {
            log.warn('[meta] socket disconnected for flooding');
            socket.disconnect(true);
            return true;
        }
        return false;
    };

    socket.use((packet, next) => {
        const event = packet[0];
        const time = now();
        // No client sends these: dropped, and counted as flooding (SECURITY review L-1).
        if (typeof event !== 'string' || event.length > 64) {
            countDrop(time);
            return;
        }
        const group = GROUP_OF_EVENT.get(event) || 'other';
        let bucket = buckets.get(group);
        if (!bucket) {
            bucket = new TokenBucket(LIMITS[group].capacity, LIMITS[group].perSecond, time);
            buckets.set(group, bucket);
        }

        if (LOBBY_STARTS.has(event) && isExpired(socket, time)) {
            if (bucket.take(time)) refuse(socket, event, packet, 'AUTH_TOKEN_EXPIRED', 'Your session has expired. Sign in again.');
            return;
        }

        if (bucket.take(time)) {
            if (event === 'chatMessage' && !chatPayloadOk(packet)) return;
            next();
            return;
        }

        if (countDrop(time)) return;
        if (LOBBY_STARTS.has(event) || time - (lastAnswerAt.get(group) ?? -Infinity) >= ANSWER_INTERVAL_MS) {
            lastAnswerAt.set(group, time);
            refuse(socket, event, packet, 'RATE_LIMITED', 'Too many requests. Slow down a little.');
        }
    });
}

module.exports = { attachPacketGuards, LIMITS, CHAT_MAX_RAW_LENGTH };
