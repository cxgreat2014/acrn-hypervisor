import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {after, before, describe, test} from 'node:test'
import {fileURLToPath} from 'node:url'
import coverageLib from 'istanbul-lib-coverage'
import {createBrowserSession, freePort, startStaticServer, startWebDriver} from './browserHarness.js'
import {waitUntil} from './webdriver.js'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const distDirectory = process.env.BROWSER_E2E_DIST || path.join(packageRoot, 'dist')
const artifacts = path.join(packageRoot, 'test-results', 'e2e', 'browser')
const coverageFile = path.join(packageRoot, 'coverage', 'e2e', 'browser.json')

const HOME = 'C:\\Users\\Axel'
const SEEDED_FOLDER = `${HOME}\\acrn-work\\MyConfiguration\\`
const SEEDED_BOARD = `${SEEDED_FOLDER}nuc11tnbi5.board.xml`
const SEEDED_SCENARIO = `${SEEDED_FOLDER}scenario.xml`
const NEW_FOLDER = `${HOME}\\acrn-work\\P6Browser\\`
const NEW_BOARD = `${NEW_FOLDER}nuc11tnbi5.board.xml`
const NEW_SCENARIO = `${NEW_FOLDER}scenario.xml`

async function bodyText(driver) {
    return driver.bodyText()
}

async function waitForBody(driver, predicate, {timeout = 30000, message = 'page content'} = {}) {
    return waitUntil(async () => predicate(await bodyText(driver)), {timeout, message})
}

async function findVisibleByText(driver, selector, text, {timeout = 20000} = {}) {
    return waitUntil(async () => {
        for (const element of await driver.findElements(selector)) {
            if (await driver.displayed(element) &&
                (await driver.text(element)).toLowerCase().includes(text.toLowerCase())) {
                return element
            }
        }
        return false
    }, {timeout, message: `${selector} containing ${JSON.stringify(text)}`})
}

async function clickElement(driver, element) {
    await driver.executeScript('arguments[0].scrollIntoView({block: "center"})', [element]).catch(() => {})
    try {
        await driver.click(element)
    } catch (error) {
        if (!/not interactable|click intercepted|element is not attached/.test(error.message)) {
            throw error
        }
        // Bootstrap accordion animations briefly clip their content. Give the
        // transition a moment and retry the same real click.
        await new Promise(resolve => setTimeout(resolve, 400))
        await driver.click(element)
    }
}

async function clickByText(driver, selector, text, options) {
    const element = await findVisibleByText(driver, selector, text, options)
    await clickElement(driver, element)
    return element
}

async function findForm(driver, title) {
    return waitUntil(async () => {
        for (const form of await driver.findElements('form')) {
            if ((await driver.text(form)).includes(title)) {
                return form
            }
        }
        return false
    }, {message: `Welcome form ${JSON.stringify(title)}`})
}

async function clickWithinByText(driver, root, selector, text) {
    const element = await waitUntil(async () => {
        for (const candidate of await driver.findElementsWithin(root, selector)) {
            if (await driver.displayed(candidate) &&
                (await driver.text(candidate)).toLowerCase().includes(text.toLowerCase())) {
                return candidate
            }
        }
        return false
    }, {message: `${selector} containing ${JSON.stringify(text)}`})
    await clickElement(driver, element)
    return element
}

async function expandAccordion(driver, title) {
    const button = await findVisibleByText(driver, '.accordion-button', title)
    if (await driver.attribute(button, 'aria-expanded') !== 'true') {
        await driver.click(button)
        await waitUntil(async () => await driver.attribute(button, 'aria-expanded') === 'true', {
            message: `${title} accordion to expand`
        })
    }
}

async function tabTexts(driver) {
    return Promise.all((await driver.findElements('.TabBox .Tab')).map(tab => driver.text(tab)))
}

async function selectTab(driver, name) {
    let lastError
    for (let attempt = 0; attempt < 4; attempt++) {
        const element = await findVisibleByText(driver, '.TabBox .Tab', name)
        await clickElement(driver, element)
        try {
            await waitUntil(async () => {
                const tabs = await driver.findElements('.TabBox .Tab.Active')
                return tabs.length === 1 && (await driver.text(tabs[0])).includes(name)
            }, {timeout: 5000, message: `${name} tab to become active`})
            return
        } catch (error) {
            // Accordion animations can move the tab between measuring and
            // clicking; retry the same user click after the layout settles.
            lastError = error
            await new Promise(resolve => setTimeout(resolve, 400))
        }
    }
    throw lastError
}

async function waitForModal(driver, selector = '.modal.show') {
    await waitUntil(async () => (await driver.findElements(selector)).length > 0, {
        timeout: 120000, message: `${selector} to appear`
    })
    return driver.text(await driver.findElement(selector))
}

async function closeModal(driver, buttonText = 'OK') {
    await clickByText(driver, '.modal.show .modal-footer button', buttonText)
    await waitUntil(async () =>
        (await driver.findElements('.modal.show')).length === 0 &&
        (await driver.findElements('.modal-backdrop')).length === 0, {message: 'modal to close'})
}

async function saveScenarioAndWait(driver) {
    await clickByText(driver, 'button', 'Save Scenario and Launch Scripts')
    await waitUntil(async () =>
        (await driver.findElements('.modal.show')).length > 0 ||
        (await driver.alertText()) !== null, {timeout: 180000, message: 'save result'})
    assert.equal(await driver.alertText(), null, 'Saving must not raise an alert')
    const text = await waitForModal(driver)
    await closeModal(driver)
    return text
}

async function waitForAlert(driver, {timeout = 30000} = {}) {
    return waitUntil(async () => {
        const text = await driver.alertText()
        return text === null ? false : text
    }, {timeout, message: 'a browser alert'})
}

async function dismissAlert(driver) {
    await driver.request('POST', '/alert/dismiss', {})
}

async function setFormControlValue(driver, selector, value, occurrence = 0) {
    const updated = await driver.executeScript(`
        const controls = document.querySelectorAll(arguments[0]);
        const control = arguments[2] < 0 ? controls[controls.length - 1] : controls[arguments[2]];
        if (!control) return 'missing';
        if (control.disabled) return 'disabled';
        const prototype = control instanceof HTMLSelectElement ? HTMLSelectElement.prototype :
            control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(control, String(arguments[1]));
        control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? 'change' : 'input', {bubbles: true}));
        control.dispatchEvent(new Event('change', {bubbles: true}));
        return control.value;
    `, [selector, value, occurrence])
    assert.equal(String(updated), String(value), `Could not update ${selector}`)
    return updated
}

async function setNamedFormValue(driver, label, value) {
    const result = await driver.executeScript(`
        const expected = arguments[0].toLowerCase();
        const labels = Array.from(document.querySelectorAll('.tabContent label'));
        const label = labels.find(item => item.textContent.trim().toLowerCase().startsWith(expected));
        if (!label) return 'label missing';
        const container = label.closest('.n-form-item') || label.closest('.row') || label.parentElement;
        const control = container && container.querySelector('input:not([type="checkbox"]), textarea, select');
        if (!control) return 'control missing';
        const prototype = control instanceof HTMLSelectElement ? HTMLSelectElement.prototype :
            control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(control, String(arguments[1]));
        control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? 'change' : 'input', {bubbles: true}));
        control.dispatchEvent(new Event('change', {bubbles: true}));
        return control.value;
    `, [label, value])
    assert.equal(result, String(value), `Could not update form field ${label}`)
    return result
}

async function selectNaiveOption(driver, label, option) {
    const marked = await driver.executeScript(`
        const expected = arguments[0].toLowerCase();
        const labels = Array.from(document.querySelectorAll('.tabContent label'));
        const label = labels.find(item => item.textContent.trim().toLowerCase().startsWith(expected));
        const container = label && (label.closest('.n-form-item') || label.closest('.row') || label.parentElement);
        const select = container && container.querySelector('.n-select');
        if (!select) return false;
        const target = select.querySelector('input') || select;
        target.setAttribute('data-e2e-select-target', 'true');
        return true;
    `, [label])
    assert.ok(marked, `Could not open the ${label} selector`)
    await waitUntil(async () => {
        const chosen = await driver.executeScript(`
            const option = Array.from(document.querySelectorAll('.n-base-select-option'))
                .find(item => item.offsetParent !== null && item.textContent.trim() === arguments[0]);
            if (!option) return false;
            option.click();
            document.querySelector('[data-e2e-select-target="true"]')?.removeAttribute('data-e2e-select-target');
            return true;
        `, [option])
        if (chosen) return true
        await driver.click(await driver.findElement('[data-e2e-select-target="true"]'))
        return false
    }, {message: `${option} dropdown option to render`})
}

async function setPcpuId(driver, vmTab, occurrence, pcpuId) {
    await selectTab(driver, vmTab)
    await new Promise(resolve => setTimeout(resolve, 300))
    const value = await driver.executeScript(`
        const selects = document.querySelectorAll('.tabContent .cpu_affinity select');
        const select = selects[arguments[0]];
        if (!select) return 'missing';
        const prototype = HTMLSelectElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(select, String(arguments[1]));
        select.dispatchEvent(new Event('change', {bubbles: true}));
        return select.value;
    `, [occurrence, pcpuId])
    assert.equal(value, String(pcpuId), `Could not assign pCPU ${pcpuId} to ${vmTab}`)
}

async function selectOptionValue(driver, optionValue) {
    const selected = await driver.executeScript(`
        const select = Array.from(document.querySelectorAll('select'))
            .find(candidate => Array.from(candidate.options).some(option => option.value === arguments[0]));
        if (!select) return 'missing';
        const prototype = HTMLSelectElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(select, arguments[0]);
        select.dispatchEvent(new Event('change', {bubbles: true}));
        return select.value;
    `, [optionValue])
    assert.equal(selected, optionValue, `Could not select ${optionValue}`)
    await waitUntil(async () => {
        const current = await driver.executeScript(`
            const select = Array.from(document.querySelectorAll('select'))
                .find(candidate => Array.from(candidate.options).some(option => option.value === arguments[0]));
            return select ? select.value : null;
        `, [optionValue])
        return current === optionValue
    }, {message: `selection ${optionValue} to stick`})
}

async function optionTexts(driver, valueSuffix) {
    return driver.executeScript(`
        const select = Array.from(document.querySelectorAll('select'))
            .find(candidate => Array.from(candidate.options).some(option => option.value.endsWith(arguments[0])));
        return select ? Array.from(select.options).map(option => option.value) : null;
    `, [valueSuffix])
}

async function scenarioTabHas(driver, name) {
    return (await tabTexts(driver)).some(text => text.includes(name))
}

/**
 * Return to Welcome with the application back arrow, then remount Config with
 * real browser history forward. Board and Scenario both auto-load on mount and
 * share the scenario store revision counter, so whichever read resolves last
 * wins and the other is discarded. Retry the same user navigation when the
 * expected content has not appeared instead of depending on one interleaving.
 */
async function remountWorkingFolder(driver, {folder, board, vm, attempts = 3}) {
    let lastError
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            if (!(await bodyText(driver)).includes('Open Folder')) {
                await driver.click(await driver.findElement('.banner .xicon'))
                await waitForBody(driver, text => text.includes('Open Folder'), {
                    timeout: 30000, message: 'the Welcome route before remounting',
                })
            }
            await driver.request('POST', '/forward', {})
            await waitForBody(driver, text => text.includes(`Working folder: ${folder}`), {
                timeout: 60000, message: 'the Config route after browser history forward',
            })
            if (board) {
                await waitForBody(driver, text => text.includes(`Current Board: ${board}`), {
                    timeout: 180000, message: 'the Board to be re-imported after forward navigation',
                })
            }
            if (vm) {
                await waitUntil(async () => await scenarioTabHas(driver, vm), {
                    timeout: 180000, message: 'the saved scenario to load again after forward navigation',
                })
            }
            return
        } catch (error) {
            lastError = error
            console.log(`Retrying browser history remount after attempt ${attempt + 1}: ${error.message}`)
            await new Promise(resolve => setTimeout(resolve, 1000))
        }
    }
    throw lastError
}

async function clickWidgetAddByTitle(driver, title) {
    const marked = await driver.executeScript(`
        const titleElement = Array.from(document.querySelectorAll('.tabContent b'))
            .find(item => item.textContent.trim() === arguments[0]);
        if (!titleElement) return false;
        let container = titleElement.parentElement;
        let tool = container.querySelector('.ToolSet > div');
        if (!tool && container.parentElement) {
            container = container.parentElement;
            tool = container.querySelector('.ToolSet > div');
        }
        if (!tool) return false;
        tool.setAttribute('data-e2e-add-control', 'true');
        return true;
    `, [title])
    assert.ok(marked, `Could not locate the ${title} add control`)
    await driver.click(await driver.findElement('[data-e2e-add-control="true"]'))
    await driver.executeScript(`
        document.querySelector('[data-e2e-add-control="true"]')?.removeAttribute('data-e2e-add-control');
    `)
}

async function installDiagnostics(driver) {
    await driver.executeScript(`
        window.__browserE2eDiagnostics = [];
        for (const method of ['error', 'warn']) {
            const original = console[method];
            console[method] = (...args) => {
                window.__browserE2eDiagnostics.push(method + ': ' + args.map(arg =>
                    arg instanceof Error ? arg.stack : String(arg)).join(' '));
                original.apply(console, args);
            };
        }
        window.addEventListener('error', event => {
            window.__browserE2eDiagnostics.push('error: ' + (event.error?.stack || event.message));
        });
        window.addEventListener('unhandledrejection', event => {
            window.__browserE2eDiagnostics.push('unhandledrejection: ' + String(event.reason));
        });
    `)
}

async function diagnostics(driver) {
    return driver.executeScript('return (window.__browserE2eDiagnostics || []).slice(-30)')
}

let capturedCoverage = null

async function captureCoverage(driver) {
    if (process.env.E2E_COVERAGE !== 'true') {
        return null
    }
    const coverage = await driver.executeScript('return window.__coverage__ || null')
    assert.ok(coverage && Object.keys(coverage).length > 0,
        'Coverage was requested but the browser bundle was not instrumented')
    // A page reload replaces window.__coverage__ with a fresh zeroed map, so
    // merge each capture into the process-local total instead of overwriting
    // the file. This keeps coverage from before a reload without ever reading
    // a previous run's browser.json from disk.
    if (capturedCoverage) {
        capturedCoverage.merge(coverage)
    } else {
        capturedCoverage = coverageLib.createCoverageMap(coverage)
    }
    await fs.mkdir(path.dirname(coverageFile), {recursive: true})
    await fs.writeFile(coverageFile, JSON.stringify(capturedCoverage.toJSON()))
    const stats = await fs.stat(coverageFile)
    assert.ok(stats.size > 0, `${coverageFile} must be non-empty`)
    console.log(`Browser E2E coverage written to ${coverageFile}`)
    return coverageFile
}

async function generateCoverageReport() {
    const script = path.join(packageRoot, 'scripts', 'e2e-coverage.cjs')
    const nativeInput = path.join(packageRoot, 'coverage', 'e2e', 'native.json')
    const nativeExists = await fs.access(nativeInput).then(() => true, () => false)
    if (!nativeExists) {
        // The shared E2E report merges the native and browser raw maps. When only
        // this suite ran, the package-level coverage step generates it later.
        console.log('Native E2E coverage is absent; the combined E2E report will be generated ' +
            'by scripts/e2e-coverage.cjs once both suites have run.')
        return
    }
    await fs.access(script)
    const result = spawnSync(process.execPath, [script, 'report'], {
        cwd: packageRoot,
        env: process.env,
        stdio: 'inherit',
    })
    assert.equal(result.status, 0, 'The shared E2E coverage script failed to generate the report')
}

describe('Configurator browser workflow', {concurrency: false}, () => {
    let driver
    let server
    let driverProcess
    let temporaryRoot
    let sessionLog

    before(async () => {
        assert.equal(process.platform, 'linux', 'This WebKit MiniBrowser E2E suite must run on Linux')
        await fs.access(path.join(distDirectory, 'index.html'))
        await fs.access(path.join(distDirectory, 'third-party', 'pyodide', 'pyodide.mjs'))
        await fs.mkdir(artifacts, {recursive: true})
        temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'acrn-configurator-browser-e2e-'))
        sessionLog = path.join(artifacts, 'webdriver-session.json')
        server = await startStaticServer(distDirectory)
        const port = await freePort()
        driverProcess = await startWebDriver({
            port,
            home: path.join(temporaryRoot, 'home'),
            logPath: path.join(artifacts, 'WebKitWebDriver.log'),
        })
        driver = await createBrowserSession({port, logPath: sessionLog})
        await driver.request('POST', '/url', {url: server.url})
        await waitForBody(driver, text => text.includes('Open Folder'), {
            timeout: 180000, message: 'Pyodide to initialize and the Welcome page to render',
        })
        await installDiagnostics(driver)
    }, {timeout: 300000})

    after(async () => {
        try {
            if (driver) {
                try {
                    await captureCoverage(driver)
                    if (process.env.E2E_COVERAGE === 'true') {
                        await generateCoverageReport()
                    }
                } finally {
                    await driver.close().catch(() => {})
                }
            }
        } finally {
            if (driverProcess) {
                await driverProcess.stop()
            }
            if (server) {
                await server.close()
            }
            if (temporaryRoot) {
                try {
                    await fs.rm(temporaryRoot, {
                        recursive: true, force: true, maxRetries: 10, retryDelay: 200,
                    })
                } catch (error) {
                    console.log(`Preserved browser E2E directory after cleanup failed: ${temporaryRoot}`)
                    console.log(`Cleanup error: ${error.message}`)
                }
            }
        }
    }, {timeout: 300000})

    test('onboards, imports, edits, saves, prunes and reloads a browser configuration', {
        timeout: 900000,
    }, async () => {
        try {
            // Welcome: the default folder is the seeded mock home. Replace it with
            // a folder that does not exist yet so WebMockFs exercises createDir.
            const newConfiguration = await findForm(driver, 'Start a new configuration')
            const folderInput = await driver.findElementWithin(newConfiguration, 'input[type="text"]')
            assert.equal(await driver.property(folderInput, 'value'), SEEDED_FOLDER)
            await driver.clear(folderInput)
            await driver.type(folderInput, NEW_FOLDER.slice(0, -1))
            assert.equal(await driver.property(folderInput, 'value'), NEW_FOLDER.slice(0, -1))

            await clickWithinByText(driver, newConfiguration, 'button', 'Use this Folder')
            await waitForBody(driver, text => text.includes(`Working folder: ${NEW_FOLDER}`), {
                timeout: 60000, message: 'the new working folder to open',
            })
            assert.equal(await driver.alertText(), null, 'Creating a fresh folder must not alert')
            assert.ok((await bodyText(driver)).includes('No board information has been imported yet.'))
            await expandAccordion(driver, '1. Import a board configuration file')
            await new Promise(resolve => setTimeout(resolve, 400))

            // Board: the seeded board is in Board history. Importing it reads the
            // mock file, writes it into the new folder and records new history.
            await waitUntil(async () => await driver.executeScript(`
                const select = Array.from(document.querySelectorAll('select')).find(candidate =>
                    Array.from(candidate.options).some(option => option.value === arguments[0]));
                return select && select.value === arguments[0];
            `, [SEEDED_BOARD]), {message: 'the seeded Board to be selected from history'})
            // The Board file picker uses WebMockDialog.open, which returns null.
            await clickByText(driver, 'a', 'Browse for file')
            await new Promise(resolve => setTimeout(resolve, 400))
            assert.equal(await driver.alertText(), null)
            assert.equal(await driver.executeScript(`
                const select = Array.from(document.querySelectorAll('select')).find(candidate =>
                    Array.from(candidate.options).some(option => option.value === arguments[0]));
                return select ? select.value : null;
            `, [SEEDED_BOARD]), SEEDED_BOARD,
            'a cancelled Board browse must not change the selection')
            assert.ok((await bodyText(driver)).includes('No board information has been imported yet.'))

            await clickByText(driver, 'button', 'Import Board File')
            await waitForBody(driver, text => text.includes(`Current Board: ${NEW_BOARD}`), {
                timeout: 180000, message: 'the Board to be imported into the new folder',
            })
            // The post-import "Use a Different Board…" button opens the same
            // cancelled picker and must leave the current Board in place.
            await clickByText(driver, 'button', 'Use a Different Board')
            await new Promise(resolve => setTimeout(resolve, 400))
            assert.equal(await driver.alertText(), null)
            assert.ok((await bodyText(driver)).includes(`Current Board: ${NEW_BOARD}`),
                'a cancelled Board replacement must keep the current Board')
            const board = await bodyText(driver)
            assert.ok(board.includes('Manufacturer: Intel Corporation'))
            assert.ok(board.includes('Product Name: NUC11TNBi5'))
            const boardHistory = await optionTexts(driver, 'nuc11tnbi5.board.xml')
            assert.ok(boardHistory.includes(NEW_BOARD), 'the imported Board must be first in history')
            assert.ok(boardHistory.includes(SEEDED_BOARD), 'the seeded Board must remain in history')

            // Scenario: import the seeded scenario through the browser dialog-free
            // history path, then replace it with an engine-created scenario that
            // can be saved successfully.
            await expandAccordion(driver, '2. Create new')
            await waitUntil(async () => await driver.executeScript(`
                const select = Array.from(document.querySelectorAll('select')).find(candidate =>
                    Array.from(candidate.options).some(option => option.value === arguments[0]));
                return select && select.value === arguments[0];
            `, [SEEDED_SCENARIO]), {message: 'the seeded Scenario to be selected from history'})
            await clickByText(driver, 'button', 'Import Scenario')
            const importAlert = await waitForAlert(driver, {timeout: 60000})
            assert.equal(importAlert, `Scenario ${SEEDED_SCENARIO} loaded success!`)
            await driver.acceptAlert()
            await waitUntil(async () => await scenarioTabHas(driver, 'ACRN_Service_VM'), {
                timeout: 60000, message: 'the imported scenario tabs to render',
            })
            const seededTabs = await tabTexts(driver)
            for (const name of ['ACRN_Service_VM', 'POST_STD_VM1', 'POST_RT_VM1', 'POST_STD_VM2']) {
                assert.ok(seededTabs.some(text => text.includes(name)), `${name} must be rendered`)
            }

            // The imported browser seed predates several scenario schema
            // elements, so it cannot pass the current engine validator. The
            // configuration panels are also controlled by isNewConfig, which
            // the import collapses. Remount Config with the application back
            // arrow and browser history forward: the imported Board is re-read
            // from disk and the in-memory scenario is empty again.
            await remountWorkingFolder(driver, {folder: NEW_FOLDER, board: NEW_BOARD})
            await new Promise(resolve => setTimeout(resolve, 500))

            // Create an engine-generated Shared scenario with two post-launched
            // VMs. The in-memory scenario was cleared by the remount, so the
            // creation dialog opens directly.
            await clickByText(driver, 'button', 'Create Scenario')
            await waitUntil(async () => (await driver.findElements('#newScenarioModal.show')).length === 1, {
                message: 'the new scenario dialog',
            })
            await setFormControlValue(driver, '#newScenarioModal .vmNum input', 2, -1)
            await clickByText(driver, '#newScenarioModal .modal-footer button', 'OK')
            await waitUntil(async () => await scenarioTabHas(driver, 'VM2Post-Launched'), {
                timeout: 60000, message: 'the created scenario tabs to render',
            })
            const createdTabs = await tabTexts(driver)
            for (const name of ['VM0', 'VM1', 'VM2']) {
                assert.ok(createdTabs.some(text => text.includes(name)), `${name} must be rendered`)
            }

            // A newly created scenario needs a Release build and a pCPU for each
            // post-launched VM before the real engine validator accepts it.
            await selectTab(driver, 'Hypervisor')
            await selectNaiveOption(driver, 'build type', 'Release')
            await setPcpuId(driver, 'VM1', 0, 0)
            await setPcpuId(driver, 'VM2', 0, 1)

            await selectTab(driver, 'VM1')
            await setNamedFormValue(driver, 'vm name', 'P6_RENAMED_VM')
            await waitUntil(async () => await scenarioTabHas(driver, 'P6_RENAMED_VM'), {
                message: 'the renamed VM tab to render',
            })

            // Save: both VMs have launch scripts, so the first save generates them.
            const firstSave = await saveScenarioAndWait(driver)
            assert.ok(firstSave.includes('Scenario xml saved'), firstSave)
            assert.ok(firstSave.includes('Settings validated'), firstSave)
            assert.ok(firstSave.includes('Document config_summary.rst generated'), firstSave)
            assert.ok(firstSave.includes('Launch scripts generated'), firstSave)
            assert.ok(firstSave.includes(`All files successfully saved to your working folder ${NEW_FOLDER}`), firstSave)

            // Delete a VM through the native browser confirmation dialog and save
            // again; the stale launch script for the deleted VM is pruned.
            await selectTab(driver, 'VM2')
            await clickByText(driver, 'button', 'Delete VM')
            const deleteConfirm = await waitForAlert(driver)
            assert.ok(deleteConfirm.includes('Delete this virtual machine? VM2'), deleteConfirm)
            assert.ok(deleteConfirm.includes('The associated launch script will also be deleted'))
            await driver.acceptAlert()
            await waitUntil(async () => !(await scenarioTabHas(driver, 'VM2Post-Launched')), {
                message: 'the deleted VM tab to disappear',
            })

            const secondSave = await saveScenarioAndWait(driver)
            assert.ok(secondSave.includes('All files successfully saved'), secondSave)

            // The application back arrow returns to Welcome, then real browser
            // history forward remounts Config and re-reads the persisted artifacts.
            await remountWorkingFolder(driver, {
                folder: NEW_FOLDER, board: NEW_BOARD, vm: 'P6_RENAMED_VM',
            })
            const reloadedTabs = await tabTexts(driver)
            assert.ok(reloadedTabs.some(text => text.includes('P6_RENAMED_VM')),
                'the renamed VM must survive the save/reload round trip')
            assert.ok(!reloadedTabs.some(text => text.includes('VM2Post-Launched')),
                'the deleted VM must stay deleted after reload')
            assert.ok(reloadedTabs.some(text => text.includes('VM0ServiceVM')),
                'the Service VM must survive the save/reload round trip')
            const reloadedScenarioSelection = await driver.executeScript(`
                const select = Array.from(document.querySelectorAll('select')).find(candidate =>
                    Array.from(candidate.options).some(option => option.value === arguments[0]));
                return select ? select.value : null;
            `, [NEW_SCENARIO])
            assert.equal(reloadedScenarioSelection, NEW_SCENARIO,
                'the working-folder scenario must be recorded in Scenario history on remount')
        } catch (error) {
            await driver.screenshot(path.join(artifacts, 'browser-workflow-failure.png')).catch(() => {})
            console.error(`Browser diagnostics: ${JSON.stringify(await diagnostics(driver).catch(() => []))}`)
            console.error(`Browser body: ${(await bodyText(driver).catch(() => '<unavailable>')).slice(0, 4000)}`)
            throw error
        }
    })

    test('handles browser pickers, window controls, cleanup, stale imports and VM deletion', {
        timeout: 900000,
    }, async () => {
        try {
            // WebMockDialog.open returns null, so both pickers must leave the
            // current selection untouched.
            const scenarioSelection = await driver.executeScript(`
                const select = Array.from(document.querySelectorAll('select')).find(candidate =>
                    Array.from(candidate.options).some(option => option.value === arguments[0]));
                return select ? select.value : null;
            `, [NEW_SCENARIO])
            assert.equal(scenarioSelection, NEW_SCENARIO)
            await clickByText(driver, 'a', 'Browse for scenario file')
            await new Promise(resolve => setTimeout(resolve, 500))
            assert.equal(await driver.alertText(), null)
            const afterScenarioBrowse = await driver.executeScript(`
                const select = Array.from(document.querySelectorAll('select')).find(candidate =>
                    Array.from(candidate.options).some(option => option.value === arguments[0]));
                return select ? select.value : null;
            `, [NEW_SCENARIO])
            assert.equal(afterScenarioBrowse, NEW_SCENARIO,
                'a cancelled Scenario browse must not change the selection')

            // Every title-bar control must be safe in browser mode, including the
            // no-op close command. Browser mode has no developer-tools button.
            const controls = await driver.findElements('.controlButtons .xicon')
            assert.equal(controls.length, 3, 'the title bar must expose three window controls')
            for (const control of controls) {
                await driver.click(control)
                await new Promise(resolve => setTimeout(resolve, 100))
            }
            assert.ok((await bodyText(driver)).includes(`Working folder: ${NEW_FOLDER}`),
                'the page must stay interactive after all window controls')
            await selectTab(driver, 'Hypervisor')
            assert.ok((await bodyText(driver)).includes('Build type'), 'the editor must still respond after window controls')

            // Back on Welcome, the folder picker is also a no-op.
            await driver.click(await driver.findElement('.banner .xicon'))
            await waitForBody(driver, text => text.includes('Open Folder'), {
                timeout: 30000, message: 'the Welcome route',
            })
            const newConfiguration = await findForm(driver, 'Start a new configuration')
            const folderInput = await driver.findElementWithin(newConfiguration, 'input[type="text"]')
            const untouchedFolder = await driver.property(folderInput, 'value')
            await clickWithinByText(driver, newConfiguration, 'a', 'Browse for folder')
            await new Promise(resolve => setTimeout(resolve, 500))
            assert.equal(await driver.property(folderInput, 'value'), untouchedFolder,
                'a cancelled folder browse must not change the working folder')

            // A home-relative path is expanded against the mock Windows home and
            // keeps its trailing separator. Cancelling the cleanup confirmation
            // must leave the user on Welcome.
            await driver.clear(folderInput)
            await driver.type(folderInput, '~acrn-work\\MyConfiguration\\')
            await clickWithinByText(driver, newConfiguration, 'button', 'Use this Folder')
            assert.equal(await waitForAlert(driver),
                `Warning: delete previous config files in the following working folder: \n${SEEDED_FOLDER}?`)
            await dismissAlert(driver)
            assert.ok((await bodyText(driver)).includes('Start a new configuration'),
                'cancelling the cleanup confirmation must keep the user on Welcome')
            assert.equal(await driver.property(folderInput, 'value'), SEEDED_FOLDER,
                'the expanded folder stays in the field after cancelling')

            await driver.clear(folderInput)
            await driver.type(folderInput, SEEDED_FOLDER)
            await clickWithinByText(driver, newConfiguration, 'button', 'Use this Folder')
            assert.equal(await waitForAlert(driver),
                `Warning: delete previous config files in the following working folder: \n${SEEDED_FOLDER}?`)
            await driver.acceptAlert()
            await waitForBody(driver, text =>
                text.includes(`Working folder: ${SEEDED_FOLDER}`) &&
                text.includes('No board information has been imported yet.'), {
                timeout: 60000, message: 'the cleaned seeded folder to open',
            })
            await expandAccordion(driver, '1. Import a board configuration file')
            await new Promise(resolve => setTimeout(resolve, 400))

            // The deleted seeded Board is still in history. Importing it raises a
            // user-visible filesystem error from WebMockFs.readText.
            await selectOptionValue(driver, SEEDED_BOARD)
            await clickByText(driver, 'button', 'Import Board File')
            const missingBoardAlert = await waitForAlert(driver)
            assert.ok(missingBoardAlert.startsWith(`Loading ${SEEDED_BOARD} failed:`), missingBoardAlert)
            assert.ok(missingBoardAlert.includes(`File does not exist: ${SEEDED_BOARD}`), missingBoardAlert)
            await driver.acceptAlert()
            assert.ok((await bodyText(driver)).includes('No board information has been imported yet.'),
                'a failed Board import must not install a board')

            // A Board produced earlier in this browser session can still be
            // imported into the cleaned folder.
            await selectOptionValue(driver, NEW_BOARD)
            await clickByText(driver, 'button', 'Import Board File')
            await waitForBody(driver, text => text.includes(`Current Board: ${SEEDED_FOLDER}nuc11tnbi5.board.xml`), {
                timeout: 180000, message: 'the browser-created Board to be imported again',
            })

            // The Scenario section appears once a Board is present. Its history
            // was extended on the previous remount, so the saved scenario loads.
            await expandAccordion(driver, '2. Create new')
            await new Promise(resolve => setTimeout(resolve, 400))
            await waitUntil(async () => await driver.executeScript(`
                const select = Array.from(document.querySelectorAll('select')).find(candidate =>
                    Array.from(candidate.options).some(option => option.value === arguments[0]));
                return select && select.value === arguments[0];
            `, [NEW_SCENARIO]), {message: 'the saved Scenario to be selected from history'})
            await clickByText(driver, 'button', 'Import Scenario')
            assert.equal(await waitForAlert(driver, {timeout: 60000}),
                `Scenario ${NEW_SCENARIO} loaded success!`)
            await driver.acceptAlert()
            await waitUntil(async () => await scenarioTabHas(driver, 'P6_RENAMED_VM'), {
                timeout: 60000, message: 'the saved scenario tabs to render',
            })
            await new Promise(resolve => setTimeout(resolve, 700))

            // Deleting a VM asks for confirmation. Dismissing keeps it; accepting
            // removes it.
            await selectTab(driver, 'P6_RENAMED_VM')
            await clickByText(driver, 'button', 'Delete VM')
            const dismissConfirm = await waitForAlert(driver)
            assert.ok(dismissConfirm.includes('Delete this virtual machine? P6_RENAMED_VM'), dismissConfirm)
            await dismissAlert(driver)
            await new Promise(resolve => setTimeout(resolve, 300))
            assert.ok(await scenarioTabHas(driver, 'P6_RENAMED_VM'),
                'dismissing the confirmation must keep the VM')

            await clickByText(driver, 'button', 'Delete VM')
            assert.ok((await waitForAlert(driver)).includes('Delete this virtual machine? P6_RENAMED_VM'))
            await driver.acceptAlert()
            await waitUntil(async () => !(await scenarioTabHas(driver, 'P6_RENAMED_VM')), {
                message: 'the deleted VM tab to disappear after accepting the confirmation',
            })
        } catch (error) {
            await driver.screenshot(path.join(artifacts, 'browser-errors-failure.png')).catch(() => {})
            console.error(`Browser diagnostics: ${JSON.stringify(await diagnostics(driver).catch(() => []))}`)
            console.error(`Browser body: ${(await bodyText(driver).catch(() => '<unavailable>')).slice(0, 4000)}`)
            throw error
        }
    })

    test('starts from empty history and creates a configuration in a POSIX folder', {
        timeout: 900000,
    }, async () => {
        try {
            // A full page reload resets the in-memory WebMock state and the
            // page's coverage counters. Return to the Welcome route first so
            // the reload lands there, and capture the work done so far.
            await driver.executeScript("window.location.hash = '/'")
            await waitForBody(driver, text => text.includes('Open Folder'), {
                timeout: 30000, message: 'the Welcome route before reloading',
            })
            await captureCoverage(driver)
            await driver.request('POST', '/refresh', {})
            await waitForBody(driver, text => text.includes('Open Folder'), {
                timeout: 180000, message: 'the Welcome page after a browser reload',
            })
            await installDiagnostics(driver)
            const useExisting = await findForm(driver, 'Use an existing configuration')
            const emptyHistory = await driver.executeScript(`
                const form = Array.from(document.querySelectorAll('form'))
                    .find(item => item.textContent.includes('Use an existing configuration'));
                const select = form && form.querySelector('select');
                return select ? select.options.length : -1;
            `)
            assert.equal(emptyHistory, 0,
                'a fresh browser session must have no working-folder history')
            await clickWithinByText(driver, useExisting, 'a', 'Browse for folder')
            await new Promise(resolve => setTimeout(resolve, 500))
            assert.equal(await driver.alertText(), null)
            const emptySelection = await driver.executeScript(`
                const form = Array.from(document.querySelectorAll('form'))
                    .find(item => item.textContent.includes('Use an existing configuration'));
                const select = form && form.querySelector('select');
                return select ? select.value : null;
            `)
            assert.equal(emptySelection, '',
                'a cancelled browse must leave the empty history selection untouched')

            // A POSIX working folder exercises the WebMock filesystem's path
            // branch that the Windows-style seeded home does not reach.
            const newConfiguration = await findForm(driver, 'Start a new configuration')
            const folderInput = await driver.findElementWithin(newConfiguration, 'input[type="text"]')
            await driver.clear(folderInput)
            await driver.type(folderInput, '/home/axel/p6')
            await clickWithinByText(driver, newConfiguration, 'button', 'Use this Folder')
            await waitForBody(driver, text => text.includes('Working folder: /home/axel/p6'), {
                timeout: 60000, message: 'the POSIX working folder to open',
            })
            assert.ok((await bodyText(driver)).includes('No board information has been imported yet.'))
            await expandAccordion(driver, '1. Import a board configuration file')
            await new Promise(resolve => setTimeout(resolve, 400))
            await selectOptionValue(driver, SEEDED_BOARD)
            await clickByText(driver, 'button', 'Import Board File')
            await waitForBody(driver, text => text.includes('Current Board:') &&
                text.includes('nuc11tnbi5.board.xml'), {
                timeout: 180000, message: 'the Board to be imported into the POSIX folder',
            })

            // Create a Shared scenario and add a network device to its post-launched
            // VM through the empty-widget add control.
            await expandAccordion(driver, '2. Create new')
            await new Promise(resolve => setTimeout(resolve, 400))
            await clickByText(driver, 'button', 'Create Scenario')
            await waitUntil(async () =>
                (await driver.findElements('#newScenarioModal.show')).length === 1, {
                message: 'the new Scenario dialog',
            })
            await clickByText(driver, '#newScenarioModal label', 'Shared')
            await clickByText(driver, '#newScenarioModal .modal-footer button', 'OK')
            await waitUntil(async () => await scenarioTabHas(driver, 'VM1'), {
                timeout: 60000, message: 'the created Shared Scenario tabs',
            })
            assert.ok(await scenarioTabHas(driver, 'VM0'),
                'the newly created Scenario must include a Service VM')
            await selectTab(driver, 'VM1')
            await clickWidgetAddByTitle(driver, 'Virtio network device')
            await waitUntil(async () =>
                (await driver.findElements('.virtio_network')).length === 1, {
                message: 'the empty network widget to gain a network device',
            })
            const networkFields = await driver.findElements('.virtio_network select, .virtio_network input')
            assert.ok(networkFields.length > 0,
                'the added network device must render its editable fields')
        } catch (error) {
            await driver.screenshot(path.join(artifacts, 'browser-empty-history-failure.png')).catch(() => {})
            console.error(`Browser diagnostics: ${JSON.stringify(await diagnostics(driver).catch(() => []))}`)
            console.error(`Browser body: ${(await bodyText(driver).catch(() => '<unavailable>')).slice(0, 4000)}`)
            throw error
        }
    })

    test('adds a pre-launched VM and configures CAT in browser mode', {
        timeout: 900000,
    }, async () => {
        try {
            // The seeded NUC11 board has no CAT capability, so the Hypervisor
            // panel must explain that instead of offering allocation controls.
            await selectTab(driver, 'Hypervisor')
            await driver.click(await driver.findElement('.aTab'))
            await waitForBody(driver, text =>
                text.includes('Cache Allocation Technology') &&
                text.includes("This board(or CPU) doesn't support CAT"), {
                message: 'the CAT capability message for the seeded board',
            })

            // Add a pre-launched VM through the tab strip and edit its identity.
            await clickByText(driver, '.TabAdd', 'Pre-launched VM')
            await waitUntil(async () =>
                (await tabTexts(driver)).some(text => text.includes('Pre-Launched')), {
                timeout: 60000, message: 'the new pre-launched VM tab',
            })
            await selectTab(driver, 'Pre-Launched')
            await setNamedFormValue(driver, 'vm name', 'P6_PRE_VM')
            await waitUntil(async () => await scenarioTabHas(driver, 'P6_PRE_VM'), {
                message: 'the renamed pre-launched VM tab',
            })
            await setNamedFormValue(driver, 'vm name', '')
            await new Promise(resolve => setTimeout(resolve, 500))
            await setNamedFormValue(driver, 'vm name', 'P6_PRE_VM')

            // Delete the VM and confirm; the tab must disappear.
            await clickByText(driver, 'button', 'Delete VM')
            assert.ok((await waitForAlert(driver)).includes('Delete this virtual machine? P6_PRE_VM'))
            await driver.acceptAlert()
            await waitUntil(async () => !(await scenarioTabHas(driver, 'P6_PRE_VM')), {
                message: 'the deleted pre-launched VM tab',
            })
        } catch (error) {
            await driver.screenshot(path.join(artifacts, 'browser-pre-vm-failure.png')).catch(() => {})
            console.error(`Browser diagnostics: ${JSON.stringify(await diagnostics(driver).catch(() => []))}`)
            console.error(`Browser body: ${(await bodyText(driver).catch(() => '<unavailable>')).slice(0, 4000)}`)
            throw error
        }
    })

    test('keeps the window controls outside the drag region', async () => {
        const controlBar = await driver.executeScript(`
            const controls = document.querySelector('.controlButtons');
            if (!controls) return null;
            const sheets = Array.from(document.querySelectorAll(
                'link[rel="stylesheet"], style'));
            return Promise.all(sheets.map(sheet => {
                if (sheet.tagName === 'STYLE') {
                    return Promise.resolve(sheet.textContent);
                }
                return fetch(sheet.href).then(response => response.text());
            })).then(cssTexts => {
                const css = cssTexts.join('\\n');
                return {
                    dragRegion: controls.hasAttribute('data-tauri-drag-region'),
                    noDragRule: css.includes('.controlButtons') &&
                        /-webkit-app-region:\\s*no-drag/.test(css),
                    children: controls.children.length
                };
            });
        `)
        assert.ok(controlBar, 'the window control bar must render')
        assert.equal(controlBar.dragRegion, false,
            'the window controls must not join the native drag region')
        assert.equal(controlBar.noDragRule, true,
            `the window controls must opt out of the drag region: ${JSON.stringify(controlBar)}`)
        assert.equal(controlBar.children, 3,
            'browser mode must not render the developer tools button')
    })
})
