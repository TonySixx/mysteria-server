'use strict';

// Durable queue of match results that are not recorded yet.
//
// * pending-results.jsonl — an append-only journal: one line per change,
//   {"op":"put","entry":{…}} or {"op":"del","gameId":"…"}. Writes are asynchronous
//   (the game loop never waits for the disk) and group-committed: the lines that
//   arrive while a write is running go out together, with one fsync. put() resolves
//   once its line is on disk. A put costs one small append, whatever the queue size
//   (SECURITY review M-4). The journal is compacted (rewritten with only the live
//   entries, temporary file + fsync + rename) once it holds far more lines than
//   entries. The in-memory state changes at once; the file follows in order.
//   It is read back at start-up, so a result survives a crash or a restart as long
//   as the directory survives (MATCH_QUEUE_DIR; on Render a persistent disk).
// * failed-results.jsonl — results that are never retried: refused by the database,
//   too old, or no room left in the queue. Kept for the owner.
// Entries hold the result (decks compacted to names and counts) and whether it was
// ever sent to record_match_result (`attemptedV2`). Retry timing lives in memory only.
// Recording is idempotent by game id in the database, so replaying an entry that
// was in fact recorded is harmless.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const PENDING_FILE = 'pending-results.jsonl';
const OLD_PENDING_FILE = 'pending-results.json';   // whole-file format of the first 2.0 builds
const FAILED_FILE = 'failed-results.jsonl';
const DEFAULT_MAX_ENTRIES = 5000;

class QueueFullError extends Error {}

class ResultQueue {
    constructor({ dir, log = console, maxEntries = DEFAULT_MAX_ENTRIES }) {
        this.dir = dir;
        this.log = log;
        this.fs = fs;
        this.maxEntries = maxEntries;
        this.chain = Promise.resolve();   // file writes, in order
        this.batch = null;                // lines waiting for the next write
        this.entries = new Map();   // gameId -> { result, attemptedV2, firstQueuedAt, attempts, nextAttemptAt, lastError }
        this.journalLines = 0;
        this.dirReady = false;
        this.warnedFull = false;
    }

    get pendingPath() {
        return path.join(this.dir, PENDING_FILE);
    }

    get failedPath() {
        return path.join(this.dir, FAILED_FILE);
    }

    ensureDir() {
        if (this.dirReady) return;
        const created = this.fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        // keeps the queue out of git when it lives in the checkout (the default .data);
        // a directory that existed already is left alone
        if (created) this.fs.writeFileSync(path.join(this.dir, '.gitignore'), '*\n');
        this.dirReady = true;
    }

    // Loads what an earlier process left behind. Damaged lines are reported with
    // [ALERT]; the file is copied aside before it is compacted, nothing is lost.
    load() {
        this.ensureDir();
        this.entries.clear();
        this.journalLines = 0;
        const text = this.fs.existsSync(this.pendingPath) ? this.fs.readFileSync(this.pendingPath, 'utf8') : '';
        let damaged = 0;
        for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            this.journalLines += 1;
            let record;
            try {
                record = JSON.parse(line);
            } catch {
                damaged += 1;
                continue;
            }
            if (record && record.op === 'put' && record.entry && record.entry.result
                && typeof record.entry.result.gameId === 'string') {
                this.entries.set(record.entry.result.gameId, this._fresh(record.entry));
            } else if (record && record.op === 'del' && typeof record.gameId === 'string') {
                this.entries.delete(record.gameId);
            } else {
                damaged += 1;
            }
        }
        damaged += this._importOldFile();
        if (damaged) {
            const aside = `${this.pendingPath}.damaged-${Date.now()}`;
            this.fs.copyFileSync(this.pendingPath, aside);
            this.log.error(`[ALERT] [meta] result queue: ${damaged} damaged line(s) in ${PENDING_FILE}; `
                + `the file was copied to ${path.basename(aside)} and the readable entries kept`);
        }
        this._compactSync();
        return this.entries.size;
    }

    // A queue written by an earlier build (one JSON array). Its entries may have been
    // sent to record_match_result already, so they are never written through LEGACY.
    _importOldFile() {
        const oldPath = path.join(this.dir, OLD_PENDING_FILE);
        if (!this.fs.existsSync(oldPath)) return 0;
        let list;
        try {
            list = JSON.parse(this.fs.readFileSync(oldPath, 'utf8'));
        } catch {
            list = null;
        }
        if (!Array.isArray(list)) {
            this.fs.renameSync(oldPath, `${oldPath}.damaged-${Date.now()}`);
            return 1;
        }
        for (const entry of list) {
            if (entry && entry.result && typeof entry.result.gameId === 'string' && !this.entries.has(entry.result.gameId)) {
                this.entries.set(entry.result.gameId, this._fresh({ ...entry, attemptedV2: true }));
            }
        }
        this._compactSync();
        this.fs.renameSync(oldPath, `${oldPath}.imported-${Date.now()}`);
        this.log.info(`[meta] result queue: ${list.length} result(s) imported from ${OLD_PENDING_FILE}`);
        return 0;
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

    // Adds or replaces an entry. The entry is in the queue at once; the returned
    // promise resolves when it is on disk. Throws QueueFullError (synchronously) when
    // the queue holds maxEntries results already.
    put(entry) {
        const gameId = entry.result.gameId;
        if (!this.entries.has(gameId) && this.entries.size >= this.maxEntries) {
            throw new QueueFullError(`result queue is full (${this.maxEntries} results)`);
        }
        const stored = { result: entry.result, attemptedV2: Boolean(entry.attemptedV2), firstQueuedAt: entry.firstQueuedAt };
        this.entries.set(gameId, { ...this._fresh(stored), ...this._runtime(entry) });
        if (!this.warnedFull && this.entries.size >= this.maxEntries * 0.8) {
            this.warnedFull = true;
            this.log.error(`[ALERT] [meta] result queue holds ${this.entries.size} results (limit ${this.maxEntries}); `
                + 'the database has not taken results for a long time');
        }
        return this._journal({ op: 'put', entry: stored });
    }

    // Retry timing: memory only.
    touch(gameId, runtime) {
        const entry = this.entries.get(gameId);
        if (entry) Object.assign(entry, this._runtime(runtime));
    }

    remove(gameId) {
        if (!this.entries.has(gameId)) return Promise.resolve();
        this.entries.delete(gameId);
        if (this.entries.size < this.maxEntries * 0.5) this.warnedFull = false;
        return this._journal({ op: 'del', gameId });
    }

    deadLetter(result, reason) {
        const line = JSON.stringify({ at: new Date().toISOString(), reason, result });
        return Promise.all([this._write(this.failedPath, line), this.remove(result.gameId)]);
    }

    // Resolves when every write so far is on disk.
    idle() {
        return this.chain;
    }

    _journal(record) {
        this.journalLines += 1;
        const written = this._write(this.pendingPath, JSON.stringify(record));
        if (this.journalLines > 2 * this.entries.size + 64) {
            this.chain = this.chain.then(() => this._compact()).catch(error => {
                this.log.error(`[ALERT] [meta] result queue compaction failed: ${error.message}`);
            });
        }
        return written;
    }

    // Group commit: lines that arrive while a write runs go out together.
    _write(file, line) {
        if (!this.batch) {
            const batch = { files: new Map() };
            this.batch = batch;
            batch.promise = this.chain.then(() => {
                this.batch = null;
                return this._writeBatch(batch);
            });
            this.chain = batch.promise.catch(error => {
                this.log.error(`[ALERT] [meta] result queue file error: ${error.message}`);
            });
        }
        const lines = this.batch.files.get(file) || [];
        lines.push(line);
        this.batch.files.set(file, lines);
        return this.batch.promise;
    }

    async _writeBatch(batch) {
        this.ensureDir();
        for (const [file, lines] of batch.files) {
            const handle = await fsp.open(file, 'a', 0o600);
            try {
                await handle.write(`${lines.join('\n')}\n`);
                await handle.sync();
            } finally {
                await handle.close();
            }
        }
    }

    _snapshotLines() {
        return this.list().map(entry => JSON.stringify({
            op: 'put', entry: { result: entry.result, attemptedV2: entry.attemptedV2, firstQueuedAt: entry.firstQueuedAt }
        }));
    }

    // Rewrites the journal with only the live entries (runs in the write chain).
    async _compact() {
        this.ensureDir();
        const lines = this._snapshotLines();
        const tmp = `${this.pendingPath}.tmp`;
        const handle = await fsp.open(tmp, 'w', 0o600);
        try {
            if (lines.length) await handle.write(`${lines.join('\n')}\n`);
            await handle.sync();
        } finally {
            await handle.close();
        }
        await fsp.rename(tmp, this.pendingPath);
        this.journalLines = lines.length;
    }

    // At start-up, before any asynchronous write.
    _compactSync() {
        this.ensureDir();
        const lines = this._snapshotLines();
        const tmp = `${this.pendingPath}.tmp`;
        const fd = this.fs.openSync(tmp, 'w', 0o600);
        try {
            if (lines.length) this.fs.writeSync(fd, `${lines.join('\n')}\n`);
            this.fs.fsyncSync(fd);
        } finally {
            this.fs.closeSync(fd);
        }
        this.fs.renameSync(tmp, this.pendingPath);
        this.journalLines = lines.length;
    }

    _fresh(stored) {
        return {
            result: stored.result,
            attemptedV2: Boolean(stored.attemptedV2),
            firstQueuedAt: Number.isFinite(stored.firstQueuedAt) ? stored.firstQueuedAt : Date.now(),
            attempts: 0,
            nextAttemptAt: 0,
            lastError: null
        };
    }

    _runtime(source) {
        const runtime = {};
        for (const key of ['attempts', 'nextAttemptAt', 'lastError']) {
            if (source[key] !== undefined) runtime[key] = source[key];
        }
        return runtime;
    }
}

module.exports = { ResultQueue, QueueFullError, PENDING_FILE, FAILED_FILE, DEFAULT_MAX_ENTRIES };
