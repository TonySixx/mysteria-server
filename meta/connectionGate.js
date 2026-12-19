'use strict';

// Who may open a socket (SECURITY review M-2, re-check NEW-M1).
//
// Addresses are counted per prefix level: an IPv4 address on its own; an IPv6
// address per /64 (one device or home network), and aggregated per /56 (a normal
// home allocation = 256 /64s) and per /48 (a site), each level with its own, higher
// budget. One customer therefore cannot multiply its budget by spreading over the
// /64s it owns. IPv4-mapped IPv6 counts as IPv4.
//
// * Failed sign-ins: a refused handshake, or a connection that closes without
//   signing in. Every prefix level has a budget; a prefix whose budget is used up is
//   refused before any token is checked. Players behind one address (a school,
//   carrier NAT) are not locked out by successful sign-ins next to them: those do
//   not count.
// * Connections open without a signed-in user: limited per prefix level.
// * Per account, successful sign-ins are limited (session takeovers are cheap for
//   the client and not for the server).
// * Global safety valve: a global budget of refused handshakes (token checks that
//   failed). Idle connections and their closes never feed it, and no single prefix
//   can trip it: its own budgets are far below the global one. The gate is busy
//   while the valve is open (a flood from many prefixes) or while `maxPendingTotal`
//   connections are open without a sign-in ([ALERT] either way). A busy gate lets
//   new connections in only through a small reserved share (global, and per IPv4
//   address / IPv6 /48); such a connection is accepted only if it signs in as a
//   player with a running game, so a dropped player can still return to the game,
//   and token checks stay bounded.

const net = require('node:net');
const { KeyedLimiter, TokenBucket } = require('./rateLimit');

const DEFAULTS = {
    // IPv4 address / IPv6 /64
    failuresPerAddress: 20, failureRefillPerSecond: 0.5, maxPendingPerAddress: 10,
    // IPv6 /56
    failuresPer56: 60, failureRefillPer56: 1.5, maxPendingPer56: 30,
    // IPv6 /48
    failuresPer48: 150, failureRefillPer48: 4, maxPendingPer48: 80,
    signInsPerAccount: 10, signInRefillPerSecond: 0.2,
    // the gate is busy while the valve is open or this many connections are not signed in
    globalFailures: 400, globalFailureRefillPerSecond: 40, maxPendingTotal: 1000,
    // while busy: connections that may try to return to a running game (all, and per
    // IPv4 address / IPv6 /48, so one network cannot use up the reserve)
    reconnectReserve: 50, reconnectReserveRefillPerSecond: 10,
    reconnectsPerNetwork: 3, reconnectRefillPerNetwork: 0.2
};

// IPv6 text -> 8 numbers (16 bits each), or null
function ipv6Groups(value) {
    if (!net.isIPv6(value)) return null;
    let text = value.toLowerCase();
    const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
    if (dotted) {
        const [a, b, c, d] = dotted[1].split('.').map(Number);
        text = `${text.slice(0, -dotted[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const [head, tail] = text.split('::');
    const left = head ? head.split(':') : [];
    const right = text.includes('::') ? (tail ? tail.split(':') : []) : [];
    const fill = text.includes('::') ? Array(Math.max(0, 8 - left.length - right.length)).fill('0') : [];
    return [...left, ...fill, ...right].map(group => parseInt(group || '0', 16));
}

function clean(address) {
    let value = address.trim();
    if (value.startsWith('[') && value.includes(']')) value = value.slice(1, value.indexOf(']'));
    const zone = value.indexOf('%');
    if (zone !== -1) value = value.slice(0, zone);
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(value);
    return mapped ? mapped[1] : value;
}

// The prefixes an address is counted under: [{ level, key }], most specific first.
function addressKeys(address) {
    if (typeof address !== 'string' || !address) return [{ level: 'address', key: 'unknown' }];
    const value = clean(address);
    if (net.isIPv4(value)) return [{ level: 'address', key: value }];
    const groups = ipv6Groups(value);
    if (!groups) return [{ level: 'address', key: value.slice(0, 64) }];
    const hex = list => list.map(group => group.toString(16)).join(':');
    return [
        { level: 'address', key: `${hex(groups.slice(0, 4))}::/64` },
        { level: 'p56', key: `${hex(groups.slice(0, 3))}:${(groups[3] & 0xff00).toString(16)}::/56` },
        { level: 'p48', key: `${hex(groups.slice(0, 3))}::/48` }
    ];
}

// One client's group: IPv4 as is, IPv6 by /64.
function addressKey(address) {
    return addressKeys(address)[0].key;
}

class ConnectionGate {
    constructor({ log = console, now = Date.now, ...limits } = {}) {
        this.log = log;
        this.now = now;
        this.limits = { ...DEFAULTS, ...limits };
        const l = this.limits;
        this.levels = {
            address: {
                failures: new KeyedLimiter({ capacity: l.failuresPerAddress, refillPerSecond: l.failureRefillPerSecond, now }),
                maxPending: l.maxPendingPerAddress, pending: new Map()
            },
            p56: {
                failures: new KeyedLimiter({ capacity: l.failuresPer56, refillPerSecond: l.failureRefillPer56, now }),
                maxPending: l.maxPendingPer56, pending: new Map()
            },
            p48: {
                failures: new KeyedLimiter({ capacity: l.failuresPer48, refillPerSecond: l.failureRefillPer48, now }),
                maxPending: l.maxPendingPer48, pending: new Map()
            }
        };
        this.signIns = new KeyedLimiter({ capacity: l.signInsPerAccount, refillPerSecond: l.signInRefillPerSecond, now });
        this.globalFailures = new TokenBucket(l.globalFailures, l.globalFailureRefillPerSecond, now());
        this.reconnectReserve = new TokenBucket(l.reconnectReserve, l.reconnectReserveRefillPerSecond, now());
        this.reconnectsPerNetwork = new KeyedLimiter({ capacity: l.reconnectsPerNetwork, refillPerSecond: l.reconnectRefillPerNetwork, now });
        this.pendingTotal = 0;
        this.valveOpen = false;
        this.alertedAt = -Infinity;
    }

    // allowRequest: { refusal: null | reason, reconnectOnly: boolean }
    decide(address) {
        const keys = addressKeys(address);
        for (const { level, key } of keys) {
            if (!this.levels[level].failures.has(key)) return { refusal: 'too many failed sign-ins', reconnectOnly: false };
        }
        for (const { level, key } of keys) {
            const state = this.levels[level];
            if ((state.pending.get(key) || 0) >= state.maxPending) return { refusal: 'too many connections', reconnectOnly: false };
        }
        if (this.valveOpen && this.globalFailures.isFull(this.now())) this.valveOpen = false;
        const crowded = this.pendingTotal >= this.limits.maxPendingTotal;
        if (!this.valveOpen && !crowded) return { refusal: null, reconnectOnly: false };
        if (crowded) this._alert(`${this.pendingTotal} connections without a signed-in user; only reconnects to running games get in for now`);
        const network = keys[keys.length - 1].key;
        if (this.reconnectsPerNetwork.has(network) && this.reconnectReserve.take(this.now())) {
            this.reconnectsPerNetwork.take(network);
            return { refusal: null, reconnectOnly: true };
        }
        return { refusal: 'server busy', reconnectOnly: false };
    }

    // The reason a new connection is refused, or null.
    admit(address) {
        return this.decide(address).refusal;
    }

    // An engine connection was opened from this address (not signed in yet).
    opened(address, { reconnectOnly = false } = {}) {
        const keys = addressKeys(address);
        for (const { level, key } of keys) {
            const pending = this.levels[level].pending;
            pending.set(key, (pending.get(key) || 0) + 1);
        }
        this.pendingTotal += 1;
        return { keys, key: keys[0].key, state: 'pending', reconnectOnly };
    }

    // Before a token is checked: may this connection try to sign in?
    mayTry(ticket) {
        return ticket.keys.every(({ level, key }) => this.levels[level].failures.has(key));
    }

    // A token check failed (refused handshake): counts per prefix and for the valve.
    failed(ticket) {
        ticket.refused = true;
        this._countFailure(ticket);
        if (!this.globalFailures.take(this.now()) && !this.valveOpen) {
            this.valveOpen = true;
            this._alert('too many failed sign-ins from many addresses; only reconnects to running games get in for now');
        }
    }

    // A refusal that is not a failed sign-in (server busy, outdated client): nothing counts.
    refusedWithoutFailure(ticket) {
        ticket.refused = true;
    }

    _countFailure(ticket) {
        for (const { level, key } of ticket.keys) this.levels[level].failures.take(key);
    }

    // Per-account limit for successful sign-ins.
    maySignIn(userId) {
        return this.signIns.take(userId);
    }

    // The connection has a signed-in user: it no longer counts as pending.
    signedIn(ticket) {
        if (ticket.state !== 'pending') return;
        ticket.state = 'signed-in';
        this._release(ticket);
    }

    // The engine connection closed. Without a sign-in (and without a refusal that was
    // counted already) it counts as a failure of its prefixes — never for the valve.
    closed(ticket) {
        if (ticket.state !== 'pending') return;
        ticket.state = 'closed';
        this._release(ticket);
        if (!ticket.refused) this._countFailure(ticket);
    }

    _release(ticket) {
        for (const { level, key } of ticket.keys) {
            const pending = this.levels[level].pending;
            const left = (pending.get(key) || 1) - 1;
            if (left > 0) pending.set(key, left);
            else pending.delete(key);
        }
        this.pendingTotal = Math.max(0, this.pendingTotal - 1);
    }

    _alert(message) {
        const now = this.now();
        if (now - this.alertedAt < 60000) return;
        this.alertedAt = now;
        this.log.error(`[ALERT] [meta] connection gate: ${message}`);
    }
}

module.exports = { ConnectionGate, addressKey, addressKeys, GATE_DEFAULTS: DEFAULTS };
