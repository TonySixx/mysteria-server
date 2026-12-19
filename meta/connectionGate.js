'use strict';

// Who may open a socket (SECURITY review M-2).
//
// * Per address, only FAILED sign-ins count: a refused handshake, or a connection
//   that closes without signing in. Players behind one address (a proxy that does
//   not forward the client address, a school, carrier NAT) are therefore not locked
//   out by one bad client next to them. An address whose failure budget is used up
//   is refused before any token is checked.
// * Per address, at most `maxPendingPerAddress` connections may be open without a
//   signed-in user at the same time.
// * Per account, successful sign-ins are limited (session takeovers are cheap for
//   the client and not for the server).
// * Global safety valve: at most `maxPendingTotal` connections without a signed-in
//   user, and a global budget of failed sign-ins per second. One address can use at
//   most its own budgets, which are far below the global ones, so it cannot trip
//   the valve alone; a flood from many addresses trips it and is reported with
//   [ALERT].
// Addresses are grouped: IPv4-mapped IPv6 as IPv4, IPv6 by its /64 prefix.

const net = require('node:net');
const { KeyedLimiter, TokenBucket } = require('./rateLimit');

const DEFAULTS = {
    failuresPerAddress: 20, failureRefillPerSecond: 0.5,
    maxPendingPerAddress: 10, maxPendingTotal: 1000,
    signInsPerAccount: 10, signInRefillPerSecond: 0.2,
    globalFailures: 400, globalFailureRefillPerSecond: 40
};

// Groups one client's addresses: IPv4 as is, IPv6 by /64.
function addressKey(address) {
    if (typeof address !== 'string' || !address) return 'unknown';
    let value = address.trim();
    if (value.startsWith('[') && value.includes(']')) value = value.slice(1, value.indexOf(']'));
    const zone = value.indexOf('%');
    if (zone !== -1) value = value.slice(0, zone);
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(value);
    if (mapped) return mapped[1];
    if (net.isIPv4(value)) return value;
    if (!net.isIPv6(value)) return value.slice(0, 64);
    // expand to 8 groups and keep the first 4
    const [head, tail = ''] = value.toLowerCase().split('::');
    const left = head ? head.split(':') : [];
    const right = value.includes('::') ? (tail ? tail.split(':') : []) : [];
    if (right.length && right[right.length - 1].includes('.')) right.splice(-1, 1, '0', '0');
    if (left.length && left[left.length - 1].includes('.')) left.splice(-1, 1, '0', '0');
    const fill = value.includes('::') ? Array(Math.max(0, 8 - left.length - right.length)).fill('0') : [];
    const groups = [...left, ...fill, ...right].map(group => (group || '0').replace(/^0+(?=.)/, ''));
    return `${groups.slice(0, 4).join(':')}::/64`;
}

class ConnectionGate {
    constructor({ log = console, now = Date.now, ...limits } = {}) {
        this.log = log;
        this.now = now;
        this.limits = { ...DEFAULTS, ...limits };
        const l = this.limits;
        this.failures = new KeyedLimiter({ capacity: l.failuresPerAddress, refillPerSecond: l.failureRefillPerSecond, now });
        this.signIns = new KeyedLimiter({ capacity: l.signInsPerAccount, refillPerSecond: l.signInRefillPerSecond, now });
        this.globalFailures = new TokenBucket(l.globalFailures, l.globalFailureRefillPerSecond, now());
        this.pending = new Map();      // address key -> open connections without a signed-in user
        this.pendingTotal = 0;
        this.valveOpen = false;
        this.alertedAt = -Infinity;
    }

    // allowRequest: may this address open a new connection? Returns null or the reason.
    admit(address) {
        const key = addressKey(address);
        if (this.valveOpen && this.globalFailures.isFull(this.now())) this.valveOpen = false;
        if (this.valveOpen || this.pendingTotal >= this.limits.maxPendingTotal) {
            this._alert(this.valveOpen
                ? 'too many failed sign-ins from many addresses; new connections are refused for now'
                : `${this.pendingTotal} connections are open without sign-in; new connections are refused for now`);
            return 'server busy';
        }
        if (!this.failures.has(key)) return 'too many failed sign-ins';
        if ((this.pending.get(key) || 0) >= this.limits.maxPendingPerAddress) return 'too many connections';
        return null;
    }

    // An engine connection was opened from this address (not signed in yet).
    opened(address) {
        const key = addressKey(address);
        this.pending.set(key, (this.pending.get(key) || 0) + 1);
        this.pendingTotal += 1;
        return { key, state: 'pending' };
    }

    // Before a token is checked: may this connection try to sign in?
    mayTry(ticket) {
        return this.failures.has(ticket.key);
    }

    // A sign-in failed (refused handshake).
    failed(ticket) {
        ticket.refused = true;
        this._countFailure(ticket.key);
    }

    _countFailure(key) {
        this.failures.take(key);
        if (!this.globalFailures.take(this.now()) && !this.valveOpen) {
            this.valveOpen = true;
            this._alert('too many failed sign-ins from many addresses; new connections are refused for now');
        }
    }

    // Per-account limit for successful sign-ins.
    maySignIn(userId) {
        return this.signIns.take(userId);
    }

    // The connection has a signed-in user: it no longer counts as pending.
    signedIn(ticket) {
        if (ticket.state !== 'pending') return;
        ticket.state = 'signed-in';
        this._release(ticket.key);
    }

    // The engine connection closed. Without a sign-in it counts as a failure.
    closed(ticket) {
        if (ticket.state !== 'pending') return;
        ticket.state = 'closed';
        this._release(ticket.key);
        if (!ticket.refused) this._countFailure(ticket.key);
    }

    _release(key) {
        const left = (this.pending.get(key) || 1) - 1;
        if (left > 0) this.pending.set(key, left);
        else this.pending.delete(key);
        this.pendingTotal = Math.max(0, this.pendingTotal - 1);
    }

    _alert(message) {
        const now = this.now();
        if (now - this.alertedAt < 60000) return;
        this.alertedAt = now;
        this.log.error(`[ALERT] [meta] connection gate: ${message}`);
    }
}

module.exports = { ConnectionGate, addressKey, GATE_DEFAULTS: DEFAULTS };
