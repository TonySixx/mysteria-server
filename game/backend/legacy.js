// LEGACY (delete at the 2.0 release): today's direct Supabase reads and writes,
// packaged as the default implementations of GameManager's injected interfaces.
//
// GameManager never talks to the database itself. It uses four small interfaces
// (docs/PROTOCOL.md §12, docs/BACKEND-DESIGN.md §9):
//
//   loadoutProvider.get(userId)   -> Promise<Loadout>        (shape of get_match_loadout)
//   matchRecorder.record(result)  -> Promise<Summary|null>   (shape of record_match_result)
//   profileProvider.get(userId)   -> Promise<{userId, username, rank}|null>
//   catalogProvider.getCards()    -> Promise<cards rows>
//
// WP-SRV-META plugs in the 2.0 implementations (service-role RPCs). Until then the
// server keeps working with these, which do what the 1.x server did, plus the 2.0
// outcome rules that need no new database objects: a disconnect is recorded as a
// loss, a draw is recorded as a draw (no winner, no rank change, no gold).

const { snapshotCatalog } = require('../ai/catalog');

const RANK_CHANGE = 25;

// Hrdina, když profil nejde načíst (jako dřív); jméno jako hrdina 1 v produkci
const FALLBACK_HERO = {
    id: 1,
    name: 'Fire Mage',
    ability_name: 'Fireblast',
    ability_description: 'Deal 2 damage to enemy hero',
    ability_cost: 2,
    image: 'mage'
};

// Rub karet, dokud databáze ruby nezná
const DEFAULT_CARD_BACK = { id: null, slug: 'sanctum-seal', name: 'Sanctum Seal', rarity: 'common' };

// Záložní balíček, když hráč nemá aktivní balíček nebo ho nejde načíst: Starter Deck
// z migrace a20 (15 karet po 2 kusech), hodnoty karet z uloženého katalogu
const STARTER_DECK = [
    'Nimble Sprite', 'Shield Bearer', 'Mana Wyrm', 'Mana Siphon', 'Lightning Bolt', 'Water Elemental',
    'Arcane Guardian', 'Defensive Scout', 'Arcane Intellect', 'Healing Touch', 'Glacial Burst',
    'Fire Elemental', 'Arcane Protector', 'Fireball', 'Earth Golem'
];

function starterDeck(catalog = snapshotCatalog) {
    const cards = STARTER_DECK.map(name => ({ ...catalog.byName.get(name), quantity: 2 }));
    return { id: null, name: 'Starter Deck', source: 'starter_fallback', problem: null, total: 30, cards };
}

function createLegacyBackend(getClient) {
    const db = () => getClient();

    async function loadProfile(userId) {
        try {
            const { data, error } = await db()
                .from('profiles')
                .select('username, rank, hero_id, heroes (*)')
                .eq('id', userId)
                .single();
            if (error) throw error;
            return data || null;
        } catch (error) {
            console.error('Error loading profile:', error);
            return null;
        }
    }

    async function loadDeck(userId) {
        try {
            const { data: deck, error } = await db()
                .from('decks')
                .select(`
                    id,
                    deck_cards (
                        card_id,
                        quantity,
                        cards (*)
                    )
                `)
                .eq('user_id', userId)
                .eq('is_active', true)
                .single();
            if (error) throw error;
            if (!deck) {
                console.log(`No active deck found for user ${userId}, using the starter deck`);
                return starterDeck();
            }
            const cards = deck.deck_cards.map(({ cards: row, quantity }) => ({ ...row, quantity }));
            const total = cards.reduce((sum, row) => sum + row.quantity, 0);
            return { id: deck.id, name: deck.name || 'Deck', source: 'active', problem: null, total, cards };
        } catch (error) {
            console.error('Error loading player deck:', error);
            return starterDeck();
        }
    }

    const loadoutProvider = {
        async get(userId) {
            const [profile, deck] = await Promise.all([loadProfile(userId), loadDeck(userId)]);
            return {
                ok: true,
                error: null,
                userId,
                username: profile?.username ?? null,
                rank: profile?.rank ?? null,
                hero: profile?.heroes || FALLBACK_HERO,
                cardBack: DEFAULT_CARD_BACK,
                deck
            };
        }
    };

    const profileProvider = {
        async get(userId) {
            const { data, error } = await db().from('profiles').select('*').eq('id', userId).single();
            if (error) throw error;
            return data ? { userId, username: data.username, rank: data.rank } : null;
        }
    };

    const catalogProvider = {
        async getCards() {
            const { data, error } = await db().from('cards').select('*');
            if (error) throw error;
            return data;
        }
    };

    // Výzvy a goldy jednoho hráče (dřívější processRewardsAndChallenges)
    async function applyRewards(playerId, result, isAIGame, winReward) {
        const isWinner = result === 'win';
        const rewards = { gold: isWinner ? winReward : 0, completedChallenges: [], challengeProgress: [] };

        const { data: playerChallenges } = await db()
            .from('player_challenges')
            .select('*, challenge:challenges(*)')
            .eq('player_id', playerId)
            .eq('completed', false);

        for (const pc of playerChallenges || []) {
            let newProgress = pc.progress;
            let progressMade = false;
            // Série výher se ve hrách proti AI nepočítá
            if (isAIGame && pc.challenge.condition_type === 'win_streak') continue;
            switch (pc.challenge.condition_type) {
                case 'win_streak':
                    if (isWinner) {
                        newProgress += 1;
                        progressMade = true;
                    } else {
                        // Prohra i remíza sérii přeruší
                        newProgress = 0;
                    }
                    break;
                case 'games_played':
                    newProgress += 1;
                    progressMade = true;
                    break;
                case 'games_won':
                    if (isWinner) {
                        newProgress += 1;
                        progressMade = true;
                    }
                    break;
            }
            const completed = newProgress >= pc.challenge.condition_value;
            if (completed) {
                rewards.completedChallenges.push({ challengeName: pc.challenge.name, reward: pc.challenge.reward_gold });
            } else if (progressMade) {
                rewards.challengeProgress.push({
                    challengeName: pc.challenge.name,
                    currentProgress: newProgress,
                    targetProgress: pc.challenge.condition_value
                });
            }
            await db()
                .from('player_challenges')
                .update({ progress: newProgress, completed })
                .eq('player_id', playerId)
                .eq('challenge_id', pc.challenge.id);
        }

        let goldBalance = null;
        if (rewards.gold > 0) {
            const { data: currency } = await db()
                .from('player_currency')
                .select('gold_amount')
                .eq('player_id', playerId)
                .single();
            goldBalance = currency.gold_amount + rewards.gold;
            await db()
                .from('player_currency')
                .update({ gold_amount: goldBalance })
                .eq('player_id', playerId);
        }
        return { ...rewards, goldBalance };
    }

    // Statistiky a rank hráče v PvP (dřívější updatePlayerStats); remíza mění jen počet her
    async function updateStats(userId, result) {
        try {
            const { data: profile, error } = await db().from('profiles').select('*').eq('id', userId).single();
            if (error) throw error;
            const delta = result === 'win' ? RANK_CHANGE : result === 'loss' ? -RANK_CHANGE : 0;
            const rankAfter = Math.max(0, profile.rank + delta);
            const { error: updateError } = await db()
                .from('profiles')
                .update({
                    total_games: profile.total_games + 1,
                    wins: profile.wins + (result === 'win' ? 1 : 0),
                    losses: profile.losses + (result === 'loss' ? 1 : 0),
                    rank: rankAfter
                })
                .eq('id', userId);
            if (updateError) throw updateError;
            return { rankBefore: profile.rank, rankAfter, rankDelta: rankAfter - profile.rank };
        } catch (error) {
            console.error('Chyba při aktualizaci statistik hráče:', error);
            return { rankBefore: null, rankAfter: null, rankDelta: null };
        }
    }

    const resultFor = (outcome, side) => (outcome === 'draw' ? 'draw' : outcome === side ? 'win' : 'loss');

    const matchRecorder = {
        async record(result) {
            const summary = {
                gameId: result.gameId,
                mode: result.mode,
                outcome: result.outcome,
                endReason: result.endReason,
                turns: result.turns,
                duplicate: false,
                rewardBlockedReason: null,
                player1: null,
                player2: null
            };
            const side = (playerId, key, extra) => ({
                playerId,
                result: resultFor(result.outcome, key),
                countsForRewards: true,
                rewardBlockedReason: null,
                unlockedCardBacks: [],
                ...extra
            });

            if (result.mode === 'ai') {
                const outcome = resultFor(result.outcome, 'player1');
                const rewards = await applyRewards(result.player1, outcome, true, result.aiReward || 0);
                summary.player1 = side(result.player1, 'player1', rewards);
                return summary;
            }

            // PvP: historie jen pro hry s vítězem (sloupec winner_id dnes nesmí být prázdný)
            if (result.outcome !== 'draw') {
                await db()
                    .from('game_history')
                    .insert([{
                        player_id: result.player1,
                        opponent_id: result.player2,
                        winner_id: result.outcome === 'player1' ? result.player1 : result.player2,
                        game_duration: `${result.durationSeconds} seconds`,
                        player_deck: result.player1Deck,
                        opponent_deck: result.player2Deck,
                        created_at: result.endedAt
                    }]);
            }
            for (const key of ['player1', 'player2']) {
                const playerId = result[key];
                const outcome = resultFor(result.outcome, key);
                const rank = await updateStats(playerId, outcome);
                const rewards = await applyRewards(playerId, outcome, false, 50);
                summary[key] = side(playerId, key, { ...rewards, ...rank });
            }
            return summary;
        }
    };

    return { loadoutProvider, matchRecorder, profileProvider, catalogProvider };
}

module.exports = { createLegacyBackend, starterDeck, DEFAULT_CARD_BACK, FALLBACK_HERO, STARTER_DECK };
