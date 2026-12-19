-- =============================================================================
-- Local test only: the 1.x client and 1.x server flows, exactly as they call the
-- database today (mysteria-game/src/services/*.js, GameManager.js).
-- Run with -v run=<label>; must pass before AND after the "a" migrations.
-- =============================================================================
\set ON_ERROR_STOP 1
\set who 'Old_' :run
SET client_min_messages = notice;

-- ---- registration: auth.signUp (metadata username, no legal) + rpc create_profile ----
SELECT test.new_login(:'who', jsonb_build_object('username', :'who'));
SELECT test.login(:'who');
SET ROLE authenticated;
SELECT test.works('1.x sign-up: create_profile(user_id, user_username, initial_rank)',
                  format('SELECT * FROM public.create_profile(%L::uuid, %L, 1000)', test.u(:'who'), :'who'));
SELECT test.check('1.x sign-up: profile readable, 500 gold, 16 starter cards x2',
       (SELECT count(*) FROM public.profiles WHERE id = test.u(:'who')) = 1
       AND (SELECT gold_amount FROM public.player_currency WHERE player_id = test.u(:'who')) = 500
       AND (SELECT count(*) FROM public.player_cards WHERE player_id = test.u(:'who') AND quantity = 2) = 16);
SELECT test.check('1.x sign-up: active decks after sign-up (0 before a20, 1 Starter Deck after)',
       (SELECT count(*) FROM public.decks WHERE user_id = test.u(:'who') AND is_active)
       = CASE WHEN :'run' = 'before' THEN 0 ELSE 1 END,
       (SELECT string_agg(name || ' active=' || is_active, ', ') FROM public.decks WHERE user_id = test.u(:'who')));

-- ---- deck builder: direct table writes ----
-- (two requests, like deckService.js: insert the deck, then its cards)
SELECT test.works('1.x deck save: insert decks',
  format($q$INSERT INTO public.decks (user_id, name) VALUES (%L::uuid, 'My 1.x deck')$q$, test.u(:'who')));
SELECT test.works('1.x deck save: insert deck_cards',
  format($q$INSERT INTO public.deck_cards (deck_id, card_id, quantity)
            SELECT d.id, c, 2 FROM public.decks d, unnest(ARRAY[1,2,3,4,5,7,8,9,10,11,15,18,32,38,39]) c
            WHERE d.user_id = %L::uuid AND d.name = 'My 1.x deck'$q$, test.u(:'who')));
SELECT test.works('1.x deck save: deactivate all decks',
  format('UPDATE public.decks SET is_active = false WHERE user_id = %L::uuid', test.u(:'who')));
SELECT test.works('1.x deck save: activate the new deck',
  format($q$UPDATE public.decks SET is_active = true WHERE user_id = %L::uuid AND name = 'My 1.x deck'$q$, test.u(:'who')));
SELECT test.check('1.x deck save: exactly one active deck, 30 cards',
       (SELECT count(*) FROM public.decks WHERE user_id = test.u(:'who') AND is_active) = 1
       AND (SELECT sum(dc.quantity) FROM public.deck_cards dc JOIN public.decks d ON d.id = dc.deck_id
            WHERE d.user_id = test.u(:'who') AND d.is_active) = 30);

-- ---- store: rpc purchase_card_pack(p_pack_id, p_user_id) (phase-0 version) ----
SELECT test.check('1.x store: purchase_card_pack returns 3 cards',
       jsonb_array_length(public.purchase_card_pack(1, test.u(:'who'))) = 3);
SELECT test.check('1.x store: gold 500 -> 400',
       (SELECT gold_amount FROM public.player_currency WHERE player_id = test.u(:'who')) = 400);

-- ---- hero choice: profiles.update({hero_id}) ----
SELECT test.works('1.x hero: update profiles.hero_id',
                  format('UPDATE public.profiles SET hero_id = 3 WHERE id = %L::uuid', test.u(:'who')));

-- ---- challenges: insert, get_player_challenges, award_challenge_completion, delete ----
SELECT test.works('1.x challenges: accept by insert',
                  format('INSERT INTO public.player_challenges (player_id, challenge_id, progress, completed) VALUES (%L::uuid, 1, 0, false)', test.u(:'who')));
SELECT test.check('1.x challenges: get_player_challenges lists it',
       (SELECT count(*) FROM public.get_player_challenges(test.u(:'who'))) = 1);
RESET ROLE;
-- (1.x game server, service_role, completes it)
SET ROLE service_role;
UPDATE public.player_challenges SET progress = 3, completed = true WHERE player_id = test.u(:'who') AND challenge_id = 1;
RESET ROLE;
SELECT test.login(:'who');
SET ROLE authenticated;
SELECT test.works('1.x challenges: award_challenge_completion',
                  format('SELECT public.award_challenge_completion(%L::uuid, 1)', test.u(:'who')));
SELECT test.check('1.x challenges: +300 gold',
       (SELECT gold_amount FROM public.player_currency WHERE player_id = test.u(:'who')) = 700);
SELECT test.works('1.x challenges: delete claimed row',
                  format('DELETE FROM public.player_challenges WHERE player_id = %L::uuid AND challenge_id = 1', test.u(:'who')));

-- ---- the hole that stays open until the 2.0 release (owner decision) ----
SELECT test.works('1.x: player can still write own gold directly (closed only by b20)',
                  format('UPDATE public.player_currency SET gold_amount = gold_amount + 0 WHERE player_id = %L::uuid', test.u(:'who')));

-- ---- reads used by the 1.x client ----
SELECT test.check('1.x reads: cards, packs, challenges, heroes, leaderboard, own history',
       (SELECT count(*) FROM public.cards) = 154 AND (SELECT count(*) FROM public.card_packs) = 2
       AND (SELECT count(*) FROM public.challenges) = 5 AND (SELECT count(*) FROM public.heroes) = 6
       AND (SELECT count(*) FROM public.profiles) > 10
       AND (SELECT count(*) FROM public.game_history) = 0);   -- this player has no history
RESET ROLE;
SELECT test.logout();

-- ---- 1.x game server (service_role): history, stats, rewards ----
SET ROLE service_role;
SELECT test.works('1.x server: insert game_history with a winner',
  format($q$INSERT INTO public.game_history (player_id, opponent_id, winner_id, game_duration, player_deck, opponent_deck)
            VALUES (%L::uuid, %L::uuid, %L::uuid, '200 seconds', '[]', '[]')$q$,
         test.u(:'who'), test.u('Alice'), test.u(:'who')));
SELECT test.works('1.x server: update stats and rank',
  format('UPDATE public.profiles SET wins = wins + 1, total_games = total_games + 1, rank = rank + 25 WHERE id = %L::uuid', test.u(:'who')));
SELECT test.works('1.x server: read-modify-write gold reward',
  format('UPDATE public.player_currency SET gold_amount = %s WHERE player_id = %L::uuid',
         (SELECT gold_amount + 50 FROM public.player_currency WHERE player_id = test.u(:'who')), test.u(:'who')));
SELECT test.works('1.x server: loadPlayerDeck select (active deck with cards)',
  format($q$SELECT d.id, dc.quantity, c.* FROM public.decks d JOIN public.deck_cards dc ON dc.deck_id = d.id
            JOIN public.cards c ON c.id = dc.card_id WHERE d.user_id = %L::uuid AND d.is_active$q$, test.u(:'who')));
RESET ROLE;
