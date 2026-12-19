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

module.exports = { rewardEarnedPayload, rewardMessage };
