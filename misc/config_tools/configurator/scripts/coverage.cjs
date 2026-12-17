#!/usr/bin/env node
// SPDX-License-Identifier: BSD-3-Clause

/**
 * Merge Vitest coverage with the already source-mapped E2E coverage and
 * enforce the combined unit + E2E gate.
 *
 * Coordinate handling: Vitest instruments modules through Vite's SSR transform,
 * so its coverage already refers to original source positions. E2E coverage
 * refers to bundled client output in the raw form, but scripts/e2e-coverage.cjs
 * remaps both E2E suites with their embedded source maps and writes
 * coverage/e2e/merged.json. This script consumes that merged map directly and
 * deliberately does not remap it again; a second remap would corrupt the
 * positions that the E2E script already normalized.
 *
 * Both inputs are canonicalized onto their original start position before the
 * merge. Without that step the finite Vitest end columns never match the E2E
 * end columns (the E2E remap has no end-column data and emits Infinity), so
 * istanbul-lib-coverage keeps a second, usually uncovered, copy of every shared
 * statement and branch. See scripts/coverage-canonical.cjs.
 *
 * Usage: node scripts/coverage.cjs [check|report]
 *   check   (default) rebuild coverage/merged/, rebuild coverage/report/, then
 *           enforce the combined thresholds
 *   report  rebuild coverage/merged/ and coverage/report/ without enforcing
 *
 *   COVERAGE_MIN   combined line/function/branch/statement threshold, default 95
 *
 * Inputs:
 *   coverage/vitest/coverage-final.json   unit/component coverage (source coords)
 *   coverage/e2e/merged.json              E2E coverage remapped by e2e-coverage.cjs
 *   coverage/e2e/dropped.json             optional: src files the E2E remap dropped
 * Outputs:
 *   coverage/merged/*.json                normalized inputs used by nyc
 *   coverage/report/                      text, HTML and JSON-summary reports
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const {canonicalizeCoverage, mergeCanonicalCoverage} = require('./coverage-canonical.cjs');
const {staleInputs} = require('./coverage-inputs.cjs');

const packageRoot = path.resolve(__dirname, '..');
const rootNodeModules = path.join(packageRoot, 'node_modules');
const coverageDir = path.join(packageRoot, 'coverage');
const vitestCoverage = path.join(coverageDir, 'vitest', 'coverage-final.json');
const e2eMergedCoverage = path.join(coverageDir, 'e2e', 'merged.json');
const e2eDroppedCoverage = path.join(coverageDir, 'e2e', 'dropped.json');
const mergedDir = path.join(coverageDir, 'merged');
const reportDir = path.join(coverageDir, 'report');
const nycBin = path.join(rootNodeModules, 'nyc', 'bin', 'nyc.js');
const DEFAULT_MINIMUM = 95;

function usage() {
    console.log(`Usage: node scripts/coverage.cjs [check|report]

Combines these existing inputs:
  coverage/vitest/coverage-final.json
  coverage/e2e/merged.json   (already source-mapped; never remapped again)

Writes coverage/merged/ and coverage/report/, then (for "check") enforces
COVERAGE_MIN (default 95) for statements, branches, functions and lines.
COVERAGE_MIN may raise the committed minimum but cannot lower it.
Run "yarn test:e2e:coverage" if the E2E merged map is missing or stale.`);
}

function relative(file) {
    return path.relative(packageRoot, file) || file;
}

function fail(message) {
    const error = new Error(message);
    error.userFacing = true;
    throw error;
}

function readJsonObject(file, label) {
    let data;
    try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        fail(`Cannot parse ${label} ${relative(file)}: ${error.message}`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0) {
        fail(`${label} is empty: ${relative(file)}`);
    }
    return data;
}

// merged.json is current only if every E2E input now in coverage/e2e (the
// serial native.json, every parallel native-<n>.json shard, browser.json) is
// one it was built from, unchanged since.
function assertE2eMergedIsCurrent() {
    const e2eDir = path.join(coverageDir, 'e2e');
    const inputsFile = path.join(e2eDir, 'merged.inputs.json');
    let recorded = null;
    try {
        recorded = JSON.parse(fs.readFileSync(inputsFile, 'utf8'));
    } catch {
        // No record: an older or interrupted merge; every input is stale.
    }
    const current = fs.readdirSync(e2eDir)
        .filter(name => /^native(-\d+)?\.json$/.test(name) || name === 'browser.json')
        .map(name => ({name, mtimeMs: fs.statSync(path.join(e2eDir, name)).mtimeMs}));
    const stale = staleInputs(recorded, current);
    if (stale.length > 0) {
        fail(`E2E input(s) changed or were not merged into ${relative(e2eMergedCoverage)}:\n  ` +
            stale.map(name => relative(path.join(e2eDir, name))).join('\n  ') +
            '\nRegenerate it with "yarn test:e2e:coverage" or "node scripts/e2e-coverage.cjs check".');
    }
}

function resolveMinimum() {
    const raw = process.env.COVERAGE_MIN;
    if (raw === undefined || raw === '') {
        return DEFAULT_MINIMUM;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        fail(`Invalid COVERAGE_MIN=${JSON.stringify(raw)}; expected a number from 0 to 100.`);
    }
    if (parsed < DEFAULT_MINIMUM) {
        console.warn(`COVERAGE_MIN=${raw} would lower the committed ${DEFAULT_MINIMUM}% ` +
            `combined minimum; using ${DEFAULT_MINIMUM}%.`);
        return DEFAULT_MINIMUM;
    }
    return parsed;
}

function metricKeys(fileData, metric) {
    const keys = new Set();
    for (const entry of Object.values(fileData[metric] || {})) {
        const location = metric === 'fnMap'
            ? entry.loc
            : metric === 'branchMap' ? (entry.locations || [])[0] || entry.loc : entry;
        if (location && location.start) {
            keys.add(`${location.start.line}:${location.start.column}`);
        }
    }
    return keys;
}

/**
 * A per-file denominator cannot be trusted when the two suites place their
 * statements at unrelated source positions: every entry would be counted
 * twice. Fail loudly instead of reporting a meaningless percentage.
 */
function assertCoordinatesAlign(vitest, e2e) {
    const problems = [];
    for (const metric of ['statementMap', 'fnMap']) {
        for (const file of Object.keys(vitest)) {
            if (!e2e[file]) {
                continue;
            }
            const vitestKeys = metricKeys(vitest[file], metric);
            const e2eKeys = metricKeys(e2e[file], metric);
            if (vitestKeys.size === 0 || e2eKeys.size === 0) {
                continue;
            }
            let shared = 0;
            for (const key of e2eKeys) {
                if (vitestKeys.has(key)) {
                    shared++;
                }
            }
            if (shared === 0) {
                problems.push(`${metric} in ${relative(file)}`);
            }
        }
    }
    if (problems.length > 0) {
        fail('Vitest and E2E coverage use incompatible source positions, so merging ' +
            'them would count the same code twice:\n  ' + problems.slice(0, 10).join('\n  '));
    }
}

function assertCanonical(label, data) {
    for (const [file, entry] of Object.entries(data)) {
        for (const [mapName, hitsName] of [
            ['statementMap', 's'],
            ['fnMap', 'f'],
            ['branchMap', 'b'],
        ]) {
            const mapIds = Object.keys(entry[mapName] || {}).sort();
            const hitIds = Object.keys(entry[hitsName] || {}).sort();
            if (mapIds.join(',') !== hitIds.join(',')) {
                fail(`${label} coverage for ${relative(file)} has ${mapName} ids that do ` +
                    `not match ${hitsName}; the normalized map is inconsistent.`);
            }
        }
    }
}

/**
 * Vue's SSR transform (Vitest) and the browser build place a template branch
 * such as v-if at slightly different columns. Statements and functions still
 * agree, so the merge is safe, but the two branch anchors stay separate. Report
 * the drift instead of silently pretending the branch positions match.
 */
function reportBranchPositionDrift(vitest, e2e) {
    const drifted = [];
    for (const file of Object.keys(vitest)) {
        if (!e2e[file]) {
            continue;
        }
        const vitestKeys = metricKeys(vitest[file], 'branchMap');
        const e2eKeys = metricKeys(e2e[file], 'branchMap');
        if (vitestKeys.size === 0 || e2eKeys.size === 0) {
            continue;
        }
        let shared = 0;
        for (const key of e2eKeys) {
            if (vitestKeys.has(key)) {
                shared++;
            }
        }
        if (shared === 0) {
            drifted.push(relative(file));
        }
    }
    if (drifted.length > 0) {
        console.warn(`Branch anchors differ between the template instrumenters in ` +
            `${drifted.length} file(s): ${drifted.join(', ')}`);
    }
}

/**
 * The E2E source-map remap can drop a runtime src file entirely (upstream
 * istanbul-lib-source-maps returns no original position for every generated
 * position). The E2E script records those files. They must still be measured
 * by Vitest, otherwise they would be counted by neither gate while the docs
 * promise that no file is excluded.
 */
function assertDroppedFilesMeasured(vitest, e2e) {
    if (!fs.existsSync(e2eDroppedCoverage)) {
        return;
    }
    const dropped = readJsonObject(e2eDroppedCoverage, 'Dropped E2E source list');
    const measured = new Set(
        [...Object.keys(vitest), ...Object.keys(e2e)].map(file => path.resolve(file)));
    const unmeasured = [];
    for (const [suite, files] of Object.entries(dropped)) {
        if (!Array.isArray(files)) {
            continue;
        }
        for (const file of files) {
            if (!measured.has(path.resolve(file))) {
                unmeasured.push(`${suite}: ${file}`);
            }
        }
    }
    if (unmeasured.length > 0) {
        fail('These runtime src files were dropped by E2E source-map remapping and are ' +
            'not measured by Vitest either:\n  ' + unmeasured.join('\n  ') +
            '\nAdd real coverage for them instead of excluding them.');
    }
}

function runNyc(args) {
    const result = spawnSync(process.execPath, [nycBin, ...args], {
        cwd: packageRoot,
        stdio: 'inherit',
    });
    if (result.error) {
        throw result.error;
    }
    return result.status === 0;
}

function main() {
    const args = process.argv.slice(2);
    if (args.includes('--help') || args.includes('-h')) {
        usage();
        return;
    }
    const minimum = resolveMinimum();
    const check = !args.includes('report');

    const missing = [vitestCoverage, e2eMergedCoverage]
        .filter(file => !fs.existsSync(file));
    if (missing.length > 0) {
        console.error('Missing coverage input(s):\n  ' + missing.map(relative).join('\n  '));
        console.error('Run yarn test:unit:coverage and yarn test:e2e:coverage first;');
        console.error('the latter writes the source-mapped coverage/e2e/merged.json.');
        process.exitCode = 1;
        return;
    }
    assertE2eMergedIsCurrent();

    const vitestData = readJsonObject(vitestCoverage, 'Vitest coverage');
    const e2eData = readJsonObject(e2eMergedCoverage, 'Source-mapped E2E coverage');
    // Guard against accidentally feeding the raw E2E map here: the merged map
    // must already be remapped, so no entry should still carry inputSourceMap.
    const stillBundled = Object.values(e2eData)
        .filter(entry => entry && entry.inputSourceMap).length;
    if (stillBundled > 0) {
        fail(`${relative(e2eMergedCoverage)} still contains ${stillBundled} bundled ` +
            'entr(ies) with inputSourceMap; regenerate it with scripts/e2e-coverage.cjs ' +
            'so E2E positions are remapped exactly once.');
    }

    const vitest = canonicalizeCoverage(vitestData);
    const e2e = canonicalizeCoverage(e2eData);
    assertCanonical('Vitest', vitest.coverage);
    assertCanonical('E2E', e2e.coverage);
    assertCoordinatesAlign(vitest.coverage, e2e.coverage);
    reportBranchPositionDrift(vitest.coverage, e2e.coverage);
    assertDroppedFilesMeasured(vitest.coverage, e2e.coverage);
    // Merge here, in a fixed order, instead of letting nyc merge two temp
    // files: nyc keeps whichever branch arm list it reads first, which can
    // truncate uncovered arms from the other suite.
    const combined = mergeCanonicalCoverage(vitest.coverage, e2e.coverage);
    assertCanonical('Merged', combined);
    console.log('Canonicalized coverage positions (duplicates folded: ' +
        'Vitest ' + vitest.collapsed + ', E2E ' + e2e.collapsed + ').');

    fs.rmSync(mergedDir, {recursive: true, force: true});
    fs.mkdirSync(mergedDir, {recursive: true});
    fs.writeFileSync(path.join(mergedDir, 'coverage.json'), JSON.stringify(combined));

    const reported = runNyc([
        'report',
        '--temp-dir', mergedDir,
        '--report-dir', reportDir,
        '--reporter=text',
        '--reporter=html',
        '--reporter=json-summary',
    ]);
    if (!reported) {
        console.error('Failed to generate the merged coverage report.');
        process.exitCode = 1;
        return;
    }
    if (!check) {
        return;
    }
    const passed = runNyc([
        'check-coverage',
        '--temp-dir', mergedDir,
        '--lines', String(minimum),
        '--functions', String(minimum),
        '--branches', String(minimum),
        '--statements', String(minimum),
    ]);
    if (!passed) {
        console.error(`Merged coverage is below ${minimum}%. See ${relative(reportDir)}/index.html`);
        process.exitCode = 1;
    }
}

try {
    main();
} catch (error) {
    if (error.userFacing) {
        console.error(`Coverage: ${error.message}`);
    } else {
        console.error(error);
    }
    process.exitCode = 1;
}
