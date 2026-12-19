# Database

## Fresh database (local or a new project)

1. `mysteria_backup.sql` (schema and data as of 2025-04).
2. `migrations/20250429_add_new_cards.sql` (production as of 2026-12-19 = steps 1 + 2).
3. **Phase 0 security hotfix** — `remake-design/sql/01_hotfix_security_phase0.sql`. It must run
   **before** any `20261219_a*` file: the 2.0 migrations assume its fixes.
4. The 2.0 migrations in this order (each file is one transaction, safe to run twice,
   ends with a verification grid — every `ok` must be `t` — and a commented ROLLBACK block).
   Step-by-step instructions for the owner, what to check after each file and what to do
   when one stops: **run-book in `docs/BACKEND-DESIGN.md` §2.1**.

| File | When | What |
|---|---|---|
| `20261219_a10_before-2.0_foundation.sql` | before 2.0 | gold ledger, draws, shared helpers |
| `20261219_a20_before-2.0_starter-deck.sql` | before 2.0 | starter deck, deck rules |
| `20261219_a30_before-2.0_card-backs.sql` | before 2.0 | card backs |
| `20261219_a40_before-2.0_accounts-and-legal.sql` | before 2.0 | accounts, Terms acceptance (`legal_acceptances`) |
| `20261219_a50_before-2.0_player-rpcs.sql` | before 2.0 | player RPCs; `card_packs` gets two columns (`card_count`, `guaranteed_rarity`: pack contents as data) |
| `20261219_a60_before-2.0_match-results.sql` | before the 2.0 server | `get_match_loadout`, `record_match_result` (game server only), `get_my_match_history` (2.0 client: the player's own games) |
| `20261219_a70_before-2.0_leaderboard.sql` | before 2.0 | read-only view `leaderboard` |
| `20261219_b10_at-2.0-release_usernames.sql` | with the 2.0 deploy | username rules |
| `20261219_b20_at-2.0-release_lockdown.sql` | right after b10 | players may only read; writes go through RPCs; opens the store, card backs and challenge claims |
| `20261219_b30_at-2.0-release_targeting-rebalance.sql` | after b20 | card/hero texts and numbers for targeting (TARGETING-PROPOSAL §7.1) |

Apply them in the Supabase SQL editor (whole file, one run). b10 and b20 run right after each
other together with the 2.0 deploy (server and client at the same time), then b30. Between the
a-files and b20 the 1.x write holes stay open (accepted; run-book §2.1). After b30 regenerate
`game/ai/cardSnapshot.json` from the database. Owner's step-by-step run-book:
`remake-design/handover/RUNBOOK-owner-db.md`.

Assumption: `standard_conforming_strings = on` (the Postgres, Supabase and PostgREST default) —
`save_deck`'s deck-name pattern uses `\uXXXX` escapes and fails with `42601` under `off`.

Errors a 2.0 client may see from the new functions include `pack_unavailable` (`buy_pack`: the
pack cannot be filled with its card count and rarities; nothing is charged) and `gold_limit` (a
credit would take a balance past 2,147,483,647); the full list is in `docs/BACKEND-DESIGN.md`.

The game server detects by itself which of the 2.0 functions exist (it probes them at start-up
and every 10 minutes), so the a-files can be applied while the 1.x server is running.

## Tests (local containers only, never the live database)

- `bash db/tests/run_tests.sh` — the migrations themselves (postgres:15.8), a10…a70 and b10…b30,
  each applied twice, plus the review attack scripts.
- `bash test/meta/integration/run.sh` — the game server against the database through PostgREST:
  before the migrations, after the a-files and after the b-files, including a database outage,
  and the b30 guard and rollback.
