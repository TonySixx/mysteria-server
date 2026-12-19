'use strict';

// Token buckets for connection attempts and socket events (SECURITY-AUDIT M9, §4.9).

class TokenBucket {
    constructor(capacity, refillPerSecond, now) {
        this.capacity = capacity;
        this.refillPerSecond = refillPerSecond;
        this.tokens = capacity;
        this.updatedAt = now;
    }

    take(now, cost = 1) {
        const elapsed = Math.max(0, now - this.updatedAt) / 1000;
        this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSecond);
        this.updatedAt = now;
        if (this.tokens < cost) return false;
        this.tokens -= cost;
        return true;
    }

    isFull(now) {
        const elapsed = Math.max(0, now - this.updatedAt) / 1000;
        return this.tokens + elapsed * this.refillPerSecond >= this.capacity;
    }
}

// Many keys (e.g. one bucket per IP address). Full buckets are pruned, so memory is
// bounded by the keys that were active recently; above maxKeys new keys are refused.
// Pruning walks the map, so it runs at most once per pruneIntervalMs.
class KeyedLimiter {
    constructor({ capacity, refillPerSecond, maxKeys = 50000, pruneIntervalMs = 1000, now = Date.now }) {
        this.capacity = capacity;
        this.refillPerSecond = refillPerSecond;
        this.maxKeys = maxKeys;
        this.pruneIntervalMs = pruneIntervalMs;
        this.now = now;
        this.buckets = new Map();
        this.prunedAt = -Infinity;
    }

    take(key, cost = 1) {
        const now = this.now();
        let bucket = this.buckets.get(key);
        if (!bucket) {
            if (this.buckets.size >= this.maxKeys && now - this.prunedAt >= this.pruneIntervalMs) this.prune();
            if (this.buckets.size >= this.maxKeys) return false;
            bucket = new TokenBucket(this.capacity, this.refillPerSecond, now);
            this.buckets.set(key, bucket);
        }
        return bucket.take(now, cost);
    }

    // Would take(key, cost) succeed? (consumes nothing)
    has(key, cost = 1) {
        const bucket = this.buckets.get(key);
        if (!bucket) return this.buckets.size < this.maxKeys || this.capacity >= cost;
        const now = this.now();
        const elapsed = Math.max(0, now - bucket.updatedAt) / 1000;
        return Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerSecond) >= cost;
    }

    prune() {
        const now = this.now();
        this.prunedAt = now;
        for (const [key, bucket] of this.buckets) {
            if (bucket.isFull(now)) this.buckets.delete(key);
        }
    }
}

module.exports = { TokenBucket, KeyedLimiter };
