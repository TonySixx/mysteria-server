-- =============================================================================
-- Local test only (regression of the independent review, attack 1): between the
-- a-migrations and b20 the old 1.x write permissions are still open (owner
-- decision: they close at the release). A player uses them to fake challenge
-- progress, gold and an equipped legendary back and then calls the 2.0
-- functions. None of that may turn into card backs, gold or claims: the store,
-- the claims and the card-back purchase/equip stay closed until b20, and an
-- equipped back the player does not own is never shown.
-- Run as superuser after 30_new_backend.sql.
-- =============================================================================
\set ON_ERROR_STOP 1
SET client_min_messages = notice;

SET ROLE supabase_auth_admin;
SELECT test.signup20('Mallory');
RESET ROLE;

SELECT test.login('Mallory');
SET ROLE authenticated;
SELECT test.check('attack 1: accepting a challenge works (open before the release)',
       public.accept_challenge(2) ->> 'challengeId' = '2');
SELECT test.works('attack 1: the 1.x hole is still open: own challenge row marked completed',
       $$UPDATE public.player_challenges SET progress = 5, completed = true WHERE player_id = auth.uid() AND challenge_id = 2$$);
SELECT test.raises('attack 1: the FIRST claim of the faked challenge is refused (claims open at b20)',
       $$SELECT public.claim_challenge(2)$$, '42501');
SELECT test.works('attack 1: the 1.x hole is still open: own gold set to 100,000',
       $$UPDATE public.player_currency SET gold_amount = 100000 WHERE player_id = auth.uid()$$);
SELECT test.raises('attack 1: buying packs with that gold is refused (store opens at b20)',
       $$SELECT public.buy_pack(2)$$, '42501');
SELECT test.raises('attack 1: buying a card back with that gold is refused',
       $$SELECT public.buy_card_back(4)$$, '42501');
SELECT test.raises('attack 1: equipping is refused', $$SELECT public.equip_card_back(9)$$, '42501');
SELECT test.works('attack 1: the 1.x hole is still open: legendary back written into the own profile',
       $$UPDATE public.profiles SET card_back_id = 9 WHERE id = auth.uid()$$);
SELECT test.check('attack 1: the 2.0 client still shows the default back as equipped (not owned = not equipped)',
       (public.get_my_card_backs() ->> 'equippedId')::int = 1);
RESET ROLE;

SET ROLE service_role;
SELECT test.check('attack 1: the opponent sees the default back in the match loadout',
       public.get_match_loadout(test.u('Mallory')) #>> '{cardBack,id}' = '1');
RESET ROLE;
SELECT test.check('attack 1: nothing gained: no card back, no claim, no unlock counter, no pack',
       NOT EXISTS (SELECT 1 FROM public.player_card_backs WHERE player_id = test.u('Mallory'))
       AND COALESCE((SELECT daily_challenge_claims FROM public.player_progress WHERE player_id = test.u('Mallory')), 0) = 0
       AND NOT EXISTS (SELECT 1 FROM public.gold_transactions WHERE player_id = test.u('Mallory')
                        AND reason IN ('challenge_reward', 'pack_purchase', 'card_back_purchase')));

-- the game server's capability probe (meta/capabilities.js) must stay side-effect free
SELECT test.put('mr_count', to_jsonb((SELECT count(*) FROM public.match_results)));
SET ROLE service_role;
SELECT test.raises('capability probe: record_match_result(p_mode = capability-probe) -> invalid_argument',
       $$SELECT public.record_match_result('', 'capability-probe', '00000000-0000-0000-0000-000000000000', NULL,
                                           'draw', 'capability-probe', 0, 0, NULL, '[]'::jsonb, '[]'::jsonb)$$,
       'invalid_argument');
RESET ROLE;
SELECT test.check('capability probe: nothing written',
       (SELECT count(*) FROM public.match_results) = (test.get('mr_count'))::bigint);
SELECT test.logout();
