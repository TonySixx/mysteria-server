'use strict';

// Client version handling for the version gate (MIN_CLIENT_VERSION).
// Accepted format: MAJOR.MINOR.PATCH with an optional -prerelease suffix; a
// prerelease sorts below its release (2.0.0-rc.1 < 2.0.0).

const VERSION_RE = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z.-]{1,20}))?$/;

function parseVersion(text) {
    if (typeof text !== 'string' || text.length > 32) return null;
    const match = VERSION_RE.exec(text);
    if (!match) return null;
    return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] || null };
}

// -1, 0 or 1; both arguments must be valid versions
function compareVersions(a, b) {
    const x = typeof a === 'string' ? parseVersion(a) : a;
    const y = typeof b === 'string' ? parseVersion(b) : b;
    if (!x || !y) throw new TypeError('compareVersions needs two valid versions');
    for (const key of ['major', 'minor', 'patch']) {
        if (x[key] !== y[key]) return x[key] < y[key] ? -1 : 1;
    }
    if (x.pre === y.pre) return 0;
    if (x.pre === null) return 1;
    if (y.pre === null) return -1;
    return x.pre < y.pre ? -1 : 1;
}

module.exports = { parseVersion, compareVersions };
