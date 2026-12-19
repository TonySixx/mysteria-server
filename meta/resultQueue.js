'use strict';

// Durable queue of match results that could not be recorded yet.
//
// * pending-results.json — every result still waiting, rewritten atomically
//   (temporary file + rename) on each change, read back at start-up. A result
//   survives a crash or restart of the process as long as the directory survives
//   (MATCH_QUEUE_DIR; on Render put it on a persistent disk, otherwise a redeploy
//   starts with an empty directory — the shutdown handler tries to flush first).
// * failed-results.jsonl — results the database refused (bad input, unknown
//   player) or that kept failing for MAX_AGE; kept for the owner, never retried.
// Recording is idempotent by game id in the database, so replaying an entry that
// was in fact recorded is harmless.

const fs = require('node:fs');
const path = require('node:path');

const PENDING_FILE = 'pending-results.json';
const FAILED_FILE = 'failed-results.jsonl';

class ResultQueue {
    constructor({ dir, log = console, fsImpl = fs }) {
        this.dir = dir;
        this.log = log;
        this.fs = fsImpl;
        this.entries = new Map();   // gameId -> { result, attempts, firstQueuedAt, nextAttemptAt, lastError }
        this.ready = false;
    }

    get pendingPath() {
        return path.join(this.dir, PENDING_FILE);
    }

    get failedPath() {
        return path.join(this.dir, FAILED_FILE);
    }

    ensureDir() {
        this.fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const ignore = path.join(this.dir, '.gitignore');
        if (!this.fs.existsSync(ignore)) this.fs.writeFileSync(ignore, '*\n');
    }

    // Loads what an earlier process left behind. A damaged file is kept aside, not lost.
    load() {
        this.ensureDir();
        this.ready = true;
        if (!this.fs.existsSync(this.pendingPath)) return 0;
        try {
            const list = JSON.parse(this.fs.readFileSync(this.pendingPath, 'utf8'));
            for (const entry of Array.isArray(list) ? list : []) {
                if (entry && entry.result && typeof entry.result.gameId === 'string') {
                    this.entries.set(entry.result.gameId, { ...entry, nextAttemptAt: 0 });
                }
            }
        } catch (error) {
            const aside = `${this.pendingPath}.damaged-${Date.now()}`;
            this.fs.renameSync(this.pendingPath, aside);
            this.log.error(`[meta] result queue file was unreadable; moved to ${path.basename(aside)}: ${error.message}`);
        }
        return this.entries.size;
    }

    size() {
        return this.entries.size;
    }

    has(gameId) {
        return this.entries.has(gameId);
    }

    get(gameId) {
        return this.entries.get(gameId);
    }

    list() {
        return [...this.entries.values()];
    }

    upsert(entry) {
        this.entries.set(entry.result.gameId, entry);
        this.persist();
    }

    remove(gameId) {
        if (this.entries.delete(gameId)) this.persist();
    }

    deadLetter(result, reason) {
        this.ensureDir();
        const line = JSON.stringify({ at: new Date().toISOString(), reason, result });
        this.fs.appendFileSync(this.failedPath, `${line}\n`, { mode: 0o600 });
        this.remove(result.gameId);
    }

    persist() {
        this.ensureDir();
        const tmp = `${this.pendingPath}.tmp`;
        this.fs.writeFileSync(tmp, JSON.stringify(this.list()), { mode: 0o600 });
        this.fs.renameSync(tmp, this.pendingPath);
    }
}

module.exports = { ResultQueue, PENDING_FILE, FAILED_FILE };
