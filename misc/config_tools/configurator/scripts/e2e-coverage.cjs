#!/usr/bin/env node
// SPDX-License-Identifier: BSD-3-Clause

/**
 * Merge native and browser E2E coverage and enforce the standalone E2E gate.
 *
 * The two raw inputs come from instrumented builds whose statement positions
 * refer to bundled client output:
 *   coverage/e2e/native.json    native Tauri suite (WebKitWebDriver + tauri-driver)
 *   coverage/e2e/browser.json   browser suite (real WebKit browser, no Tauri)
 *
 * Each raw Istanbul map carries the build's embedded source map. The maps are
 * remapped to original source coordinates separately, merged, and written to
 * coverage/e2e/merged.json. No file is filtered or excluded, so uncovered
 * sources stay in the report and in the percentages.
 *
 * Usage: node scripts/e2e-coverage.cjs [check|report]
 *   check   (default) write merged.json and reports, then enforce all four
 *           metrics at E2E_COVERAGE_MIN (default 95)
 *   report  write merged.json and reports without enforcing the gate
 *
 * E2E_COVERAGE_MIN may raise the committed 95% default; values below 95 are
 * clamped back to the default so the committed gate cannot be weakened.
 *
 * Reports:
 *   coverage/e2e/merged.json       source-mapped native + browser coverage
 *   coverage/e2e/report/           text, HTML and JSON-summary (all E2E)
 *   coverage/e2e/native-report/    text, HTML and JSON-summary (native only,
 *                                  transparency only; never used as a bypass)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {spawnSync} = require('child_process');
const {
    canonicalizeCoverage,
    inputSourceFiles,
    mergeCanonicalCoverage,
} = require('./coverage-canonical.cjs');
const {remapLoss, selectNativeInputs} = require('./coverage-inputs.cjs');

const packageRoot = path.resolve(__dirname, '..');
const rootNodeModules = path.join(packageRoot, 'node_modules');
const e2eDir = path.join(packageRoot, 'coverage', 'e2e');
const mergedFile = path.join(e2eDir, 'merged.json');
const droppedFile = path.join(e2eDir, 'dropped.json');
// Input files (name and mtime) merged.json was built from; coverage.cjs
// refuses a merged.json whose inputs changed since.
const inputsFile = path.join(e2eDir, 'merged.inputs.json');
const remapLossFile = path.join(e2eDir, 'remap-loss.json');
const reportDir = path.join(e2eDir, 'report');
const nativeReportDir = path.join(e2eDir, 'native-report');
const nycBin = path.join(rootNodeModules, 'nyc', 'bin', 'nyc.js');
const DEFAULT_MINIMUM = 95;
const METRICS = [
    ['statements', 'Statements'],
    ['branches', 'Branches'],
    ['functions', 'Functions'],
    ['lines', 'Lines'],
];
const INPUTS = [
    ['native', path.join(e2eDir, 'native.json')],
    ['browser', path.join(e2eDir, 'browser.json')],
];

function usage() {
    console.log(`Usage: node scripts/e2e-coverage.cjs [check|report]

Merges the source-mapped E2E coverage from these required inputs:
  coverage/e2e/native.json
  coverage/e2e/browser.json

Writes coverage/e2e/merged.json, coverage/e2e/report/ and
coverage/e2e/native-report/, then (for "check") enforces 95% statements,
branches, functions and lines by default. E2E_COVERAGE_MIN may raise the
minimum but cannot lower the committed 95% default.`);
}

function loadRootDependency(moduleName) {
    return require(path.join(rootNodeModules, moduleName));
}

function relative(file) {
    return path.relative(packageRoot, file) || file;
}

function fail(message) {
    const error = new Error(message);
    error.userFacing = true;
    throw error;
}

function emptyInputReason() {
    return process.env.E2E_COVERAGE === 'true'
        ? 'E2E_COVERAGE=true was set, so both E2E inputs must be non-empty.'
        : 'The suite wrote no coverage; run it with E2E_COVERAGE=true.';
}

function nativeCoverageFiles() {
    const selection = selectNativeInputs(fs.existsSync(e2eDir) ? fs.readdirSync(e2eDir) : []);
    if (selection.error) {
        fail(selection.error);
    }
    return selection.files.map(name => path.join(e2eDir, name));
}

function keyedByResolvedPath(coverage) {
    return Object.fromEntries(Object.entries(coverage)
        .map(([file, data]) => [path.resolve(file), data]));
}

function formatTotals(totals) {
    return ['statements', 'functions', 'branches']
        .map(metric => `${metric} ${totals[metric].total - totals[metric].uncovered}/` +
            `${totals[metric].total}`)
        .join(', ');
}

function readMergedRawCoverage(name, files) {
    const {createCoverageMap} = loadRootDependency('istanbul-lib-coverage');
    const merged = createCoverageMap({});
    for (const file of files) {
        merged.merge(readRawCoverage(name, file));
    }
    return merged.toJSON();
}

function readRawCoverage(name, file) {
    if (!fs.existsSync(file)) {
        const reason = process.env.E2E_COVERAGE === 'true'
            ? 'E2E_COVERAGE=true was set, so both E2E inputs are required.'
            : 'Run both E2E suites with E2E_COVERAGE=true to produce it.';
        fail(`Missing ${name} E2E coverage input: ${relative(file)}\n${reason}`);
    }
    let raw;
    try {
        if (fs.statSync(file).size === 0) {
            fail(`The ${name} E2E coverage input is empty: ${relative(file)}\n${emptyInputReason()}`);
        }
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        if (error.userFacing) {
            throw error;
        }
        fail(`Cannot parse ${name} E2E coverage input ${relative(file)}: ${error.message}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length === 0) {
        fail(`The ${name} E2E coverage input is empty: ${relative(file)}\n${emptyInputReason()}`);
    }
    return raw;
}

async function remapRawCoverage(name, raw) {
    const {createCoverageMap} = loadRootDependency('istanbul-lib-coverage');
    const {createSourceMapStore} = loadRootDependency('istanbul-lib-source-maps');
    let map;
    try {
        map = createCoverageMap(raw);
    } catch (error) {
        fail(`Invalid ${name} E2E Istanbul coverage: ${error.message}`);
    }
    if (map.files().length === 0) {
        fail(`The ${name} E2E coverage input contains no files.`);
    }
    let remapped;
    try {
        remapped = await createSourceMapStore().transformCoverage(map);
    } catch (error) {
        fail(`Failed to remap ${name} E2E coverage with its embedded source maps: ${error.message}`);
    }
    const json = typeof remapped.toJSON === 'function' ? remapped.toJSON() : remapped;
    const mapped = createCoverageMap(json);
    const remappedFiles = new Set(mapped.files().map(file => path.resolve(file)));
    // Upstream istanbul can fail to resolve any original position for a file
    // (for example src/App.vue) and silently drop it. Record those files so the
    // combined gate can prove they are measured somewhere instead of vanishing.
    const dropped = inputSourceFiles(raw)
        .filter(file => !remappedFiles.has(path.resolve(file)))
        .map(file => path.resolve(file));
    // Compiled template code without an original position is dropped from
    // files that do survive, too; measure that partial loss.
    const loss = remapLoss(keyedByResolvedPath(raw), keyedByResolvedPath(mapped.toJSON()));
    return {map: mapped, dropped, loss};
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

function writeReport(label, coverage, destination) {
    fs.rmSync(destination, {recursive: true, force: true});
    fs.mkdirSync(destination, {recursive: true});
    const reportInput = fs.mkdtempSync(path.join(e2eDir, `.${label}-report-`));
    try {
        fs.writeFileSync(path.join(reportInput, 'coverage.json'),
            JSON.stringify(coverage.toJSON()));
        const reported = runNyc([
            'report',
            '--temp-dir', reportInput,
            '--report-dir', destination,
            '--reporter=text',
            '--reporter=html',
            '--reporter=json-summary',
        ]);
        if (!reported) {
            fail(`Failed to write the ${label} E2E coverage report to ${relative(destination)}`);
        }
    } finally {
        fs.rmSync(reportInput, {recursive: true, force: true});
    }
}

function printSummary(title, summary) {
    console.log(`\n${title}`);
    for (const [metric, label] of METRICS) {
        const result = summary[metric];
        console.log(`  ${label.padEnd(10)} ${result.covered}/${result.total} (${result.pct.toFixed(2)}%)`);
    }
}

function resolveMinimum() {
    const raw = process.env.E2E_COVERAGE_MIN;
    if (raw === undefined || raw === '') {
        return DEFAULT_MINIMUM;
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        fail(`Invalid E2E_COVERAGE_MIN=${JSON.stringify(raw)}; expected a number from 0 to 100.`);
    }
    if (parsed < DEFAULT_MINIMUM) {
        console.warn(`E2E_COVERAGE_MIN=${raw} would lower the committed ${DEFAULT_MINIMUM}% ` +
            `E2E minimum; using ${DEFAULT_MINIMUM}%.`);
        return DEFAULT_MINIMUM;
    }
    return parsed;
}

function enforce(summary, minimum) {
    const failures = [];
    for (const [metric, label] of METRICS) {
        const result = summary[metric];
        if (result.pct < minimum) {
            failures.push(`${label}: ${result.covered}/${result.total} (${result.pct.toFixed(2)}%)`);
        }
    }
    if (failures.length > 0) {
        console.error(`\nE2E coverage gate failed: every metric must reach ${minimum}%.`);
        for (const failure of failures) {
            console.error(`  ${failure}`);
        }
        console.error(`See ${relative(reportDir)}/index.html for the full report.`);
        process.exitCode = 1;
        return;
    }
    console.log(`\nE2E coverage gate passed: all four metrics are at least ${minimum}%.`);
}

async function main() {
    const args = process.argv.slice(2);
    if (args.includes('--help') || args.includes('-h')) {
        usage();
        return;
    }
    const check = !args.includes('report');
    const minimum = resolveMinimum();

    const {createCoverageMap} = loadRootDependency('istanbul-lib-coverage');
    const maps = [];
    const droppedByInput = {};
    const nativeFiles = nativeCoverageFiles();
    if (nativeFiles.length > 1) {
        console.log(`Merging ${nativeFiles.length} native E2E coverage shards.`);
    }
    const nativeRemapped = await remapRawCoverage(
        'native', readMergedRawCoverage('native', nativeFiles));
    maps.push(nativeRemapped.map);
    droppedByInput.native = nativeRemapped.dropped;
    const lossByInput = {native: nativeRemapped.loss};

    const browserFile = path.join(e2eDir, 'browser.json');
    const browserRemapped = await remapRawCoverage(
        'browser', readRawCoverage('browser', browserFile));
    maps.push(browserRemapped.map);
    droppedByInput.browser = browserRemapped.dropped;
    lossByInput.browser = browserRemapped.loss;
    // Both raw maps describe the same source positions, but any duplicate
    // position inside one payload must still be folded so the denominators
    // describe real source positions. This also replaces the remap's Infinity
    // end columns with finite ones, which the combined Vitest merge needs.
    // Merge explicitly, in input order, so a suite that reports fewer branch
    // arms can never truncate the other suite's arms.
    let combined = {};
    let collapsed = 0;
    for (const map of maps) {
        const canonical = canonicalizeCoverage(map.toJSON());
        combined = mergeCanonicalCoverage(combined, canonical.coverage);
        collapsed += canonical.collapsed;
    }
    if (Object.keys(combined).length === 0) {
        fail('The merged E2E coverage is empty; both suites must record coverage.');
    }
    const finalCoverage = createCoverageMap(combined);

    const droppedFiles = [...new Set(Object.values(droppedByInput).flat())];
    if (droppedFiles.length > 0) {
        fs.writeFileSync(droppedFile, JSON.stringify(droppedByInput, null, 2));
        console.log(`Source-map remap dropped ${droppedFiles.length} src file(s); ` +
            `recorded in ${relative(droppedFile)} for the combined gate.`);
        for (const file of droppedFiles) {
            console.log(`  dropped by remap: ${relative(file)}`);
        }
    } else if (fs.existsSync(droppedFile)) {
        fs.rmSync(droppedFile, {force: true});
    }

    // The gate counts only counters with an original source position; report
    // what the remap left out so the percentages can be read correctly.
    fs.writeFileSync(remapLossFile, JSON.stringify(lossByInput, null, 2));
    for (const [input, loss] of Object.entries(lossByInput)) {
        console.log(`Source-map remap, ${input}: raw ${formatTotals(loss.raw)}; ` +
            `mapped ${formatTotals(loss.mapped)}; ${loss.files.length} file(s) lost counters.`);
    }
    const largest = Object.values(lossByInput).flatMap(loss => loss.files)
        .map(entry => ({
            ...entry,
            lost: entry.raw.statements.total - entry.mapped.statements.total,
        }))
        .sort((a, b) => b.lost - a.lost)
        .slice(0, 10);
    for (const entry of largest) {
        console.log(`  partial remap loss: ${relative(entry.file)} statements ` +
            `${entry.raw.statements.total} (${entry.raw.statements.uncovered} uncovered) -> ` +
            `${entry.mapped.statements.total} (${entry.mapped.statements.uncovered} uncovered)`);
    }
    console.log(`Per-file remap loss: ${relative(remapLossFile)}`);

    fs.mkdirSync(e2eDir, {recursive: true});
    fs.writeFileSync(mergedFile, JSON.stringify(finalCoverage.toJSON()));
    fs.writeFileSync(inputsFile, JSON.stringify(
        [...nativeFiles, browserFile].map(file => ({
            name: path.basename(file),
            mtimeMs: fs.statSync(file).mtimeMs,
        })), null, 2));
    console.log(`Wrote source-mapped E2E coverage: ${relative(mergedFile)}`);
    console.log(`Source files: native ${maps[0].files().length}, ` +
        `browser ${maps[1].files().length}, merged ${finalCoverage.files().length}.`);
    console.log(`Duplicate positions folded: ${collapsed}.`);

    writeReport('merged', finalCoverage, reportDir);
    writeReport('native', maps[0], nativeReportDir);

    printSummary('Combined E2E coverage (native + browser, source-mapped)', finalCoverage.getCoverageSummary());
    printSummary('Native E2E coverage only (source-mapped; transparency, never a bypass)', maps[0].getCoverageSummary());

    if (!check) {
        console.log('\nReport-only run: the E2E gate was not enforced.');
        return;
    }
    enforce(finalCoverage.getCoverageSummary(), minimum);
}

main().catch(error => {
    if (error.userFacing) {
        console.error(`E2E coverage: ${error.message}`);
    } else {
        console.error(error);
    }
    process.exitCode = 1;
});
