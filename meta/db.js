'use strict';

// The game server's only door to the database: a Supabase client with the
// service-role key (bypasses RLS; the server is the only writer of results).
// Every call has a timeout and failures are classified, so callers can tell
// "try again later" from "the database refused this":
//
//   transient  network error, timeout, 5xx, connection/serialization errors
//   missing    the function, table or column does not exist (migration not applied)
//   denied     permission denied (42501, 401/403)
//   rejected   the database refused the call (RAISE 'code' = P0001, constraints, …)
//
// Error messages contain the code and the database's message, never arguments.

const DEFAULT_TIMEOUT_MS = 10000;

const MISSING_CODES = new Set(['PGRST202', 'PGRST205', 'PGRST200', 'PGRST204', '42883', '42P01', '42703']);
// SQLSTATE classes worth a retry: connection exceptions, insufficient resources,
// operator intervention, system errors, transaction rollback (deadlock/serialization)
const TRANSIENT_SQLSTATE_CLASSES = ['08', '53', '57', '58', '40'];

class DbError extends Error {
    constructor(kind, code, message, status) {
        super(message);
        this.name = 'DbError';
        this.kind = kind;
        this.code = code || '';
        this.status = status || 0;
    }
}

function classify(error, status) {
    const code = typeof error?.code === 'string' ? error.code : '';
    if (!status) return 'transient';                                   // fetch failed / aborted
    if (MISSING_CODES.has(code)) return 'missing';
    if (code === '42501') return 'denied';
    if (/^PGRST00\d$/.test(code)) return 'transient';                  // PostgREST cannot reach the database
    if (code.length === 5 && TRANSIENT_SQLSTATE_CLASSES.includes(code.slice(0, 2))) return 'transient';
    if (status === 401 || status === 403) return 'denied';
    if (status === 404 && !code) return 'missing';
    if (status >= 500 && (!code || status >= 502)) return 'transient';
    return 'rejected';
}

function toDbError(error, status, label) {
    const kind = classify(error, status);
    const code = typeof error?.code === 'string' ? error.code : '';
    const message = typeof error?.message === 'string' ? error.message.slice(0, 300) : 'unknown error';
    return new DbError(kind, code, `${label}: ${message}${code ? ` (${code})` : ''}`, status);
}

// client: a supabase-js client (or anything with .rpc(name, args) / .from(table)
// returning thenable builders with .abortSignal()).
function createDb(client, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    async function run(builder, label, { timeout = timeoutMs } = {}) {
        let result;
        try {
            const withSignal = typeof builder.abortSignal === 'function'
                ? builder.abortSignal(AbortSignal.timeout(timeout))
                : builder;
            result = await withSignal;
        } catch (error) {
            throw new DbError('transient', '', `${label}: ${error?.message || 'request failed'}`, 0);
        }
        const { data, error, status } = result || {};
        if (error) throw toDbError(error, status, label);
        return data;
    }

    return {
        run,
        rpc(name, args, options) {
            return run(client.rpc(name, args), `rpc ${name}`, options);
        },
        table(name) {
            return client.from(name);
        }
    };
}

module.exports = { createDb, DbError, classify };
