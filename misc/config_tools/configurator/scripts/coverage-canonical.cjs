// SPDX-License-Identifier: BSD-3-Clause

/**
 * Normalize Istanbul coverage locations so maps produced by different
 * instrumenters can be merged without double counting.
 *
 * Vitest instruments modules through Vite's SSR transform, so its locations
 * carry finite end columns. E2E coverage is remapped from the bundled client
 * output, where the source map has no end-column information; istanbul writes
 * end.column as Infinity (JSON null). istanbul-lib-coverage keys a merge by the
 * full start/end location, so the same statement from Vitest and E2E is kept
 * twice: once covered and once uncovered. That inflates every denominator.
 *
 * Both suites agree on the original start position. Rebuilding each file
 * around that position gives every instrumenter the same key, and folding
 * duplicate start positions inside one input into a single entry keeps the
 * denominator equal to the number of real source positions.
 */
'use strict';

function canonicalLocation(location) {
    const start = {line: location.start.line, column: location.start.column};
    return {start, end: {line: start.line, column: start.column}};
}

function startKey(location) {
    return `${location.start.line}:${location.start.column}`;
}

function canonicalizeCoverage(raw) {
    const normalized = {};
    let collapsed = 0;
    for (const [file, data] of Object.entries(raw || {})) {
        if (!data || typeof data !== 'object') {
            continue;
        }
        const source = {
            path: data.path || file,
            statementMap: {},
            fnMap: {},
            branchMap: {},
            s: {},
            f: {},
            b: {},
        };

        let statementId = 0;
        const statements = new Map();
        for (const id of Object.keys(data.statementMap || {})) {
            const location = data.statementMap[id];
            const key = startKey(location);
            let target = statements.get(key);
            if (target === undefined) {
                target = String(statementId++);
                statements.set(key, target);
                source.statementMap[target] = canonicalLocation(location);
                source.s[target] = 0;
            } else {
                collapsed++;
            }
            source.s[target] += data.s?.[id] || 0;
        }

        let functionId = 0;
        const functions = new Map();
        for (const id of Object.keys(data.fnMap || {})) {
            const entry = data.fnMap[id];
            const location = entry.loc || entry.decl;
            const key = startKey(location);
            let target = functions.get(key);
            if (target === undefined) {
                target = String(functionId++);
                functions.set(key, target);
                source.fnMap[target] = {
                    name: entry.name,
                    decl: canonicalLocation(entry.decl || location),
                    loc: canonicalLocation(location),
                    line: entry.line ?? location.start.line,
                };
                source.f[target] = 0;
            } else {
                collapsed++;
            }
            source.f[target] += data.f?.[id] || 0;
        }

        let branchId = 0;
        const branches = new Map();
        for (const id of Object.keys(data.branchMap || {})) {
            const entry = data.branchMap[id];
            const locations = entry.locations || [];
            const first = locations[0] || entry.loc;
            const key = startKey(first);
            let target = branches.get(key);
            if (target === undefined) {
                target = String(branchId++);
                branches.set(key, target);
                source.branchMap[target] = {
                    line: entry.line ?? first.start.line,
                    type: entry.type,
                    locations: locations.map(canonicalLocation),
                };
                source.b[target] = (data.b?.[id] || []).slice();
            } else {
                collapsed++;
                const counts = data.b?.[id] || [];
                const merged = source.b[target];
                const length = Math.max(merged.length, counts.length);
                for (let index = 0; index < length; index++) {
                    merged[index] = (merged[index] || 0) + (counts[index] || 0);
                }
            }
        }

        normalized[file] = source;
    }
    return {coverage: normalized, collapsed};
}

/**
 * Original src files named by the embedded source maps of a raw E2E payload.
 * Used to detect a file that the remap silently drops.
 */
function inputSourceFiles(raw) {
    const sources = new Set();
    for (const entry of Object.values(raw || {})) {
        if (!entry || typeof entry !== 'object') {
            continue;
        }
        // A re-export-only module can legitimately instrument to zero
        // statements; there is nothing for the remap to drop, so it must not
        // be reported as an unmeasured source.
        const measurable = ['statementMap', 'fnMap', 'branchMap']
            .some(key => Object.keys(entry[key] || {}).length > 0);
        if (!measurable) {
            continue;
        }
        const map = entry.inputSourceMap;
        for (const source of (map && map.sources) || []) {
            if (typeof source !== 'string' || !/[\/]src[\/]/.test(source)) {
                continue;
            }
            const withoutScheme = source.startsWith('file://')
                ? source.slice('file://'.length)
                : source;
            sources.add(withoutScheme);
        }
    }
    return [...sources];
}

module.exports = {canonicalizeCoverage, inputSourceFiles, mergeCanonicalCoverage};

function emptyFile(pathname) {
    return {
        path: pathname,
        statementMap: {}, fnMap: {}, branchMap: {},
        s: {}, f: {}, b: {},
    };
}

function indexByStart(map, locate) {
    const index = new Map();
    for (const [id, entry] of Object.entries(map || {})) {
        const location = locate(entry);
        if (location && location.start) {
            index.set(startKey(location), id);
        }
    }
    return index;
}

function nextId(map) {
    return String(Object.keys(map).length);
}

/**
 * Merge two already-canonicalized maps. Iterating in a fixed order and
 * keying every metric by its start position makes the result independent of
 * nyc's file read order. Branch hit arrays are combined element-wise and keep
 * the longest arm list seen, so a suite that reported fewer arms can never
 * truncate (and thereby hide) an uncovered arm from the other suite.
 */
function mergeCanonicalCoverage(base, extra) {
    const merged = {};
    const files = new Set([...Object.keys(base || {}), ...Object.keys(extra || {})]);
    for (const file of files) {
        const target = emptyFile(file);
        appendCanonical(target, (base || {})[file]);
        appendCanonical(target, (extra || {})[file]);
        merged[file] = target;
    }
    return merged;
}

function appendCanonical(target, data) {
    if (!data) {
        return;
    }

    const statements = indexByStart(target.statementMap, entry => entry);
    for (const [id, location] of Object.entries(data.statementMap || {})) {
        const key = startKey(location);
        let targetId = statements.get(key);
        if (targetId === undefined) {
            targetId = nextId(target.statementMap);
            statements.set(key, targetId);
            target.statementMap[targetId] = canonicalLocation(location);
            target.s[targetId] = 0;
        }
        target.s[targetId] += data.s?.[id] || 0;
    }

    const functions = indexByStart(target.fnMap, entry => entry.loc);
    for (const [id, entry] of Object.entries(data.fnMap || {})) {
        const location = entry.loc || entry.decl;
        const key = startKey(location);
        let targetId = functions.get(key);
        if (targetId === undefined) {
            targetId = nextId(target.fnMap);
            functions.set(key, targetId);
            target.fnMap[targetId] = {
                name: entry.name,
                decl: canonicalLocation(entry.decl || location),
                loc: canonicalLocation(location),
                line: entry.line ?? location.start.line,
            };
            target.f[targetId] = 0;
        }
        target.f[targetId] += data.f?.[id] || 0;
    }

    const branches = indexByStart(target.branchMap, entry => (entry.locations || [])[0]);
    for (const [id, entry] of Object.entries(data.branchMap || {})) {
        const locations = entry.locations || [];
        const first = locations[0] || entry.loc;
        const key = startKey(first);
        const hits = data.b?.[id] || [];
        let targetId = branches.get(key);
        if (targetId === undefined) {
            targetId = nextId(target.branchMap);
            branches.set(key, targetId);
            target.branchMap[targetId] = {
                line: entry.line ?? first.start.line,
                type: entry.type,
                locations: locations.map(canonicalLocation),
            };
            target.b[targetId] = hits.slice();
            continue;
        }
        const existing = target.b[targetId];
        const length = Math.max(existing.length, hits.length);
        const combined = new Array(length).fill(0);
        for (let index = 0; index < existing.length; index++) {
            combined[index] += existing[index] || 0;
        }
        for (let index = 0; index < hits.length; index++) {
            combined[index] += hits[index] || 0;
        }
        target.b[targetId] = combined;
        if (locations.length > (target.branchMap[targetId].locations || []).length) {
            target.branchMap[targetId].locations = locations.map(canonicalLocation);
        }
    }
}
