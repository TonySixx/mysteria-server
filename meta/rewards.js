'use strict';

// rewardEarned payload for one player from record_match_result's summary
// (BACKEND-DESIGN §10 / PROTOCOL.md §3). The per-player part of the summary is passed
// on untouched — it states whether the game counted for that player and why not;
// only a readable `message` is added when the database did not provide one.
// GameManager sends rewardEarned right after a game; the recorder uses this function
// when a queued result is recorded later (then with `delayed: true`).

const BLOCK_MESSAGES = {
    short_game: 'This game ended before turn 4, so it does not count for you.',
    same_opponent_cap: 'You already had the maximum number of rewarded games against this opponent today, so this one does not count.'
};

function rewardMessage(side) {
    const reason = side.rewardBlockedReason;
    if (typeof reason === 'string' && reason) return BLOCK_MESSAGES[reason] || 'This game did not count for rewards.';
    if (Number.isInteger(side.gold) && side.gold > 0) return `You earned ${side.gold} gold!`;
    return 'No gold this time.';
}

// key: 'player1' | 'player2'. Returns null when that side has no human player.
function rewardEarnedPayload(summary, key) {
    const side = summary && summary[key];
    if (!side || typeof side !== 'object' || Array.isArray(side)) return null;
    const payload = { ...side };
    if (typeof payload.message !== 'string') payload.message = rewardMessage(side);
    return payload;
}

// A queued result recorded later: tells the players who are still online, at most
// once per game in this process. The payload carries gameId, so a client can also
// ignore a repeat after a server restart (the database then answers duplicate: true).
// sessions: { get(userId) -> socket | null }
function createLateRewardDelivery({ sessions, memory = 2000 }) {
    const delivered = new Set();
    return function deliverLateRewards(result, summary) {
        if (!result || delivered.has(result.gameId)) return 0;
        delivered.add(result.gameId);
        if (delivered.size > memory) delivered.delete(delivered.values().next().value);
        let sent = 0;
        for (const [key, userId] of [['player1', result.player1], ['player2', result.player2]]) {
            const payload = userId ? rewardEarnedPayload(summary, key) : null;
            const socket = userId ? sessions.get(userId) : null;
            if (payload && socket && socket.connected) {
                socket.emit('rewardEarned', { ...payload, gameId: result.gameId, delayed: true });
                sent += 1;
            }
        }
        return sent;
    };
}

module.exports = { rewardEarnedPayload, rewardMessage, createLateRewardDelivery };
