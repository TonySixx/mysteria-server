'use strict';

// matchRecorder.record(result) -> Promise<Summary | null>   (interface agreed with WP-SRV-GAME)
//
// GameManager calls it exactly once per finished game. The recorder
// * passes the result to the service-role function record_match_result, which owns
//   every rule (rewards, rank, anti-abuse, challenges, unlocks) and is idempotent by
//   game id — nothing here re-implements those rules;
// * writes the result to the durable queue BEFORE the first attempt and removes it
//   when the database has taken it, so a crash or a SIGTERM in the middle of an
//   attempt loses nothing (SECURITY review LM-1);
// * on a transport/availability error (network, timeout, 5xx, database not
//   reachable, function not found) retries once, then keeps the result queued and
//   retries with exponential backoff until the database takes it;
// * never retries a function error (P0001 codes, 22003, constraints): it is logged
//   with [ALERT], dropped, and kept in failed-results.jsonl for the owner;
// * resolves with the function's summary, or null when the result is still queued or
//   could not be recorded — GameManager then reports `recorded: false`, and the
//   recorder delivers the summary itself (onLateSummary) once the queued result is in;
// * LEGACY: only when the capability check concluded that record_match_result does
//   not exist (see capabilities.js), a result is written with the 1.x writes in
//   legacy.js — and never a result that was ever sent to record_match_result
//   (`attemptedV2`), so a game is never paid twice (SECURITY review M-1). LEGACY
//   writes are not idempotent and are not retried.
//
// result = { gameId, mode: 'pvp'|'ai', player1: uuid (seat 0 / the human),
//            player2: uuid|null, outcome: 'player1'|'player2'|'draw',
//            endReason: 'heroDefeated'|'surrender'|'disconnect', turns, durationSeconds,
//            startedAt, endedAt, aiDifficulty: 'easy'|'medium'|'hard'|null, aiReward,
//            player1Deck: [], player2Deck: [] | null }
// Decks are stored compacted (SECURITY review M-4): [{ cardId, quantity }] when the
// cards carry their database id, otherwise [{ name, quantity }] — about 1 KB per deck
// instead of 8 KB of card objects.

const { DbError } = require('./db');
const { isUuid } = require('./auth');
const { QueueFullError } = require('./resultQueue');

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

// [card objects | card ids | {name, quantity}] -> [{ name, quantity }] / [{ cardId, quantity }],
// sorted, so a result is small in the queue and identical on every attempt.
function compactDeck(deck) {
    if (!Array.isArray(deck)) return [];
    const counts = new Map();
    for (const card of deck) {
        let key = null;
        let quantity = 1;
        const counted = card && typeof card === 'object' && !('manaCost' in card)
            && Number.isInteger(card.quantity) && card.quantity > 0 && card.quantity <= 30;
        if (card && typeof card === 'object' && Number.isInteger(card.cardId)) {
            // the database id, when the engine keeps it on the card
            key = `i:${card.cardId}`;
            if (counted) quantity = card.quantity;
        } else if (card && typeof card === 'object' && typeof card.name === 'string') {
            key = `n:${card.name.slice(0, 100)}`;
            if (counted) quantity = card.quantity;
        } else if (Number.isInteger(card)) {
            key = `i:${card}`;
        }
        if (key) counts.set(key, (counts.get(key) || 0) + quantity);
    }
    return [...counts.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, 60)
        .map(([key, quantity]) => (key.startsWith('n:')
            ? { name: key.slice(2), quantity }
            : { cardId: Number(key.slice(2)), quantity }));
}

// Plain JSON copy with compact decks, for the queue and the RPC.
function plainResult(result) {
    const copy = JSON.parse(JSON.stringify({ ...result, player1Deck: undefined, player2Deck: undefined }));
    copy.player1Deck = compactDeck(result.player1Deck);
    copy.player2Deck = result.player2Deck === null || result.mode === 'ai' ? [] : compactDeck(result.player2Deck);
    return copy;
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

function retryable(error) {
    return !(error instanceof DbError) || error.kind === 'transient';
}

// Errors that say "not reachable / not deployed right now", not "this result is wrong".
function keepQueued(error) {
    return retryable(error) || error.kind === 'missing' || error.kind === 'denied';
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
        this.alertedLegacyBlock = new Set();
    }

    // Loads the queue left by an earlier process and starts retrying it.
    start() {
        this.stopped = false;
        try {
            const count = this.queue.load();
            if (count) this.log.info(`[meta] ${count} match result(s) waiting from an earlier run`);
        } catch (error) {
            this.log.error(`[ALERT] [meta] result queue could not be loaded: ${error.message}`);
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
                this._safe(() => this.queue.deadLetter(plainResult(result), `invalid: ${problems.join(', ')}`), result.gameId);
            }
            return Promise.reject(error);
        }
        const gameId = result.gameId;
        if (this.inflight.has(gameId)) return this.inflight.get(gameId);
        if (this.queue.has(gameId)) return Promise.resolve(null);

        const promise = this._recordNow(plainResult(result)).finally(() => {
            this.inflight.delete(gameId);
            this._schedule();
        });
        this.inflight.set(gameId, promise);
        return promise;
    }

    // 'missing' (LEGACY) only on a database that was never seen as 2.0 (re-check NEW-L1)
    async _recordState() {
        const state = await this.caps.ensureKnown('recordMatchResult');
        if (state === 'missing' && typeof this.caps.isV2Database === 'function' && this.caps.isV2Database()) return 'unknown';
        return state;
    }

    async _recordNow(result) {
        const state = await this._recordState();
        if (state === 'missing') return this._legacy(result);

        // Write ahead: on disk before anything is sent.
        const queued = await this._put({ result, attemptedV2: state === 'available', firstQueuedAt: this.now() });
        if (state !== 'available') {
            this.log.error(`[meta] game ${result.gameId}: record_match_result is ${state}; result queued`);
            if (!queued) await this._refused(result, new Error('result queue is full'), 'queue full');
            this._schedule();
            return null;
        }

        let lastError = null;
        for (let attempt = 0; attempt < this.attemptTimeoutsMs.length; attempt++) {
            if (attempt > 0) await new Promise(resolve => this.timers.setTimeout(resolve, this.retryDelayMs));
            try {
                const summary = this._accepted(result, await this._call(result, this.attemptTimeoutsMs[attempt]));
                this._safe(() => this.queue.remove(result.gameId), result.gameId);
                return summary;
            } catch (error) {
                lastError = error;
                if (!retryable(error)) break;
            }
        }

        if (keepQueued(lastError)) {
            if (!retryable(lastError)) this.caps.refresh().catch(() => {});
            this.log.error(`[meta] game ${result.gameId} could not be recorded yet (${lastError?.message}); queued for retry`);
            if (!queued) {
                await this._refused(result, lastError, 'queue full');
                return null;
            }
            this._backoff(result.gameId, 1, lastError?.message);
            this._schedule();
            return null;
        }
        await this._refused(result, lastError);
        return null;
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

    // Function errors and results that cannot be kept: never retried.
    async _refused(result, error, kind = 'refused by record_match_result') {
        this.log.error(`[ALERT] [meta] game ${result.gameId} is NOT recorded (${kind}): ${error?.message}; `
            + `kept in ${this.queue.failedPath}`);
        try {
            await this.queue.deadLetter(result, `${kind}: ${error?.message}`);
        } catch (fileError) {
            this.log.error(`[ALERT] [meta] result queue file error (game ${result.gameId}): ${fileError.message}`);
        }
    }

    // Resolves false when the queue is full (the result is then not kept). A file
    // error keeps the entry in memory (put() already holds it there) with [ALERT].
    async _put(entry) {
        let written;
        try {
            written = this.queue.put(entry);
        } catch (error) {
            if (error instanceof QueueFullError) return false;
            throw error;
        }
        try {
            await written;
        } catch (error) {
            this.log.error(`[ALERT] [meta] result queue file error: ${error.message}; game ${entry.result.gameId} kept in memory only`);
        }
        return true;
    }

    // LEGACY: 1.x writes, at most once, only for results never sent to record_match_result
    async _legacy(result) {
        try {
            return await this.legacy.record(result);
        } catch (error) {
            this.log.error(`[meta] LEGACY recording of game ${result.gameId} failed: ${error.message}`);
            return null;
        }
    }

    _backoff(gameId, attempts, reason) {
        const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(20, Math.max(0, attempts - 1)));
        this.queue.touch(gameId, {
            attempts,
            nextAttemptAt: this.now() + Math.round(delay * (0.8 + 0.4 * this.random())),
            lastError: String(reason || 'unknown').slice(0, 300)
        });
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
            const gameId = result.gameId;
            if (this.inflight.has(gameId) || !this.queue.has(gameId)) continue;
            if (now - entry.firstQueuedAt > this.maxAgeMs) {
                await this._refused(result, new Error(entry.lastError || 'no answer'),
                    `not recorded for ${Math.round(this.maxAgeMs / DAY_MS)} days`);
                continue;
            }
            const work = this._retry(entry);
            this.inflight.set(gameId, work);
            try {
                await work;
            } finally {
                this.inflight.delete(gameId);
            }
        }
    }

    async _retry(entry) {
        const { result } = entry;
        const gameId = result.gameId;
        const attempts = (entry.attempts || 0) + 1;
        const state = await this._recordState();
        if (state === 'missing') {
            if (entry.attemptedV2) {
                // It may already be recorded by record_match_result: a LEGACY write could pay it twice.
                if (!this.alertedLegacyBlock.has(gameId)) {
                    this.alertedLegacyBlock.add(gameId);
                    this.log.error(`[ALERT] [meta] game ${gameId} was sent to record_match_result before, which is now `
                        + 'reported missing; it stays queued and is never written through LEGACY');
                }
                this._backoff(gameId, attempts, 'record_match_result missing');
                return;
            }
            this._safe(() => this.queue.remove(gameId), gameId);
            const summary = await this._legacy(result);
            if (summary) this._deliver(result, summary);
            return;
        }
        if (state !== 'available') {
            this._backoff(gameId, attempts, `record_match_result is ${state}`);
            return;
        }
        if (!entry.attemptedV2) {
            // durable marker before the first call: from now on never LEGACY
            await this._put({ ...entry, attemptedV2: true });
        }
        try {
            const summary = this._accepted(result, await this._call(result, this.attemptTimeoutsMs[0]));
            this._safe(() => this.queue.remove(gameId), gameId);
            if (summary) {
                this.log.info(`[meta] queued game ${gameId} recorded after ${attempts} attempt(s)`);
                this._deliver(result, summary);
            }
        } catch (error) {
            if (keepQueued(error)) {
                if (!retryable(error)) this.caps.refresh().catch(() => {});
                this._backoff(gameId, attempts, error.message);
            } else {
                await this._refused(result, error);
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

    // Before shutdown: wait for attempts in flight and try every queued result once,
    // at most timeoutMs. Whatever is left stays in the queue file for the next start.
    async drain(timeoutMs = 10000) {
        let timer = null;
        const deadline = new Promise(resolve => {
            timer = this.timers.setTimeout(resolve, timeoutMs);
            if (timer && timer.unref) timer.unref();
        });
        await Promise.race([
            (async () => {
                await Promise.allSettled([...this.inflight.values()]);
                if (this.flushing) await this.flushing.catch(() => {});
                if (this.queue.size() > 0) await this.flush({ all: true }).catch(() => {});
                await this.queue.idle();
            })(),
            deadline
        ]);
        if (timer) this.timers.clearTimeout(timer);
        return this.queue.size();
    }

    _schedule() {
        if (this.stopped) return;
        if (this.timer) this.timers.clearTimeout(this.timer);
        this.timer = null;
        // results whose attempt is running are rescheduled when it ends
        const waiting = this.queue.list().filter(entry => !this.inflight.has(entry.result.gameId));
        if (waiting.length === 0) return;
        const next = Math.min(...waiting.map(entry => entry.nextAttemptAt));
        if (!Number.isFinite(next)) return;
        this.timer = this.timers.setTimeout(() => {
            this.timer = null;
            this.flush().catch(error => this.log.error(`[meta] result queue flush failed: ${error.message}`));
        }, Math.max(0, next - this.now()));
        if (this.timer && this.timer.unref) this.timer.unref();
    }

    // Queue writes that nobody waits for: a failure is reported, never thrown.
    _safe(fn, gameId) {
        try {
            Promise.resolve(fn()).catch(error => {
                this.log.error(`[ALERT] [meta] result queue file error (game ${gameId}): ${error.message}`);
            });
        } catch (error) {
            this.log.error(`[ALERT] [meta] result queue file error (game ${gameId}): ${error.message}`);
        }
    }
}

module.exports = { MatchRecorder, validateResult, toRpcArgs, compactDeck, plainResult };
