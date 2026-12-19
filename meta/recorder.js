'use strict';

// matchRecorder.record(result) -> Promise<Summary | null>   (interface agreed with WP-SRV-GAME)
//
// GameManager calls it exactly once per finished game. The recorder
// * passes the result 1:1 to the service-role function record_match_result, which
//   owns every rule (rewards, rank, anti-abuse, challenges, unlocks) and is
//   idempotent by game id — nothing here re-implements those rules;
// * on a transport/availability error (network, timeout, 5xx, database not
//   reachable, function not deployed) retries once, then puts the result into a
//   durable queue and keeps retrying with exponential backoff until the database
//   takes it; a result is never paid twice (idempotent by game id);
// * never retries a function error (P0001 codes, 22003, constraints): it is logged
//   with [ALERT], dropped, and kept in failed-results.jsonl for the owner;
// * resolves with the function's summary, or null when the result was queued or
//   could not be recorded — GameManager then sends no rewardEarned, and the
//   recorder delivers the reward summary itself (onLateSummary) once a queued
//   result is recorded;
// * LEGACY: while record_match_result is not deployed, records through the 1.x
//   writes in legacy.js (no retries there: those writes are not idempotent).
//
// result = { gameId, mode: 'pvp'|'ai', player1: uuid (seat 0 / the human),
//            player2: uuid|null, outcome: 'player1'|'player2'|'draw',
//            endReason: 'heroDefeated'|'surrender'|'disconnect', turns, durationSeconds,
//            startedAt, endedAt, aiDifficulty: 'easy'|'medium'|'hard'|null,
//            player1Deck: [], player2Deck: [] }

const { DbError } = require('./db');
const { isUuid } = require('./auth');

const MODES = ['pvp', 'ai'];
const OUTCOMES = ['player1', 'player2', 'draw'];
const END_REASONS = ['heroDefeated', 'surrender', 'disconnect'];
const DIFFICULTIES = ['easy', 'medium', 'hard'];

const DAY_MS = 24 * 60 * 60 * 1000;

function validateResult(result) {
    const problems = [];
    if (!result || typeof result !== 'object') return ['not an object'];
    if (typeof result.gameId !== 'string' || result.gameId.length < 1 || result.gameId.length > 100) problems.push('gameId');
    if (!MODES.includes(result.mode)) problems.push('mode');
    if (!isUuid(result.player1)) problems.push('player1');
    if (result.mode === 'pvp' && (!isUuid(result.player2) || result.player2 === result.player1)) problems.push('player2');
    if (result.mode === 'ai' && result.player2 !== null && result.player2 !== undefined) problems.push('player2');
    if (!OUTCOMES.includes(result.outcome)) problems.push('outcome');
    if (!END_REASONS.includes(result.endReason)) problems.push('endReason');
    if (result.outcome === 'draw' && result.endReason !== 'heroDefeated') problems.push('draw needs heroDefeated');
    if (!Number.isInteger(result.turns) || result.turns < 0) problems.push('turns');
    if (!Number.isInteger(result.durationSeconds) || result.durationSeconds < 0) problems.push('durationSeconds');
    if (result.mode === 'ai' && !DIFFICULTIES.includes(result.aiDifficulty)) problems.push('aiDifficulty');
    if (result.mode === 'pvp' && result.aiDifficulty !== null && result.aiDifficulty !== undefined) problems.push('aiDifficulty');
    for (const key of ['player1Deck', 'player2Deck']) {
        if (result[key] !== undefined && result[key] !== null && !Array.isArray(result[key])) problems.push(key);
    }
    return problems;
}

function toRpcArgs(result) {
    return {
        p_game_id: result.gameId,
        p_mode: result.mode,
        p_player1: result.player1,
        p_player2: result.mode === 'pvp' ? result.player2 : null,
        p_outcome: result.outcome,
        p_end_reason: result.endReason,
        p_turns: result.turns,
        p_duration_seconds: result.durationSeconds,
        p_ai_difficulty: result.mode === 'ai' ? result.aiDifficulty : null,
        p_player1_deck: Array.isArray(result.player1Deck) ? result.player1Deck : [],
        p_player2_deck: Array.isArray(result.player2Deck) ? result.player2Deck : []
    };
}

// Plain JSON copy (no class instances, no functions) for the queue and the RPC.
function plainResult(result) {
    return JSON.parse(JSON.stringify(result));
}

function retryable(error) {
    return !(error instanceof DbError) || error.kind === 'transient';
}

class MatchRecorder {
    constructor({
        db, caps, legacy, queue, log = console, onLateSummary = () => {},
        attemptTimeoutsMs = [8000, 5000], retryDelayMs = 1000,
        backoffBaseMs = 2000, backoffMaxMs = 5 * 60 * 1000, maxAgeMs = 7 * DAY_MS,
        now = Date.now, random = Math.random, timers = { setTimeout, clearTimeout }
    }) {
        Object.assign(this, {
            db, caps, legacy, queue, log, onLateSummary, attemptTimeoutsMs, retryDelayMs,
            backoffBaseMs, backoffMaxMs, maxAgeMs, now, random, timers
        });
        this.inflight = new Map();
        this.timer = null;
        this.flushing = null;
        this.stopped = true;
    }

    // Loads the queue left by an earlier process and starts retrying it.
    start() {
        this.stopped = false;
        try {
            const count = this.queue.load();
            if (count) this.log.info(`[meta] ${count} match result(s) waiting from an earlier run`);
        } catch (error) {
            this.log.error(`[meta] result queue could not be loaded: ${error.message}`);
        }
        this.caps.onChange(() => this.kick());
        this.kick();
    }

    stop() {
        this.stopped = true;
        if (this.timer) this.timers.clearTimeout(this.timer);
        this.timer = null;
    }

    pendingCount() {
        return this.queue.size();
    }

    record(result) {
        const problems = validateResult(result);
        if (problems.length) {
            const error = new TypeError(`matchRecorder.record: invalid result (${problems.join(', ')})`);
            if (result && typeof result.gameId === 'string') {
                this._safe(() => this.queue.deadLetter(plainResult(result), `invalid: ${problems.join(', ')}`));
            }
            return Promise.reject(error);
        }
        const gameId = result.gameId;
        if (this.inflight.has(gameId)) return this.inflight.get(gameId);
        if (this.queue.has(gameId)) return Promise.resolve(null);

        const promise = this._recordNow(plainResult(result)).finally(() => this.inflight.delete(gameId));
        this.inflight.set(gameId, promise);
        return promise;
    }

    async _recordNow(result) {
        const state = await this.caps.ensureKnown('recordMatchResult');
        if (state === 'missing') return this._legacy(result);
        if (state !== 'available') {
            this._enqueue(result, `record_match_result is ${state}`);
            return null;
        }

        let lastError = null;
        for (let attempt = 0; attempt < this.attemptTimeoutsMs.length; attempt++) {
            if (attempt > 0) await new Promise(resolve => this.timers.setTimeout(resolve, this.retryDelayMs));
            try {
                return this._accepted(result, await this._call(result, this.attemptTimeoutsMs[attempt]));
            } catch (error) {
                lastError = error;
                if (!retryable(error)) break;
            }
        }
        return this._failed(result, lastError);
    }

    async _call(result, timeout) {
        return this.db.rpc('record_match_result', toRpcArgs(result), { timeout });
    }

    _accepted(result, summary) {
        if (!summary || typeof summary !== 'object' || summary.gameId !== result.gameId) {
            this.log.error(`[meta] record_match_result returned an unexpected summary for game ${result.gameId}`);
            return null;
        }
        if (summary.duplicate) this.log.info(`[meta] game ${result.gameId} was already recorded`);
        return summary;
    }

    // After the first attempts failed: queue (temporary problems) or give up (refused).
    _failed(result, error) {
        if (retryable(error)) {
            this._enqueue(result, error?.message);
            return null;
        }
        if (error.kind === 'missing' || error.kind === 'denied') {
            // Deployed state changed since the probe (or a grant is wrong): probe again, keep the result.
            this.log.error(`[meta] game ${result.gameId}: ${error.message}; result kept in the queue`);
            this.caps.refresh().catch(() => {});
            this._enqueue(result, error.message);
            return null;
        }
        this._refused(result, error);
        return null;
    }

    // A function error (P0001 code, 22003 out of range, constraint, …) is never
    // retried: retrying cannot change the answer. The result is dropped with an
    // alert in the log and kept in failed-results.jsonl for the owner.
    _refused(result, error) {
        this.log.error(`[ALERT] [meta] game ${result.gameId} was refused by record_match_result and is NOT recorded: `
            + `${error.message}; kept in ${this.queue.failedPath}`);
        this._safe(() => this.queue.deadLetter(result, error.message));
    }

    // LEGACY: 1.x writes, at most once
    async _legacy(result) {
        try {
            return await this.legacy.record(result);
        } catch (error) {
            this.log.error(`[meta] LEGACY recording of game ${result.gameId} failed: ${error.message}`);
            return null;
        }
    }

    _enqueue(result, reason) {
        const now = this.now();
        const entry = {
            result,
            attempts: 1,
            firstQueuedAt: now,
            nextAttemptAt: now + this.backoffBaseMs,
            lastError: String(reason || 'unknown').slice(0, 300)
        };
        this.log.error(`[meta] game ${result.gameId} could not be recorded yet (${entry.lastError}); queued for retry`);
        this._safe(() => this.queue.upsert(entry), () => this.queue.entries.set(result.gameId, entry));
        this._schedule();
    }

    _backoff(entry, reason) {
        const attempts = entry.attempts + 1;
        const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(20, attempts - 1));
        const next = { ...entry, attempts, nextAttemptAt: this.now() + Math.round(delay * (0.8 + 0.4 * this.random())),
            lastError: String(reason || 'unknown').slice(0, 300) };
        this._safe(() => this.queue.upsert(next), () => this.queue.entries.set(entry.result.gameId, next));
    }

    // Retries every queued result that is due. Concurrent calls share one run.
    flush({ all = false } = {}) {
        if (!this.flushing) {
            this.flushing = this._flush(all).finally(() => {
                this.flushing = null;
                this._schedule();
            });
        }
        return this.flushing;
    }

    async _flush(all) {
        const now = this.now();
        const due = this.queue.list()
            .filter(entry => all || entry.nextAttemptAt <= now)
            .sort((a, b) => a.firstQueuedAt - b.firstQueuedAt);
        for (const entry of due) {
            const { result } = entry;
            if (this.inflight.has(result.gameId)) continue;
            if (now - entry.firstQueuedAt > this.maxAgeMs) {
                this.log.error(`[ALERT] [meta] game ${result.gameId} could not be recorded for ${Math.round(this.maxAgeMs / DAY_MS)} days; moved to the failed list`);
                this._safe(() => this.queue.deadLetter(result, `expired: ${entry.lastError}`));
                continue;
            }
            const state = await this.caps.ensureKnown('recordMatchResult');
            if (state === 'missing') {
                this._safe(() => this.queue.remove(result.gameId));
                const summary = await this._legacy(result);
                if (summary) this._deliver(result, summary);
                continue;
            }
            if (state !== 'available') {
                this._backoff(entry, `record_match_result is ${state}`);
                continue;
            }
            try {
                const summary = this._accepted(result, await this._call(result, this.attemptTimeoutsMs[0]));
                this._safe(() => this.queue.remove(result.gameId), () => this.queue.entries.delete(result.gameId));
                if (summary) {
                    this.log.info(`[meta] queued game ${result.gameId} recorded after ${entry.attempts} attempt(s)`);
                    this._deliver(result, summary);
                }
            } catch (error) {
                if (retryable(error) || error.kind === 'missing' || error.kind === 'denied') {
                    if (!retryable(error)) this.caps.refresh().catch(() => {});
                    this._backoff(entry, error.message);
                } else {
                    this._refused(result, error);
                }
            }
        }
    }

    _deliver(result, summary) {
        try {
            this.onLateSummary(result, summary);
        } catch (error) {
            this.log.error(`[meta] late reward delivery failed: ${error.message}`);
        }
    }

    // Retry now (e.g. the database came back or a capability changed).
    kick() {
        if (this.stopped || this.queue.size() === 0) return;
        this.queue.list().forEach(entry => { entry.nextAttemptAt = Math.min(entry.nextAttemptAt, this.now()); });
        this.flush().catch(error => this.log.error(`[meta] result queue flush failed: ${error.message}`));
    }

    // Before shutdown: try every queued result once, waiting at most timeoutMs.
    async drain(timeoutMs = 10000) {
        if (this.queue.size() === 0) return 0;
        await Promise.race([
            this.flush({ all: true }).catch(() => {}),
            new Promise(resolve => {
                const timer = this.timers.setTimeout(resolve, timeoutMs);
                if (timer && timer.unref) timer.unref();
            })
        ]);
        return this.queue.size();
    }

    _schedule() {
        if (this.stopped) return;
        if (this.timer) this.timers.clearTimeout(this.timer);
        this.timer = null;
        if (this.queue.size() === 0) return;
        const next = Math.min(...this.queue.list().map(entry => entry.nextAttemptAt));
        this.timer = this.timers.setTimeout(() => {
            this.timer = null;
            this.flush().catch(error => this.log.error(`[meta] result queue flush failed: ${error.message}`));
        }, Math.max(0, next - this.now()));
        if (this.timer && this.timer.unref) this.timer.unref();
    }

    _safe(fn, fallback) {
        try {
            fn();
        } catch (error) {
            this.log.error(`[meta] result queue file error: ${error.message}`);
            if (fallback) fallback();
        }
    }
}

module.exports = { MatchRecorder, validateResult, toRpcArgs };
