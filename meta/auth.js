'use strict';

// Verification of Supabase access tokens (BACKEND-DESIGN §9.1, SECURITY-AUDIT §4.8).
//
// * HS256 tokens are checked with the project's legacy JWT secret, ES256/RS256 tokens
//   with the project's signing keys (JWKS). Which of the two is accepted depends only on
//   what is configured; a token whose algorithm has no configured key is refused.
// * Always checked: signature, expiry, issuer, audience 'authenticated',
//   role 'authenticated', subject is a UUID. Anonymous sign-ins are refused.
// * There is no fallback secret: without a key nothing verifies.
// * Lifetime sanity: a token issued in the future, or living longer than
//   MAX_TOKEN_LIFETIME_S (Supabase issues 1 h tokens, configurable up to a week), is
//   refused even with a valid signature.
// * When both a secret and JWKS are configured, both kinds of token are accepted
//   (during the move to asymmetric keys). Remove SUPABASE_JWT_SECRET once the
//   project signs with asymmetric keys only (README).
// The user id comes only from the verified `sub`; nothing the client sends next to the
// token (userId, username) is used.
//
// JWKS (SECURITY review LM-2): the key set is fetched by createJwksSource below, not
// by jose's remote key set, so that an unreachable or broken endpoint is reported as
// AUTH_UNAVAILABLE (not as an invalid token), the last good key set keeps serving
// while a reload fails (up to staleMaxMs), and failed reloads back off.

const { jwtVerify, createLocalJWKSet, decodeProtectedHeader } = require('jose');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TOKEN_LENGTH = 8192;
const MAX_TOKEN_LIFETIME_S = 7 * 24 * 60 * 60;
const ASYMMETRIC_ALGORITHMS = ['ES256', 'RS256'];

class AuthError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

const ERRORS = {
    missing: () => new AuthError('AUTH_TOKEN_MISSING', 'Sign in again: no access token was sent.'),
    invalid: () => new AuthError('AUTH_TOKEN_INVALID', 'Sign in again: the access token is not valid.'),
    expired: () => new AuthError('AUTH_TOKEN_EXPIRED', 'Sign in again: the access token has expired.'),
    anonymous: () => new AuthError('AUTH_ACCOUNT_REQUIRED', 'Sign in with an account to play online.'),
    unavailable: () => new AuthError('AUTH_UNAVAILABLE', 'The sign-in service is not reachable. Try again in a moment.')
};

function isUuid(value) {
    return typeof value === 'string' && UUID_RE.test(value);
}

// The project's signing keys, fetched from jwksUrl.
//   refreshMs   a key set older than this is reloaded (the old one serves meanwhile)
//   staleMaxMs  a key set older than this is not used any more (AUTH_UNAVAILABLE)
//   cooldownMs  an unknown key id reloads at most this often
//   backoff     failed reloads wait minRetryMs, doubling up to maxRetryMs
function createJwksSource(jwksUrl, {
    fetchImpl = globalThis.fetch, timeoutMs = 5000, refreshMs = 10 * 60 * 1000, staleMaxMs = 24 * 60 * 60 * 1000,
    cooldownMs = 30 * 1000, minRetryMs = 5000, maxRetryMs = 5 * 60 * 1000, now = Date.now, log = console
} = {}) {
    let keySet = null;
    let fetchedAt = -Infinity;
    let failures = 0;
    let nextTryAt = -Infinity;
    let loading = null;
    let alerted = false;

    async function load() {
        let response;
        try {
            response = await fetchImpl(jwksUrl, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
        } catch {
            throw new Error('JWKS endpoint not reachable');
        }
        if (response.status !== 200) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`JWKS endpoint answered ${response.status}`);
        }
        let body;
        try {
            body = await response.json();
        } catch {
            throw new Error('JWKS endpoint returned something other than JSON');
        }
        if (!body || !Array.isArray(body.keys)) throw new Error('JWKS endpoint returned no key list');
        const next = createLocalJWKSet(body);
        keySet = next;
        fetchedAt = now();
        failures = 0;
        nextTryAt = -Infinity;
        alerted = false;
    }

    function reload() {
        if (!loading) {
            loading = load().catch(error => {
                failures += 1;
                nextTryAt = now() + Math.min(maxRetryMs, minRetryMs * 2 ** Math.min(16, failures - 1));
                if (keySet && !alerted) {
                    alerted = true;
                    log.error(`[ALERT] [meta] JWKS reload failed (${error.message}); serving the last good key set`);
                } else if (!keySet) {
                    log.error(`[meta] JWKS could not be loaded: ${error.message}`);
                }
            }).finally(() => {
                loading = null;
            });
        }
        return loading;
    }

    function usable() {
        return keySet && now() - fetchedAt <= staleMaxMs;
    }

    return async function getKey(header, token) {
        const age = now() - fetchedAt;
        if ((!keySet || age > refreshMs) && now() >= nextTryAt) {
            if (usable()) reload();          // refresh in the background, the current set serves
            else await reload();
        }
        if (!usable()) throw ERRORS.unavailable();
        try {
            return await keySet(header, token);
        } catch (error) {
            if (error && error.code === 'ERR_JWKS_NO_MATCHING_KEY' && now() - fetchedAt > cooldownMs && now() >= nextTryAt) {
                // keys may have been rotated: reload once (at most every cooldownMs)
                await reload();
                if (usable()) return keySet(header, token);
            }
            throw error;
        }
    };
}

// options: { jwtSecret, jwksUrl | jwks (a jose key set, tests), jwksOptions (createJwksSource),
//            issuer, audience, clockToleranceSeconds, maxLifetimeSeconds, now (ms clock, tests), log }
function createTokenVerifier(options) {
    const {
        jwtSecret, jwksUrl, issuer, audience = 'authenticated', clockToleranceSeconds = 5,
        maxLifetimeSeconds = MAX_TOKEN_LIFETIME_S
    } = options;
    if (!issuer) throw new Error('createTokenVerifier: issuer is required');
    const secretKey = jwtSecret ? new TextEncoder().encode(jwtSecret) : null;
    const keySet = options.jwks
        || (jwksUrl ? createJwksSource(new URL(jwksUrl), {
            log: options.log, ...(options.now ? { now: options.now } : {}), ...(options.jwksOptions || {})
        }) : null);
    if (!secretKey && !keySet) {
        throw new Error('createTokenVerifier: configure a JWT secret or a JWKS URL (there is no fallback)');
    }

    return async function verifyAccessToken(token) {
        if (typeof token !== 'string' || token.length === 0) throw ERRORS.missing();
        if (token.length > MAX_TOKEN_LENGTH) throw ERRORS.invalid();

        let header;
        try {
            header = decodeProtectedHeader(token);
        } catch {
            throw ERRORS.invalid();
        }

        let key;
        let algorithms;
        if (header.alg === 'HS256' && secretKey) {
            key = secretKey;
            algorithms = ['HS256'];
        } else if (ASYMMETRIC_ALGORITHMS.includes(header.alg) && keySet) {
            key = keySet;
            algorithms = ASYMMETRIC_ALGORITHMS;
        } else {
            throw ERRORS.invalid();
        }

        let payload;
        try {
            const verifyOptions = {
                algorithms,
                issuer,
                audience,
                clockTolerance: clockToleranceSeconds,
                requiredClaims: ['sub', 'exp']
            };
            if (options.now) verifyOptions.currentDate = new Date(options.now());
            ({ payload } = await jwtVerify(token, key, verifyOptions));
        } catch (error) {
            if (error instanceof AuthError) throw error;
            if (error && error.code === 'ERR_JWT_EXPIRED') throw ERRORS.expired();
            if (error && (error.code === 'ERR_JWKS_TIMEOUT' || error.name === 'TypeError' || error.name === 'AbortError')) {
                throw ERRORS.unavailable();
            }
            throw ERRORS.invalid();
        }

        if (payload.role !== 'authenticated' || !isUuid(payload.sub) || typeof payload.exp !== 'number') {
            throw ERRORS.invalid();
        }
        // lifetime sanity: not issued in the future, not valid for longer than a week
        const nowSeconds = Math.floor((options.now ? options.now() : Date.now()) / 1000);
        if (typeof payload.iat === 'number' && payload.iat > nowSeconds + clockToleranceSeconds) throw ERRORS.invalid();
        const issuedAt = typeof payload.iat === 'number' ? payload.iat : nowSeconds;
        if (payload.exp - issuedAt > maxLifetimeSeconds || payload.exp - nowSeconds > maxLifetimeSeconds) {
            throw ERRORS.invalid();
        }
        if (payload.is_anonymous === true) throw ERRORS.anonymous();

        return {
            userId: payload.sub.toLowerCase(),
            expiresAt: payload.exp * 1000
        };
    };
}

module.exports = { createTokenVerifier, createJwksSource, AuthError, isUuid, MAX_TOKEN_LENGTH, MAX_TOKEN_LIFETIME_S };
