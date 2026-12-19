'use strict';

// =============================================================================
// LEGACY — the database as it is before the 2.0 migrations (a10…a60).
// DELETE THIS FILE AT THE 2.0 RELEASE (BACKEND-DESIGN §12), together with the
// `legacy` branches in providers.js and recorder.js.
// =============================================================================
// Used only while a capability probe says the 2.0 function is not deployed. It
// keeps today's behaviour (the 1.x server's reads and writes, ported from
// GameManager.js on remake-2.0 @ b2c036a) with two changes that the old client
// cannot notice:
//   * the loadout has the shape of get_match_loadout, and the active deck is
//     checked like public.deck_problem() (30 cards, ≤ 2 copies, ≤ 1 per legendary,
//     every copy owned — SECURITY-AUDIT M4); an unplayable or missing deck is
//     replaced by the Starter Deck list, as get_match_loadout does;
//   * the hero's ability cost is clamped to 0–10 (SECURITY-AUDIT H3) — done for
//     every loadout in providers.js.
// Results keep the 1.x rules on purpose (a PvP disconnect records nothing, a draw
// counts as a win for seat 0, every game pays): the 2.0 rules live only in
// record_match_result and are not duplicated here.

const { DIFFICULTIES } = require('../game/ai/difficulties');

// Same list as public.starter_deck_cards() (a20): 15 cards × 2, no legendary.
const STARTER_DECK_CARD_IDS = Object.freeze([5, 2, 15, 38, 8, 3, 32, 39, 10, 9, 11, 1, 45, 7, 4]);
const STARTER_COPIES = 2;

const DEFAULT_CARD_BACK = Object.freeze({ id: 1, slug: 'sanctum-seal', name: 'Sanctum Seal', rarity: 'common' });

// Today's fallback when the hero row cannot be read (GameManager.loadHeroData)
const DEFAULT_HERO = Object.freeze({
    id: 1, name: 'Fire Mage', ability_name: 'Fireblast', ability_description: 'Deal 2 damage to enemy hero',
    ability_cost: 2, image: 'mage'
});

const PVP_WIN_GOLD = 50;
const RANK_STEP = 25;

// Same order of checks as public.deck_problem(); null = playable.
function deckProblem(deckCards, ownedByCardId) {
    const quantities = new Map();
    for (const row of deckCards) {
        if (!row.cards || !Number.isInteger(row.card_id)) return 'unknown_card';
        quantities.set(row.card_id, {
            card: row.cards,
            quantity: (quantities.get(row.card_id)?.quantity || 0) + (Number(row.quantity) || 0)
        });
    }
    for (const { quantity } of quantities.values()) {
        if (quantity < 1 || quantity > 2) return 'too_many_copies';
    }
    for (const { card, quantity } of quantities.values()) {
        if (card.rarity === 'legendary' && quantity > 1) return 'legendary_limit';
    }
    let total = 0;
    for (const { quantity } of quantities.values()) total += quantity;
    if (total !== 30) return 'deck_size';
    for (const [cardId, { quantity }] of quantities) {
        if (quantity > (ownedByCardId.get(cardId) || 0)) return 'card_not_owned';
    }
    return null;
}

function sortCards(cards) {
    return cards.sort((a, b) => (a.mana_cost - b.mana_cost) || (a.id - b.id));
}

function createLegacyBackend({ db, log = console }) {
    async function loadout(userId) {
        const profile = await db.run(
            db.table('profiles').select('id, username, rank, hero_id').eq('id', userId).maybeSingle(),
            'legacy profile');
        if (!profile) return { ok: false, error: 'profile_missing', userId };

        const [hero, decks, owned] = await Promise.all([
            db.run(db.table('heroes').select('id, name, ability_name, ability_description, ability_cost, image')
                .eq('id', profile.hero_id ?? 1).maybeSingle(), 'legacy hero'),
            db.run(db.table('decks').select('id, name, updated_at, deck_cards(card_id, quantity, cards(*))')
                .eq('user_id', userId).eq('is_active', true)
                .order('updated_at', { ascending: false }).limit(1), 'legacy active deck'),
            db.run(db.table('player_cards').select('card_id, quantity').eq('player_id', userId), 'legacy owned cards')
        ]);

        const ownedByCardId = new Map((owned || []).map(row => [row.card_id, Number(row.quantity) || 0]));
        const active = Array.isArray(decks) ? decks[0] : null;
        let problem = active ? deckProblem(active.deck_cards || [], ownedByCardId) : 'no_active_deck';
        let deck;
        if (!problem) {
            deck = {
                id: active.id, name: active.name, source: 'active', problem: null,
                cards: sortCards(active.deck_cards.map(row => ({ ...row.cards, quantity: Number(row.quantity) })))
            };
        } else {
            const rows = await db.run(db.table('cards').select('*').in('id', STARTER_DECK_CARD_IDS), 'legacy starter cards');
            deck = {
                id: null, name: 'Starter Deck', source: 'starter_fallback', problem,
                cards: sortCards((rows || []).map(row => ({ ...row, quantity: STARTER_COPIES })))
            };
        }
        deck.total = deck.cards.reduce((sum, card) => sum + card.quantity, 0);

        return {
            ok: true,
            error: null,
            userId: profile.id,
            username: profile.username,
            rank: profile.rank,
            hero: hero || { ...DEFAULT_HERO },
            cardBack: { ...DEFAULT_CARD_BACK },
            deck,
            legal: null
        };
    }

    // ---- results (port of GameManager.processRewardsAndChallenges & co.) ----------

    async function step(label, fn, fallback) {
        try {
            return await fn();
        } catch (error) {
            // 1.x ignored failed writes; keep going so one failure does not stop the rest
            log.error(`[meta] LEGACY ${label} failed: ${error.message}`);
            return fallback;
        }
    }

    async function applyRewards(playerId, isWinner, isAIGame, winReward) {
        const rewards = { gold: isWinner ? winReward : 0, completedChallenges: [], challengeProgress: [], goldBalance: null };

        const challenges = await step('challenge read', () => db.run(
            db.table('player_challenges').select('*, challenge:challenges(*)')
                .eq('player_id', playerId).eq('completed', false), 'legacy challenges'), []);

        for (const pc of challenges || []) {
            const challenge = pc.challenge;
            if (!challenge) continue;
            if (isAIGame && challenge.condition_type === 'win_streak') continue;
            let progress = pc.progress;
            let moved = false;
            switch (challenge.condition_type) {
                case 'win_streak':
                    if (isWinner) { progress += 1; moved = true; } else { progress = 0; }
                    break;
                case 'games_played':
                    progress += 1; moved = true;
                    break;
                case 'games_won':
                    if (isWinner) { progress += 1; moved = true; }
                    break;
                default:
                    break;
            }
            const completed = progress >= challenge.condition_value;
            if (completed) {
                rewards.completedChallenges.push({ challengeId: challenge.id, challengeName: challenge.name, reward: challenge.reward_gold });
            } else if (moved) {
                rewards.challengeProgress.push({
                    challengeId: challenge.id, challengeName: challenge.name,
                    currentProgress: progress, targetProgress: challenge.condition_value
                });
            }
            await step('challenge update', () => db.run(
                db.table('player_challenges').update({ progress, completed })
                    .eq('player_id', playerId).eq('challenge_id', challenge.id), 'legacy challenge update'));
        }

        const currency = await step('gold read', () => db.run(
            db.table('player_currency').select('gold_amount').eq('player_id', playerId).maybeSingle(), 'legacy gold'), null);
        rewards.goldBalance = currency ? currency.gold_amount : null;
        if (rewards.gold > 0 && currency) {
            const balance = currency.gold_amount + rewards.gold;
            const written = await step('gold update', () => db.run(
                db.table('player_currency').update({ gold_amount: balance }).eq('player_id', playerId), 'legacy gold update')
                .then(() => true), false);
            if (written) rewards.goldBalance = balance;
            else rewards.gold = 0;
        } else if (!currency) {
            rewards.gold = 0;
        }
        return rewards;
    }

    async function updateStats(playerId, isWinner) {
        const profile = await step('stats read', () => db.run(
            db.table('profiles').select('rank, total_games, wins, losses').eq('id', playerId).maybeSingle(), 'legacy stats'), null);
        if (!profile) return { rankBefore: null, rankAfter: null };
        const rankAfter = isWinner ? profile.rank + RANK_STEP : Math.max(0, profile.rank - RANK_STEP);
        await step('stats update', () => db.run(db.table('profiles').update({
            total_games: profile.total_games + 1,
            wins: profile.wins + (isWinner ? 1 : 0),
            losses: profile.losses + (isWinner ? 0 : 1),
            rank: rankAfter
        }).eq('id', playerId), 'legacy stats update'));
        return { rankBefore: profile.rank, rankAfter };
    }

    function side(playerId, isWinner, rewards, stats) {
        const result = {
            playerId,
            result: isWinner ? 'win' : 'loss',
            countsForRewards: true,
            rewardBlockedReason: null,
            gold: rewards.gold,
            goldBalance: rewards.goldBalance,
            completedChallenges: rewards.completedChallenges,
            challengeProgress: rewards.challengeProgress,
            unlockedCardBacks: []
        };
        if (stats) {
            result.rankBefore = stats.rankBefore;
            result.rankAfter = stats.rankAfter;
            result.rankDelta = stats.rankBefore === null ? 0 : stats.rankAfter - stats.rankBefore;
        }
        return result;
    }

    // Returns a summary shaped like record_match_result's, or null when 1.x recorded nothing.
    async function record(result) {
        const base = {
            gameId: result.gameId, mode: result.mode, outcome: result.outcome, endReason: result.endReason,
            turns: result.turns, duplicate: false, rewardBlockedReason: null, legacy: true, player2: null
        };

        if (result.mode === 'ai') {
            // 1.x: a draw is a win for seat 0, which is the human in AI games
            const isWinner = result.outcome !== 'player2';
            const reward = DIFFICULTIES[result.aiDifficulty]?.reward ?? 0;
            const rewards = await applyRewards(result.player1, isWinner, true, reward);
            return { ...base, player1: side(result.player1, isWinner, rewards, null) };
        }

        // 1.x: a PvP game ended by the reconnect timeout records nothing
        if (result.endReason === 'disconnect') return null;

        const winnerId = result.outcome === 'player2' ? result.player2 : result.player1;   // draw -> seat 0
        await step('history insert', () => db.run(db.table('game_history').insert([{
            player_id: result.player1,
            opponent_id: result.player2,
            winner_id: winnerId,
            game_duration: `${Math.max(0, Math.floor(result.durationSeconds))} seconds`,
            player_deck: result.player1Deck || [],
            opponent_deck: result.player2Deck || [],
            created_at: new Date().toISOString()
        }]), 'legacy history'));

        const p1Wins = winnerId === result.player1;
        const stats1 = await updateStats(result.player1, p1Wins);
        const stats2 = await updateStats(result.player2, !p1Wins);
        const rewards1 = await applyRewards(result.player1, p1Wins, false, PVP_WIN_GOLD);
        const rewards2 = await applyRewards(result.player2, !p1Wins, false, PVP_WIN_GOLD);
        return {
            ...base,
            player1: side(result.player1, p1Wins, rewards1, stats1),
            player2: side(result.player2, !p1Wins, rewards2, stats2)
        };
    }

    return { loadout, record };
}

module.exports = { createLegacyBackend, deckProblem, STARTER_DECK_CARD_IDS, DEFAULT_CARD_BACK, DEFAULT_HERO };
