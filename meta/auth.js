'use strict';

// Verification of Supabase access tokens (BACKEND-DESIGN §9.1, SECURITY-AUDIT §4.8).
//
// * HS256 tokens are checked with the project's legacy JWT secret, ES256/RS256 tokens
//   with the project's signing keys (JWKS). Which of the two is accepted depends only on
//   what is configured; a token whose algorithm has no configured key is refused.
// * Always checked: signature, expiry, issuer, audience 'authenticated',
//   role 'authenticated', subject is a UUID. Anonymous sign-ins are refused.
// * There is no fallback secret: without a key nothing verifies.
// The user id comes only from the verified `sub`; nothing the client sends next to the
// token (userId, username) is used.

const { jwtVerify, createRemoteJWKSet, decodeProtectedHeader } = require('jose');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TOKEN_LENGTH = 8192;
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

// options: { jwtSecret, jwksUrl | jwks (a jose key set, tests), issuer, audience,
//            clockToleranceSeconds, now (ms clock, tests) }
function createTokenVerifier(options) {
    const { jwtSecret, jwksUrl, issuer, audience = 'authenticated', clockToleranceSeconds = 5 } = options;
    if (!issuer) throw new Error('createTokenVerifier: issuer is required');
    const secretKey = jwtSecret ? new TextEncoder().encode(jwtSecret) : null;
    const keySet = options.jwks
        || (jwksUrl ? createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: 5000, cooldownDuration: 30000 }) : null);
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
            if (error && error.code === 'ERR_JWT_EXPIRED') throw ERRORS.expired();
            if (error && (error.code === 'ERR_JWKS_TIMEOUT' || error.name === 'TypeError' || error.name === 'AbortError')) {
                throw ERRORS.unavailable();
            }
            throw ERRORS.invalid();
        }

        if (payload.role !== 'authenticated' || !isUuid(payload.sub) || typeof payload.exp !== 'number') {
            throw ERRORS.invalid();
        }
        if (payload.is_anonymous === true) throw ERRORS.anonymous();

        return {
            userId: payload.sub.toLowerCase(),
            expiresAt: payload.exp * 1000
        };
    };
}

module.exports = { createTokenVerifier, AuthError, isUuid };
