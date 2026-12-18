import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {after, before, describe, test} from 'node:test'
import {fileURLToPath} from 'node:url'
import coverageLib from 'istanbul-lib-coverage'
import {createBrowserSession, freePort, startStaticServer, startWebDriver} from './browserHarness.js'
import {readEngineWorkerCoverage} from './engineCoverage.js'
import {waitUntil as rawWaitUntil} from './webdriver.js'

const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf'
const E2E_TIMEOUT_SCALE = Math.max(
    1, Number.parseFloat(process.env.E2E_TIMEOUT_SCALE || '1') || 1)
const E2E_POLL_INTERVAL = Math.max(
    10, Number.parseInt(process.env.E2E_POLL_INTERVAL_MS || '100', 10) || 100)

function waitUntil(callback, options = {}) {
    return rawWaitUntil(callback, {
        interval: E2E_POLL_INTERVAL,
        ...options,
        timeout: (options.timeout ?? 30000) * E2E_TIMEOUT_SCALE,
    })
}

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

async function clickElement(driver, element, {selector, text, root} = {}) {
    await driver.executeScript('arguments[0].scrollIntoView({block: "center"})', [element]).catch(() => {})
    try {
        await driver.click(element)
    } catch (error) {
        const reason = /not interactable|click intercepted|element is not attached|stale element/.exec(error.message)
        if (!reason) {
            throw error
        }
        // Bootstrap animations and concurrent re-renders can move or cover a
        // real control between measuring and clicking. Re-find the control by
        // selector/text and dispatch its click handler directly instead of
        // retrying a stale element reference. The runner counts these lines.
        console.log(`E2E click fallback: ${reason[0]} (${selector || 'element'}${text ? ` "${text}"` : ''})`)
        await new Promise(resolve => setTimeout(resolve, 250))
        // executeScript args need WebDriver element references, not the bare ID
        // strings returned by the element lookup commands.
        const reference = id => (id ? {[ELEMENT_KEY]: id} : null)
        if (selector && text) {
            await driver.executeScript(`
                const root = arguments[0] || document;
                const expected = String(arguments[2]).toLowerCase();
                const node = Array.from(root.querySelectorAll(arguments[1]))
                    .find(item => item.textContent.toLowerCase().includes(expected));
                if (node) node.click();
            `, [reference(root), selector, text])
        } else {
            await driver.executeScript(`
                const node = arguments[0];
                if (node && typeof node.click === 'function') node.click();
            `, [reference(element)])
        }
    }
}

async function clickByText(driver, selector, text, options) {
    const element = await findVisibleByText(driver, selector, text, options)
    await clickElement(driver, element, {selector, text})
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
    await clickElement(driver, element, {selector, text, root})
    return element
}

async function expandAccordion(driver, title) {
    const button = await findVisibleByText(driver, '.accordion-button', title)
    if (await driver.attribute(button, 'aria-expanded') !== 'true') {
        await clickElement(driver, button, {selector: '.accordion-button', text: title})
        // Also wait for the Bootstrap height transition (.collapsing) so a
        // following click does not hit a control that is still clipped.
        await waitUntil(async () => await driver.attribute(button, 'aria-expanded') === 'true' &&
            await driver.executeScript(`
                const body = arguments[0].closest('.accordion-item')?.querySelector('.accordion-collapse');
                return !body?.classList.contains('collapsing');
            `, [{[ELEMENT_KEY]: button}]), {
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
        await clickElement(driver, element, {selector: '.TabBox .Tab', text: name})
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

async function clickAdvancedTab(driver) {
    await waitUntil(async () => {
        return driver.executeScript(`
            const tabs = Array.from(document.querySelectorAll('.aTab'));
            const tab = tabs.find(item => item.getClientRects().length > 0) || tabs[0];
            if (!tab) return false;
            tab.click();
            return true;
        `)
    }, {timeout: 10000, message: 'the Advanced Parameters tab to be clickable'})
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
        (await driver.alertText()) !== null, {timeout: 60000, message: 'save result'})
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

async function clickWidgetAddByTitle(driver, title, {until, timeout = 30000, message} = {}) {
    const selector = '[data-e2e-add-control="true"]'
    const markControl = `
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
    `
    const domClick = `
        const node = document.querySelector(arguments[0]);
        if (node) node.click();
    `
    const deadline = Date.now() + timeout
    let lastError
    let realClick = true
    while (Date.now() < deadline) {
        let control
        try {
            if (!await driver.executeScript(markControl, [title])) {
                await new Promise(resolve => setTimeout(resolve, 250))
                continue
            }
            control = await driver.findElement(selector)
        } catch (error) {
            lastError = error
            await new Promise(resolve => setTimeout(resolve, 250))
            continue
        }
        try {
            if (realClick) {
                realClick = false
                await driver.click(control)
            } else {
                // A WebDriver click can be delivered to a control that a
                // re-render is replacing, silently dropping the user action.
                // Re-find the control and dispatch the handler directly.
                await driver.executeScript(domClick, [selector])
            }
        } catch (error) {
            const reason = /not interactable|click intercepted|element is not attached|stale element/.exec(error.message)
            if (!reason) {
                throw error
            }
            console.log(`E2E click fallback: ${reason[0]} (${selector})`)
            lastError = error
            await driver.executeScript(domClick, [selector]).catch(domError => {
                lastError = domError
            })
        } finally {
            await driver.executeScript(`
                document.querySelector(arguments[0])?.removeAttribute('data-e2e-add-control');
            `, [selector]).catch(() => {})
        }
        if (!until) {
            return
        }
        // Wait for the observable effect before deciding to click again; this
        // keeps the retry tied to a user-visible state change rather than a
        // fixed delay.
        try {
            await waitUntil(until, {timeout: 5000, message: message || `${title} to be added`})
            return
        } catch (error) {
            lastError = error
        }
        await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw lastError || new Error(`Timed out waiting for the ${title} add control`)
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

/**
 * Run an async script inside the page with the application's global services
 * (Pinia stores, platform ports and the engine) already in scope. Several
 * defensive guards and history races cannot be reached from the rendered UI
 * without awkward timing; driving the shared stores keeps those checks in the
 * real browser bundle instead of a mocked unit test.
 */
async function runAppScript(driver, body, args = []) {
    const script = `
        const done = arguments[arguments.length - 1];
        const args = Array.prototype.slice.call(arguments, 0, arguments.length - 1);
        const app = document.querySelector('#app') && document.querySelector('#app').__vue_app__;
        if (!app) { done({error: 'the Vue application is not mounted'}); return; }
        const globals = app.config.globalProperties;
        (async () => {
            try {
                ${body}
            } catch (error) {
                // WebKitWebDriver drops the async callback when the wrapped
                // promise rejects, so surface failures as a normal value.
                return {__appScriptError: String((error && error.stack) || error)};
            }
        })().then(value => done({value}))
            .catch(error => done({error: String((error && error.stack) || error)}));
    `
    const result = await driver.executeAsyncScript(script, args)
    if (result.error) {
        throw new Error(result.error)
    }
    if (result.value && result.value.__appScriptError) {
        throw new Error(result.value.__appScriptError)
    }
    return result.value
}

/**
 * Production Vue builds do not expose __vueParentComponent on DOM nodes, so
 * walk the mounted component tree to reach the Config view that owns the
 * guarded save/delete helpers.
 */
function configComponentProxy() {
    return `
        const findComponentByName = (name) => {
            const walk = (vnode) => {
                if (!vnode) return null;
                const instance = vnode.component;
                if (instance) {
                    const typeName = instance.type && (instance.type.name || instance.type.__name);
                    if (typeName === name) return instance.proxy;
                    const nested = walk(instance.subTree);
                    if (nested) return nested;
                }
                const children = vnode.children;
                if (Array.isArray(children)) {
                    for (const child of children) {
                        const nested = walk(child);
                        if (nested) return nested;
                    }
                }
                return null;
            };
            return walk(app._container && app._container._vnode);
        };
        const proxy = findComponentByName('Config');
        if (!proxy) throw new Error('the Config component is not mounted');
    `
}

let capturedCoverage = null

async function captureCoverage(driver) {
    if (process.env.E2E_COVERAGE !== 'true') {
        return null
    }
    const coverage = await driver.executeScript('return window.__coverage__ || null')
    assert.ok(coverage && Object.keys(coverage).length > 0,
        'Coverage was requested but the browser bundle was not instrumented')
    // The engine worker keeps its own counters; null once it was disposed.
    const workerCoverage = await readEngineWorkerCoverage(driver)
    // A page reload replaces window.__coverage__ with a fresh zeroed map, so
    // merge each capture into the process-local total instead of overwriting
    // the file. This keeps coverage from before a reload without ever reading
    // a previous run's browser.json from disk.
    if (capturedCoverage) {
        capturedCoverage.merge(coverage)
    } else {
        capturedCoverage = coverageLib.createCoverageMap(coverage)
    }
    if (workerCoverage) {
        capturedCoverage.merge(workerCoverage)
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
            await clickWidgetAddByTitle(driver, 'Virtio network device', {
                until: async () => (await driver.findElements('.virtio_network')).length === 1,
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
            await clickAdvancedTab(driver)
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

    test('covers Config component guards that the rendered form cannot reach', async () => {
        // Mount the Hypervisor Advanced form so the CAT controls exist in the
        // component tree as well as the Config view itself.
        await selectTab(driver, 'Hypervisor')
        await clickAdvancedTab(driver)
        await waitForBody(driver, text => text.includes('Cache Allocation Technology'), {
            message: 'the CAT panel for the Hypervisor Advanced form',
        })
        const outcome = await runAppScript(driver, `
            ${configComponentProxy()}
            const store = globals.$pinia._s.get('scenario');
            const out = {};
            // Take the CAT field now. The synthetic documents set below can
            // make the form render again on its Basic tab, for example when
            // a validation scheduled by an earlier edit finishes meanwhile.
            const cat = findComponentByName('CAT');
            const saved = {
                doc: store.doc,
                board: store.board,
                activeVmId: store.activeVmId,
                saving: proxy.saving,
                confirm: store.$platform.dialog.confirm,
                updateActiveForm: store.updateActiveForm,
            };
            try {
                out.activeSchema = Boolean(proxy.currentFormSchema);
                out.activeFormData = Boolean(proxy.currentFormData);
                out.errors = typeof proxy.errors;
                out.haveData = proxy.scenarioHaveData;

                proxy.currentBoardManu = '';
                proxy.CurrentBoardProd = '';
                store.board = {name: 'synthetic.board.xml', content: 'BIOS Information\\n'};
                proxy.updateCurrentBoardInfo();
                out.withoutInfo = {
                    file: proxy.currentBoardFile,
                    manufacturer: proxy.currentBoardManu,
                    product: proxy.CurrentBoardProd,
                };
                store.board = {
                    name: 'synthetic.board.xml',
                    content: 'Manufacturer: ACME Corporation\\nProduct Name: Synthetic Board\\n',
                };
                proxy.updateCurrentBoardInfo();
                out.withInfo = {
                    manufacturer: proxy.currentBoardManu,
                    product: proxy.CurrentBoardProd,
                };
                store.board = saved.board;

                store.doc = {hv: {}, vm: [{'@id': 0, name: '   ', load_order: 'POST_LAUNCHED_VM'}]};
                out.emptyName = proxy.confirmVmName();
                store.doc = {hv: {}, vm: [
                    {'@id': 0, name: 'DUPLICATE'},
                    {'@id': 1, name: 'DUPLICATE'},
                ]};
                out.duplicateName = proxy.confirmVmName();
                store.doc = {hv: {}};
                out.noVmList = proxy.confirmVmName();

                proxy.saving = true;
                out.reentrantSave = await proxy.saveScenario();
                proxy.saving = saved.saving;

                store.activeVmId = -1;
                let confirmations = 0;
                store.$platform.dialog.confirm = async () => {
                    confirmations += 1;
                    return true;
                };
                await proxy.deleteVM();
                out.deleteWithoutActiveVm = confirmations;
                store.$platform.dialog.confirm = saved.confirm;

                store.doc = {hv: {}, vm: [{'@id': 2, name: 'VM2', load_order: 'POST_STD_VM'}]};
                let updates = 0;
                store.updateActiveForm = () => {
                    updates += 1;
                };
                proxy.updateCpuAffinity(9);
                out.cpuAffinityMissing = updates;
                proxy.updateCpuAffinity(2);
                out.cpuAffinityFound = updates;
                store.updateActiveForm = saved.updateActiveForm;

                out.catFound = Boolean(cat);
                if (cat) {
                    const savedCat = {root: cat.rootFormData, info: cat.CAT_INFO};
                    const catDoc = store.doc;
                    cat.rootFormData = {};
                    out.catDefault = cat.formDataProxy('RDT_ENABLED');
                    out.catCreatedParent = JSON.parse(JSON.stringify(cat.rootFormData));
                    cat.rootFormData = {FEATURES: {RDT: {}}};
                    out.catExistingParent = cat.formDataProxy('CDP_ENABLED');
                    store.doc = null;
                    cat.rootFormData = {FEATURES: {RDT: {}}};
                    cat.updateCatInfo();
                    out.catFallbackRegions = cat.CAT_INFO.regions.length;
                    store.doc = catDoc;
                    cat.rootFormData = savedCat.root;
                    cat.CAT_INFO = savedCat.info;
                }

                const configForm = findComponentByName('ConfigForm');
                out.configFormFound = Boolean(configForm);
                if (configForm) {
                    const savedNameCache = configForm.vmNameCache;
                    configForm.vmNameCache = 'unchanged';
                    configForm.dataChange({
                        newValue: {'@id': 5, name: 'unchanged', vm_type: 'RTVM'},
                        oldValue: {'@id': 5, name: 'unchanged'},
                    });
                    out.configFormSameName = configForm.vmNameCache;
                    configForm.dataChange({
                        newValue: {'@id': 6, name: 'new-name'},
                        oldValue: {'@id': 5, name: 'old-name'},
                    });
                    out.configFormSwitched = configForm.vmNameCache;
                    configForm.vmNameCache = savedNameCache;
                }

                out.confirmWithoutVm = proxy.$options.methods.confirmVmName.call({scenario: {}});
                const newScenario = findComponentByName('NewScenario');
                out.newScenarioFound = Boolean(newScenario);
                if (newScenario) {
                    const savedTemplate = newScenario.scenarioTemplate;
                    const savedAlert = window.alert;
                    window.alert = () => {};
                    newScenario.scenarioTemplate = 'bogus-template';
                    newScenario.createNewScenario();
                    window.alert = savedAlert;
                    newScenario.scenarioTemplate = savedTemplate;
                    out.unknownTemplateHandled = true;
                }
                const scenarioPanel = findComponentByName('Scenario');
                out.scenarioPanelFound = Boolean(scenarioPanel);
                if (scenarioPanel) {
                    scenarioPanel.checkAndLoadScenario();
                    scenarioPanel.showOverwriteMessage = false;
                    out.scenarioDefaultArg = true;
                }

                out.reportDiskFailure = proxy.formatSaveReport({
                    success: false,
                    needSaveLaunchScript: false,
                    steps: [{id: 'writeScenario', status: 'failed'}],
                    error: new Error('disk full'),
                });
                out.reportValidationFailure = proxy.formatSaveReport({
                    success: false,
                    needSaveLaunchScript: false,
                    steps: [],
                    error: new Error('validation failed'),
                });
                out.showSaveError = proxy.showSaveError('Please add at least one VM');
                out.xml = proxy.scenarioToXML({hv: {}});
                out.translated = proxy.translateErrors(
                    {syntactic_errors: [], semantic_errors: []}, {vm: []});
                out.sameDocumentUpdate = await proxy.scenarioUpdate(store.doc);

                return out;
            } finally {
                store.doc = saved.doc;
                store.board = saved.board;
                store.activeVmId = saved.activeVmId;
                proxy.saving = saved.saving;
                store.$platform.dialog.confirm = saved.confirm;
                store.updateActiveForm = saved.updateActiveForm;
            }
        `)

        assert.ok(outcome.activeSchema, 'the active form schema must resolve')
        assert.equal(outcome.activeFormData, true)
        assert.equal(outcome.errors, 'object')
        assert.equal(outcome.haveData, true)
        assert.deepEqual(outcome.withoutInfo, {
            file: 'Current file: synthetic.board.xml', manufacturer: '', product: '',
        })
        assert.equal(outcome.withInfo.manufacturer, 'Manufacturer: ACME Corporation\n')
        assert.equal(outcome.withInfo.product, 'Product Name: Synthetic Board\n')
        assert.ok(outcome.emptyName.includes('Every VM needs a non-empty name'))
        assert.ok(outcome.duplicateName.includes('Multiple VMs have the same name: DUPLICATE'))
        assert.equal(outcome.noVmList, false)
        assert.ok(typeof outcome.reentrantSave === 'string')
        assert.equal(outcome.deleteWithoutActiveVm, 0,
            'deleting without an active VM must not ask for confirmation')
        assert.equal(outcome.cpuAffinityMissing, 0)
        assert.equal(outcome.cpuAffinityFound, 1)
        assert.equal(outcome.catFound, true, 'the CAT field must be mounted')
        assert.equal(outcome.catDefault, 'n')
        assert.equal(outcome.catCreatedParent.FEATURES.RDT.RDT_ENABLED, 'n')
        assert.equal(outcome.catExistingParent, 'n')
        assert.equal(outcome.catFallbackRegions, 0)
        assert.equal(outcome.configFormFound, true, 'the ConfigForm must be mounted')
        assert.equal(outcome.configFormSameName, 'unchanged')
        assert.equal(outcome.configFormSwitched, 'new-name')
        assert.equal(outcome.confirmWithoutVm, false)
        assert.equal(outcome.newScenarioFound, true)
        assert.equal(outcome.unknownTemplateHandled, true)
        assert.equal(outcome.scenarioPanelFound, true)
        assert.equal(outcome.scenarioDefaultArg, true)
        assert.ok(outcome.reportDiskFailure.includes('disk full'))
        assert.ok(outcome.reportValidationFailure.includes('Please check your configuration'))
        assert.ok(outcome.showSaveError.includes('Please add at least one VM'))
        assert.ok(outcome.xml.startsWith('<?xml version="1.0" encoding="utf-8"?>'))
        assert.deepEqual(outcome.translated, {})
        assert.equal(outcome.sameDocumentUpdate ?? null, null,
            'saving the same document again must skip the import path')
    })

    test('repairs a post-launched VM with no CPU affinity element', async () => {
        const changed = await runAppScript(driver, `
            const store = globals.$pinia._s.get('scenario');
            const vm = store.doc && Array.isArray(store.doc.vm)
                ? store.doc.vm.find(item => item.load_order === 'POST_LAUNCHED_VM')
                : null;
            if (!vm) return {found: false};
            vm.cpu_affinity = null;
            // Changing the active VM remounts ConfigForm, which mounts the
            // CPU-affinity field against the now-empty document value.
            await store.setActiveVm(vm['@id']);
            return {found: true, name: vm.name};
        `)
        assert.equal(changed.found, true, 'the scenario must contain a post-launched VM')
        await waitUntil(async () => (await driver.findElements('.tabContent .cpu_affinity')).length > 0, {
            message: 'the repaired CPU affinity field',
        })
        const repairs = await runAppScript(driver, `
            const findComponentByName = (name) => {
                const walk = (vnode) => {
                    if (!vnode) return null;
                    const instance = vnode.component;
                    if (instance) {
                        const typeName = instance.type &&
                            (instance.type.name || instance.type.__name);
                        if (typeName === name) return instance.proxy;
                        const nested = walk(instance.subTree);
                        if (nested) return nested;
                    }
                    const children = vnode.children;
                    if (Array.isArray(children)) {
                        for (const child of children) {
                            const nested = walk(child);
                            if (nested) return nested;
                        }
                    }
                    return null;
                };
                const app = document.querySelector('#app').__vue_app__;
                return walk(app._container && app._container._vnode);
            };
            const out = {};
            for (const [name, method] of [
                ['Network', 'addVirtioNetwork'],
                ['VirtioInput', 'addVirtioInput'],
                ['Console', 'addVirtioConsole'],
                ['GPU', 'addVirtioGPU'],
            ]) {
                const component = findComponentByName(name);
                if (!component) {
                    out[name] = 'missing';
                    continue;
                }
                const savedValue = component.defaultVal;
                component.defaultVal = undefined;
                component[method]();
                out[name] = Array.isArray(component.defaultVal);
                component.defaultVal = savedValue;
            }
            return out;
        `)
        assert.deepEqual(repairs, {
            Network: true,
            VirtioInput: true,
            Console: true,
            GPU: true,
        })
    })

    test('covers WebMock filesystem, history and window ports', async () => {
        const outcome = await runAppScript(driver, `
            const platform = globals.$platform;
            const out = {};
            out.joinEmpty = platform.fs.join();
            out.joinWindows = platform.fs.join('C:\\\\base', '/nested', 'child');
            out.joinPosix = platform.fs.join('/home/axel/', 'p6');
            out.joinTrailingBackslash = platform.fs.join('C:\\\\base\\\\', 'child');

            try {
                await platform.fs.list('C:\\\\Users\\\\Axel\\\\acrn-work\\\\missing-folder');
                out.missingList = 'resolved';
            } catch (error) {
                out.missingList = String(error.message);
            }
            try {
                await platform.fs.removeFile('C:\\\\Users\\\\Axel\\\\acrn-work\\\\missing.xml');
                out.missingRemove = 'resolved';
            } catch (error) {
                out.missingRemove = String(error.message);
            }

            out.root = await platform.fs.list('');
            try {
                await platform.fs.list('x');
                out.singleCharList = 'resolved';
            } catch (error) {
                out.singleCharList = String(error.message);
            }
            out.windowsRecursive = await platform.fs.list(
                'C:\\\\Users\\\\Axel\\\\acrn-work', true);

            await platform.fs.writeTextAtomic('/home/axel/store-check/a/file.txt', 'content');
            await platform.fs.writeTextAtomic('/home/axel/store-check/a/file.txt', 'updated');
            await platform.fs.writeTextAtomic('/home/axel/store-check/a/removable.txt', 'temporary');
            await platform.fs.removeFile('/home/axel/store-check/a/removable.txt');
            out.posixRecursive = await platform.fs.list('/home/axel/store-check', true);
            out.posixFlat = await platform.fs.list('/home/axel/store-check');
            out.posixFlatTrailing = await platform.fs.list('/home/axel/store-check/');
            out.posixFile = await platform.fs.readText('/home/axel/store-check/a/file.txt');

            await platform.history.add('Scenario', '/home/axel/store-check/a/file.txt');
            await platform.history.add('Scenario', '/home/axel/store-check/a/file.txt');
            out.history = await platform.history.get('Scenario');
            out.home = await platform.getHome();
            out.supportsDevtools = platform.supportsDevtools;

            await platform.window.minimize();
            await platform.window.toggleMaximize();
            await platform.window.close();
            await platform.window.openDevtools();
            out.dialogOpen = await platform.dialog.open({directory: true});
            return out;
        `, [])

        assert.equal(outcome.joinEmpty, '')
        assert.equal(outcome.joinWindows, 'C:\\base\\nested\\child')
        assert.equal(outcome.joinPosix, '/home/axel/p6')
        assert.equal(outcome.joinTrailingBackslash, 'C:\\base\\child')
        assert.ok(outcome.missingList.includes('Directory does not exist'), outcome.missingList)
        assert.ok(outcome.missingRemove.includes('File does not exist'), outcome.missingRemove)
        assert.ok(outcome.root.some(entry => entry.path === '/C:'),
            'the root listing must expose the remembered Windows drive directory')
        assert.ok(outcome.singleCharList.includes('Directory does not exist'),
            outcome.singleCharList)
        const myConfiguration = outcome.windowsRecursive
            .find(entry => entry.path === 'C:\\Users\\Axel\\acrn-work\\MyConfiguration')
        assert.ok(myConfiguration, 'the recursive Windows listing must expose the nested folder')
        assert.ok(Array.isArray(myConfiguration.children) && myConfiguration.children.length > 0,
            'a recursive listing must include nested children')
        const posixDirectory = outcome.posixRecursive
            .find(entry => entry.path === '/home/axel/store-check/a')
        assert.ok(posixDirectory, 'the recursive POSIX listing must expose the nested folder')
        assert.ok(posixDirectory.children.some(entry =>
            entry.path === '/home/axel/store-check/a/file.txt'),
        'the recursive POSIX listing must expose the written file')
        assert.deepEqual(outcome.posixFlat.map(entry => entry.path), ['/home/axel/store-check/a'])
        assert.deepEqual(outcome.posixFlatTrailing.map(entry => entry.path),
            ['/home/axel/store-check/a'])
        assert.equal(outcome.posixFile, 'updated')
        assert.equal(outcome.history[0], '/home/axel/store-check/a/file.txt')
        assert.equal(outcome.history.filter(entry =>
            entry === '/home/axel/store-check/a/file.txt').length, 1,
        'history additions must be de-duplicated')
        assert.equal(outcome.home, HOME)
        assert.equal(outcome.supportsDevtools, false)
        assert.equal(outcome.dialogOpen, null,
            'the browser file picker is a cancelled dialog')
    })

    test('covers workspace and validation store concurrency guards', async () => {
        const outcome = await runAppScript(driver, `
            const pinia = globals.$pinia;
            const workspace = pinia._s.get('workspace');
            const validation = pinia._s.get('validation');
            const out = {};
            const originalGet = workspace.$platform.history.get;
            try {
                out.initial = await workspace.loadHistory('Board');

                workspace.$platform.history.get = () =>
                    new Promise(resolve => setTimeout(() => resolve(['/stale.xml']), 60));
                const pending = workspace.loadHistory('Board');
                workspace.invalidate('Board');
                out.stale = await pending;
                out.storedAfterStale = workspace.histories.Board;
                workspace.$platform.history.get = originalGet;

                await workspace.addHistory('Board', '/home/axel/store-check/add.xml');
                out.afterAdd = await workspace.$platform.history.get('Board');
                await workspace.initialize();
                out.homeDir = workspace.homeDir;
                out.pathSeparator = workspace.pathSeparator;
                const originalGetHome = workspace.$platform.getHome;
                workspace.$platform.getHome = async () => '/home/axel';
                await workspace.initialize();
                out.posixHomeDir = workspace.homeDir;
                out.posixSeparator = workspace.pathSeparator;
                workspace.$platform.getHome = originalGetHome;
                await workspace.initialize();

                out.clearResult = validation.clear();
                out.cleared = validation.errors;
                const duplicateIssue = {message: 'issue', paths: ['/config/vm[1]/name']};
                out.applied = validation.apply({
                    syntactic_errors: [duplicateIssue, duplicateIssue],
                    semantic_errors: [{message: 'hv issue', paths: ['/config/hv/name']}],
                }, {vm: [{'@id': 4}]});
                out.emptyTranslated = validation.apply(
                    {syntactic_errors: [], semantic_errors: []}, {vm: []});

                let outdatedCalls = 0;
                out.staleValidate = await validation.validate({
                    boardXml: '', scenarioXml: '', doc: {vm: []},
                    isCurrent: () => false,
                    onOutdated: () => {
                        outdatedCalls += 1;
                    },
                    validateScenario: () => ({syntactic_errors: [], semantic_errors: []}),
                });
                out.outdatedCalls = outdatedCalls;
                let thrown = '';
                try {
                    await validation.validate({
                        boardXml: '', scenarioXml: '', doc: {vm: []},
                        isCurrent: () => true,
                        validateScenario: () => {
                            throw new Error('validation boom');
                        },
                    });
                } catch (error) {
                    thrown = error.message;
                }
                out.thrown = thrown;
                out.staleThrow = await validation.validate({
                    boardXml: '', scenarioXml: '', doc: {vm: []},
                    isCurrent: () => false,
                    validateScenario: () => {
                        throw new Error('stale boom');
                    },
                });
                return out;
            } finally {
                workspace.$platform.history.get = originalGet;
            }
        `)

        assert.ok(Array.isArray(outcome.initial))
        assert.equal(outcome.stale, null,
            'a superseded history read must not replace the stored history')
        assert.ok(outcome.storedAfterStale.length > 0)
        assert.equal(outcome.afterAdd[0], '/home/axel/store-check/add.xml')
        assert.equal(outcome.homeDir, HOME)
        assert.equal(outcome.pathSeparator, '\\')
        assert.equal(outcome.posixHomeDir, '/home/axel')
        assert.equal(outcome.posixSeparator, '/')
        assert.deepEqual(outcome.cleared, {})
        assert.equal(outcome.applied[4].length, 1,
            'duplicate issues for the same VM must be de-duplicated')
        assert.equal(outcome.applied[-1][0].message, 'hv issue')
        assert.deepEqual(outcome.emptyTranslated, {})
        assert.equal(outcome.staleValidate, null)
        assert.equal(outcome.outdatedCalls, 1,
            'a result dropped because the document changed must ask for a new validation')
        assert.equal(outcome.thrown, 'validation boom')
        assert.equal(outcome.staleThrow, null)
    })

    test('covers scenario store defensive paths end to end', async () => {
        const outcome = await runAppScript(driver, `
            const pinia = globals.$pinia;
            const store = pinia._s.get('scenario');
            const engine = store.$engine;
            const platform = store.$platform;
            const out = {};
            const saved = {
                board: store.board, schemas: store.schemas, doc: store.doc,
                activeVmId: store.activeVmId, dirty: store.dirty,
                saving: store.saving, userEditRevision: store.userEditRevision,
                nextVmUid: store.nextVmUid,
            };
            const savedEngine = {
                validate: engine.validate,
                loadScenario: engine.loadScenario,
                validateScenarioStructure: engine.validateScenarioStructure,
                loadBoard: engine.loadBoard,
                validateBoardStructure: engine.validateBoardStructure,
                deriveSchema: engine.deriveSchema,
                populateDefaults: engine.populateDefaults,
                generateConfigSummary: engine.generateConfigSummary,
                generateLaunchScript: engine.generateLaunchScript,
            };
            const savedFs = {
                readText: platform.fs.readText,
                writeTextAtomic: platform.fs.writeTextAtomic,
                list: platform.fs.list,
                removeFile: platform.fs.removeFile,
            };
            try {
                out.resetRevision = store.invalidate();
                store.reset();
                out.empty = {
                    activeSchema: store.activeSchema,
                    activeFormData: store.activeFormData,
                    groups: store.vmsByLoadOrder,
                    names: store.vmNames,
                    catView: store.getCatView(),
                };
                store.doc = {hv: {}, vm: [{name: 'x', load_order: 'UNKNOWN'}]};
                out.unknownLoadOrder = store.vmsByLoadOrder;
                store.doc = {hv: {}};
                out.namesWithoutVm = store.vmNames;
                out.formWithoutVm = store.activeFormData;
                store.doc = {hv: {}, vm: [{'@id': 1, name: 'one'}]};
                store.activeVmId = 1;
                out.foundForm = store.activeFormData.name;
                store.activeVmId = 9;
                out.missingForm = store.activeFormData;
                store.activeVmId = -1;
                out.hvForm = store.activeFormData;
                store.schemas = {HV: {}};
                store.doc = {hv: {}, vm: [{'@id': 0, load_order: 'UNKNOWN'}]};
                store.activeVmId = 0;
                out.activeSchemaUnknown = store.activeSchema;
                store.activeVmId = 9;
                out.activeSchemaMissing = store.activeSchema;
                store.activeVmId = -1;
                store.schemas = null;

                store.doc = null;
                store.correctCatSwitches();
                store.doc = {hv: {}};
                store.correctCatSwitches();
                out.createdCat = JSON.parse(JSON.stringify(store.doc.hv.FEATURES));
                store.doc = {hv: {FEATURES: {RDT: {CDP_ENABLED: 'y', VCAT_ENABLED: 'y'}}}};
                store.correctCatSwitches();
                out.correctedCat = JSON.parse(JSON.stringify(store.doc.hv.FEATURES.RDT));

                store.doc = {hv: {}};
                store.board = null;
                store.schemas = null;
                out.catNoBoard = store.getCatView();
                store.board = {name: 'b', content: '<x/>', CAT_INFO: []};
                out.catNoSchemas = store.getCatView();
                store.schemas = {};
                out.catUnsupported = store.getCatView();
                store.board = {
                    name: 'b', content: '<x/>',
                    CAT_INFO: [{level: 2, id: '0', processors: [], capacity_mask_length: 8}],
                };
                out.catDisabled = store.getCatView();
                store.doc = {
                    hv: {FEATURES: {RDT: {RDT_ENABLED: 'y'}}},
                    vm: [{
                        '@id': 0, name: 'POST_STD_VM1', load_order: 'POST_LAUNCHED_VM',
                        vm_type: 'STD', uid: 1,
                        cpu_affinity: {pcpu: [{pcpu_id: 0, real_time_vcpu: 'n'}]},
                    }],
                };
                store.schemas = {};
                store.board = {
                    name: 'b', content: '<x/>',
                    CAT_INFO: [{level: 2, id: '0', processors: [0], capacity_mask_length: 0}],
                };
                out.catEnabledWithoutVms = store.getCatView();
                out.catZeroWidthPolicy = out.catEnabledWithoutVms.regions[0]
                    .data.Standard[0].CLOS_MASK;
                store.doc = {hv: {FEATURES: {RDT: {RDT_ENABLED: 'y'}}}};
                out.catEnabledWithoutVmList = store.getCatView();

                store.doc = {};
                const revisionBefore = store.revision;
                store.setClosMask({id: 'L2', level: 2}, {VM: 'VM1'}, '0x1');
                out.closWithoutHv = store.revision === revisionBefore;
                store.doc = {hv: {CACHE_REGION: {CACHE_ALLOCATION: [{
                    CACHE_ID: 'L2', CACHE_LEVEL: 2,
                    POLICY: [{VM: 'VM1', VCPU: 0, TYPE: 'Unified', CLOS_MASK: '0x1'}],
                }]}}};
                store.setClosMask({id: 'L2', level: 2}, {VM: 'VM1', VCPU: 0, TYPE: 'Unified'}, '0x1');
                out.closSame = store.revision === revisionBefore;
                store.saving = true;
                store.setClosMask({id: 'L2', level: 2}, {VM: 'VM1', VCPU: 0, TYPE: 'Unified'}, '0x3');
                out.closSaving = {
                    dirty: store.dirty,
                    mask: store.doc.hv.CACHE_REGION.CACHE_ALLOCATION[0].POLICY[0].CLOS_MASK,
                    userEdits: store.userEditRevision,
                };
                store.saving = false;
                store.doc = {hv: {CACHE_REGION: null}};
                store.setClosMask({id: 'L2', level: 2}, {VM: 'X', VCPU: 0, TYPE: 'Unified'}, '0x1');
                out.cacheFromNull = store.doc.hv.CACHE_REGION.CACHE_ALLOCATION[0].POLICY[0];
                store.doc = {hv: {CACHE_REGION: {CACHE_ALLOCATION: [{
                    CACHE_ID: 'L3', CACHE_LEVEL: 3, POLICY: null,
                }]}}};
                store.setClosMask({id: 'L4', level: 4}, {VM: 'Y', VCPU: 0, TYPE: 'Unified'}, '0x2');
                out.cacheFromMissingPolicy = store.doc.hv.CACHE_REGION.CACHE_ALLOCATION
                    .find(allocation => allocation.CACHE_ID === 'L4').POLICY[0];

                store.loadBoard({name: 'b', content: '<x/>', CAT_INFO: []}, {HV: {}});
                out.loadBoardActive = store.activeVmId;
                store.load({hv: {}, vm: [{name: 'A', uid: 5, '@id': 0}]});
                out.loaded = {nextVmUid: store.nextVmUid, activeVmId: store.activeVmId};
                store.load({hv: {}});
                out.loadedWithoutVm = Array.isArray(store.doc.vm) && store.doc.vm.length === 0;
                store.load(null);
                out.loadedNull = store.doc;

                platform.fs.readText = async () => '<acrn-config/>';
                engine.validateScenarioStructure = () => '';
                engine.loadScenario = () => ({hv: {}, vm: [{name: 'Loaded', '@id': 0}]});
                engine.validate = async () => ({syntactic_errors: [], semantic_errors: []});
                store.board = {name: 'b', content: '<x/>', CAT_INFO: []};
                store.schemas = {HV: {}};
                out.loadedFromFile = await store.loadFromFile('/tmp/load.xml');
                out.loadedFromFileName = out.loadedFromFile.vm[0].name;
                out.notSelectedLoad = await store.loadFromFile('/tmp/load2.xml', () => false);
                engine.validateScenarioStructure = () => 'broken structure';
                let structureError = '';
                try {
                    await store.loadFromFile('/tmp/load3.xml');
                } catch (error) {
                    structureError = error.message;
                }
                out.structureError = structureError;
                platform.fs.readText = async () => {
                    throw new Error('scenario read failed');
                };
                let scenarioReadError = '';
                try {
                    await store.loadFromFile('/tmp/load4.xml');
                } catch (error) {
                    scenarioReadError = error.message;
                }
                out.scenarioReadError = scenarioReadError;

                engine.validateScenarioStructure = () => '';
                let releaseLoad;
                platform.fs.readText = () => new Promise(resolve => {
                    releaseLoad = () => resolve('<acrn-config/>');
                });
                const staleLoad = store.loadFromFile('/tmp/load5.xml');
                store.invalidate();
                releaseLoad();
                out.staleLoad = await staleLoad;
                let releaseLoadFailure;
                platform.fs.readText = () => new Promise((resolve, reject) => {
                    releaseLoadFailure = () => reject(new Error('late scenario read'));
                });
                const staleLoadFailure = store.loadFromFile('/tmp/load5b.xml');
                store.invalidate();
                releaseLoadFailure();
                out.staleLoadFailure = await staleLoadFailure;
                platform.fs.readText = async () => '<acrn-config/>';
                out.defaultSelection = (await store.loadFromFile('/tmp/load6.xml')) !== null;
                engine.loadScenario = () => ({hv: {}, vm: []});
                engine.validateScenarioStructure = () => {
                    store.invalidate();
                    return '';
                };
                out.structureStale = await store.loadFromFile('/tmp/load7.xml');
                engine.validateScenarioStructure = () => '';
                engine.loadScenario = () => {
                    store.invalidate();
                    return {hv: {}, vm: []};
                };
                out.loadScenarioStale = await store.loadFromFile('/tmp/load8.xml');

                engine.validateBoardStructure = () => '';
                engine.loadBoard = ({xml}) => ({name: 'board.xml', content: xml, CAT_INFO: []});
                platform.fs.readText = async () => '<board/>';
                out.boardLoaded = await store.loadBoardFromFile('/tmp/board.board.xml');
                out.notSelectedBoard = await store.loadBoardFromFile('/tmp/board2.board.xml', () => false);
                engine.validateBoardStructure = () => 'bad board';
                let boardStructureError = '';
                try {
                    await store.loadBoardFromFile('/tmp/board3.board.xml');
                } catch (error) {
                    boardStructureError = error.message;
                }
                out.boardStructureError = boardStructureError;
                platform.fs.readText = async () => {
                    throw new Error('board read failed');
                };
                let boardReadError = '';
                try {
                    await store.loadBoardFromFile('/tmp/board4.board.xml');
                } catch (error) {
                    boardReadError = error.message;
                }
                out.boardReadError = boardReadError;

                engine.validateBoardStructure = () => '';
                platform.fs.readText = async () => '<board/>';
                engine.loadBoard = () => {
                    store.invalidate();
                    return {name: 'board.xml', content: '', CAT_INFO: []};
                };
                out.staleBoard = await store.loadBoardFromFile('/tmp/board5.board.xml');
                let releaseBoard;
                platform.fs.readText = () => new Promise((resolve, reject) => {
                    releaseBoard = () => reject(new Error('late board read'));
                });
                const staleBoardFailure = store.loadBoardFromFile('/tmp/board6.board.xml');
                store.invalidate();
                releaseBoard();
                out.staleBoardFailure = await staleBoardFailure;

                store.board = null;
                await store.importScenario({hv: {}, vm: []});
                out.imported = Boolean(store.doc);

                store.doc = {hv: {}, vm: [{name: 'P', '@id': 0, load_order: 'PRE_LAUNCHED_VM'}]};
                store.board = {content: '<x/>', CAT_INFO: []};
                store.schemas = {PreLaunchedVM: {BasicConfigType: {definitions: {
                    PCIDevsConfiguration: {properties: {pci_dev: {items: {}}}},
                }}}};
                store.activeVmId = -1;
                await store.updateLoadSchema();
                store.activeVmId = 0;
                engine.deriveSchema = () => ['new-device'];
                await store.updateLoadSchema();
                out.loadedPci = JSON.parse(JSON.stringify(store.schemas.PreLaunchedVM
                    .BasicConfigType.definitions.PCIDevsConfiguration.properties.pci_dev.items.enum));
                // A Board replaced while the worker derives the PCI list
                // discards that list and the tab switch that asked for it.
                let releaseDerive;
                engine.deriveSchema = () => new Promise(resolve => {
                    releaseDerive = () => resolve(['stale-device']);
                });
                const boardBeforeSwitch = store.board;
                store.activeVmId = -1;
                const staleSwitch = store.setActiveVm(0);
                store.board = {content: '<other/>', CAT_INFO: []};
                releaseDerive();
                await staleSwitch;
                out.staleDerive = {
                    activeVmId: store.activeVmId,
                    devices: JSON.parse(JSON.stringify(store.schemas.PreLaunchedVM.BasicConfigType
                        .definitions.PCIDevsConfiguration.properties.pci_dev.items.enum)),
                };
                store.board = boardBeforeSwitch;
                store.activeVmId = 0;
                engine.deriveSchema = () => ['new-device'];
                store.schemas = {};
                await store.updateLoadSchema();
                out.schemasWithoutPreLaunched = JSON.parse(JSON.stringify(store.schemas));
                store.schemas = {PreLaunchedVM: {}};
                await store.updateLoadSchema();
                out.schemasWithoutPciItems = JSON.parse(JSON.stringify(store.schemas));
                store.schemas = null;
                store.updateActivePciSchema();
                store.schemas = {PreLaunchedVM: {BasicConfigType: {definitions: {
                    PCIDevsConfiguration: {properties: {pci_dev: {items: {enum: ['old-device']}}}},
                }}}};
                store.doc = {hv: {}, vm: [{
                    name: 'P', '@id': 0, load_order: 'PRE_LAUNCHED_VM',
                    pci_devs: {pci_dev: ['new-device']},
                }]};
                store.updateActivePciSchema();
                out.activePci = store.schemas.PreLaunchedVM.BasicConfigType.definitions
                    .PCIDevsConfiguration.properties.pci_dev.items.enum;
                store.doc = {hv: {}, vm: [{
                    name: 'S', '@id': 0, load_order: 'SERVICE_VM',
                }]};
                store.updateActivePciSchema();
                store.schemas = {PreLaunchedVM: {}};
                store.doc = {hv: {}, vm: [{
                    name: 'P', '@id': 0, load_order: 'PRE_LAUNCHED_VM',
                    pci_devs: {pci_dev: ['orphan']},
                }]};
                store.updateActivePciSchema();
                out.activePciWithoutItems = JSON.parse(JSON.stringify(store.schemas));

                store.doc = null;
                store.updateActiveForm(0, {});
                store.doc = {hv: {a: 1}};
                const hvRevision = store.revision;
                store.updateActiveForm(-1, {a: 1});
                out.hvSame = store.revision === hvRevision;
                store.updateActiveForm(-1, {a: 2});
                out.hvChanged = store.doc.hv.a;
                store.doc = {hv: {}, vm: [{'@id': 0}]};
                store.updateActiveForm(9, {a: 1});
                store.doc = {hv: {}, vm: [{'@id': 0, name: 'until-uid'}]};
                store.updateActiveForm(0, {'@id': 0, name: 'with-uid'});
                out.assignedUid = Number.isInteger(store.doc.vm[0].uid);
                const sameRevision = store.revision;
                store.updateActiveForm(0, {'@id': 0, name: 'with-uid'});
                out.sameForm = store.revision === sameRevision;
                store.doc = {
                    hv: {},
                    vm: [{
                        '@id': 0, name: 'runtime', load_order: 'POST_STD_VM',
                        vm_type: 'STD', cpu_affinity: {pcpu: [{pcpu_id: 1, real_time_vcpu: 'y'}]},
                    }],
                };
                store.updateActiveForm(0, {
                    '@id': 0, name: 'runtime2', load_order: 'POST_STD_VM',
                    vm_type: 'STD', cpu_affinity: {pcpu: [{pcpu_id: 1, real_time_vcpu: 'y'}]},
                });
                out.standardAffinity = store.doc.vm[0].cpu_affinity.pcpu[0].real_time_vcpu;
                store.doc = {
                    hv: {},
                    vm: [{
                        '@id': 0, name: 'rt', load_order: 'POST_RT_VM',
                        vm_type: 'RTVM', cpu_affinity: {pcpu: [{pcpu_id: 1, real_time_vcpu: 'y'}]},
                    }],
                };
                store.updateActiveForm(0, {
                    '@id': 0, name: 'rt2', load_order: 'POST_RT_VM',
                    vm_type: 'RTVM', cpu_affinity: {pcpu: [{pcpu_id: 1, real_time_vcpu: 'y'}]},
                });
                out.rtAffinity = store.doc.vm[0].cpu_affinity.pcpu[0].real_time_vcpu;
                store.saving = true;
                const editsBeforeSave = store.userEditRevision;
                store.updateActiveForm(0, {
                    '@id': 0, name: 'rt3', load_order: 'POST_RT_VM', vm_type: 'RTVM',
                });
                out.savingEdits = store.userEditRevision === editsBeforeSave;
                store.saving = false;

                store.doc = null;
                store.renameVm('a', 'b');
                store.doc = {hv: {}, vm: [{name: 'target', uid: 1, '@id': 0}]};
                store.renameVm('old', 'target');
                out.byNewName = store.doc.vm[0].name;
                store.doc = {hv: {}, vm: [{name: 'old', uid: 2, '@id': 0}]};
                store.renameVm('old', 'renamed');
                out.byOldName = store.doc.vm[0].name;
                store.doc = {hv: {}, vm: [{name: 'third', uid: 3, '@id': 0}]};
                store.activeVmId = 0;
                store.renameVm('missing-old', 'missing-new');
                out.byActiveVm = store.doc.vm[0].name;
                store.activeVmId = -1;
                store.doc = {hv: {}, vm: [{name: 'without-uid', '@id': 0}]};
                store.renameVm('without-uid', 'with-uid');
                out.renameAssignedUid = Number.isInteger(store.doc.vm[0].uid);
                store.doc = {hv: {}};
                const unchangedRevision = store.revision;
                store.renameVm('', 'name');
                store.renameVm('equal', 'equal');
                out.renameUnchanged = store.revision === unchangedRevision;
                store.doc = {hv: {}, vm: [
                    {name: 'first', uid: 1, '@id': 0}, {name: 'second', uid: 2, '@id': 1},
                ]};
                store.renameVm('second', 'first', 1);
                store.renameVm('first', 'firstx', 1);
                store.renameVm('first', 'missing', 7);
                out.renameById = store.doc.vm.map(vm => vm.name);

                store.doc = {
                    hv: {
                        FEATURES: {
                            RDT: {RDT_ENABLED: 'n'},
                            IVSHMEM: {IVSHMEM_REGION: [
                                {IVSHMEM_VMS: {IVSHMEM_VM: [
                                    null, {VM_NAME: 'old'}, {VM_NAME: 'keep'},
                                ]}},
                                {IVSHMEM_VMS: {IVSHMEM_VM: [{VM_NAME: 'old'}]}},
                                {IVSHMEM_VMS: {IVSHMEM_VM: {VM_NAME: 'old'}}},
                                {IVSHMEM_VMS: null},
                                {IVSHMEM_VMS: {}},
                                {},
                            ]},
                        },
                        vuart_connections: {vuart_connection: [
                            null,
                            {endpoint: [{vm_name: 'old'}, {vm_name: 'other'}]},
                            {endpoint: [{vm_name: 'old'}]},
                            {endpoint: {vm_name: 'old'}},
                            {endpoint: null},
                            {},
                        ]},
                        CACHE_REGION: {CACHE_ALLOCATION: [
                            null,
                            {POLICY: [{VM: 'old'}, {VM: 'other'}]},
                            {POLICY: [{VM: 'old'}]},
                            {POLICY: null},
                            {},
                        ]},
                    },
                };
                store.renameVm('old', 'renamed');
                out.legacy = {
                    ivshmem: JSON.stringify(store.doc.hv.FEATURES.IVSHMEM.IVSHMEM_REGION),
                    vuart: JSON.stringify(store.doc.hv.vuart_connections.vuart_connection),
                    cache: JSON.stringify(store.doc.hv.CACHE_REGION.CACHE_ALLOCATION),
                };

                store.doc = null;
                out.addWithoutDoc = await store.addVm('PRE_LAUNCHED_VM');
                store.doc = {hv: {}};
                store.schemas = {PreLaunchedVM: {}, PostLaunchedVM: {}, ServiceVM: {}};
                store.board = {content: '<x/>', CAT_INFO: []};
                engine.deriveSchema = () => [];
                out.addToMissingList = await store.addVm('PRE_LAUNCHED_VM');
                store.doc = {hv: {}, vm: [
                    {name: 'VM5', '@id': 2, load_order: 'PRE_LAUNCHED_VM', uid: 1},
                ]};
                out.addedIds = await store.addVm('POST_LAUNCHED_VM');
                out.addedNames = store.doc.vm.map(vm => vm.name);
                store.doc = {hv: {}, vm: [{name: 'SVC', '@id': 0, load_order: 'SERVICE_VM', uid: 1}]};
                await store.addVm('POST_LAUNCHED_VM');
                out.serviceCount = store.doc.vm.filter(vm => vm.load_order === 'SERVICE_VM').length;
                // Replacing the document while the worker derives the PCI
                // list abandons the addition.
                let releaseAddDerive;
                engine.deriveSchema = () => new Promise(resolve => {
                    releaseAddDerive = () => resolve([]);
                });
                const addingTo = {hv: {}, vm: []};
                store.doc = addingTo;
                const abandonedAdd = store.addVm('PRE_LAUNCHED_VM');
                store.doc = {hv: {}, vm: []};
                releaseAddDerive();
                out.abandonedAdd = {id: await abandonedAdd, added: addingTo.vm.length};
                engine.deriveSchema = () => [];

                store.doc = null;
                out.removeWithoutDoc = store.removeVm(0);
                store.doc = {hv: {}, vm: [{name: 'PRE', '@id': 2, load_order: 'PRE_LAUNCHED_VM', uid: 3}]};
                out.removeMissing = store.removeVm(9);
                store.doc = {
                    hv: {
                        FEATURES: {IVSHMEM: {IVSHMEM_REGION: [
                            {IVSHMEM_VMS: {IVSHMEM_VM: [
                                {VM_NAME: 'SVC', VM_UID: 1},
                                {VM_NAME: 'POST'},
                                {VM_NAME: 'KEEP', VM_UID: 999},
                                null,
                            ]}},
                            {IVSHMEM_VMS: null},
                            {IVSHMEM_VMS: {IVSHMEM_VM: {VM_NAME: 'SVC'}}},
                            {},
                        ]}},
                        vuart_connections: {vuart_connection: [
                            {endpoint: [{vm_name: 'SVC'}, {vm_name: 'POST'}]},
                        ]},
                        CACHE_REGION: {CACHE_ALLOCATION: [
                            {POLICY: [{VM: 'SVC', VM_UID: 1}, {VM: 'POST'}]},
                        ]},
                    },
                    vm: [
                        {name: 'SVC', '@id': 0, load_order: 'SERVICE_VM', uid: 1},
                        {name: 'POST', '@id': 1, load_order: 'POST_LAUNCHED_VM', uid: 2},
                        {name: 'PRE', '@id': 2, load_order: 'PRE_LAUNCHED_VM', uid: 3},
                    ],
                };
                store.load(store.doc);
                out.syncedInvalidUid = store.doc.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0]
                    .IVSHMEM_VMS.IVSHMEM_VM[2].VM_UID;
                out.removedService = store.removeVm(0);
                out.remaining = store.doc.vm.map(vm => vm.name);
                out.prunedRegions = store.doc.hv.FEATURES.IVSHMEM.IVSHMEM_REGION.length;
                out.prunedConnections = store.doc.hv.vuart_connections.vuart_connection.length;
                out.prunedPolicies = store.doc.hv.CACHE_REGION.CACHE_ALLOCATION[0].POLICY.length;
                store.doc = {hv: {}, vm: [{name: 'PRE', '@id': 2, load_order: 'PRE_LAUNCHED_VM', uid: 3}]};
                store.activeVmId = 2;
                out.removedDefault = store.removeVm();

                store.doc = null;
                store.board = null;
                out.validateWithoutDoc = await store.validateCurrent();
                store.doc = {hv: {}};
                out.validateWithoutBoard = await store.validateCurrent();
                store.board = {content: '<x/>', CAT_INFO: []};
                engine.validate = async () => ({syntactic_errors: [], semantic_errors: []});
                // A null leaf exercises the JSON-to-XML converter's skip path.
                store.doc = {hv: {}, ignoredNullValue: null};
                out.validated = await store.validateCurrent();

                store.doc = null;
                let saveError = '';
                try {
                    await store.save('/tmp');
                } catch (error) {
                    saveError = error.message;
                }
                out.saveGuard = saveError;

                const client = engine.client;
                const savedClient = {
                    request: client.request,
                    send: client.send,
                };
                try {
                const failWith = (runtimeError) => {
                    client.send = message => client.settle({
                        id: message.id, ok: false, error: runtimeError,
                    });
                };
                const protocolAttempt = async (method, payload, runtimeError) => {
                    failWith(runtimeError);
                    try {
                        await method(payload);
                        return 'resolved';
                    } catch (error) {
                        return {kind: error.kind, message: error.message};
                    }
                };
                out.protocolIo = await protocolAttempt(
                    payload => client.request('loadBoard', payload),
                    {board: 'x', path: 'p'},
                    new Error('IOError: disk'));
                out.protocolRuntime = await protocolAttempt(
                    payload => client.request('loadScenario', payload),
                    {scenario: 'x'},
                    new Error('plain failure'));
                out.protocolString = await protocolAttempt(
                    payload => client.request('loadScenario', payload),
                    {scenario: 'x'},
                    'string failure');
                out.protocolValidation = await protocolAttempt(
                    payload => client.request('validateScenario', payload),
                    {boardXml: 'x', scenarioXml: 'y'},
                    new Error('plain validation'));
                out.protocolStructure = await protocolAttempt(
                    payload => client.request('validateBoardStructure', payload),
                    {scenario: 'x'},
                    new Error('plain structure'));
                let engineError;
                try {
                    failWith(new Error('IOError: first'));
                    await client.request('loadBoard', {board: 'x', path: 'p'});
                } catch (error) {
                    engineError = error;
                }
                failWith(engineError);
                try {
                    await client.request('loadBoard', {board: 'x', path: 'p'});
                } catch (error) {
                    out.protocolPassthrough = error === engineError;
                }
                client.request = async () => ({});
                out.loadScenarioUnwrapped = await savedEngine.loadScenario.call(engine, {xml: 'x'});
                } finally {
                    client.request = savedClient.request;
                    client.send = savedClient.send;
                }

                const emptyScenario = {
                    hv: {FEATURES: {RDT: {RDT_ENABLED: 'n'}}},
                    vm: [],
                };
                const resetSavePipeline = () => {
                    engine.populateDefaults = async () => ({
                        json: {'acrn-config': JSON.parse(JSON.stringify(emptyScenario))},
                    });
                    // The save pipeline awaits each engine step, so
                    // synchronous fakes work like the worker's Promises.
                    engine.validate = () => ({syntactic_errors: [], semantic_errors: []});
                    engine.generateConfigSummary = () => 'summary';
                    engine.generateLaunchScript = () => ({});
                    platform.fs.writeTextAtomic = async () => {};
                    platform.fs.list = async () => [];
                    platform.fs.removeFile = async () => {};
                    store.saving = false;
                    store.userEditRevision = 0;
                };
                resetSavePipeline();
                store.doc = {
                    hv: {FEATURES: {RDT: {RDT_ENABLED: 'n'}}},
                    vm: [],
                };
                store.board = {content: '<board/>', CAT_INFO: []};
                store.activeVmId = -1;
                out.saveWithoutVms = await store.save('/tmp/work');
                out.saveWithoutVmsSteps = out.saveWithoutVms.steps
                    .map(step => step.id + ':' + step.status);
                out.saveWithoutVmsError = String(out.saveWithoutVms.error &&
                    (out.saveWithoutVms.error.stack || out.saveWithoutVms.error));

                resetSavePipeline();
                let writes = 0;
                platform.fs.writeTextAtomic = async () => {
                    writes += 1;
                    if (writes === 1) store.userEditRevision += 1;
                };
                out.saveStale = await store.save('/tmp/work');
                out.saveStaleError = String(out.saveStale.error && out.saveStale.error.message);

                resetSavePipeline();
                engine.validate = () => ({
                    syntactic_errors: [{message: 'bad field', paths: []}],
                    semantic_errors: [],
                });
                out.saveValidationError = await store.save('/tmp/work');
                out.saveValidationErrorDetail = {
                    steps: out.saveValidationError.steps.map(step => step.id + ':' + step.status),
                    error: String(out.saveValidationError.error &&
                        (out.saveValidationError.error.stack || out.saveValidationError.error)),
                    isError: out.saveValidationError.error instanceof Error,
                    keys: out.saveValidationError.error
                        ? Object.getOwnPropertyNames(out.saveValidationError.error) : null,
                    message: String(out.saveValidationError.error &&
                        out.saveValidationError.error.message),
                };

                resetSavePipeline();
                out.saveVmNameError = await store.save(
                    '/tmp/work', 'Every VM needs a non-empty name');
                out.saveVmNameErrorDetail = String(out.saveVmNameError.error &&
                    out.saveVmNameError.error.message);

                resetSavePipeline();
                const removedFiles = [];
                platform.fs.list = async () => [
                    {path: '/tmp/launch_old.sh'},
                    {path: ''},
                ];
                platform.fs.removeFile = async filePath => {
                    removedFiles.push(filePath);
                };
                out.saveWithPrune = await store.save('/tmp/work');
                out.prunedFiles = removedFiles;

                resetSavePipeline();
                out.saveWindowsFolder = await store.save('C:\\\\work');

                resetSavePipeline();
                engine.populateDefaults = async () => {
                    throw 'populate string failure';
                };
                out.saveStringError = await store.save('/tmp/work');
                out.saveStringErrorDetail = String(out.saveStringError.error);

                // Loading another Scenario while the worker populates
                // defaults abandons the save before anything is written.
                resetSavePipeline();
                let releasePopulate;
                engine.populateDefaults = () => new Promise(resolve => {
                    releasePopulate = () => resolve({
                        json: {'acrn-config': JSON.parse(JSON.stringify(emptyScenario))},
                    });
                });
                let abandonedWrites = 0;
                platform.fs.writeTextAtomic = async () => {
                    abandonedWrites += 1;
                };
                store.doc = JSON.parse(JSON.stringify(emptyScenario));
                const abandonedSave = store.save('/tmp/work');
                store.doc = {hv: {}, vm: []};
                releasePopulate();
                const abandoned = await abandonedSave;
                out.saveWorkspaceChanged = {
                    success: abandoned.success,
                    steps: abandoned.steps.map(step => step.id + ':' + step.status),
                    detail: abandoned.steps.find(step => step.id === 'populateDefaults').detail,
                    writes: abandonedWrites,
                };

                // An edit made while the worker populates defaults keeps the
                // edited document and fails the save instead of dropping it.
                resetSavePipeline();
                engine.populateDefaults = () => new Promise(resolve => {
                    releasePopulate = () => resolve({
                        json: {'acrn-config': JSON.parse(JSON.stringify(emptyScenario))},
                    });
                });
                let editedWrites = 0;
                platform.fs.writeTextAtomic = async () => {
                    editedWrites += 1;
                };
                store.doc = JSON.parse(JSON.stringify(emptyScenario));
                const editedSave = store.save('/tmp/work');
                store.updateActiveForm(-1, {FEATURES: {RDT: {RDT_ENABLED: 'n'}}, RELEASE: 'y'});
                releasePopulate();
                const edited = await editedSave;
                out.saveEditedDuringSave = {
                    success: edited.success,
                    detail: edited.steps.find(step => step.id === 'populateDefaults').detail,
                    writes: editedWrites,
                    release: store.doc.hv.RELEASE,
                };

                // A validation dropped because the document changed is
                // repeated once edits pause, but not while a save runs.
                const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
                store.board = {content: '<board/>', CAT_INFO: []};
                store.doc = {hv: {RELEASE: 'n'}, vm: []};
                let validations = 0;
                let releaseValidation;
                engine.validate = () => {
                    validations += 1;
                    if (validations === 1) {
                        return new Promise(resolve => {
                            releaseValidation = () =>
                                resolve({syntactic_errors: [], semantic_errors: []});
                        });
                    }
                    return {syntactic_errors: [], semantic_errors: []};
                };
                const outdated = store.validateCurrent();
                store.updateActiveForm(-1, {RELEASE: 'y'});
                store.saving = true;
                releaseValidation();
                out.outdatedValidation = await outdated;
                await wait(450);
                out.validationsWhileSaving = validations;
                store.saving = false;
                await wait(450);
                out.validationsAfterSave = validations;
                engine.validate = async () => {
                    throw new Error('revalidation boom');
                };
                store.scheduleRevalidation();
                await wait(450);
                return out;
            } finally {
                store.board = saved.board;
                store.schemas = saved.schemas;
                store.doc = saved.doc;
                store.activeVmId = saved.activeVmId;
                store.dirty = saved.dirty;
                store.saving = saved.saving;
                store.userEditRevision = saved.userEditRevision;
                store.nextVmUid = saved.nextVmUid;
                for (const name of Object.keys(savedEngine)) {
                    engine[name] = savedEngine[name];
                }
                platform.fs.readText = savedFs.readText;
                platform.fs.writeTextAtomic = savedFs.writeTextAtomic;
                platform.fs.list = savedFs.list;
                platform.fs.removeFile = savedFs.removeFile;
            }
        `)

        assert.deepEqual(outcome.empty.groups, {
            PRE_LAUNCHED_VM: [], SERVICE_VM: [], POST_LAUNCHED_VM: [],
        })
        assert.equal(outcome.empty.activeSchema, null)
        assert.deepEqual(outcome.empty.activeFormData, {})
        assert.equal(outcome.unknownLoadOrder.PRE_LAUNCHED_VM.length, 0)
        assert.deepEqual(outcome.namesWithoutVm, [])
        assert.deepEqual(outcome.formWithoutVm, {})
        assert.equal(outcome.foundForm, 'one')
        assert.deepEqual(outcome.missingForm, {})
        assert.deepEqual(outcome.hvForm, {})
        assert.equal(outcome.activeSchemaUnknown, null)
        assert.equal(outcome.activeSchemaMissing, null)
        assert.ok(outcome.createdCat.RDT, 'correctCatSwitches must create the RDT node')
        assert.equal(outcome.correctedCat.VCAT_ENABLED, 'n')
        assert.equal(outcome.correctedCat.RDT_ENABLED, 'y')
        assert.equal(outcome.catNoBoard, null)
        assert.equal(outcome.catNoSchemas, null)
        assert.ok(outcome.catUnsupported.errorMsg.includes("doesn't support CAT"))
        assert.deepEqual(outcome.catDisabled.regions, [])
        assert.equal(outcome.catEnabledWithoutVms.regions.length, 1)
        assert.equal(outcome.catZeroWidthPolicy, '0x0')
        assert.equal(outcome.catEnabledWithoutVmList.regions.length, 1)
        assert.equal(outcome.closWithoutHv, true)
        assert.equal(outcome.closSame, true)
        assert.equal(outcome.closSaving.dirty, true)
        assert.equal(outcome.closSaving.mask, '0x3')
        assert.equal(outcome.cacheFromNull.CLOS_MASK, '0x1')
        assert.equal(outcome.cacheFromMissingPolicy.CLOS_MASK, '0x2')
        assert.equal(outcome.loadBoardActive, -1)
        assert.equal(outcome.loadedWithoutVm, true)
        assert.equal(outcome.loadedNull, null)
        assert.equal(outcome.loadedFromFileName, 'Loaded')
        assert.equal(outcome.notSelectedLoad, null)
        assert.ok(outcome.structureError.includes('valid ACRN scenario XML'))
        assert.equal(outcome.scenarioReadError, 'scenario read failed')
        assert.equal(outcome.staleLoad, null)
        assert.equal(outcome.staleLoadFailure, null)
        assert.equal(outcome.structureStale, null)
        assert.equal(outcome.loadScenarioStale, null)
        assert.equal(outcome.defaultSelection, true)
        assert.equal(outcome.boardLoaded.name, 'board.xml')
        assert.equal(outcome.notSelectedBoard, null)
        assert.equal(outcome.boardStructureError, 'The file has broken structure.')
        assert.equal(outcome.boardReadError, 'board read failed')
        assert.equal(outcome.staleBoard, null)
        assert.equal(outcome.staleBoardFailure, null)
        assert.equal(outcome.imported, true)
        assert.deepEqual(outcome.loadedPci, ['new-device'])
        assert.deepEqual(outcome.staleDerive, {activeVmId: -1, devices: ['new-device']})
        assert.deepEqual(outcome.schemasWithoutPreLaunched, {})
        assert.deepEqual(outcome.schemasWithoutPciItems, {PreLaunchedVM: {}})
        assert.deepEqual(outcome.activePci, ['new-device', 'old-device'])
        assert.deepEqual(outcome.activePciWithoutItems, {PreLaunchedVM: {}})
        assert.equal(outcome.hvSame, true)
        assert.equal(outcome.hvChanged, 2)
        assert.equal(outcome.assignedUid, true)
        assert.equal(outcome.sameForm, true)
        assert.equal(outcome.standardAffinity, 'n')
        assert.equal(outcome.rtAffinity, 'y')
        assert.equal(outcome.savingEdits, true)
        assert.equal(outcome.byNewName, 'target')
        assert.equal(outcome.byOldName, 'renamed')
        assert.equal(outcome.byActiveVm, 'missing-new')
        assert.equal(outcome.renameAssignedUid, true)
        assert.equal(outcome.renameUnchanged, true)
        assert.deepEqual(outcome.renameById, ['first', 'firstx'],
            'a rename must change only the VM with the given ID')
        assert.ok(outcome.legacy.ivshmem.includes('"VM_NAME":"renamed"'), outcome.legacy.ivshmem)
        assert.equal((outcome.legacy.ivshmem.match(/"old"/g) || []).length, 1,
            'the non-array IVSHMEM entry must stay untouched')
        assert.ok(outcome.legacy.vuart.includes('"vm_name":"renamed"'), outcome.legacy.vuart)
        assert.equal((outcome.legacy.vuart.match(/"old"/g) || []).length, 1,
            'the non-array vUART endpoint must stay untouched')
        assert.equal((outcome.legacy.cache.match(/"old"/g) || []).length, 0,
            outcome.legacy.cache)
        assert.equal(outcome.addWithoutDoc, -1)
        assert.equal(outcome.addToMissingList, 0)
        assert.ok(outcome.addedNames.includes('VM6') && outcome.addedNames.includes('VM7'),
            JSON.stringify(outcome.addedNames))
        assert.equal(outcome.serviceCount, 1)
        assert.deepEqual(outcome.abandonedAdd, {id: -1, added: 0})
        assert.deepEqual(outcome.removeWithoutDoc, [])
        assert.deepEqual(outcome.removeMissing, [])
        assert.equal(outcome.syncedInvalidUid ?? null, null,
            'an invalid reference uid must be removed')
        assert.deepEqual(outcome.removedService, ['SVC', 'POST'])
        assert.deepEqual(outcome.remaining, ['PRE'])
        assert.equal(outcome.prunedRegions, 4,
            'the region with two remaining entries survives, and so does every ' +
            'region the removed VMs were not in')
        assert.equal(outcome.prunedConnections, 0)
        assert.equal(outcome.prunedPolicies, 0)
        assert.deepEqual(outcome.removedDefault, ['PRE'])
        assert.equal(outcome.validateWithoutDoc, null)
        assert.equal(outcome.validateWithoutBoard, null)
        assert.deepEqual(outcome.validated, {})
        assert.equal(outcome.saveGuard, 'No board or scenario has been loaded')
        assert.equal(outcome.protocolIo.kind, 'io')
        assert.equal(outcome.protocolRuntime.kind, 'runtime')
        assert.equal(outcome.protocolString.kind, 'runtime')
        assert.equal(outcome.protocolString.message, 'string failure')
        assert.equal(outcome.protocolValidation.kind, 'validation')
        assert.equal(outcome.protocolStructure.kind, 'structure')
        assert.equal(outcome.protocolPassthrough, true)
        assert.deepEqual(outcome.loadScenarioUnwrapped, {})
        assert.equal(outcome.saveWithoutVms.success, true, JSON.stringify({
            steps: outcome.saveWithoutVmsSteps,
            error: outcome.saveWithoutVmsError,
        }))
        assert.deepEqual(outcome.saveWithoutVmsSteps, [
            'assignVmIds:ok', 'populateDefaults:ok', 'writeScenario:ok',
            'validate:ok', 'configSummary:ok', 'launchScripts:skipped',
            'pruneStaleScripts:ok',
        ])
        assert.ok(outcome.saveStaleError.includes('changed while it was being saved'),
            outcome.saveStaleError)
        assert.equal(outcome.saveValidationError.success, false,
            JSON.stringify(outcome.saveValidationErrorDetail))
        assert.equal(outcome.saveValidationErrorDetail.message, 'validation failed',
            JSON.stringify(outcome.saveValidationErrorDetail))
        assert.equal(outcome.saveVmNameErrorDetail, 'Every VM needs a non-empty name')
        assert.equal(outcome.saveWithPrune.success, true)
        assert.deepEqual(outcome.prunedFiles, ['/tmp/launch_old.sh'])
        assert.equal(outcome.saveWindowsFolder.success, true)
        assert.equal(outcome.saveStringErrorDetail, 'populate string failure')
        assert.deepEqual(outcome.saveWorkspaceChanged, {
            success: false,
            steps: [
                'assignVmIds:ok', 'populateDefaults:failed', 'writeScenario:skipped',
                'validate:skipped', 'configSummary:skipped', 'launchScripts:skipped',
                'pruneStaleScripts:skipped',
            ],
            detail: 'The workspace changed while the Scenario was being saved. Nothing was written.',
            writes: 0,
        })
        assert.deepEqual(outcome.saveEditedDuringSave, {
            success: false,
            detail: 'The Scenario changed while it was being saved. ' +
                'Save again to persist the latest edits.',
            writes: 0,
            release: 'y',
        })
        assert.equal(outcome.outdatedValidation, null)
        assert.equal(outcome.validationsWhileSaving, 1,
            'the repeated validation must wait for the running save')
        assert.equal(outcome.validationsAfterSave, 2)
    })

    test('fails waiting engine requests on a worker error and keeps serving later ones', async () => {
        const outcome = await runAppScript(driver, `
            const engine = globals.$engine;
            const client = engine.client;
            const describe = error => ({name: error.name, kind: error.kind, message: error.message});
            // Keep one request waiting without sending it, so the error event
            // is guaranteed to find it pending.
            const send = client.send;
            client.send = () => {};
            const waiting = engine.validateScenarioStructure({xml: '<acrn-config/>'});
            client.send = send;
            // An unknown message type makes the worker throw. The page sees
            // that as an error event on its Worker object.
            client.worker.postMessage({type: 'unknown-probe'});
            const failed = await Promise.race([
                waiting.then(() => 'resolved', describe),
                new Promise(resolve => setTimeout(() => resolve('no error event'), 15000)),
            ]);
            const recovered = await engine.validateScenarioStructure({xml: '<acrn-config/>'});
            return {failed, recovered: typeof recovered};
        `)

        assert.deepEqual(outcome.failed, {
            name: 'EngineError',
            kind: 'structure',
            message: outcome.failed.message,
        })
        assert.match(outcome.failed.message, /^The configuration engine worker failed: /)
        assert.equal(outcome.recovered, 'string',
            'the worker must keep serving requests after an error event')
    })

    // Keep this test last: it terminates the engine worker for the page.
    test('terminates the engine worker on dispose and rejects its requests', async () => {
        // Collect the worker counters while the worker can still answer.
        await captureCoverage(driver)
        const outcome = await runAppScript(driver, `
            const engine = globals.$engine;
            const describe = error => ({name: error.name, kind: error.kind, message: error.message});
            const waiting = engine.generateConfigSummary({boardXml: '', scenarioXml: ''});
            await engine.dispose();
            const pending = await waiting.then(() => 'resolved', describe);
            const later = await engine.validateBoardStructure({xml: '<board/>'})
                .then(() => 'resolved', describe);
            return {pending, later};
        `)

        const disposed = 'The configuration engine has been disposed.'
        assert.deepEqual(outcome.pending, {name: 'EngineError', kind: 'runtime', message: disposed})
        assert.deepEqual(outcome.later, {name: 'EngineError', kind: 'structure', message: disposed})
    })
})
