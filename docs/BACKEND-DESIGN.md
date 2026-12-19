# Mysteria 2.0 — backend design (meta systems, security, results)

Status: designed and proven locally on PostgreSQL 15.8 (2026-12-19); revised after the independent review
(`remake-design/handover/review-backend-db.md`, all findings applied in place). Nothing here has been
applied to production. The owner applies the SQL files in the Supabase SQL editor (run-book: §2.1).

Sources: owner decisions relayed in the 2.0 brief; `remake-design/SECURITY-AUDIT.md` (§4 target model);
`remake-design/sql/01_hotfix_security_phase0.sql` (phase 0); the production report
`remake-design/sql/live-schema-2026-12-19.txt` and `live-schema-notes.md` (live = dump +
`db/migrations/20250429_add_new_cards.sql`, PostgreSQL 15.8); `remake-design/PARITY.md` §4–§7;
`remake-design/legal/*`; `docs/PROTOCOL.md`; `GameManager.js` / `server.js` on branch `remake-2.0`.

Where SECURITY-AUDIT §4.7 (card back unlock types) differs from the owner's later decision, the owner's
decision wins (section 5).

---

## 1. Decisions at a glance

| Topic | Decision |
|---|---|
| Where valuable writes happen | Postgres functions (`SECURITY DEFINER`, `search_path = ''`, player = `auth.uid()`), called by the 2.0 client through supabase-js `rpc()`. The game server calls two service-role functions. **No new REST endpoints**; the old ones are removed (section 11). |
| Reads | Direct `select` with RLS (catalogue, own data, public profiles, own history). |
| Economy numbers | In data, not code: `game_rules` (match rewards, rank, anti-abuse) and `card_backs` (prices, unlock thresholds, drop rates). An `UPDATE` in the SQL editor changes them for the next match/purchase. |
| Gold | Changed only by `_gold_change` (one atomic conditional `UPDATE`, never below 0, `CHECK (gold_amount >= 0)`), every change booked in `gold_transactions` (ledger, reconciled at release so ledger sum = balance). |
| Match results | One service-role call `record_match_result` per match; idempotent by game id; locks both players in id order; stats, rank, gold, challenges, unlock progress and history in one transaction. |
| Draw | Real draw: `winner_id NULL`, `draws + 1`, rank unchanged, both get the draw reward (PvP 20, AI 5/10/15). |
| Disconnect | After the 30 s reconnect window: loss for the leaver, normal win for the other player. Both gone: the player whose 30 s ran out first loses (recorded as a normal `disconnect`, §10). |
| Anti-abuse (owner rules) | Decided once per game. **Short game** (surrender/disconnect with `turnNumber < 4`): the player who left takes a normal loss (rank −25, losses +1, total +1, win streak broken) without rewards; the other player gets nothing at all (no rank, no win, no gold, no progress). A short game ended by a hero dying is a normal game. **Same two players**: after 5 counted games in a rolling 24 h further games count for nobody (no rank, no W/L/D, no total, no streak change, no gold, no progress) and are only kept in the history, flagged. **AI**: at most 20 rewarded AI wins per player per rolling 24 h; beyond that AI games give no gold / challenge / unlock progress. Numbers in `game_rules.anti_abuse`. Self-match refused (server and DB). |
| Starter deck | Every new profile gets an active 30-card "Starter Deck" (trigger); backfill for existing players; also the server's fallback list. |
| Card backs | 9 designs, catalogue in `card_backs`, ownership `player_card_backs`, equipped `profiles.card_back_id`, counters `player_progress` (server-computed). |
| Legal acceptance | Authoritative record in `legal_acceptances` (server time, append-only); copy in user metadata as the owner asked. The game server refuses matches without acceptance of the current Terms. |
| Usernames | 3–20 chars `[A-Za-z0-9_-]`, starts with letter/digit, reserved names refused, unique ignoring case; enforced by the DB from the 2.0 release; existing violators renamed and logged. Display names always come from the DB. |
| Lock-down | Ships with 2.0 (`b20`): clients lose every direct write; old functions switched off; default privileges closed; applied to the whole schema from the catalogue and asserted before COMMIT. The store (`buy_pack`), card-back purchase/equip and challenge claims open **only at b20**: before it the 1.x write holes are still open, and together they could be turned into card backs. |
| `delete_player_account` | Stays disabled (phase 0). Deletion on request by e-mail; all new tables cascade (tested). |

---

## 2. Migration files and when to apply them

All in `db/migrations/`. Each file is one transaction (`BEGIN … COMMIT`), idempotent (applied twice in
the tests), commented in plain language, has a commented ROLLBACK section and ends with a read-only
verification grid (`check | ok | detail`; every `ok` must be `t`). Paste a file whole into the SQL editor.

| Order | File | When | Old (1.x) client after it |
|---|---|---|---|
| 0 | `remake-design/sql/01_hotfix_security_phase0.sql` | first (phase 0) | works (a10 refuses to run without it) |
| 1 | `20261219_a10_before-2.0_foundation.sql` | any time before 2.0 | works |
| 2 | `20261219_a20_before-2.0_starter-deck.sql` | any time before 2.0 | works; new and deck-less players see an active "Starter Deck" |
| 3 | `20261219_a30_before-2.0_card-backs.sql` | any time before 2.0 | works |
| 4 | `20261219_a40_before-2.0_accounts-and-legal.sql` | any time before 2.0 | works (1.x sign-ups still use `create_profile`) |
| 5 | `20261219_a50_before-2.0_player-rpcs.sql` | any time before 2.0 | works |
| 6 | `20261219_a60_before-2.0_match-results.sql` | before the 2.0 server is deployed | works (1.x server still writes history/stats directly) |
| 7 | `20261219_a70_before-2.0_leaderboard.sql` (meta engineer) | any time after a60 | works (read-only view) |
| 8 | `20261219_b10_at-2.0-release_usernames.sql` | release window, after the 2.0 deploy | works for reads; a 1.x sign-up with a rule-breaking name fails |
| 9 | `20261219_b20_at-2.0-release_lockdown.sql` | right after b10 | **all writes break** (intended): sign-up, store, deck builder, hero choice; the Challenges panel no longer even loads (`get_player_challenges` is switched off) |
| 10 | `20261219_b30_at-2.0-release_targeting-rebalance.sql` (meta engineer) | release window, with the 2.0 server | works for reads (card texts/numbers change) |

Recommended release sequence: phase 0 → (run `00b_verify_live_structure.sql`, read-only) → a10…a60, a70 →
deploy 2.0 server + 2.0 client together → b10 → b20 immediately → b30. The 2.0 server uses only
service-role functions, which b20 does not touch.

**The 2.0 client before b20.** Reads and the functions of a10–a50 work, except four that open only with
b20: `buy_pack`, `claim_challenge`, `buy_card_back`, `equip_card_back`. Before b20 they answer
`42501` / message `permission denied for function <name>`; the client shows the Store, card-back
purchase/equip and the challenge "Claim" button as **"available at release"** on exactly that error (it
means "not deployed yet", not a bug). Reason (review HIGH-1): before b20 a player can still write their
own challenge rows, gold and profile with the 1.x permissions; with these four functions open that would
turn into rare/epic card backs that b20 could not take back. Accepting challenges, decks, hero, legal and
username functions are open from a50/a40.

### 2.1 Owner run-book

The owner's step-by-step run-book (plain steps for the Supabase SQL editor, what to look at in each
file's grid, what to do on each kind of error, the two read-only previews and the correction template)
is **`remake-design/handover/RUNBOOK-owner-db.md`**. In short:

* Order: phase 0 (done) → a10, a20, a30, a40, a50, a60, a70 (any time before the release) → deploy 2.0
  → b10, b20 (right after b10), b30. Every file is one transaction and safe to run twice.
* After each file every `ok` in its grid is `t`; the numbers to read are in the grid's *info* rows (the
  editor may not show NOTICEs): a10 "existing usernames breaking the 2.0 rules", a20 "Starter Decks
  created by the database", b10 "players renamed by the release clean-up", b20 "equipped card backs put
  back…", "profiles / challenge rows with negative values set to 0…", "reconcile rows…". A row with
  `f` → stop, send the grid (the file itself is committed; running it again is safe).
* Errors: "lock timeout" → nothing changed, run the same file again a minute later (each file waits at
  most 5 s for a table, 60 s per statement; measured ≤ 2 s per file on a 158-profile copy). "current
  transaction is aborted" → run `ROLLBACK;` alone, then the file again. "b20 NOT applied (nothing was
  changed): …" → send the message. The editor's "destructive operation" dialog → "Run this query".
* Preview A (read-only, before b10): who will be renamed and to what. Preview B (read-only, before
  b20): gold and completed challenges written through the 1.x holes — they survive b20; the owner
  decides on a correction (`admin_adjust_gold`, template in the run-book).
* **Capability probe** (contract with the game server, `meta/capabilities.js`): the 2.0 server detects a
  2.0 database by calling `record_match_result` with `p_game_id = ''` and `p_mode = 'capability-probe'`;
  the function answers `invalid_argument` before it reads or locks any table and writes nothing — also
  while b20 or a game session holds the tables (tested in stages 3, 5 and 7 of the harness). Any change to
  the validation order of `record_match_result` must keep this.

**Between phase A (a10…a70) and phase B (b10, b20, b30) the old 1.x holes stay open** — known and
accepted by the owner, the lock-down ships with the 2.0 release: a signed-in player can still write
their own `profiles` row directly (e.g. `rank = 999999` → leaderboard position 1, any username
including markup), `player_currency`, `player_cards`, decks and challenge rows, exactly as with 1.x
today. The phase-0 hotfix (account deletion, other players' gold and heroes) stays in force. The new
2.0 paths that could turn such writes into something new (store, card-back purchase/equip, challenge
claims) stay closed until b20. Impossible values written that way (negative rank/stats/progress) are
set to 0 by b20, and `record_match_result` copes with −2³¹…2³¹−1 in every column it computes with
(tested). After b20 every such direct write answers "permission denied" (tested:
`55_review_attacks_after_release.sql`). Apply b10 + b20 together with the 2.0 deploy, not later.

Rollbacks (commented block at the end of each file, reverse order) leave harmless data behind: the
a10 wallet for a profile without one, a20 deck activations and starter-card top-ups, b10's new names,
b20's reset card backs / zeroed negative values / reconcile rows. The a40 block keeps the trigger on
`auth.users` (only its owner, Supabase's auth service, may drop it; postgres gets "must be owner of
relation users") and turns `handle_new_user` into a no-op instead. The b20 block reopens the 1.x
grants but keeps the three 2.0 sequences closed. Both blocks are run as `postgres` in harness stage 7.

What each file contains:

| File | Objects |
|---|---|
| a10 | phase-0 precondition; `search_path` pinned on the 1.x trigger/helper functions (bodies unchanged; needed when they fire inside `search_path=''` functions); `profiles.draws`; `CHECK gold_amount >= 0`; `gold_transactions` + opening-balance rows + sign-up ledger trigger on `player_currency`; `_gold_change`; `_require_uid`; `username_problem` / `_sanitize_username` / `_pick_username`; `username_changes` |
| a20 | card-id drift guard (15 ids must have the expected names, no legendary); `starter_deck_cards()`; `deck_problem(deck)`; `give_starter_deck`; `ensure_active_deck`; trigger `create_starter_deck_trigger`; `starter_decks_created` (every deck the database created, for the rollback); backfill |
| a30 | `card_backs` (+ seed of 9, `CHECK card_backs_unlock_rule_shape` via `_card_back_rule_ok`), `player_card_backs`, `profiles.card_back_id`, `player_progress` (+ rows for existing players); `_card_back_json`, `_effective_card_back_id` (equipped if owned or default, else the default), `_grant_card_back`, `_evaluate_card_back_unlocks`, `_roll_pack_card_back`; RPC `get_my_card_backs`; `buy_card_back`, `equip_card_back` (EXECUTE granted by b20) |
| a40 | `legal_documents` (terms 1.0, privacy 1.0 current), `legal_acceptances`; `handle_new_user` + trigger `on_auth_user_created` on `auth.users` (created only if missing; skipped with a WARNING if not permitted); `_create_profile`, `_record_acceptance`, `_legal_status`, `_account_json`; RPCs `ensure_my_profile`, `accept_terms`, `check_username`, `set_username` |
| a50 | `card_packs.card_count`, `card_packs.guaranteed_rarity` (+ CHECKs incl. `rarity_distribution` via `_pack_distribution_ok`), `_pack_cards`; RPCs `get_my_challenges`, `accept_challenge`, `save_deck`, `delete_deck`, `set_active_deck`, `set_hero`; `buy_pack`, `claim_challenge` (EXECUTE granted by b20); `_reset_expired_challenges` |
| a60 | `game_rules` (`CHECK game_rules_value_shape` via `_game_rule_ok`), `match_results` (+ hero per player); `game_history.winner_id` nullable + `game_id`, `end_reason`, `turns`, `excluded_reason`; `_rule`, `_add_capped`, `_reset_win_streak`, `_apply_challenge_progress`; service functions `record_match_result`, `get_match_loadout`, `admin_adjust_gold`, `grant_card_back`; client RPC `get_my_match_history` |
| b10 | renames rule-breaking and case-duplicate usernames (oldest keeps the name; logged as `policy_cleanup`), `CHECK (username_problem(username) IS NULL)`, unique index on `lower(username)`, drops duplicate `unique_username` / `idx_profiles_username` |
| b20 | drops every policy on the 11 1.x tables (and any non-SELECT policy anywhere) and creates read-only ones; from the catalogue: every table/view/column loses client writes, SELECT only where listed; every function loses EXECUTE for PUBLIC, anon/authenticated keep it only on the client lists (or `[client:…]` marker, §6); drops the broken overload `purchase_card_pack(uuid, integer)`; grants `buy_pack`, `claim_challenge`, `buy_card_back`, `equip_card_back`; resets equipped backs the player does not own; sets negative rank / wins / losses / draws / games / challenge progress (only possible through the 1.x holes) to 0; closes postgres' default privileges; ledger reconcile; asserts the result before COMMIT |

Every new table is created with RLS on and `REVOKE ALL … FROM PUBLIC, anon, authenticated` (production's
default privileges would otherwise give anon full rights); every new function revokes `EXECUTE` from
`PUBLIC, anon, authenticated, service_role` and grants exactly one role.

---

## 3. Data model changes

### 3.1 New tables

| Table | Key | Columns (beyond key) | Written by | Client read |
|---|---|---|---|---|
| `gold_transactions` | `id` identity | `player_id` → profiles CASCADE, `delta` (≠0), `balance_after` (≥0), `reason` (`opening_balance`, `signup`, `pack_purchase`, `card_back_purchase`, `challenge_reward`, `match_reward`, `admin`, `reconcile`), `ref` (pack/back/challenge/game id, note), `created_at`; unique `(player_id, ref)` where `reason='match_reward'` | `_gold_change`, sign-up trigger, a10/b20 | own rows |
| `username_changes` | `id` identity | `player_id` CASCADE, `old_username`, `new_username`, `reason` (`signup_adjusted`, `user_rename`, `policy_cleanup`, `admin`), `changed_at` | functions, b10 | none |
| `card_backs` | `id smallint` | `slug` unique, `name`, `rarity`, `unlock_type` (`default`, `gold`, `challenge`, `pack_drop`, `milestone`), `price_gold` (only for `gold`), `unlock_rule jsonb`, `description`, `sort_order`, `is_active` | migrations / SQL editor | everyone |
| `player_card_backs` | `(player_id, card_back_id)` | `unlocked_at`, `source` (`purchase`, `challenge`, `pack_drop`, `milestone`, `grant`) | functions | own rows |
| `player_progress` | `player_id` CASCADE | `daily_challenge_claims`, `weekly_challenge_claims`, `total_challenge_claims`, `pack_gold_since_back_drop`, `hard_ai_wins`, `updated_at` | functions | own row |
| `legal_documents` | `(document, version)` | `published_at`, `is_current` (one current per document) | SQL editor | everyone |
| `legal_acceptances` | `id` identity | `user_id` → profiles CASCADE, `terms_version`, `privacy_version`, `age_confirmed` (must be true), `source` (`registration`, `login_prompt`), `accepted_at` (server time) | functions only (append-only) | own rows |
| `game_rules` | `key` | `value jsonb`, `description` | SQL editor | everyone |
| `match_results` | `game_id text` | `mode` (`pvp`,`ai`), `player1_id`, `player2_id` (NULL for AI) → profiles CASCADE, `ai_difficulty`, `outcome` (`player1`,`player2`,`draw`), `end_reason` (`heroDefeated`,`surrender`,`disconnect`), `turns`, `duration_seconds`, `player1_counted`, `player2_counted` (stats/rank changed), `player1_rewarded`, `player2_rewarded` (gold/progress given), `reward_block_reason` (`short_game`, `same_opponent_cap`, `ai_daily_cap`), `player1_hero_id`, `player2_hero_id` (hero when the result was recorded; match history), `summary jsonb`, `created_at`; checks: PvP needs two different players, AI needs a difficulty, a draw only by `heroDefeated` | `record_match_result` | none |
| `starter_decks_created` | `deck_id` → decks CASCADE | `player_id` → profiles CASCADE, `created_at` | `give_starter_deck` | none |

### 3.2 Changed tables

| Table | Change | Default / effect |
|---|---|---|
| `profiles` | `+ draws int NOT NULL DEFAULT 0 CHECK ≥0`; `+ card_back_id smallint NOT NULL DEFAULT 1 → card_backs`; b10: `CHECK (username_problem(username) IS NULL)`, unique index `lower(username)`, drop `unique_username`, `idx_profiles_username` | `total_games = wins + losses + draws` from 2.0 on |
| `player_currency` | `CHECK (gold_amount >= 0)` (validated; live has no negative balance); trigger `wallet_created_ledger_trigger` | |
| `game_history` | `winner_id` nullable (NULL = draw); `+ game_id text` (unique when set), `+ end_reason`, `+ turns`, `+ excluded_reason` (`short_game`, `same_opponent_cap`: the game did not count normally) | 1.x rows keep NULL in the new columns |
| `card_backs`, `game_rules` | `CHECK` on the shape of `unlock_rule` / `value` (a typo in a tuning `UPDATE` is refused instead of breaking purchases or matches) | |
| `profiles` triggers | `+ create_starter_deck_trigger` AFTER INSERT (fires after `add_starter_cards_trigger` and `create_player_currency_trigger`: AFTER triggers fire in name order) | never raises |
| `auth.users` | `+ on_auth_user_created` AFTER INSERT → `handle_new_user()` | never raises; acts only on 2.0 sign-ups |

Unchanged 1.x functions get only `SET search_path = public` (a10). Their bodies stay; b20 revokes client
EXECUTE on them.

---

## 4. Starter deck

* List (single source: `public.starter_deck_cards()`): 2 × each of 5 Nimble Sprite, 2 Shield Bearer,
  15 Mana Wyrm, 38 Mana Siphon, 8 Lightning Bolt, 3 Water Elemental, 32 Arcane Guardian, 39 Defensive
  Scout, 10 Arcane Intellect, 9 Healing Touch, 11 Glacial Burst, 1 Fire Elemental, 45 Arcane Protector,
  7 Fireball, 4 Earth Golem = 30 cards, all from the sign-up collection (16 cards × 2; only Arcane
  Explosion 18 is left out). No legendary. a20 stops with an error if any of these ids has another name
  on production.
* New profile → trigger → `ensure_active_deck`: the deck is created and activated. Wrapped in an
  exception block: a failure logs a WARNING and the sign-up continues.
* Backfill (a20, idempotent): for every profile without an active deck — activate the newest *playable*
  deck (`deck_problem IS NULL`: exactly 30, ≤2 copies, ≤1 per legendary, every copy owned), else create
  the Starter Deck. Production numbers: 63 players without decks + 4 with decks but none active. Local
  result: `activated_existing=1, already_active=2, created_starter=13`; second run `already_active=16`.
* Accounts older than the sign-up-cards trigger get exactly the missing starter copies topped up
  (never lowered), so the Starter Deck is always playable.
* Invariant from then on: every player has exactly one active, playable deck (`delete_deck` re-applies it).
* Server fallback: `get_match_loadout` returns the starter list (`deck.source = 'starter_fallback'`,
  `deck.problem = <code>`) if the active deck is not playable. `GameManager.createDefaultDeck()` is deleted.

---

## 5. Card backs

### 5.1 Catalogue (seeded by a30; numbers live in `card_backs`)

| id | slug | Name | Rarity | Unlock (exact rule) | Visual concept (Arcane Sanctum) | Animation |
|---|---|---|---|---|---|---|
| 1 | `sanctum-seal` | Sanctum Seal | common | Everyone (default, owned implicitly) | The evolution of today's back: Deep Violet `#24184F` field, Old Bronze `#9C6A24` double ring, Gilded Gold `#F2C14E` eight-point rune seal with the central eye, thin Moonstone filigree corners. | static (gloss/normal map only) |
| 2 | `moonstone-ward` | Moonstone Ward | common | Store, **400 gold** | A pale Moonstone `#AEB6D6` crescent cradling a ward circle engraved into Void Indigo `#120F2E`, printed star motes, silver `#C9D3E6` frame. | static |
| 3 | `frostglass-lattice` | Frostglass Lattice | common | Store, **600 gold** | A hexagonal crystal lattice in Mana Cyan `#57D4FF` over Deep Violet, frosted bevelled facets, silver frame (nod to the Frost Mage). | static |
| 4 | `ember-sigil` | Ember Sigil | common | Store, **800 gold** | A stylised flame sigil in Gilded/Halo Gold `#FFE9A8` on dark bronze leather with ember-orange inlays and an engraved rune ring (nod to the Fire Mage). | static |
| 5 | `ley-line-conduit` | Ley-Line Conduit | rare | Claim the reward of a **daily** challenge **7 times** (counted from a30 on) | A slate rune tablet crossed by Arcane Teal `#2EE6D6` ley lines meeting in a central node; Sapphire `#3D8BFF` rim. | one layer: a ley pulse travels along the lines every ~4 s (scrolling emissive mask) |
| 6 | `astral-astrolabe` | Astral Astrolabe | rare | Claim the reward of a **weekly** challenge **4 times** | Brass astrolabe rings (Old Bronze/Gilded Gold) over a Void Indigo starfield with constellation lines; Sapphire rim. | one layer: the rings turn slowly at different speeds |
| 7 | `amethyst-eclipse` | Amethyst Eclipse | epic | Pack drop: **2 %** per Basic pack, **6 %** per Premium pack; **guaranteed** once **7,500 gold** were spent on packs since the last epic-back drop; the drop is a random epic back the player does not own | A dark moon eclipsing a Hex Magenta `#E83FCB` / Amethyst `#A64DFF` sun, corona of runes; Amethyst rim. | corona flare + drifting star-mote particles + holographic sheen on tilt |
| 8 | `phoenix-pyre` | Phoenix Pyre | epic | same as 7 | A Gilded Gold phoenix with spread wings rising from a violet-and-ember pyre; Amethyst rim. | flickering flame feathers (noise/flipbook) + rising ember particles + foil sheen |
| 9 | `crown-of-the-sanctum` | Crown of the Sanctum | legendary | **100 wins against the Hard AI** (counted from a60 on); never for sale | The Sanctum's crown floating above a rotating rune circle, layered depth, Halo Gold god-rays, Sun Gold `#FFC93C` rim. | everything: parallax depth layers, god-rays, rotating rune ring, rising motes, full foil, a shock-ring pulse every ~6 s |

Animation tiers: common static · rare one animated layer · epic + particles + holographic sheen ·
legendary + parallax, god-rays, pulse. Low quality tier: every back renders as its static texture plus
the rarity rim glow (no particles, no bloom). The renderer picks assets by `slug`; unknown slug →
`sanctum-seal`.

Why these numbers (economy: packs 100/300, AI win 15/25/40, PvP win 50, daily challenge 100/day,
weekly 300 + 500/week): a common back costs 4–8 Basic packs, i.e. 2–4 days of casual play. Rare backs need
at least 7 days (daily) or 2 weeks (two weekly challenges) of real play. An epic back costs ~5,000 gold
of packs on average (Premium: 1/0.06 ≈ 17 packs; Basic: 50 packs) and at most 7,500 (pity), i.e. ~2–4
weeks, and arrives as a surprise while the player is buying packs anyway. The legendary takes roughly
15–25 hours of games against the strongest AI.

Cheese resistance: purchases and drops are paid with server-held gold; challenge claims require
completed challenges, which only rewarded games move (minimum length, same-opponent cap, 20 rewarded AI
wins a day); Hard-AI wins cannot be traded or surrendered to (the AI never surrenders; a human surrender
is a loss; PvP never counts); difficulty and outcome come from the server; counters are writable by no
client; purchases and claims open only at b20, when the 1.x write permissions are gone; an equipped back
counts only if owned (`_effective_card_back_id`; b20 resets the rest).

### 5.2 Unlock evaluation

* `buy_card_back` (gold): wallet row locked, ownership inserted (`already_owned` if present), gold
  deducted atomically (`not_enough_gold` rolls the grant back).
* Pack drop: `buy_pack` → after paying → `_roll_pack_card_back(player, pack, price)`: pool = active
  `pack_drop` backs not owned; empty pool → nothing counted; else `pack_gold_since_back_drop += price`;
  drop if `random() < chance_by_pack[pack]` or counter ≥ `pity_gold`; on drop: grant a random back from the
  pool and reset the counter. Returned in `buy_pack().cardBack`.
* Challenge backs: `claim_challenge` increments `daily_/weekly_/total_challenge_claims` by the challenge's
  `reset_period`, then `_evaluate_card_back_unlocks`; new backs in `claim_challenge().unlockedCardBacks`.
* Legendary: `record_match_result` increments `hard_ai_wins` for a rewarded AI win at difficulty `hard`,
  then evaluates; new backs in the per-player result (`unlockedCardBacks`) → `rewardEarned`.
* `unlock_rule` shapes: `{"type":"challenge_claims","reset_period":"daily"|"weekly"|null,"count":N}`,
  `{"type":"hard_ai_wins","count":N}`, `{"type":"pack_drop","chance_by_pack":{"1":0.02,"2":0.06},"pity_gold":7500}`
  (`count` a whole number ≥ 1, chances 0..1, `pity_gold` whole or null — enforced by a CHECK constraint).
  Unlocks are evaluated against the counters, so lowering a threshold grants the back at the player's
  next claim/match.

---

## 6. Access control in the 2.0 end state (after b20)

| Table | anon | authenticated (RLS rows) | writes |
|---|---|---|---|
| `profiles` | SELECT all | SELECT all (public profile, leaderboard) | functions only |
| `player_currency` | – | SELECT own | functions |
| `player_cards` | – | SELECT own | `buy_pack`, starter top-up |
| `decks`, `deck_cards` | – | SELECT own | `save_deck`, `delete_deck`, `set_active_deck`, triggers |
| `player_challenges` | – | SELECT own | `accept/claim_challenge`, `get_my_challenges` (resets), `record_match_result` |
| `game_history` | – | SELECT where player or opponent | `record_match_result` (1.x server: direct, service_role) |
| `cards`, `card_packs`, `challenges`, `heroes`, `card_backs`, `game_rules`, `legal_documents` | SELECT | SELECT | SQL editor only |
| `leaderboard` (view, a70) | SELECT | SELECT | – (`security_invoker`: reads `profiles` with the reader's rights, so it never shows more than `profiles`) |
| `player_card_backs`, `player_progress`, `gold_transactions`, `legal_acceptances` | – | SELECT own | functions |
| `match_results`, `username_changes`, `starter_decks_created` | – | – (own games through `get_my_match_history`) | functions |

* Policies are SELECT-only, `TO anon, authenticated` or `TO authenticated`, written with
  `(SELECT auth.uid())` (evaluated once per query).
* Table grants: SELECT only; no column-level grant; no sequence usable; anon EXECUTE only on
  `check_username`, `username_problem`; authenticated EXECUTE exactly on the 17 client functions of
  section 7.2. b20 applies this from the catalogue (every table, view, column, sequence and function in
  `public`, whichever migration created it) and checks it before COMMIT; every client-readable view must
  be `security_invoker`.
* **Client writes go only through checked functions.** After b20 no client role can write any table;
  every change is a `SECURITY DEFINER` function that takes the player from `auth.uid()` and validates
  its input. This satisfies the owner's "the server side is the only writer": the database functions are
  the server side for meta data; the game server writes match results through `record_match_result`.
* **Other migrations' client objects** (convention): a function or table/view another migration adds for
  the 2.0 client stays open after b20 only if its `COMMENT` starts with `[client:anon]` (anon and
  players) or `[client:authenticated]` (players only) **and** that migration grants it explicitly.
  Everything else loses anon/authenticated access at b20. b20's own list already includes the
  `leaderboard` view of a70.
* `ALTER DEFAULT PRIVILEGES FOR ROLE postgres` (public: tables, sequences, functions) no longer grants to
  anon/authenticated, and new postgres functions no longer get PUBLIC EXECUTE. Future migrations must
  grant explicitly. (`supabase_admin`'s defaults cannot be changed by postgres; irrelevant while
  migrations run as postgres.)
* `service_role` (game server) bypasses RLS and keeps table rights; it is given EXECUTE on the four
  service functions.
* Before b20 the 1.x tables keep their 1.x policies (players can still write gold, cards, rank —
  owner decision: closed with the release).

---

## 7. Client contract (2.0 client data layer)

### 7.1 Errors

All functions raise `RAISE EXCEPTION '<code>'`. Through PostgREST/supabase-js the error is
`{ code: 'P0001', message: '<code>', details: '<human text or null>', hint }` (HTTP 400). Map on
`message`. Privilege errors: `code '42501'` (HTTP 401 anon / 403 authenticated), message
`permission denied for …`; `not_signed_in` also uses `42501`. **Before b20**, `buy_pack`,
`claim_challenge`, `buy_card_back` and `equip_card_back` answer `42501` /
`permission denied for function <name>`: show "available at release", not an error.

| Code | Raised by |
|---|---|
| `not_signed_in` | every client RPC without a session (`auth.uid()` NULL) |
| `profile_missing` | `accept_terms`, `set_hero`, `set_username` → call `ensure_my_profile` first |
| `unknown_pack`, `not_enough_gold`, `pack_unavailable` | `buy_pack`; `not_enough_gold` also `buy_card_back` |
| `unknown_challenge`, `already_accepted`, `not_claimable` | `accept_challenge`, `claim_challenge` |
| `deck_name_invalid`, `invalid_cards`, `unknown_card`, `too_many_copies`, `legendary_limit`, `deck_size`, `card_not_owned`, `deck_limit`, `deck_not_found` | `save_deck`; `set_active_deck` (`deck_not_found` + the deck_problem codes); `delete_deck` (`deck_not_found`). `invalid_cards`: not an array, more than 100 entries, an entry without a numeric `cardId`/`quantity`, a non-whole number (`2.0` is fine, `1.5` / `"2"` are not), a quantity above 1000 |
| `gold_limit` | (service functions only) a credit that would take a balance past 2,147,483,647; `record_match_result` caps the reward instead of raising |
| `unknown_hero` | `set_hero` |
| `unknown_card_back`, `not_purchasable`, `already_owned`, `not_owned` | `buy_card_back`, `equip_card_back` |
| `legal_version_mismatch`, `age_not_confirmed` | `accept_terms` |
| `required`, `too_short`, `too_long`, `invalid_characters`, `reserved`, `taken`, `rename_too_soon` | `set_username` (same codes as `check_username().problem`) |

### 7.2 Client RPCs (role `authenticated`; player = `auth.uid()`)

| Function (supabase-js `rpc(name, args)`) | Returns | Notes |
|---|---|---|
| `ensure_my_profile()` | `{ profile: { id, username, rank, totalGames, wins, losses, draws, heroId, cardBackId, createdAt }, gold, legal: <legal>, created, usernameAdjusted }` | Call after every sign-in/session restore. Creates a missing profile (username from sign-up metadata, adjusted to the rules), mirrors an acceptance stored in `user_metadata.legal` (current versions, `age_confirmed: true`) into `legal_acceptances`. Idempotent. |
| `accept_terms({ p_terms_version, p_privacy_version, p_age_confirmed })` | `<legal>` | Login prompt. Versions must be the current ones. |
| `check_username({ p_username })` (also anon) | `{ username, available, problem }` | Registration form. |
| `set_username({ p_username })` | `{ username }` | One player rename per 30 days. |
| `buy_pack({ p_pack_id })` — **from b20** | `{ packId, cards: [{ id, name, mana_cost, attack, health, effect, image, rarity, type, isNew, owned }], goldBalance, cardBack: { id, slug, name, rarity } \| null }` | Card keys as 1.x `purchase_card_pack` plus `isNew`, `owned`. |
| `get_my_challenges()` | rows `{ challenge_id, player_id, progress, completed, last_reset, reward_claimed, challenge_name, challenge_description, challenge_reward, challenge_condition_type, challenge_condition_value, challenge_reset_period, resets_at }` | Same columns as 1.x `get_player_challenges` + `resets_at`; applies expired resets first. |
| `accept_challenge({ p_challenge_id })` | `{ challengeId, progress: 0, completed: false }` | |
| `claim_challenge({ p_challenge_id })` — **from b20** | `{ challengeId, gold, goldBalance, unlockedCardBacks: [back] }` | Pays once. Daily/weekly rows stay claimed until reset; one-off rows are deleted (can be accepted again, as in 1.x). |
| `save_deck({ p_deck_id: uuid \| null, p_name, p_cards: [{ cardId, quantity }], p_make_active?: false })` | `{ deckId, isActive }` | Atomic replace. Name 1–40 chars; exactly 30; ≤2 copies, ≤1 legendary; ≤ owned; ≤20 decks; ≤100 entries, whole numbers. New deck becomes active if `p_make_active` or no active deck. |
| `delete_deck({ p_deck_id })` | `{ deletedId, activeDeckId }` | Deleting the active deck activates the newest playable one, or creates a Starter Deck. |
| `set_active_deck({ p_deck_id })` | `{ activeDeckId }` | Only playable decks. |
| `set_hero({ p_hero_id })` | `{ heroId }` | |
| `get_my_card_backs()` | `{ equippedId, backs: [{ id, slug, name, rarity, unlockType, priceGold, description, owned, unlockedAt, source, progress: { current, target } \| null }] }` | Catalogue + ownership + progress in one call. `equippedId` is the back actually shown: the equipped one if owned (or the default), else the default (same in `ensure_my_profile().profile.cardBackId` and the match loadout). |
| `buy_card_back({ p_card_back_id })` — **from b20** | `{ cardBack, goldBalance }` | |
| `equip_card_back({ p_card_back_id })` — **from b20** | `{ equippedId }` | |
| `username_problem({ p_username })` (also anon) | `null` or code | Pure rule check (no uniqueness). |
| `get_my_match_history({ p_page?: 1, p_size?: 20 })` | see below | The caller's own recorded games (PvP and AI), newest first; `p_size` capped at 50. Open from a60 (read-only). |

`get_my_match_history` returns:

```jsonc
{ "page": 1, "size": 20, "total": 137,
  "games": [ {
    "gameId": "…", "playedAt": "2026-12-19T18:02:11.5+00:00",   // when the result was recorded
    "mode": "pvp",                    // 'pvp' | 'ai'
    "aiDifficulty": null,             // AI games: 'easy' | 'medium' | 'hard'
    "opponentId": "…", "opponentUsername": "Trinity", "opponentHeroId": 1,   // all null in AI games
    "heroId": 6,                      // own hero (heroes as when the result was recorded)
    "result": "win",                  // from the caller's side: 'win' | 'loss' | 'draw'
    "endReason": "surrender",         // 'heroDefeated' | 'surrender' | 'disconnect' (a draw: result 'draw', endReason 'heroDefeated')
    "turns": 3, "durationSeconds": 300,
    "rankBefore": 1025, "rankAfter": 1025, "rankDelta": 0, "gold": 0,
    "countsForStats": false, "countsForRewards": false,
    "rewardBlockedReason": "opponent_left_early",   // this player, as in §9.3
    "excludedReason": "short_game",                 // the game: null | 'short_game' | 'same_opponent_cap' | 'ai_daily_cap'
    "unlockedCardBacks": [ { "id": 9, "slug": "crown-of-the-sanctum", "name": "Crown of the Sanctum", "rarity": "legendary" } ]
  } ] }
```

Of the opponent only the public username and hero are returned (never their gold, rank change or
summary). Games recorded by the 1.x server (only in `game_history`) are not included; the visible PvP
history of 1.x stays readable directly (§7.3).

`<legal>` = `{ accepted, termsVersion, privacyVersion, acceptedAt, currentTermsVersion,
currentPrivacyVersion, needsAcceptance }`. Only a new Terms version forces re-acceptance; a Privacy
Policy change is a notice (`privacy_version_seen` in metadata, as `registration-consent.md` §3).

### 7.3 Direct reads that stay

`cards`, `card_packs`, `challenges`, `heroes`, `card_backs`, `game_rules`, `legal_documents` (all);
the `leaderboard` view (a70; it shows `profiles.card_back_id` as stored — between a30 and b20 that can be a
back the player wrote without owning it, b20 resets those to the default);
`profiles` (leaderboard / public profile: `username, rank, wins, losses, draws, total_games, hero_id,
card_back_id`); own `player_currency`, `player_cards` (with `card:cards(*)`), `decks` + `deck_cards`,
`player_challenges`, `game_history` (with the two profile joins as today; `winner_id NULL` = draw; use
`end_reason`, `turns`), `player_card_backs`, `player_progress`, `gold_transactions`, `legal_acceptances`.

**Store: pack contents and odds** come from `card_packs` (a50), never from client constants:

| Column | Meaning |
|---|---|
| `price` | gold per pack |
| `card_count` | cards per pack (1–10; today 3) |
| `guaranteed_rarity` | rarity of the first card (`common`…`legendary`), `null` = no guaranteed card (today Basic → `rare`, Premium → `epic`) |
| `rarity_distribution` | `{ rarity: weight }` for the other `card_count − 1` cards (all `card_count` if no guarantee); odds of a rarity per card = weight / sum of weights (Basic `{"common":60,"uncommon":25,"rare":7,"epic":5,"legendary":3}`) |

`buy_pack` draws exactly by these columns (same draws as the 1.x `generate_pack_cards` with today's
values); a pack whose rarity has no card answers `pack_unavailable` and charges nothing. The database
refuses malformed values (CHECK constraints).

### 7.4 Mapping of the client's TRANSITIONAL calls (`mysteria-game/src/data/supabase/services.ts`)

| Today | 2.0 |
|---|---|
| `auth.signUp` with `{ username, legal, privacy_version_seen }` | unchanged (the trigger creates profile + acceptance); then `ensure_my_profile()` |
| `auth.acceptLegal` = `updateUser({ legal })` | `accept_terms(...)` (authoritative), then `updateUser` for the metadata copy |
| `profiles.update({ hero_id })` | `set_hero` |
| `purchase_card_pack(p_pack_id, p_user_id)` | `buy_pack(p_pack_id)` |
| `get_player_challenges(p_player_id)` | `get_my_challenges()` |
| `player_challenges.insert` / `award_challenge_completion` / row delete | `accept_challenge` / `claim_challenge` |
| deck table writes, `setActiveDeck` updates | `save_deck`, `delete_deck`, `set_active_deck` |
| cosmetics stubs | `get_my_card_backs`, `buy_card_back`, `equip_card_back` |
| `MatchRecord.won = winner_id === me` | add `draw = winner_id === null` |

---

## 8. Accounts, usernames, legal acceptance

* **Sign-up (2.0)**: `auth.signUp(email, password, { data: { username, legal: { terms_version,
  privacy_version, age_confirmed, accepted_at, source: 'registration' }, privacy_version_seen } })`.
  `on_auth_user_created` → `handle_new_user`: if metadata has a `legal` object → `_create_profile`
  (requested name if allowed and free ignoring case, else the closest allowed free name, logged as
  `signup_adjusted`) → profile triggers give 16 starter cards × 2, 500 gold (+ ledger row), active Starter
  Deck → `_record_acceptance` (only if versions are current and `age_confirmed` is `true`). Two separate
  exception blocks: malformed metadata never blocks the sign-up (tested).
* **1.x sign-ups** (no `legal` in metadata) are left to `create_profile`, unchanged until b20.
* **Failed / old logins without profile** (2 on production): no backfill; `ensure_my_profile` creates
  the profile at their next 2.0 sign-in.
* **Why the DB table and not the JWT/user metadata**: user metadata is writable by the user at any time
  (`auth.updateUser`) and its `accepted_at` is client time. `legal_acceptances` is append-only, has server
  time, and is what the game server checks (via `get_match_loadout`). The metadata copy is kept because
  the owner asked for it and the client uses it for display. If the trigger on `auth.users` cannot be
  created (privilege on production unverified), a40 prints a WARNING and `ensure_my_profile` does the
  same work at first sign-in.
* **Usernames**: `username_problem(name)` returns NULL (allowed) or the first failing rule, in this
  order (the 2.0 client validator mirrors it exactly):
  1. `required` — NULL or empty;
  2. `too_short` / `too_long` — fewer than 3 / more than 20 characters;
  3. `invalid_characters` — not `^[A-Za-z0-9][A-Za-z0-9_-]*$` (ASCII letters and digits, `_`, `-`; first
     character a letter or digit);
  4. `reserved` — (a) the **whole** name, lower-cased with every digit, `_` and `-` removed, is one of:
     admin, administrator, mod, moderator, mysteria, system, support, operator, staff, server, official,
     root, null, undefined, deleted, unknown, ai, bot, computer, ignis, maren, sistermaren, nyx,
     nyxtheseer, borin, borinstonewall, ragna, ragnaironfist, eira, eirafrost (staff/system look-alikes
     and the AI opponents of `game/ai/personalities.js`); or (b) the name with its digits removed,
     lower-cased, **starts with** `admin`, `administrator`, `moderator`, `mysteria` or `official`
     followed by `_` or `-`.
  A short word inside a longer name never counts (changed 2026-12-19 after the re-check: the former
  `ai-…` / `…-ai` affix rule renamed real names such as `Ai-Lin`). Test cases (harness stage 3):
  reserved — `admin`, `Admin1`, `Moderator1`, `Mod_2`, `Mysteria1`, `A_I`, `AI1`, `Bot99`, `Nyx-the-Seer`,
  `Sister_Maren`, `Ragna_Ironfist`, `Admin_Bob`, `Admin1-Bob`, `Mysteria_Team`,
  `Official-News`, `administrator_x` (`_moderator_` is refused earlier, as `invalid_characters`); allowed — `Badminton`, `Nyxie`, `Robot_Wars`, `12345`, `Ai-Lin`,
  `cool-ai`, `AI_Player`, `Kaiser`, `Bob_Admin`, `Supporter`, `Modest`, `Botanist`. Uniqueness ignoring
  case is checked separately.
  b10 renames existing violators with `_sanitize_username`: Latin letters lose their accents
  (Czech, Slovak, Polish, Hungarian, Romanian, Turkish, Nordic, German, French, Spanish, Portuguese:
  `Łukasz→Lukasz`, `Ørjan→Orjan`, `Straße→Strasse`, `Æsir→AEsir`, `Þór→Thor`, `Ștefan Țepeș→Stefan_Tepes`,
  `İstanbul→Istanbul`), spaces and dots become `_`, everything else disappears, no `_`/`-` at either
  end, cut to 20; a name that is then too short or taken gets `_NNNN`, one with nothing left (Cyrillic,
  CJK, emoji only) or reserved becomes `player_NNNN` (local fixture: `John Doe→John_Doe`,
  `Tomáš→Tomas`, `ab→ab_####`, `admin→player`, `X<b>y</b>→Xbyb`, newer `Merlin→Merlin_####` (older
  `merlin` keeps it), `Ignis→player_####`, `Admin1→player_####`, 33-char name → first 20). The DB then
  refuses violations (CHECK + unique index). Any later change of `username_problem` must come with a
  rename pass (the CHECK would otherwise refuse profile updates of now-invalid names).
* **Deck names** (`save_deck`): 1–40 characters after trimming spaces, none from this explicit
  invisible/control class (Unicode Cc, Cf, Zl, Zp; the 2.0 client refuses a superset, e.g. also the
  astral Cf tag characters, so it never sends a name the database refuses:
  `[\u0000-\u001F\u007F-\u009F\u00AD\u0600-\u0605\u061C\u06DD\u070F\u08E2\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]`,
  locale-independent, unlike `[[:cntrl:]]`) → `deck_name_invalid`. Accents, other scripts and single
  emoji are allowed; emoji joined into one picture with U+200D (👨‍👩‍👧, 🏳️‍🌈) and text using U+200C
  (e.g. Persian) are refused, because those joiners are Cf. The pattern needs
  `standard_conforming_strings = on` (default on Postgres, Supabase and PostgREST).
  The HTML-in-username XSS vector disappears with b10 (no `<`, `>`, `&`, quotes possible); the server must
  still escape (section 11).
  **Markup in usernames, step by step** (security review 2026-12-19): from a10 every name set through a
  2.0 function (sign-up trigger, `ensure_my_profile`, `set_username`) passes `username_problem` —
  only ASCII letters, digits, `_`, `-`, 3–20 characters, so no markup, no control characters, no
  spaces. Until b10/b20 the 1.x direct `UPDATE profiles SET username` still accepts anything (known,
  accepted: closed with the release); b10 renames the existing violators (logged in `username_changes`)
  and adds `CHECK profiles_username_rules`, after which no write path — functions, SQL editor, service
  role — can store such a name; b20 removes the direct write itself. No extra migration step needed.

---

## 9. Game server contract

### 9.1 Authentication (server.js)

* Verify the Supabase access token with `jose`: if the project uses JWT signing keys, `jwtVerify(token,
  createRemoteJWKSet(new URL(`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`)), { issuer:
  `${SUPABASE_URL}/auth/v1`, audience: 'authenticated', algorithms: ['ES256','RS256'] })`; with the legacy
  shared secret `algorithms: ['HS256']` and `SUPABASE_JWT_SECRET`. Require `role === 'authenticated'`
  and `sub`. **No fallback secret**: the process refuses to start if neither is configured.
* `socket.userId = payload.sub`. The handshake `userId`/`username` are ignored (a mismatch is no longer
  an error, just unused). Display names come from `get_match_loadout`.

### 9.2 `get_match_loadout(p_user_id uuid) → jsonb` (service_role)

```jsonc
{ "ok": true, "error": null,               // or false + "profile_missing" | "legal_acceptance_required"
  "userId": "…", "username": "Neo", "rank": 1000,
  "hero": { "id": 1, "name": "Fire Mage", "ability_name": "…", "ability_description": "…", "ability_cost": 2, "image": "…" },
  "cardBack": { "id": 2, "slug": "moonstone-ward", "name": "Moonstone Ward", "rarity": "common" },
  "deck": { "id": "…" | null, "name": "…", "source": "active" | "starter_fallback", "problem": null | "<deck_problem code>" | "no_active_deck",
            "total": 30, "cards": [ { /* cards row */ "id": 7, "name": "Fireball", …, "quantity": 2 } ] },
  "legal": { /* <legal> */ } }
```

Call it for both players before creating a game (`joinGame` before queueing, `startAIGame` before the AI
game). `ok: false` → refuse (section 10, `joinGameResponse` error).

### 9.3 `record_match_result(...) → jsonb` (service_role)

Arguments: `p_game_id text` (server game id, ≤100 chars), `p_mode 'pvp'|'ai'`, `p_player1 uuid` (seat 0
/ the human in AI games), `p_player2 uuid|null`, `p_outcome 'player1'|'player2'|'draw'` (AI won =
`player2`), `p_end_reason 'heroDefeated'|'surrender'|'disconnect'`, `p_turns int` (= `game.turnNumber`),
`p_duration_seconds int`, `p_ai_difficulty 'easy'|'medium'|'hard'|null`, `p_player1_deck jsonb`,
`p_player2_deck jsonb` (as today's `originalDeck`, stored in `game_history`; `null` allowed, e.g. the AI
side). The engine's result object also carries `aiReward`, `startedAt`, `endedAt`; the recorder does not
pass them (the database decides rewards and stamps the time).

Returns (and stores in `match_results.summary`):

```jsonc
{ "gameId": "…", "mode": "pvp", "outcome": "player1", "endReason": "heroDefeated", "turns": 9,
  "duplicate": false,
  "rewardBlockedReason": null,     // the game: null | 'short_game' | 'same_opponent_cap' | 'ai_daily_cap'
  "player1": { "playerId": "…", "result": "win",
               "countsForStats": true,        // rank / wins / losses / draws / total changed (PvP only)
               "countsForRewards": true,      // gold, challenge and unlock progress given
               "rewardBlockedReason": null,   // this player: null | 'left_early' | 'opponent_left_early'
                                              //   | 'same_opponent_cap' | 'ai_daily_cap'
               "gold": 50, "goldBalance": 1234, "rankBefore": 1000, "rankAfter": 1025, "rankDelta": 25,
               "completedChallenges": [ { "challengeId": 2, "challengeName": "Daily Player", "reward": 100 } ],
               "challengeProgress":   [ { "challengeId": 3, "challengeName": "Weekly Champion", "currentProgress": 4, "targetProgress": 10 } ],
               "unlockedCardBacks":   [ { "id": 9, "slug": "crown-of-the-sanctum", "name": "Crown of the Sanctum", "rarity": "legendary" } ] },
  "player2": { … } | null }
```

The client shows "this game did not count" from the side's `rewardBlockedReason`:
`left_early` = you left before turn 4: counted as a loss, no rewards; `opponent_left_early` = your
opponent left before turn 4: the game does not count for you; `same_opponent_cap` = more than 5 games
against the same opponent today: this game does not count for either of you; `ai_daily_cap` = 20
rewarded AI wins today reached: no gold or progress from AI games until the window frees up.

Errors: `invalid_argument` (bad mode/outcome/reason/turns/game id, a draw not by `heroDefeated`, AI
without difficulty), `self_match`, `unknown_player`. These are **final**: the server must not retry them
(nor any other database error such as `22003`); it logs and drops the result. Retry only transport
errors (network, timeout, 5xx). A repeated call with the same `p_game_id` returns the stored summary with
`"duplicate": true` and changes nothing. A player without a wallet gets one, and gold, rank and counters
are capped at the integer limit and `rankDelta` is computed in bigint (it can be 2³¹ for a rank of −2³¹
written through the 1.x hole), so one player's data can never lose the match for both — tested with
−2³¹ and 2³¹−1 in rank, total, wins, losses and challenge progress, 2³¹−1 in draws and gold (both have
`CHECK >= 0` since a10), in wins, losses, draws and AI games, before and after b20. The server's
capability probe (`p_game_id = ''`, `p_mode = 'capability-probe'`) gets `invalid_argument` and writes
nothing (tested).

### 9.4 Algorithm

1. Validate. Insert the `match_results` row (`ON CONFLICT (game_id) DO NOTHING`); conflict → return the
   stored summary. The primary key serialises concurrent duplicates.
2. Lock both `profiles` rows `ORDER BY id FOR NO KEY UPDATE` (not `FOR UPDATE`: that conflicts with the
   key-share locks foreign-key checks of concurrent inserts hold and deadlocked in the concurrency test),
   then both wallets in id order. Lock order everywhere: profile → wallet → challenge rows → counters
   (`claim_challenge`, `buy_pack`, `buy_card_back` take the wallet first too), so no lock cycle exists.
   A missing wallet is created (0 gold) before the wallets are locked.
3. Decide once for the game (`game_rules.anti_abuse`), first match wins:
   `short_game` = `end_reason ∈ {surrender, disconnect}` and `turns < min_turns` (4);
   PvP `same_opponent_cap` = the pair already has `same_opponent_rewarded_games` (5) **counted** games
   (no exclusion) in the last `window_hours` (24), in either seat order;
   AI `ai_daily_cap` = the player already has `ai_rewarded_wins` (20) rewarded AI wins in the window.
4. Per human side: no exclusion → stats (PvP) + rewards. `short_game`: the loser (the player who left)
   → stats (PvP: rank −25, losses +1, total +1) and the win streak broken, no rewards (`left_early`); the
   winner → nothing (`opponent_left_early`). Caps → nothing for anyone (reason = the cap).
5. Stats (PvP only): `total_games+1`, `wins|losses|draws+1`, rank `+25` / `−25` (floor 0) / `±0`, all
   capped at the integer limit. AI games never touch rank or stats (Privacy Policy §9).
6. Rewards: gold from `game_rules.match_rewards`, capped at what still fits into the wallet
   (`_gold_change`, reason `match_reward`, ref = game id; a unique index makes a second payment
   impossible); challenge progress (`_apply_challenge_progress`: resets expired daily/weekly rows first;
   `games_played +1`; `games_won +1` on win; `win_streak +1` on win, `0` on loss **or draw**, ignored in
   AI games; only accepted, not completed rows); Hard-AI win → `hard_ai_wins+1`; evaluate card back
   unlocks.
7. Store counted/rewarded flags, the reason and the summary; PvP: insert `game_history` (`winner_id`
   NULL for a draw, `game_id`, `end_reason`, `turns`, `game_duration`, `excluded_reason`).

---

## 10. PROTOCOL.md amendment (proposed text for its owner)

Status 2026-12-19: the engine owner has written protocol v2 into `docs/PROTOCOL.md` with these
decisions, which this design accepts: a draw is `winner: null` + `isDraw: true` (state and `gameOver`
event; `gameOverReason: 'draw'`); `cardBack` on the wire is the **slug string** of the equipped back;
if both players are gone, the one whose 30 s reconnect window ran out first loses (recorded with
`endReason: 'disconnect'` like a single disconnect — `record_match_result` needs nothing special; a
game left this way before turn 4 is a short game: the loser takes the loss, the other side gets
nothing). What PROTOCOL.md still has to take over from this section: the reward rules of §7 below
(its §7.1 and §6.1 step 5 still say a short game "changes statistics and rank" for both) and the
per-side `rewardBlockedReason` codes in its §3.3.

**§1.1** — replace the handshake paragraph:
> `io(SERVER_URL, { auth: { token: '<supabase access token>' } })`. The server verifies the token
> (signature, issuer, audience `authenticated`, expiry) and takes the user id from `sub`. `userId` and
> `username` in the handshake are ignored. Display names in game messages are the validated usernames
> from the database (AI opponents: persona names such as `Ignis (AI)`).

**§2** — `joinGame` payload `{}` (old fields ignored); `startAIGame` unchanged. Both now load the
player's loadout first. On refusal the server sends
`joinGameResponse { status: 'error', code, message }` (plus the legacy `error` string), `code` ∈
`legal_acceptance_required` (show the Terms prompt, call `accept_terms`, retry), `profile_missing`
(call `ensure_my_profile`, retry), `already_searching`, `server_error`. A user is queued at most once;
two sockets of one user are never matched with each other.

**§3** — `rewardEarned` is sent once to each human player after every recorded game (also when nothing was
earned, so the client can explain why):
```jsonc
{ "result": "win" | "loss" | "draw", "gold": 50, "goldBalance": 1234, "message": "…",
  "countsForStats": true, "countsForRewards": true,
  "rewardBlockedReason": null | "left_early" | "opponent_left_early" | "same_opponent_cap" | "ai_daily_cap",
  "rankBefore": 1000, "rankAfter": 1025, "rankDelta": 25,          // PvP only; AI: omitted
  "completedChallenges": [ { "challengeId": 2, "challengeName": "Daily Player", "reward": 100 } ],
  "challengeProgress":   [ { "challengeId": 3, "challengeName": "Weekly Champion", "currentProgress": 4, "targetProgress": 10 } ],
  "unlockedCardBacks":   [ { "id": 9, "slug": "crown-of-the-sanctum", "name": "Crown of the Sanctum", "rarity": "legendary" } ] }
```
(`challengeName`/`reward`/`currentProgress`/`targetProgress` keep their 1.x names.) The legacy
`gameOver { winner, reason: 'opponent_disconnected' }` message: `winner` stays the connected seat.

**§4** — in `gameState` (as delivered by the engine):
* `"winner"` — `null` while running **and for a draw**; `"isDraw": false | true`.
* `player.cardBack` and `opponent.cardBack`: the slug of the equipped back of each side, e.g.
  `"moonstone-ward"` (AI: `"sanctum-seal"`). Set at game start, never changes during the game. The
  client looks up name/rarity in `card_backs` by slug.
* `player.username` / `opponent.username`: from the database (never from the handshake).

**§6.1** — replace "In PvP a disconnect end records no stats" with:
> In PvP the game is recorded as a loss for the player who did not return (rank −25, `losses + 1`) and a
> normal win for the other player. If both players are gone, the one whose 30 s ran out first loses;
> disconnecting never avoids a loss. Ended before turn 4, it is a short game (§7): a loss without
> rewards for the leaver, nothing for the other player.

**§7** — reason table, `heroDefeated`: "If both heroes reached 0 together the game is a **draw**:
`winner: null`, `isDraw: true` in the event and the state; recorded as a draw for both (no rank change,
draw reward)." Replace the reward sentence of §7.1 with:
> **Games that do not count.** A game ended by `surrender` or `disconnect` while `turnNumber < 4` is a
> short game: the player who left gets a normal loss (rank −25, `losses + 1`, win streak broken) but no
> gold or progress (`rewardBlockedReason: 'left_early'`); the other player gets nothing — no rank, no
> win, no gold (`'opponent_left_early'`). A short game ended by a hero dying is a normal game. Two players
> count at most 5 games against each other per rolling 24 h; further games count for neither
> (`'same_opponent_cap'`) and only appear in the history. At most 20 AI wins per rolling 24 h pay
> rewards (`'ai_daily_cap'`). AI games pay 15 / 25 / 40 gold for a win and 5 / 10 / 15 for a draw (easy /
> medium / hard), never change rank, and are not shown in the match history.

**§11** — delete "A draw is recorded as a win for seat 0".

---

## 11. Server code changes (file / function level; not implemented here)

| File / function | Change |
|---|---|
| `server.js` `authenticateToken` | `jose` verification as §9.1; no `'your-jwt-secret'` fallback (fail fast at start); `socket.userId = sub`; drop handshake username. Replace `jsonwebtoken` by `jose`. |
| `server.js` REST | Remove `GET/POST /api/decks`, `GET /api/heroes`, `PATCH /api/profiles/hero` (unauthenticated today; replaced by RPCs/direct reads). Keep `GET /api/ping` without environment details in production. |
| `server.js` `joinGame` / `startAIGame` handlers | Await `get_match_loadout`; refuse with structured `joinGameResponse` errors; per-user (not per-socket) lock against parallel starts. |
| `GameManager.handlePlayerJoin` | Queue keyed by `userId`; a second socket of the same user replaces the queued one; never pair a user with themself. |
| `GameManager.createGame` / `createAIGame` | `await` (fixes `PARITY.md` B2); build players from the loadout: `username`, `hero` (`ability_cost` from DB), `cardBack`, deck cards (expand `quantity`), keep the loadout on `game.players[i]`. |
| `GameManager.loadPlayerDeck`, `createDefaultDeck`, `initializeDecks`, `loadHeroData` | Delete; replaced by `get_match_loadout` (starter fallback included). |
| `GameManager.finishGame` | Both heroes dead → `winner = null`, `isDraw = true` (no seat-0 rule). (Delivered by the engine.) |
| `GameManager.handleDisconnect` / `handleGameTimeout` | Timeout → `handleGameEnd` with the other seat as winner, reason `disconnect`, and **record it** (drop the `endedByDisconnect` early return). Both disconnected → the player whose 30 s ran out first loses (engine decision; recorded the same way). |
| `GameManager.handleGameEnd` | One call `record_match_result(gameId, mode, seat0UserId, seat1UserId|null, outcome, endReason, game.turnNumber, durationSeconds, difficulty, deck0, deck1)`; retry with the same id **only on transport errors** (network, timeout, 5xx); a function error (`P0001`, `22003`, …) is final: log it and drop the result; emit `rewardEarned` per human player from `summary.player1/2` (§10). Keep `resultRecorded` guard. (Implemented by the meta engineer in `meta/recorder.js`.) |
| `GameManager.processRewardsAndChallenges`, `handleAIGameEnd`, `handlePvPGameEnd`, `updatePlayerStats`, `calculateNewRank` | Delete (logic moved to `record_match_result`; removes the read-modify-write gold and stats races). |
| `GameManager.handlePlayerConnect` / online list | Usernames from `profiles` (DB), never from the handshake. |
| `game/playerView.js` | Add `cardBack` (slug) per side, `isDraw`, `winner: null` on draw. (Delivered by the engine.) |
| Combat log (`combatLogMessages`) | Escape usernames (`&<>"'`) before building HTML (XSS; owner: ships with 2.0). |
| `game/ai/difficulties.js` | `reward` becomes informational; `game_rules.match_rewards` is authoritative. |
| `generateGameId` | Must stay unique per game (it is the idempotency key). |

---

## 12. Rollout and what the OLD client notices

| Step | Action | Old 1.x client | Old 1.x server |
|---|---|---|---|
| 0 | phase 0 hotfix | works | works |
| 1 | a10–a60, a70 (any time) | works. Visible: a "Starter Deck" appears for new and deck-less players; new profile columns (`draws`, `card_back_id`) in `select *` | works (history/stats/gold direct writes) |
| 2 | deploy 2.0 server + client | old cached clients: protocol changes (other teams); matches refused until the Terms are accepted (`legal_acceptance_required`) — the forced upgrade. 2.0 client: Store, card-back purchase/equip and challenge claims show "available at release" until b20 | replaced |
| 3 | b10 | reads work; a 1.x registration with a rule-breaking name fails | – |
| 4 | b20 | registration, pack purchase, deck save/delete/activate, hero change fail with "permission denied"; the **Challenges panel does not load at all** (`get_player_challenges` switched off), so accept/claim are gone too; reads work. 2.0 client: Store, card backs and claims open | (would still work: service_role) |
| 5 | b30 | card texts/numbers change | – |

Rollback: every file's ROLLBACK block (reverse order). b20's restores the exact 1.x policies and grants
(from the live report) and closes the four release functions again; a40's trigger on `auth.users` can
only be dropped by its owner — the block shows how to neutralise the function instead. a20's block
deletes only Starter Decks the database created (`starter_decks_created`) that still hold exactly the
Starter cards — never a player's own deck that happens to be called "Starter Deck".

---

## 13. Assumptions about production (verify before applying)

1. Live = dump + `20250429_add_new_cards.sql` (live report 2026-12-19). Card ids 1–45 unchanged — a20's
   guard checks the 15 starter ids by name and aborts otherwise. Run `00b_verify_live_structure.sql` first.
2. `decks.updated_at`/`created_at` NOT NULL (dump); `player_challenges.completed/reward_claimed` nullable
   (handled with `IS TRUE` / `IS NOT TRUE`).
3. The SQL editor runs as `postgres`, owner of all public objects, not a superuser; it can
   `SELECT`/`DELETE` `auth.users` (phase 0 relies on it). Whether it may create a trigger on `auth.users`
   is unverified (`00b`): a40 degrades to `ensure_my_profile` with a WARNING.
4. Production data is clean (0 active decks ≠ 30, 0 decks with unowned cards, no negative gold, no
   self-matches) — strict deck validation and the gold CHECK need no grandfathering.
5. PostgreSQL 15.8: everything was run on `postgres:15.8-alpine`; no 16/17 syntax (`MAINTAIN`,
   `MERGE … RETURNING`, `JSON_TABLE`, `ANY_VALUE`) is used. No extension needed.
6. The game server uses the service-role key (bypasses RLS) and Supabase's default `service_role` grants.
7. Counters for rare/legendary backs start at zero when a30/a60 are applied; earlier activity is not
   counted.

---

## 14. Numbers and choices the owner may change

| What | Value | Where to change |
|---|---|---|
| Common back prices | 400 / 600 / 800 gold | `card_backs.price_gold` |
| Rare back thresholds | 7 daily claims / 4 weekly claims | `card_backs.unlock_rule.count` |
| Epic drop | 2 % Basic, 6 % Premium, guaranteed after 7,500 gold of packs | `card_backs.unlock_rule` (ids 7, 8) |
| Legendary | 100 Hard-AI wins | `card_backs.unlock_rule.count` (id 9) |
| PvP rewards | win 50, draw 20 each, loss 0 | `game_rules['match_rewards']` |
| AI rewards | win 15/25/40, draw 5/10/15 | `game_rules['match_rewards']` |
| Rank | ±25, floor 0, draw 0; only in counted games (the leaver of a short game loses it; nobody's rank moves in a capped game) | `game_rules['rank']` |
| Short game | turnNumber < 4 (per-player turns, i.e. before the second player's second turn): leaver = loss without rewards, the other player nothing | `game_rules['anti_abuse'].min_turns` |
| Same-opponent cap | 5 counted games per pair per rolling 24 h (draws and losses count); after that the game counts for nobody | `game_rules['anti_abuse'].same_opponent_rewarded_games`, `window_hours` |
| AI farming cap | 20 rewarded AI wins per player per rolling 24 h; then AI games give no gold / challenge / unlock progress (stats are never touched by AI games) | `game_rules['anti_abuse'].ai_rewarded_wins` |
| Draw and win streak | a draw resets `win_streak` | `_apply_challenge_progress` |
| Rank boosting | capped by the pair cap (at most 5 × 25 rank per pair per day) | `game_rules['anti_abuse']` |
| Usernames | 3–20 chars (LEGAL-NOTES suggested 16; 20 keeps more existing names), reserved list, 1 rename / 30 days | `username_problem`, `set_username` |
| Release clean-up | violators renamed automatically; oldest account keeps a case-duplicated name | b10 |
| Starter top-up | old accounts without sign-up cards get the missing starter copies | a20 |
| Backfill | players with decks but none active: newest *playable* deck activated, else Starter Deck | a20 |
| Orphan logins (2) | no backfill; profile created at next sign-in | a40 |
| Deck limits | ≤20 decks, name 1–40 chars | `save_deck` |
| Last deck | deleting it creates a new Starter Deck (always an active deck) | `delete_deck` |
| Public data | anon can still read all of `profiles` (Privacy Policy §4) incl. new `draws`, `card_back_id` | b20 policy |

---

## 15. Follow-ups for other owners

* **Privacy Policy** (`remake-design/legal/privacy-policy.md`): §2 "Profile and progress" — add draws,
  the gold transaction history, card back unlock progress, username change history; §4 public profile —
  add draws and the selected card back; §9 / ToS §6 — AI matches are still not in the visible history and
  do not change rank/stats, but an internal record exists (used for rewards, unlock progress and abuse
  prevention, deleted with the account) — needs one sentence.
* **`registration-consent.md` §5.4/5.5**: the server checks `legal_acceptances` through
  `get_match_loadout`, not the JWT metadata; the client calls `accept_terms` at the login prompt (and
  keeps `updateUser` for the metadata copy).
* **Client data layer** (WP-DATA): §7.4 mapping; `ensure_my_profile` after sign-in; draw in match history;
  "available at release" for `42501` from `buy_pack` / `claim_challenge` / `buy_card_back` /
  `equip_card_back` before b20 (§2); per-side `rewardBlockedReason` texts (§9.3); `game_history.excluded_reason`
  to mark games that did not count; `invalid_cards` also for non-whole quantities and >100 entries.
* **Server** (§11) and **PROTOCOL.md** (§10).

---

## 16. Local proof

`bash db/tests/run_tests.sh` (Git Bash/Linux/macOS, Docker). It starts its own `postgres:15.8-alpine`
container `mysteria-backend-design-pg15` (removed at the end; `KEEP=1` keeps it), builds a Supabase-like
database (`db/tests/00_supabase_stub.sql`: roles, `auth.users`, `auth.uid()`, production default
privileges; then the dump, `20250429_add_new_cards.sql`, phase 0 applied editor-style as `postgres`),
creates legacy players (`10_legacy_fixture.sql`), runs the 1.x flows before and after the a-files
(`20_old_client_flows.sql`), applies every migration of the run order (a10…a70, b10, b20, b30) **twice**
the way the SQL editor does (whole file as one query, role `postgres`), and runs `30_new_backend.sql`,
`35_review_attack_prerelease.sql` (review attack 1), `40_concurrency.sh` (parallel sessions; before b20 as
the functions' owner, after b20 again as real players), `50_after_release.sql`,
`55_review_attacks_after_release.sql` (review attacks 2 and 3: short-game/cap rank farming, every write
on every table/sequence as anon and player) and finally re-runs b20 behind a locked table (lock timeout,
nothing changed), with a failing check (stops before COMMIT, nothing changed), and fixed (column grant
and unmarked functions closed, `[client:…]` function kept). The game server ↔ database integration test
of the meta engineer is `test/meta/integration/run.sh` (`IT_EXCLUDED_RULES=enforce` checks the
excluded-game rules through PostgREST).

Result on 2026-12-19 (after the DB re-check fixes): **375 checks, 0 failed** (25 legacy + 1.x before,
22 1.x after a-files, 218 2.0 backend, 9 concurrency before b20, 71 after release, 17 review attacks +
concurrency as real players, 13 b20 re-run guards and ROLLBACK blocks). Highlights: 10 parallel `buy_pack` with gold for 3 → exactly 3 succeed, balance 0,
ledger = balance; 5 parallel claims → paid once; 5 parallel identical results → one recording; 6
parallel results of one pair → consistent stats, cap respected; back purchase racing pack purchases for
the same gold and a claim racing a match result → never more spent than owned, paid once; 25 parallel
`save_deck` → never more than 20 decks, one active; `buy_pack` draws identical to the 1.x
`generate_pack_cards` for the same seed (250 seeds × 2 packs) and 4000 packs within 3 points of the
configured odds; the capability probe answers `invalid_argument` at once even while the tables are
locked; b30 reports 25 changed fields, then 0 on the re-run; account deletion leaves no row in any
public table.
