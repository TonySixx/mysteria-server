'use strict';

// Which 2.0 database functions are deployed (BACKEND-DESIGN §12 rollout).
//
// The server runs against the live database as it is today (none of the 2.0
// migrations applied) and against the migrated one. Every capability is probed on
// its own, without side effects, at start-up and again every few minutes, so the
// server switches over by itself when the owner applies a migration:
//
//   matchLoadout       rpc get_match_loadout        (nil user -> { ok: false, error: 'profile_missing' })
//   recordMatchResult  rpc record_match_result      (invalid arguments -> 'invalid_argument', nothing written)
//   legalAcceptances   table legal_acceptances      (select … limit 1)
//   legalDocuments     table legal_documents        (select … limit 1)
//
// State per capability: 'available' | 'missing' | 'denied' | 'unknown' (not reachable).
// Only 'available' enables the 2.0 path; 'unknown' makes callers wait or queue.

const { DbError } = require('./db');

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

const PROBES = {
    async matchLoadout(db) {
        const data = await db.rpc('get_match_loadout', { p_user_id: NIL_UUID });
        if (!data || typeof data !== 'object' || data.ok !== false) {
            throw new Error('get_match_loadout answered the probe unexpectedly');
        }
    },
    async recordMatchResult(db) {
        try {
            await db.rpc('record_match_result', {
                p_game_id: '', p_mode: 'capability-probe', p_player1: NIL_UUID, p_player2: null,
                p_outcome: 'draw', p_end_reason: 'capability-probe', p_turns: 0, p_duration_seconds: 0,
                p_ai_difficulty: null, p_player1_deck: [], p_player2_deck: []
            });
        } catch (error) {
            if (error instanceof DbError && error.kind === 'rejected' && /invalid_argument/.test(error.message)) return;
            throw error;
        }
        throw new Error('record_match_result accepted the probe arguments');
    },
    async legalAcceptances(db) {
        await db.run(db.table('legal_acceptances').select('id').limit(1), 'probe legal_acceptances');
    },
    async legalDocuments(db) {
        await db.run(db.table('legal_documents').select('version').limit(1), 'probe legal_documents');
    }
};

const NAMES = Object.keys(PROBES);

function stateOf(error) {
    if (!error) return 'available';
    if (error instanceof DbError) {
        if (error.kind === 'missing') return 'missing';
        if (error.kind === 'denied') return 'denied';
        if (error.kind === 'transient') return 'unknown';
    }
    // The object exists but answered in an unexpected way: never use it.
    return 'missing';
}

class Capabilities {
    constructor(db, { log = console, reprobeMs = 10 * 60 * 1000, unknownRetryMs = 30 * 1000, probeTimeoutMs = 8000 } = {}) {
        this.db = db;
        this.log = log;
        this.reprobeMs = reprobeMs;
        this.unknownRetryMs = unknownRetryMs;
        this.probeTimeoutMs = probeTimeoutMs;
        this.states = Object.fromEntries(NAMES.map(name => [name, 'unknown']));
        this.refreshing = null;
        this.timer = null;
        this.listeners = [];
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

    start() {
        this.stop();
        const schedule = () => {
            const delay = this.anyUnknown() ? this.unknownRetryMs : this.reprobeMs;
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

    async _probeAll() {
        const results = await Promise.all(NAMES.map(async name => {
            try {
                await PROBES[name](this.db);
                return [name, 'available'];
            } catch (error) {
                return [name, stateOf(error)];
            }
        }));
        const changes = [];
        for (const [name, state] of results) {
            if (this.states[name] !== state) changes.push(`${name}: ${this.states[name]} -> ${state}`);
            this.states[name] = state;
        }
        if (changes.length) {
            this.log.info(`[meta] database capabilities: ${changes.join(', ')}`);
            for (const name of NAMES) {
                if (this.states[name] === 'denied') {
                    this.log.error(`[meta] the service role may not use ${name}; check the migration grants`);
                }
            }
            for (const listener of this.listeners) listener(this.snapshot());
        }
        return this.snapshot();
    }
}

module.exports = { Capabilities, CAPABILITY_NAMES: NAMES, NIL_UUID };
