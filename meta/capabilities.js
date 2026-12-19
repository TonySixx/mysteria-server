'use strict';

// Which 2.0 database functions are deployed (BACKEND-DESIGN §12 rollout).
//
// The server runs against the live database as it is today (none of the 2.0
// migrations applied) and against the migrated one. Every capability is probed on
// its own, without side effects, at start-up and again every few minutes:
//
//   matchLoadout       rpc get_match_loadout        (nil user -> { ok: false, error: 'profile_missing' })
//   recordMatchResult  rpc record_match_result      (invalid arguments -> 'invalid_argument', nothing written)
//   legalAcceptances   table legal_acceptances      (select … limit 1)
//   legalDocuments     table legal_documents        (select … limit 1)
//
// State per capability:
//   'available' — the 2.0 object answers as expected;
//   'missing'   — the database has no 2.0 object: the LEGACY (1.x) code path is used;
//   'denied'    — the object exists but the service role may not use it;
//   'unknown'   — no reliable answer (database not reachable, an unexpected answer):
//                 callers queue results and refuse game starts, never guess.
//
// 'missing' switches on LEGACY writes, so it is concluded only when it is certain
// (SECURITY review M-1):
//   * only from the first MISSING_CONFIRMATIONS definite answers of this process, all
//     of them "not found" (PGRST202 / PGRST205 …); an answer of any other kind ends
//     that window for good;
//   * never after the capability was 'available' once in this process. A later "not
//     found" (PostgREST reloading its schema cache, a rolled-back migration) makes it
//     'unknown' and is reported with [ALERT]; LEGACY stays off until a restart;
//   * a rejected or unexpected answer is 'unknown', never 'missing';
//   * never on a database that is 2.0 (re-check NEW-L1): once any capability answered
//     'available' or 'denied', the other ones cannot be 'missing' either (a partly
//     migrated database queues results, it does not write them through LEGACY). The
//     first 'available' answer is also written to `seenFile` (db-seen-v2.json next to
//     the result queue, with the database URL); after a restart against the same
//     database, "not found" is then 'unknown', never 'missing'. To go back to a 1.x
//     database on purpose, delete that file.
// The opposite direction ('missing' -> 'available', the owner applied a migration)
// is taken at once.

const fs = require('node:fs');
const path = require('node:path');
const { DbError } = require('./db');

const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const MISSING_CONFIRMATIONS = 3;

class UnexpectedAnswer extends Error {}

const PROBES = {
    async matchLoadout(db, timeout) {
        const data = await db.rpc('get_match_loadout', { p_user_id: NIL_UUID }, { timeout });
        if (!data || typeof data !== 'object' || data.ok !== false) {
            throw new UnexpectedAnswer('get_match_loadout answered the probe unexpectedly');
        }
    },
    async recordMatchResult(db, timeout) {
        try {
            await db.rpc('record_match_result', {
                p_game_id: '', p_mode: 'capability-probe', p_player1: NIL_UUID, p_player2: null,
                p_outcome: 'draw', p_end_reason: 'capability-probe', p_turns: 0, p_duration_seconds: 0,
                p_ai_difficulty: null, p_player1_deck: [], p_player2_deck: []
            }, { timeout });
        } catch (error) {
            if (error instanceof DbError && error.kind === 'rejected' && /invalid_argument/.test(error.message)) return;
            if (error instanceof DbError && error.kind === 'rejected') {
                throw new UnexpectedAnswer(`record_match_result answered the probe with another error: ${error.message}`);
            }
            throw error;
        }
        throw new UnexpectedAnswer('record_match_result ACCEPTED the probe arguments; it must refuse them with invalid_argument');
    },
    async legalAcceptances(db, timeout) {
        await db.run(db.table('legal_acceptances').select('id').limit(1), 'probe legal_acceptances', { timeout });
    },
    async legalDocuments(db, timeout) {
        await db.run(db.table('legal_documents').select('version').limit(1), 'probe legal_documents', { timeout });
    }
};

const NAMES = Object.keys(PROBES);

// What one probe answer says (before the rules above are applied).
function observe(error) {
    if (!error) return 'available';
    if (error instanceof DbError) {
        if (error.kind === 'missing') return 'missing';
        if (error.kind === 'denied') return 'denied';
    }
    // transient, rejected, unexpected: no reliable answer
    return 'unknown';
}

class Capabilities {
    constructor(db, {
        log = console, reprobeMs = 10 * 60 * 1000, unknownRetryMs = 30 * 1000, confirmRetryMs = 1000,
        probeTimeoutMs = 5000, seenFile = null, databaseUrl = ''
    } = {}) {
        this.db = db;
        this.log = log;
        this.reprobeMs = reprobeMs;
        this.unknownRetryMs = unknownRetryMs;
        this.confirmRetryMs = confirmRetryMs;
        this.probeTimeoutMs = probeTimeoutMs;
        this.states = Object.fromEntries(NAMES.map(name => [name, 'unknown']));
        // per capability: seen 'available' in this process; definite answers so far;
        // whether they were all "not found"
        this.history = Object.fromEntries(NAMES.map(name => [name, { everAvailable: false, definite: 0, allMissing: true }]));
        this.alerted = new Set();
        this.refreshing = null;
        this.timer = null;
        this.listeners = [];
        this.seenFile = seenFile;
        this.databaseUrl = String(databaseUrl || '');
        this.seenV2 = this._readSeen();
    }

    // Was this database seen as 2.0 by an earlier process (same database URL)?
    _readSeen() {
        if (!this.seenFile) return false;
        try {
            const seen = JSON.parse(fs.readFileSync(this.seenFile, 'utf8'));
            return Boolean(seen) && seen.databaseUrl === this.databaseUrl;
        } catch (error) {
            if (error.code === 'ENOENT') return false;
            // unreadable marker: stay on the safe side (never LEGACY)
            this.log.error(`[ALERT] [meta] ${path.basename(this.seenFile)} cannot be read (${error.message}); `
                + 'the database is treated as 2.0 (LEGACY off)');
            return true;
        }
    }

    _markSeen() {
        if (this.seenV2) return;
        this.seenV2 = true;
        if (!this.seenFile) return;
        try {
            fs.mkdirSync(path.dirname(this.seenFile), { recursive: true, mode: 0o700 });
            const tmp = `${this.seenFile}.tmp`;
            fs.writeFileSync(tmp, `${JSON.stringify({ databaseUrl: this.databaseUrl, seenAt: new Date().toISOString() })}\n`,
                { mode: 0o600 });
            fs.renameSync(tmp, this.seenFile);
        } catch (error) {
            this.log.error(`[ALERT] [meta] cannot write ${path.basename(this.seenFile)} (${error.message}); `
                + 'after a restart LEGACY is decided by the probes again');
        }
    }

    // Is this database 2.0 (now, earlier in this process, or in an earlier process)?
    isV2Database() {
        return this.seenV2 || NAMES.some(name => this.history[name].everAvailable || this.states[name] === 'denied');
    }

    has(name) {
        return this.states[name] === 'available';
    }

    state(name) {
        return this.states[name];
    }

    snapshot() {
        return { ...this.states };
    }

    anyUnknown() {
        return NAMES.some(name => this.states[name] === 'unknown');
    }

    // Still collecting "not found" answers before concluding 'missing'.
    confirming() {
        return NAMES.some(name => {
            const h = this.history[name];
            return this.states[name] === 'unknown' && !h.everAvailable && h.allMissing
                && h.definite > 0 && h.definite < MISSING_CONFIRMATIONS;
        });
    }

    everAvailable(name) {
        return this.history[name].everAvailable;
    }

    onChange(listener) {
        this.listeners.push(listener);
    }

    // Probes everything once (concurrent callers share one run).
    refresh() {
        if (!this.refreshing) {
            this.refreshing = this._probeAll().finally(() => {
                this.refreshing = null;
            });
        }
        return this.refreshing;
    }

    // Resolves when the capability is known, probing again if it is 'unknown'.
    async ensureKnown(name) {
        if (this.states[name] === 'unknown') await this.refresh();
        return this.states[name];
    }

    // Start-up: probe until every capability is decided (or the budget is used up).
    async settle({ budgetMs = 8000 } = {}) {
        const until = Date.now() + budgetMs;
        await this.refresh();
        while ((this.confirming() || this.anyUnknown()) && Date.now() < until) {
            const delay = this.confirming() ? this.confirmRetryMs : Math.min(2000, this.unknownRetryMs);
            await new Promise(resolve => {
                const timer = setTimeout(resolve, Math.max(0, Math.min(delay, until - Date.now())));
                if (timer.unref) timer.unref();
            });
            if (Date.now() >= until) break;
            await this.refresh();
        }
        return this.snapshot();
    }

    start() {
        this.stop();
        const schedule = () => {
            const delay = this.confirming() ? this.confirmRetryMs
                : this.anyUnknown() ? this.unknownRetryMs : this.reprobeMs;
            this.timer = setTimeout(async () => {
                await this.refresh().catch(() => {});
                schedule();
            }, delay);
            if (this.timer.unref) this.timer.unref();
        };
        schedule();
    }

    stop() {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }

    _alertOnce(key, message) {
        if (this.alerted.has(key)) return;
        this.alerted.add(key);
        this.log.error(`[ALERT] [meta] ${message}`);
    }

    // The rules from the header comment.
    _decide(name, observed, error) {
        const h = this.history[name];
        const previous = this.states[name];
        if (observed === 'unknown') {
            if (error && !(error instanceof DbError && error.kind === 'transient')) {
                this.log.error(`[meta] capability ${name}: unexpected probe answer (${error.message}); treated as unknown`);
            }
            return 'unknown';
        }
        h.definite += 1;
        if (observed !== 'missing') h.allMissing = false;
        if (observed === 'available') {
            h.everAvailable = true;
            this.alerted.delete(`${name}:vanished`);
            return 'available';
        }
        if (observed === 'denied') return 'denied';
        // observed 'missing'
        if (h.everAvailable) {
            this._alertOnce(`${name}:vanished`, `capability ${name} was available and now answers "not found"; `
                + 'treating it as unknown (results are queued, game starts refused). LEGACY stays off until a restart.');
            return 'unknown';
        }
        if (h.allMissing && h.definite >= MISSING_CONFIRMATIONS) return 'missing';
        if (h.allMissing) return 'unknown';           // still confirming
        // "not found" after another kind of definite answer: not certain enough for LEGACY
        return previous === 'missing' ? 'missing' : 'unknown';
    }

    async _probeAll() {
        const results = await Promise.all(NAMES.map(async name => {
            try {
                await PROBES[name](this.db, this.probeTimeoutMs);
                return [name, 'available', null];
            } catch (error) {
                return [name, observe(error), error];
            }
        }));
        const changes = [];
        const decided = {};
        for (const [name, observed, error] of results) {
            decided[name] = this._decide(name, observed, error);
        }
        if (NAMES.some(name => decided[name] === 'available')) this._markSeen();
        const v2 = this.seenV2 || NAMES.some(name => this.history[name].everAvailable || decided[name] === 'denied');
        for (const name of NAMES) {
            let state = decided[name];
            if (state === 'missing' && v2) {
                this._alertOnce(`${name}:partial`, `capability ${name} answers "not found" on a 2.0 database; `
                    + 'treating it as unknown (results are queued, game starts refused, never LEGACY)');
                state = 'unknown';
            }
            if (this.states[name] !== state) changes.push(`${name}: ${this.states[name]} -> ${state}`);
            this.states[name] = state;
            if (state === 'denied') {
                this._alertOnce(`${name}:denied`, `the service role may not use ${name}; check the migration grants`);
            }
        }
        if (changes.length) {
            this.log.info(`[meta] database capabilities: ${changes.join(', ')}`);
            for (const listener of this.listeners) listener(this.snapshot());
        }
        return this.snapshot();
    }
}

module.exports = { Capabilities, CAPABILITY_NAMES: NAMES, NIL_UUID, MISSING_CONFIRMATIONS };
