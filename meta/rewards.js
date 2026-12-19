'use strict';

// rewardEarned payload for one player from record_match_result's summary
// (BACKEND-DESIGN §10 / PROTOCOL.md §3). The per-player part of the summary is passed
// on untouched — it states whether the game counted for that player and why not;
// only a readable `message` is added when the database did not provide one.
// GameManager sends rewardEarned right after a game; the recorder uses this function
// when a queued result is recorded later (then with `delayed: true`).

// Codes from record_match_result (a60). Per player (side.rewardBlockedReason):
// left_early, opponent_left_early, same_opponent_cap, ai_daily_cap; for the game
// (summary.rewardBlockedReason): short_game, same_opponent_cap, ai_daily_cap. The
// codes go to the client unchanged; these texts are only the fallback `message`.
// The numbers (turns, games, hours) live in game_rules, so the texts name none.
const BLOCK_MESSAGES = {
    left_early: 'You left the game early: it counts as a loss and pays no rewards.',
    opponent_left_early: 'Your opponent left the game early, so it does not count for you.',
    short_game: 'This game ended early, so it pays no rewards.',
    same_opponent_cap: 'You have already played the maximum number of rewarded games against this opponent '
        + 'recently, so this one does not count.',
    ai_daily_cap: 'You have reached the limit of rewarded AI wins for now, so this game pays no rewards.'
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

// Did this reward bring anything (gold, a completed or progressed challenge)?
// Legacy (1.x) clients get rewardEarned only then (PROTOCOL §7), as at the end of a game.
function earnedSomething(payload) {
    const gold = Number.isFinite(payload.gold) ? payload.gold : 0;
    return gold > 0 || payload.completedChallenges?.length > 0 || payload.challengeProgress?.length > 0;
}

// A queued result recorded later: tells the players who are still online, at most
// once per game in this process. The payload carries gameId, so a client can also
// ignore a repeat after a server restart (the database then answers duplicate: true).
// A legacy socket (protocolVersion not 2) gets it only when something was earned.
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
            if (payload && socket && socket.connected && (socket.protocolVersion === 2 || earnedSomething(payload))) {
                socket.emit('rewardEarned', { ...payload, gameId: result.gameId, delayed: true });
                sent += 1;
            }
        }
        return sent;
    };
}

module.exports = { rewardEarnedPayload, rewardMessage, createLateRewardDelivery, BLOCK_MESSAGES };
