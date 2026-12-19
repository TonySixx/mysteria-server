# Database

## Fresh database (local or a new project)

1. `mysteria_backup.sql` (schema and data as of 2025-04).
2. `migrations/20250429_add_new_cards.sql` (production as of 2026-12-19 = steps 1 + 2).
3. **Phase 0 security hotfix** — `remake-design/sql/01_hotfix_security_phase0.sql`. It must run
   **before** any `20261219_a*` file: the 2.0 migrations assume its fixes.
4. The 2.0 migrations in this order (each file is one transaction, safe to run twice,
   ends with a verification grid — every `ok` must be `t` — and a commented ROLLBACK block):

| File | When | What |
|---|---|---|
| `20261219_a10_before-2.0_foundation.sql` | before 2.0 | gold ledger, draws, shared helpers |
| `20261219_a20_before-2.0_starter-deck.sql` | before 2.0 | starter deck, deck rules |
| `20261219_a30_before-2.0_card-backs.sql` | before 2.0 | card backs |
| `20261219_a40_before-2.0_accounts-and-legal.sql` | before 2.0 | accounts, Terms acceptance (`legal_acceptances`) |
| `20261219_a50_before-2.0_player-rpcs.sql` | before 2.0 | player RPCs |
| `20261219_a60_before-2.0_match-results.sql` | before 2.0 | `get_match_loadout`, `record_match_result` (game server only) |
| `20261219_a70_before-2.0_leaderboard.sql` | before 2.0 | read-only view `leaderboard` |
| `20261219_b10_at-2.0-release_usernames.sql` | at the 2.0 release | username rules |
| `20261219_b20_at-2.0-release_lockdown.sql` | at the 2.0 release | players may only read; writes go through RPCs |
| `20261219_b30_at-2.0-release_targeting-rebalance.sql` | at the 2.0 release | card/hero texts and numbers for targeting (TARGETING-PROPOSAL §7.1) |

Apply them in the Supabase SQL editor (whole file, one run). After b30 regenerate
`game/ai/cardSnapshot.json` from the database.

The game server detects by itself which of the 2.0 functions exist (it probes them at start-up
and every 10 minutes), so the a-files can be applied while the 1.x server is running.

## Tests (local containers only, never the live database)

- `bash db/tests/run_tests.sh` — the migrations themselves (postgres:15.8).
- `bash test/meta/integration/run.sh` — the game server against the database through PostgREST:
  before the migrations, after the a-files and after the b-files, including a database outage,
  and the b30 guard and rollback.
