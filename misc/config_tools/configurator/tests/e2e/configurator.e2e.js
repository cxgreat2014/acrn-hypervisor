import assert from 'node:assert/strict'
import {spawn, spawnSync} from 'node:child_process'
import {createWriteStream, existsSync} from 'node:fs'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {after, before, describe, test as nodeTest} from 'node:test'
import {fileURLToPath} from 'node:url'
import coverageLib from 'istanbul-lib-coverage'
import e2eDisplay from '../../scripts/e2e-display.cjs'
import {readEngineWorkerCoverage} from './engineCoverage.js'
import {createShardFilter} from './shard.js'
import {waitUntil as rawWaitUntil, WebDriverClient} from './webdriver.js'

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

// Node's --test-shard only shards files. Give each worker process a subset of
// this suite's tests so independent Tauri applications can run concurrently;
// see shard.js for the duration-balanced plan and its round-robin fallback.
const E2E_SHARD = Number.parseInt(process.env.E2E_SHARD || '0', 10)
const E2E_SHARDS = Math.max(1, Number.parseInt(process.env.E2E_SHARDS || '1', 10))
const inThisShard = createShardFilter({
    shard: E2E_SHARD,
    shards: E2E_SHARDS,
    planFile: process.env.E2E_SHARD_PLAN,
    manifestFile: process.env.E2E_SHARD_MANIFEST,
})

function test(name, optionsOrFn, fn) {
    if (!inThisShard(name)) {
        return
    }
    if (typeof optionsOrFn === 'function') {
        return nodeTest(name, optionsOrFn)
    }
    return nodeTest(name, optionsOrFn, fn)
}
const repositoryRoot = path.resolve(packageRoot, '../../..')
const application = process.env.TAURI_E2E_BINARY ||
    path.join(packageRoot, 'src-tauri', 'target', 'release', 'acrn-configurator')
// tauri-driver requires an existing path for its native driver; a bare
// command name fails with "can not find the supplied binary path". Use the
// documented override when set, otherwise the Linux WebKitWebDriver path.
const webkitWebDriver = process.env.WEBKIT_WEBDRIVER ||
    (existsSync('/usr/bin/WebKitWebDriver') ? '/usr/bin/WebKitWebDriver' : 'WebKitWebDriver')
const artifacts = path.join(
    packageRoot, 'test-results', 'e2e',
    E2E_SHARDS > 1 ? `shard-${E2E_SHARD}` : '')

async function freePort() {
    const server = net.createServer()
    await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
    })
    const {port} = server.address()
    await new Promise(resolve => server.close(resolve))
    return port
}

async function clickElement(driver, element, {selector, text, root} = {}) {
    await driver.executeScript(
        'arguments[0].scrollIntoView({block: "center"})', [element]).catch(() => {})
    try {
        await driver.click(element)
    } catch (error) {
        const reason = /not interactable|click intercepted|element is not attached/.exec(error.message)
        if (!reason) {
            throw error
        }
        // Animations and concurrent shards can briefly move or cover a real
        // control between measuring and clicking. Re-find the control by
        // selector/text and dispatch its click handler directly. The runner
        // counts these lines, so a display that needs the fallback shows up.
        console.log(`E2E click fallback: ${reason[0]} (${selector || 'element'}${text ? ` "${text}"` : ''})`)
        await new Promise(resolve => setTimeout(resolve, 250))
        if (selector && text) {
            await driver.executeScript(`
                const root = arguments[0] || document;
                const expected = String(arguments[2]).toLowerCase();
                const node = Array.from(root.querySelectorAll(arguments[1]))
                    .find(item => item.textContent.toLowerCase().includes(expected));
                if (node) node.click();
            `, [root || null, selector, text])
        } else {
            await driver.executeScript(`
                const node = arguments[0];
                if (node && typeof node.click === 'function') node.click();
            `, [element])
        }
    }
}

// Only the default display (private Xvfb + openbox) has a window manager, so
// only there do maximize, restore and minimize change the native window
// (scripts/README.md). The window tests assert sizes and states there.
const windowManaged = e2eDisplay.displayMode() === 'openbox'

// Native window state through the window plugin, plus the viewport size.
async function windowState(driver) {
    return driver.executeScript(`
        const internals = window.__TAURI_INTERNALS__;
        const label = internals.metadata.currentWindow.label;
        return Promise.all([
            internals.invoke('plugin:window|is_maximized', {label}),
            internals.invoke('plugin:window|is_minimized', {label}),
        ]).then(([maximized, minimized]) => ({
            maximized, minimized, width: window.innerWidth, height: window.innerHeight
        }));
    `)
}

async function diagnosticsMark(driver) {
    return driver.executeScript('return (window.__e2eDiagnostics || []).length')
}

// Unhandled promise rejections logged since `since`. ControlBar does not await
// the window calls, so a denied window permission only shows up here.
async function newRejections(driver, since) {
    return driver.executeScript(`
        return (window.__e2eDiagnostics || []).slice(arguments[0])
            .filter(message => message.startsWith('unhandledrejection:'));
    `, [since])
}

// Wait until the viewport size has stayed the same for three consecutive
// polls, e.g. after a maximize or restore that the window manager animates.
async function waitForSettledViewport(driver) {
    let previous = ''
    let stable = 0
    await waitUntil(async () => {
        const size = await driver.executeScript(
            'return window.innerWidth + "x" + window.innerHeight')
        stable = size === previous ? stable + 1 : 0
        previous = size
        return stable >= 2
    }, {message: 'the window size to settle'})
}

async function clickByText(driver, selector, text) {
    return waitUntil(async () => {
        const elements = await driver.findElements(selector)
        for (const element of elements) {
            if (await driver.displayed(element) &&
                (await driver.text(element)).toLowerCase().includes(text.toLowerCase())) {
                await clickElement(driver, element, {selector, text})
                return element
            }
        }
        return false
    }, {
        timeout: E2E_SHARDS > 1 ? 30000 : 15000,
        message: `${selector} containing ${JSON.stringify(text)} to be clickable`
    })
}

async function clickByTextWithin(driver, root, selector, text) {
    return waitUntil(async () => {
        const elements = await driver.findElementsWithin(root, selector)
        for (const element of elements) {
            if (await driver.displayed(element) &&
                (await driver.text(element)).toLowerCase().includes(text.toLowerCase())) {
                await clickElement(driver, element, {selector, text, root})
                return element
            }
        }
        return false
    }, {
        timeout: E2E_SHARDS > 1 ? 30000 : 15000,
        message: `${selector} containing ${JSON.stringify(text)} within ${root} to be clickable`
    })
}

async function welcomeForm(driver, title) {
    for (const form of await driver.findElements('form')) {
        if ((await driver.text(form)).includes(title)) {
            return form
        }
    }
    throw new Error(`Could not find Welcome form ${JSON.stringify(title)}`)
}

async function expandAccordion(driver, title) {
    const buttons = await driver.findElements('.accordion-button')
    for (const button of buttons) {
        if ((await driver.text(button)).includes(title)) {
            if (await driver.attribute(button, 'aria-expanded') !== 'true') {
                await clickElement(driver, button, {selector: '.accordion-button', text: title})
                // aria-expanded flips when the Bootstrap collapse starts. Also
                // wait for its height transition (.collapsing) to end: a click
                // on a control that is still clipped by the growing body can
                // land on another element and be lost.
                await waitUntil(async () => driver.executeScript(`
                    const button = Array.from(document.querySelectorAll('.accordion-button'))
                        .find(item => item.textContent.includes(arguments[0]));
                    const body = button?.closest('.accordion-item')?.querySelector('.accordion-collapse');
                    return Boolean(button && button.getAttribute('aria-expanded') === 'true' &&
                        !body?.classList.contains('collapsing'));
                `, [title]), {
                    message: `${title} accordion to expand`
                })
            }
            return
        }
    }
    throw new Error(`Could not find accordion ${JSON.stringify(title)}`)
}

async function selectVMTab(driver, name) {
    await clickByText(driver, '.TabBox .Tab', name)
    await waitUntil(async () => {
        const tabs = await driver.findElements('.TabBox .Tab.Active')
        return tabs.length === 1 && (await driver.text(tabs[0])).includes(name)
    }, {message: `${name} VM tab to become active`})
}

async function setFormControlValue(driver, selector, value, occurrence = -1) {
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
    assert.equal(updated, String(value), `Could not update ${selector}`)
    // Welcome-page controls (the home-relative folder input) have no Scenario
    // document. Only Config inputs can wait for scenario state, otherwise the
    // wait depends on whatever the previous test left in the shared store.
    if (!(await driver.bodyText()).includes('Open Folder')) {
        await waitUntil(async () => {
            const data = await currentScenarioData(driver)
            return data !== null
        }, {message: 'scenario state after form input'})
    }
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
}

async function selectNaiveOption(driver, label, option) {
    const markSelector = async () => driver.executeScript(`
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
    assert.ok(await markSelector(), `Could not open the ${label} selector`)
    const chooseVisibleOption = async () => driver.executeScript(`
        const option = Array.from(document.querySelectorAll('.n-base-select-option'))
            .find(item => item.offsetParent !== null && item.textContent.trim() === arguments[0]);
        if (!option) return false;
        option.click();
        document.querySelector('[data-e2e-select-target="true"]')
            ?.removeAttribute('data-e2e-select-target');
        return true;
    `, [option])
    await waitUntil(async () => {
        if (await chooseVisibleOption()) return true
        if ((await driver.findElements('[data-e2e-select-target="true"]')).length === 0) {
            if (!await markSelector()) return false
        }
        const target = await driver.findElement('[data-e2e-select-target="true"]')
        await driver.click(target)
        return false
    }, {message: `${option} dropdown option to render`})
    if (option === 'Release') {
        await waitUntil(async () =>
            (await currentScenarioData(driver))?.hv?.BUILD_TYPE?.toLowerCase() === 'release', {
            message: 'Release build type to be applied'
        })
    }
}

async function setDialogResponses(driver, responses) {
    await driver.executeScript(`
        window.__e2eDialogResponses = arguments[0];
        return window.__TAURI_INTERNALS__.invoke('e2e_set_dialog_response', {
            open: arguments[0].open,
            confirm: arguments[0].confirm
        });
    `, [responses])
}

async function clickWidgetTool(driver, selector, tool = 1, occurrence = 0) {
    await waitUntil(async () => {
        const roots = await driver.findElements(selector)
        if (roots.length <= occurrence) return false
        const controls = await driver.findElementsWithin(roots[occurrence], ':scope > .ToolSet > div')
        if (controls.length <= tool || !await driver.displayed(controls[tool])) return false
        await driver.click(controls[tool])
        return true
    }, {message: `${selector} tool ${tool} to be clickable`})
}

async function setFirstAvailableOption(driver, selector) {
    const value = await driver.executeScript(`
        const controls = document.querySelectorAll(arguments[0]);
        const control = controls[controls.length - 1];
        if (!control) return null;
        const option = Array.from(control.options).find(item => item.value !== '');
        if (!option) return null;
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(control, option.value);
        control.dispatchEvent(new Event('change', {bubbles: true}));
        return option.value;
    `, [selector])
    assert.ok(value !== null, `No available option for ${selector}`)
    return value
}

async function clickToolInSet(driver, selector, tool = 1, occurrence = 0) {
    await waitUntil(async () => {
        const sets = await driver.findElements(selector)
        if (sets.length <= occurrence) return false
        const controls = await driver.findElementsWithin(sets[occurrence], ':scope > div')
        if (controls.length <= tool || !await driver.displayed(controls[tool])) return false
        await driver.click(controls[tool])
        return true
    }, {message: `${selector} tool ${tool} to be clickable`})
}

async function clickAddControlByTitle(driver, title) {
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

async function clickIVSHMEMMinusForVM(driver, name) {
    const marked = await driver.executeScript(`
        const rows = Array.from(document.querySelectorAll('.IVSH_REGION_CONTENT .row'));
        const row = rows.find(item => item.querySelector('select')?.value === arguments[0]);
        const minus = row && row.querySelector('.ToolSet > div');
        if (!minus) return false;
        minus.setAttribute('data-e2e-ivshmem-minus', 'true');
        return true;
    `, [name])
    assert.ok(marked, `Could not locate IVSHMEM VM ${JSON.stringify(name)}`)
    await driver.click(await driver.findElement('[data-e2e-ivshmem-minus="true"]'))
    await driver.executeScript(`
        document.querySelector('[data-e2e-ivshmem-minus="true"]')
            ?.removeAttribute('data-e2e-ivshmem-minus');
    `)
}

async function clickCheckboxByText(driver, text) {
    const marked = await driver.executeScript(`
        const elements = Array.from(document.querySelectorAll('.tabContent label, .tabContent .form-check'));
        const element = elements.find(item => item.textContent.includes(arguments[0]));
        const container = element && (element.closest('.form-check') || element.closest('.row') || element.parentElement);
        const input = container && container.querySelector('input[type="checkbox"]');
        if (!input) return false;
        input.setAttribute('data-e2e-checkbox', 'true');
        return true;
    `, [text])
    assert.ok(marked, `Could not find checkbox ${text}`)
    const checkbox = await driver.findElement('[data-e2e-checkbox="true"]')
    await driver.click(checkbox)
    await driver.executeScript(`
        document.querySelector('[data-e2e-checkbox="true"]')?.removeAttribute('data-e2e-checkbox');
    `)
}

async function checkboxCheckedByText(driver, text) {
    const checked = await driver.executeScript(`
        const elements = Array.from(document.querySelectorAll('.tabContent label, .tabContent .form-check'));
        const element = elements.find(item => item.textContent.includes(arguments[0]));
        const container = element && (element.closest('.form-check') || element.closest('.row') || element.parentElement);
        const input = container && container.querySelector('input[type="checkbox"]');
        if (!input) throw new Error('Could not find checkbox ' + arguments[0]);
        return input.checked;
    `, [text])
    assert.equal(typeof checked, 'boolean')
    return checked
}

async function closeVisibleModal(driver, action = '.btn-primary') {
    const modal = await driver.findElement('.modal.show')
    const id = await driver.attribute(modal, 'id')
    await driver.click(await driver.findElementWithin(modal, `.modal-footer ${action}`))
    await waitUntil(async () =>
        (await driver.findElements(id ? `#${id}.show` : '.modal.show')).length === 0, {
        timeout: 10000,
        message: `${id || 'modal'} to close`
    })
}

async function discoverBundledFixtures() {
    const dataRoot = path.join(repositoryRoot, 'misc', 'config_tools', 'data')
    const directories = await fs.readdir(dataRoot, {withFileTypes: true})
    const fixtures = []
    for (const directory of directories.filter(entry => entry.isDirectory() && entry.name !== '__pycache__')) {
        const fixtureDirectory = path.join(dataRoot, directory.name)
        const files = (await fs.readdir(fixtureDirectory))
            .filter(file => file.endsWith('.xml')).sort()
        const boardFile = `${directory.name}.xml`
        assert.ok(files.includes(boardFile), `Missing bundled Board XML: ${directory.name}/${boardFile}`)
        for (const scenarioFile of files.filter(file => file !== boardFile)) {
            fixtures.push({
                board: directory.name,
                scenario: path.basename(scenarioFile, '.xml'),
                boardPath: path.join(fixtureDirectory, boardFile),
                scenarioPath: path.join(fixtureDirectory, scenarioFile)
            })
        }
    }
    assert.ok(fixtures.length > 0, 'No bundled Board/Scenario fixtures were discovered')
    return fixtures
}

async function readBundledXML(filePath) {
    const contents = await fs.readFile(filePath, 'utf8')
    const linkTarget = contents.trim()
    if (!linkTarget.startsWith('<') && /^[a-zA-Z0-9_.-]+\.xml$/.test(linkTarget)) {
        const targetPath = path.join(path.dirname(filePath), linkTarget)
        const targetContents = await fs.readFile(targetPath, 'utf8').catch(() => null)
        if (targetContents?.trimStart().startsWith('<')) {
            return targetContents
        }
    }
    return contents
}

const goldenArtifactRoot = path.join(packageRoot, 'engine', 'python', 'tests', 'golden', 'artifacts')

// Reduce a parsed XML tree to the information both Scenario writers preserve.
// - Empty elements (no attributes, no text, and no remaining children) are
//   dropped: the engine keeps an empty <IVSHMEM/> or <input/>, while the
//   application's JSON document stores it as null and its serializer omits it.
// - Children are ordered by element name with a stable sort, so siblings with
//   the same name (vm, vuart_connection, endpoint, pcpu, ...) keep their
//   relative document order. The engine appends populated defaults at the end
//   of each parent, while the application writes them in its JSON key order;
//   the order of differently named siblings is not significant to the engine.
function normalizeXMLTree(element) {
    const children = element.children
        .map(normalizeXMLTree)
        .filter(child => child !== null)
        .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    if (children.length === 0 && element.attributes.length === 0 && element.text === '') {
        return null
    }
    return {...element, children}
}

// Parse XML with the WebView's own DOMParser and reduce it to a canonical tree:
// element names, attributes sorted by name, trimmed text, and child elements in
// document order. Comments, processing instructions, the XML declaration, and
// whitespace-only formatting are dropped. normalizeXMLTree then applies the
// Scenario-specific equivalences.
async function canonicalXML(driver, xml, label) {
    const result = await driver.executeScript(`
        const parsed = new DOMParser().parseFromString(arguments[0], 'application/xml');
        const parserError = parsed.getElementsByTagName('parsererror')[0];
        if (parserError) return {error: parserError.textContent};
        const canonical = element => ({
            name: element.tagName,
            attributes: Array.from(element.attributes)
                .map(attribute => [attribute.name, attribute.value])
                .sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0),
            text: Array.from(element.childNodes)
                .filter(node => node.nodeType === Node.TEXT_NODE ||
                    node.nodeType === Node.CDATA_SECTION_NODE)
                .map(node => node.nodeValue).join('').trim(),
            children: Array.from(element.children).map(canonical)
        });
        return {tree: canonical(parsed.documentElement)};
    `, [xml])
    assert.equal(result.error, undefined, `${label} is not well-formed XML: ${result.error}`)
    return normalizeXMLTree(result.tree)
}

// Return a readable description of the first difference between two canonical
// XML trees, or null when they are equal.
function firstXMLDifference(expected, actual, at = '') {
    const here = `${at}/${expected.name}`
    if (expected.name !== actual.name) {
        return `${at}: expected element <${expected.name}>, found <${actual.name}>`
    }
    if (JSON.stringify(expected.attributes) !== JSON.stringify(actual.attributes)) {
        return `${here}: expected attributes ${JSON.stringify(expected.attributes)}, ` +
            `found ${JSON.stringify(actual.attributes)}`
    }
    if (expected.text !== actual.text) {
        return `${here}: expected text ${JSON.stringify(expected.text)}, found ${JSON.stringify(actual.text)}`
    }
    const count = Math.max(expected.children.length, actual.children.length)
    for (let index = 0; index < count; index++) {
        const expectedChild = expected.children[index]
        const actualChild = actual.children[index]
        if (!expectedChild || !actualChild) {
            return `${here}: expected ${expected.children.length} child elements ` +
                `(${expected.children.map(child => child.name).join(', ')}), found ` +
                `${actual.children.length} (${actual.children.map(child => child.name).join(', ')})`
        }
        const difference = firstXMLDifference(expectedChild, actualChild, `${here}[${index}]`)
        if (difference) return difference
    }
    return null
}

async function launchScriptNames(directory) {
    const files = await fs.readdir(directory).catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
    })
    return files.filter(file => /^launch.*\.sh$/.test(file)).sort()
}

let stagedWorkingFolder = null

async function stageFixture(temporaryRoot, historyDirectory, fixture, transformScenario = text => text) {
    const caseName = `${fixture.board}-${fixture.scenario}`.replace(/[^a-zA-Z0-9_.-]/g, '_')
    const workingFolder = path.join(temporaryRoot, 'cases', caseName) + path.sep
    const boardPath = path.join(workingFolder, `${fixture.board}.board.xml`)
    const scenarioPath = path.join(workingFolder, 'scenario.xml')
    // Tests share this deterministic case directory. Start from a clean copy so
    // a Board replaced or a file written by an earlier test cannot leak into the
    // next one (for example, a "no Board" folder that still holds a stale
    // replacement Board XML).
    await fs.rm(workingFolder, {recursive: true, force: true})
    await fs.mkdir(workingFolder, {recursive: true})
    await fs.writeFile(boardPath, await readBundledXML(fixture.boardPath))
    const scenarioXML = transformScenario(await readBundledXML(fixture.scenarioPath))
    await fs.writeFile(scenarioPath, scenarioXML)
    stagedWorkingFolder = workingFolder
    await fs.writeFile(path.join(historyDirectory, 'config.json'), JSON.stringify({
        history: {
            working_folder: [workingFolder],
            board_file: [boardPath],
            scenario_file: [scenarioPath]
        }
    }))
    return workingFolder
}

async function currentScenarioData(driver) {
    return driver.executeScript(`
        const pinia = document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia;
        const scenario = pinia?.state?.value?.scenario?.doc;
        return scenario && scenario.hv ? JSON.parse(JSON.stringify(scenario)) : null;
    `)
}

async function currentBoardState(driver) {
    return driver.executeScript(`
        const pinia = document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia;
        const board = pinia?.state?.value?.scenario?.board;
        return board ? {name: board.name, content: board.content} : null;
    `)
}

function assertScenarioDataPreserved(actual, expected, path = 'scenario') {
    assert.ok(actual !== null && actual !== undefined,
        `${path} is missing after switching parameter modes`)
    if (Array.isArray(expected)) {
        assert.ok(Array.isArray(actual), `${path} changed from an array`)
        assert.ok(actual.length >= expected.length, `${path} lost array entries`)
        expected.forEach((value, index) =>
            assertScenarioDataPreserved(actual[index], value, `${path}[${index}]`))
        return
    }
    if (expected && typeof expected === 'object') {
        assert.equal(typeof actual, 'object', `${path} changed from an object`)
        for (const [key, value] of Object.entries(expected)) {
            assert.ok(Object.prototype.hasOwnProperty.call(actual, key), `${path}.${key} was removed`)
            assertScenarioDataPreserved(actual[key], value, `${path}.${key}`)
        }
        return
    }
    if (['string', 'number'].includes(typeof actual) &&
        ['string', 'number'].includes(typeof expected)) {
        // XML text has no numeric type; schema processing may normalize "0" to 0.
        assert.equal(String(actual), String(expected), `${path} changed`)
        return
    }
    assert.deepEqual(actual, expected, `${path} changed`)
}

async function diagnosticMessages(driver) {
    return driver.executeScript('return (window.__e2eDiagnostics || []).slice(-30)')
}

/**
 * Run an async script with the mounted application's global services. The
 * native platform ports expose a few defensive branches that no user gesture
 * reaches (missing files, non-string history payloads, denied workspaces);
 * driving the ports keeps those checks in the real Tauri build.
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

async function captureCoverage(driver) {
    if (process.env.E2E_COVERAGE !== 'true') {
        return
    }
    const pageCoverage = await driver.executeScript('return window.__coverage__ || null')
    assert.ok(pageCoverage && Object.keys(pageCoverage).length > 0,
        'Coverage was requested but the application was not instrumented')
    // The engine worker has its own global scope and counters.
    const coverageMap = coverageLib.createCoverageMap(pageCoverage)
    const workerCoverage = await readEngineWorkerCoverage(driver)
    if (workerCoverage) {
        coverageMap.merge(workerCoverage)
    }
    const coverage = coverageMap.toJSON()
    const coverageDirectory = path.join(packageRoot, 'coverage', 'e2e')
    const shardSuffix = E2E_SHARDS > 1 ? `-${E2E_SHARD}` : ''
    const nativeCoverage = path.join(coverageDirectory, `native${shardSuffix}.json`)
    const reportDirectory = path.join(coverageDirectory, `native-report${shardSuffix}`)
    // Keep the raw native capture separate from any browser capture. The
    // report step uses its own temporary directory so it never merges another
    // suite's raw coverage into the native-only report.
    const reportTemp = path.join(coverageDirectory, `native-tmp${shardSuffix}`)
    await fs.mkdir(coverageDirectory, {recursive: true})
    await fs.writeFile(nativeCoverage, JSON.stringify(coverage))
    await fs.rm(reportTemp, {recursive: true, force: true})
    await fs.mkdir(reportTemp, {recursive: true})
    await fs.copyFile(nativeCoverage, path.join(reportTemp, 'coverage.json'))
    const nyc = path.join(packageRoot, 'node_modules', 'nyc', 'bin', 'nyc.js')
    const report = spawnSync(process.execPath, [
        nyc, 'report',
        '--temp-dir', reportTemp,
        '--report-dir', reportDirectory,
        '--reporter', 'text',
        '--reporter', 'html',
        '--reporter', 'json-summary'
    ], {cwd: packageRoot, stdio: 'inherit'})
    assert.equal(report.status, 0, 'Failed to generate the E2E coverage report')
    // This check measures the native suite alone. It must not reuse the
    // merged native + browser knob, or raising that gate would fail here.
    const minimum = Number(process.env.E2E_NATIVE_COVERAGE_MIN || 0)
    if (minimum > 0) {
        const check = spawnSync(process.execPath, [
            nyc, 'check-coverage',
            '--temp-dir', reportTemp,
            '--statements', String(minimum),
            '--branches', String(minimum),
            '--functions', String(minimum),
            '--lines', String(minimum)
        ], {cwd: packageRoot, stdio: 'inherit'})
        assert.equal(check.status, 0, `E2E coverage is below ${minimum}%`)
    }
}

async function resetHistory(driver) {
    await driver.executeScript('return window.__TAURI_INTERNALS__.invoke("force_reset")')
}

// Simulate the damaged-config.json state: history reads keep working from the
// in-memory config, but every write is rejected the same way save_config does.
// Tauri defines window.__TAURI_INTERNALS__.invoke as a read-only property, so
// the failure is injected at the IPC transport (window.fetch), like the dialog
// mock. add_history still reaches the backend, which records the path in its
// in-memory history exactly as record_history does before save_config fails,
// and the page then receives the backend's ConfigWriteDisabled error.
async function disableHistoryWrites(driver) {
    await driver.executeScript(`
        window.__e2eHistoryWriteAttempts = 0;
        window.__e2eHistoryDiagnosticsStart = (window.__e2eDiagnostics || []).length;
        window.__e2eHistoryWritesDisabled = true;
        // A wrapper left in an older transport chain only forwards while the
        // flag is off, so wrap the current transport unless it is ours.
        if (!window.__e2eHistoryFetch || window.fetch !== window.__e2eHistoryFetch) {
            const transport = window.fetch;
            window.__e2eHistoryTransport = transport;
            window.__e2eHistoryFetch = async (input, init) => {
                const url = typeof input === 'string' ? input : input.url;
                const command = url.startsWith('ipc://localhost/')
                    ? decodeURIComponent(url.slice('ipc://localhost/'.length)) : '';
                if (!window.__e2eHistoryWritesDisabled || command !== 'add_history') {
                    return transport(input, init);
                }
                window.__e2eHistoryWriteAttempts += 1;
                await transport(input, init);
                return new Response(JSON.stringify({
                    code: 'config_write_disabled',
                    message: 'Config writes are disabled to preserve the existing config file.'
                }), {
                    status: 400,
                    headers: {'Content-Type': 'application/json', 'Tauri-Response': 'error'}
                });
            };
            window.fetch = window.__e2eHistoryFetch;
        }
    `)
}

async function enableHistoryWrites(driver) {
    await driver.executeScript(`
        window.__e2eHistoryWritesDisabled = false;
        if (window.__e2eHistoryFetch && window.fetch === window.__e2eHistoryFetch) {
            window.fetch = window.__e2eHistoryTransport;
            delete window.__e2eHistoryFetch;
            delete window.__e2eHistoryTransport;
        }
    `)
}

// Return how many add_history calls the simulated damaged config rejected and
// the history warnings the page logged for them.
async function rejectedHistoryWrites(driver) {
    return driver.executeScript(`
        return {
            attempts: window.__e2eHistoryWriteAttempts || 0,
            warnings: (window.__e2eDiagnostics || [])
                .slice(window.__e2eHistoryDiagnosticsStart || 0).filter(message =>
                message.includes('Config writes are disabled to preserve the existing config file.'))
        };
    `)
}

async function backToWelcome(driver) {
    if (await driver.alertText() !== null) {
        await driver.acceptAlert()
    }
    if ((await driver.bodyText()).includes('Open Folder')) {
        return
    }
    if ((await driver.findElements('.modal.show')).length > 0) {
        await driver.executeScript(`
            const button = document.querySelector('.modal.show .modal-footer .btn-primary');
            if (button) button.click();
        `)
    }
    await waitUntil(async () =>
        (await driver.findElements('.modal.show')).length === 0 &&
        (await driver.findElements('.modal-backdrop')).length === 0, {
        timeout: 5000,
        message: 'the save result modal to finish closing'
    })
    await driver.executeScript("window.location.hash = '/'")
    await waitUntil(async () => (await driver.bodyText()).includes('Open Folder'), {
        timeout: 30000,
        message: 'the Welcome route after closing the working folder'
    })
}

async function openWorkingFolder(driver) {
    if (stagedWorkingFolder) {
        const selected = await waitUntil(async () => await driver.executeScript(`
            const select = document.querySelector('.form-select');
            return select?.value === arguments[0];
        `, [stagedWorkingFolder]), {
            timeout: 2000,
            message: `the working-folder selector to contain ${stagedWorkingFolder}`
        }).catch(() => false)
        if (!selected) {
            const previousResponses = await driver.executeScript(
                'return window.__e2eDialogResponses ? {...window.__e2eDialogResponses} : null')
            await mockNativeDialogs(driver, {open: stagedWorkingFolder.slice(0, -1), confirm: true})
            try {
                const form = await welcomeForm(driver, 'Use an existing configuration')
                await clickByTextWithin(driver, form, 'a', 'Browse for folder')
                await waitUntil(async () => {
                    const select = await driver.findElementWithin(form, 'select')
                    return await driver.property(select, 'value') === stagedWorkingFolder
                }, {message: 'the staged working folder to be browsed into history'})
            } finally {
                if (previousResponses) {
                    await mockNativeDialogs(driver, previousResponses)
                } else {
                    await restoreNativeDialogs(driver)
                }
            }
        }
    }
    await driver.executeScript(`
        const pinia = document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia;
        window.__e2eScenarioDocumentBeforeOpen = pinia?.state?.value?.scenario?.doc || null;
    `)
    await clickByText(driver, 'button', 'Open Folder')
    await waitUntil(async () => {
        const body = await driver.bodyText()
        return body.includes('Current scenario: scenario.xml') &&
            (!stagedWorkingFolder || body.includes(`Working folder: ${stagedWorkingFolder}`))
    }, {
        timeout: 60000,
        message: 'Board and Scenario to load in the selected native working folder'
    })
    await waitUntil(async () => await driver.executeScript(`
        const pinia = document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia;
        const scenario = pinia?.state?.value?.scenario?.doc;
        const loaded = scenario && scenario.hv && scenario !== window.__e2eScenarioDocumentBeforeOpen;
        if (loaded) delete window.__e2eScenarioDocumentBeforeOpen;
        return loaded;
    `), {
        timeout: 30000,
        message: 'the newly loaded normalized scenario document to become available'
    })
}

// Opening a working folder starts the Board and Scenario imports together;
// when the Scenario load lands first it can supersede the Board read, leaving
// the form schemas empty. Re-open the folder the same way a user would.
async function openWorkingFolderWithSchema(driver) {
    for (let attempt = 0; attempt < 3; attempt++) {
        await openWorkingFolder(driver)
        const loaded = await waitUntil(() => driver.executeScript(`
            const pinia = document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia;
            return Boolean(pinia?.state?.value?.scenario?.schemas);
        `), {timeout: 5000, message: 'the Board schema'})
            .then(() => true)
            .catch(() => false)
        if (loaded) return
        await backToWelcome(driver)
    }
    throw new Error('The staged working folder never loaded its Board schema')
}

async function saveScenario(driver, timeout = 120000, clicks = 1) {
    await driver.executeScript(`
        const button = Array.from(document.querySelectorAll('button'))
            .find(item => item.textContent.includes('Save Scenario and Launch Scripts'));
        button?.scrollIntoView({block: 'center'});
    `)
    try {
        await waitUntil(async () => {
            if (await driver.alertText() !== null ||
                (await driver.findElements('.modal.show')).length > 0) return true
            const body = await driver.bodyText()
            if (body.includes('All files successfully saved') || body.includes('failed') ||
                body.includes('Please check your configuration')) return true
            // WebKitWebDriver's /displayed endpoint occasionally reports a
            // laid-out button as hidden while it is inside the scrolled body.
            // Read the button's own layout state in the page instead; a
            // disabled Save button means a save is already running, so wait
            // for that outcome rather than clicking a control that cannot act.
            const saveButtonState = await driver.executeScript(`
                const saveButton = Array.from(document.querySelectorAll('button'))
                    .find(item => item.textContent.toLowerCase()
                        .includes('save scenario and launch scripts'));
                if (!saveButton) return null;
                const style = window.getComputedStyle(saveButton);
                return {
                    disabled: saveButton.disabled,
                    visible: style.display !== 'none' && style.visibility !== 'hidden' &&
                        saveButton.getClientRects().length > 0
                };
            `)
            // A disabled Save button means the scenario has data and a save is
            // already running. Trust that state even when WebKitWebDriver briefly
            // reports the button's layout as unavailable during a re-render;
            // otherwise the wait can expire while the save is still in flight.
            if (saveButtonState?.disabled) return true
            if (saveButtonState?.visible) {
                await driver.executeScript(`
                    const saveButton = Array.from(document.querySelectorAll('button'))
                        .find(item => item.textContent.includes('Save Scenario and Launch Scripts'));
                    for (let index = 0; index < arguments[0]; index++) saveButton?.click();
                `, [clicks])
                return false
            }
            return false
        }, {timeout: 60000, message: 'scenario save to start'})
    } catch (error) {
        if (await driver.alertText() === null) {
            const state = await driver.executeScript(`
                return {
                    scenario: document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia?.state?.value?.scenario?.doc,
                    buttons: Array.from(document.querySelectorAll('button'))
                        .filter(button => button.textContent.includes('Save Scenario'))
                        .map(button => ({
                            disabled: button.disabled,
                            text: button.innerText,
                            rects: button.getClientRects().length,
                            display: window.getComputedStyle(button).display,
                            visibility: window.getComputedStyle(button).visibility
                        })),
                    modals: Array.from(document.querySelectorAll('.modal'))
                        .map(modal => ({classes: modal.className, text: modal.innerText}))
                };
            `).catch(() => null)
            throw new Error(`${error.message}: ${JSON.stringify(state)}`)
        }
    }
    try {
        return await waitUntil(async () => {
            const alert = await driver.alertText()
            if (alert !== null) {
                return {alert}
            }
            const body = await driver.bodyText()
            if (body.includes('All files successfully saved') || body.includes('failed') ||
                body.includes('Please check your configuration')) {
                const validation = await driver.executeScript(`
                    return document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia
                        ?.state?.value?.validation?.errors;
                `)
                return {body, validation}
            }
            return false
        }, {timeout, message: 'scenario save result'})
    } catch (error) {
        const state = await driver.executeScript(`
            return {
                buttons: Array.from(document.querySelectorAll('button'))
                    .filter(button => button.textContent.includes('Save Scenario'))
                    .map(button => ({disabled: button.disabled, display: getComputedStyle(button).display})),
                modals: Array.from(document.querySelectorAll('.modal')).map(modal => ({
                    id: modal.id, classes: modal.className, text: modal.innerText
                }))
            };
        `).catch(() => null)
        throw new Error(`${error.message}: ${JSON.stringify(state)}`)
    }
}

async function mockNativeDialogs(driver, {open = null, confirm = true} = {}) {
    await driver.executeScript(`
        const responses = arguments[0];
        if (!window.__e2eOriginalFetch) {
            window.__e2eOriginalFetch = window.fetch;
        }
        // Delegate to the transport that is installed right now. A test may
        // wrap window.fetch (for example to delay history reads) before the
        // dialog mock is installed; capturing it in a closure keeps that
        // wrapper in the path even when the mock is installed again.
        const transport = window.fetch;
        window.__e2eDialogTransport = transport;
        window.__e2eDialogResponses = responses;
        window.__e2eAlerts = [];
        window.__e2eConfirmMessages = [];
        window.__e2eDialogTitles = [];
        if (!window.__e2eOriginalDialogFunctions) {
            window.__e2eOriginalDialogFunctions = {
                alert: window.alert,
                confirm: window.confirm
            };
        }
        window.alert = message => {
            window.__e2eAlerts.push(String(message));
        };
        window.confirm = message => {
            window.__e2eConfirmMessages.push(String(message));
            return Promise.resolve(window.__e2eDialogResponses.confirm);
        };
        window.fetch = (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            if (!url.startsWith('ipc://localhost/')) {
                return transport(input, init);
            }
            const command = decodeURIComponent(url.slice('ipc://localhost/'.length));
            const current = window.__e2eDialogResponses;
            let result;
            if (command === 'plugin:dialog|confirm') {
                result = current.confirm;
            } else if (command === 'plugin:dialog|message') {
                const args = JSON.parse(init.body || '{}');
                window.__e2eConfirmMessages.push(String(args?.message || ''));
                result = current.confirm ? 'Ok' : 'Cancel';
            } else {
                return transport(input, init);
            }
            return Promise.resolve(new Response(JSON.stringify(result), {
                status: 200,
                headers: {
                    'Content-Type': 'application/json',
                    'Tauri-Response': 'ok'
                }
            }));
        };
    `, [{open, confirm}])
    await driver.executeScript(`
        return window.__TAURI_INTERNALS__.invoke('e2e_set_dialog_response', {
            open: arguments[0].open,
            confirm: arguments[0].confirm
        });
    `, [{open, confirm}])
    const dialogMock = await driver.executeScript(`
        return typeof window.__e2eDialogTransport === 'function' &&
            typeof window.fetch === 'function';
    `)
    assert.ok(dialogMock, 'Native dialog transport mock was not installed')
}

async function restoreNativeDialogs(driver) {
    await driver.executeScript(`
        if (window.__e2eOriginalFetch) {
            window.fetch = window.__e2eOriginalFetch;
        }
        if (window.__e2eOriginalDialogFunctions) {
            window.alert = window.__e2eOriginalDialogFunctions.alert;
            window.confirm = window.__e2eOriginalDialogFunctions.confirm;
        }
        delete window.__e2eDialogResponses;
    `)
}

// Choose a real option in whichever select owns the given value. Used to drive
// the recently-used folder, board and scenario dropdowns exactly as a user
// would, without reaching into component state.
async function selectOptionByValue(driver, value) {
    const updated = await driver.executeScript(`
        const select = Array.from(document.querySelectorAll('select'))
            .find(candidate => Array.from(candidate.options)
                .some(option => option.value === arguments[0]));
        if (!select) return 'missing';
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')
            .set.call(select, arguments[0]);
        select.dispatchEvent(new Event('input', {bubbles: true}));
        select.dispatchEvent(new Event('change', {bubbles: true}));
        return select.value;
    `, [value])
    assert.equal(updated, value, `Could not select option ${value}`)
}

// Delay specific acrn_read transports at the user level. This mirrors the
// existing stale-Scenario transport wrapper and lets a newer user action win
// while an older read is still in flight.
async function installDelayedReads(driver, paths, delayMs = 1500) {
    await driver.executeScript(`
        const paths = arguments[0];
        const delayMs = arguments[1];
        window.__e2eReadTransport = window.fetch;
        window.__e2eSlowReadPaths = paths;
        window.__e2eSlowReadsStarted = [];
        window.__e2eSlowReadsCompleted = [];
        window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input.url;
            const command = url.startsWith('ipc://localhost/')
                ? decodeURIComponent(url.slice('ipc://localhost/'.length)) : '';
            const args = command === 'acrn_read' ? JSON.parse(init.body || '{}') : null;
            if (window.__e2eSlowReadPaths.includes(args?.filePath)) {
                const response = await window.__e2eReadTransport(input, init);
                window.__e2eSlowReadsStarted.push(args.filePath);
                await new Promise(resolve => setTimeout(resolve, delayMs));
                window.__e2eSlowReadsCompleted.push(args.filePath);
                return response;
            }
            return window.__e2eReadTransport(input, init);
        };
    `, [paths, delayMs])
}

async function restoreDelayedReads(driver) {
    await driver.executeScript(`
        if (window.__e2eReadTransport) window.fetch = window.__e2eReadTransport;
    `)
}

async function catMasksFor(driver, vmName) {
    return driver.executeScript(`
        const pinia = document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia;
        const hv = pinia?.state?.value?.scenario?.doc?.hv;
        const stored = hv?.CACHE_REGION?.CACHE_ALLOCATION || [];
        const allocations = Array.isArray(stored) ? stored : [stored];
        const masks = [];
        for (const allocation of allocations) {
            for (const policy of (allocation.POLICY || [])) {
                if (policy.VM === arguments[0]) {
                    // The engine zero-pads CLOS_MASK to the cache width, so
                    // compare the numeric value rather than its spelling.
                    masks.push('0x' + Number.parseInt(String(policy.CLOS_MASK), 16)
                        .toString(16));
                }
            }
        }
        return masks.sort();
    `, [vmName])
}

async function catRowsFor(driver, vmName) {
    return driver.executeScript(`
        const rows = [];
        for (const leftTitle of document.querySelectorAll('.leftTitle')) {
            const titles = Array.from(leftTitle.children).slice(1);
            const uppers = Array.from(leftTitle.parentElement.querySelectorAll('.slider-handle-upper'));
            const lowers = Array.from(leftTitle.parentElement.querySelectorAll('.slider-handle-lower'));
            const chunks = leftTitle.parentElement.querySelectorAll('.chunkTitle').length;
            let section = '';
            titles.forEach((title, index) => {
                const text = title.innerText;
                if (text.includes('Real-time')) section = 'Real-time';
                else if (text.includes('Standard')) section = 'Standard';
                else if (text.includes('Virtual CAT')) section = 'Virtual CAT';
                if (!text.includes(arguments[0])) return;
                rows.push({
                    section,
                    range: [
                        Number(lowers[index]?.getAttribute('aria-valuenow')),
                        Number(uppers[index]?.getAttribute('aria-valuenow'))
                    ],
                    chunks
                });
            });
        }
        return rows;
    `, [vmName])
}

async function markCatSlider(driver, section, vmName) {
    const marked = await driver.executeScript(`
        const leftTitles = Array.from(document.querySelectorAll('.leftTitle'));
        for (const leftTitle of leftTitles) {
            const titles = Array.from(leftTitle.children).slice(1);
            const uppers = Array.from(leftTitle.parentElement.querySelectorAll('.slider-handle-upper'));
            const lowers = Array.from(leftTitle.parentElement.querySelectorAll('.slider-handle-lower'));
            if (uppers.length !== titles.length || lowers.length !== titles.length) continue;
            let current = '';
            for (let index = 0; index < titles.length; index++) {
                const text = titles[index].innerText;
                if (text.includes('Real-time')) current = 'Real-time';
                else if (text.includes('Standard')) current = 'Standard';
                else if (text.includes('Virtual CAT')) current = 'Virtual CAT';
                if (current !== arguments[0] || !text.includes(arguments[1])) continue;
                uppers[index].setAttribute('data-e2e-cat-upper', 'true');
                lowers[index].setAttribute('data-e2e-cat-lower', 'true');
                return true;
            }
        }
        return false;
    `, [section, vmName])
    assert.ok(marked, `Could not locate the ${section} cache slider for ${vmName}`)
}


// Focus the upper handle of a marked slider and move it with the keyboard.
// This drives the same update path as a drag without depending on pixel
// offsets for sliders that sit below the fold.
async function nudgeMarkedCatSlider(driver) {
    const upper = await driver.findElement('[data-e2e-cat-upper="true"]')
    await driver.executeScript(`
        document.querySelector('[data-e2e-cat-upper="true"]')
            ?.scrollIntoView({block: 'center'});
    `)
    await driver.click(upper)
    await driver.pressKeys([''])
    await driver.pressKeys([''])
    await driver.executeScript(`
        document.querySelector('[data-e2e-cat-upper="true"]')
            ?.removeAttribute('data-e2e-cat-upper');
        document.querySelector('[data-e2e-cat-lower="true"]')
            ?.removeAttribute('data-e2e-cat-lower');
    `)
}

const bundledFixtures = await discoverBundledFixtures()

describe('Configurator native WebDriver workflow', {concurrency: false}, () => {
    let driver
    let driverProcess
    let driverLog
    let driverStartupError
    let temporaryRoot
    let workingFolder
    let historyDirectory
    let preserveTemporaryRoot = false

    before(async () => {
        assert.equal(process.platform, 'linux', 'This WebKitGTK E2E suite must run on Linux')
        await fs.access(application)
        await fs.mkdir(artifacts, {recursive: true})
        temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'acrn-configurator-e2e-'))
        workingFolder = path.join(temporaryRoot, 'work') + path.sep
        const home = path.join(temporaryRoot, 'home')
        const configHome = path.join(temporaryRoot, 'config')
        historyDirectory = path.join(configHome, '.acrn-configurator')
        await fs.mkdir(workingFolder, {recursive: true})
        await fs.mkdir(home, {recursive: true})
        await fs.mkdir(historyDirectory, {recursive: true})

        const fixtureDirectory = path.join(repositoryRoot, 'misc', 'config_tools', 'data', 'nuc11tnbi5')
        const boardPath = path.join(workingFolder, 'nuc11tnbi5.board.xml')
        const scenarioPath = path.join(workingFolder, 'scenario.xml')
        await fs.copyFile(path.join(fixtureDirectory, 'nuc11tnbi5.xml'), boardPath)
        await fs.copyFile(path.join(fixtureDirectory, 'hybrid_launch_2user_vm.xml'), scenarioPath)
        await fs.writeFile(path.join(workingFolder, 'keep.sh'), 'user-owned script\n')
        await fs.writeFile(path.join(historyDirectory, 'config.json'), JSON.stringify({
            history: {
                working_folder: [workingFolder],
                board_file: [boardPath],
                scenario_file: [scenarioPath]
            }
        }))

        const port = await freePort()
        const nativePort = await freePort()
        driverLog = createWriteStream(path.join(artifacts, 'tauri-driver.log'))
        driverProcess = spawn(process.env.TAURI_DRIVER || 'tauri-driver', [
            '--port', String(port),
            '--native-port', String(nativePort),
            '--native-driver', webkitWebDriver
        ], {
            env: {
                ...process.env,
                ACRN_CONFIGURATOR_E2E: '1',
                HOME: home,
                XDG_CONFIG_HOME: configHome,
                DISPLAY: process.env.DISPLAY || ':0',
            },
            stdio: ['ignore', 'pipe', 'pipe']
        })
        driverProcess.stdout.pipe(driverLog)
        driverProcess.stderr.pipe(driverLog)
        driverProcess.once('error', error => {
            driverStartupError = error
            driverLog.write(`Failed to start tauri-driver: ${error.stack}\n`)
        })
        driverProcess.once('exit', (code, signal) => {
            if (!driver) {
                driverStartupError = new Error(`tauri-driver exited with code ${code}, signal ${signal}`)
            }
        })

        await waitUntil(async () => {
            if (driverStartupError) {
                throw driverStartupError
            }
            try {
                const response = await fetch(`http://127.0.0.1:${port}/status`, {
                    signal: AbortSignal.timeout(1000)
                })
                return response.ok
            } catch {
                return false
            }
        }, {timeout: 15000, message: 'tauri-driver to listen'})

        driver = await WebDriverClient.create({port, application})
        await fs.writeFile(path.join(artifacts, 'webdriver-session.json'), JSON.stringify({
            port, nativePort, sessionID: driver.sessionID
        }))
        await driver.executeScript(`
            window.__e2eDiagnostics = [];
            for (const method of ['error', 'warn']) {
                const original = console[method];
                console[method] = (...args) => {
                    window.__e2eDiagnostics.push(method + ': ' + args.map(arg =>
                        arg instanceof Error ? arg.stack : String(arg)).join(' '));
                    original.apply(console, args);
                };
            }
            window.addEventListener('error', event => {
                window.__e2eDiagnostics.push('error: ' + (event.error?.stack || event.message));
            });
            window.addEventListener('unhandledrejection', event => {
                window.__e2eDiagnostics.push('unhandledrejection: ' + String(event.reason));
            });
        `)
        try {
            await waitUntil(async () => (await driver.bodyText()).includes('Open Folder'), {
                timeout: 120000,
                message: 'Pyodide to initialize and the Welcome page to render'
            })
            await clickByText(driver, 'button', 'Open Folder')
            await waitUntil(async () => (await driver.bodyText()).includes('Current scenario: scenario.xml'), {
                timeout: 120000,
                message: 'Board and Scenario to load in the native application'
            })
            await waitUntil(async () => (await driver.bodyText()).includes('ACRN_Service_VM'), {
                timeout: 30000,
                message: 'VM tabs to render'
            })
            await driver.executeScript(`
                const app = document.querySelector('#app').__vue_app__;
                app.config.errorHandler = (error, instance, info) => {
                    const components = [];
                    for (let current = instance; current; current = current.parent) {
                        components.push(current.type.name || current.type.__name || 'Anonymous');
                    }
                    window.__e2eDiagnostics.push('Vue ' + info + ': ' + components.join(' <- '));
                    console.error(error);
                };
            `)
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'startup-regression.png')).catch(() => {})
            console.error(`Native application startup body: ${await driver.bodyText().catch(() => '<unavailable>')}`)
            console.error(`Native diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            throw error
        }
    })

    after(async () => {
        if (driver) {
            try {
                await captureCoverage(driver)
            } finally {
                await driver.close().catch(() => {})
            }
        }
        if (driverProcess && !driverProcess.killed) {
            driverProcess.kill('SIGTERM')
        }
        if (driverLog) {
            driverLog.end()
        }
        if (temporaryRoot && !preserveTemporaryRoot) {
            try {
                await fs.rm(temporaryRoot, {
                    recursive: true, force: true, maxRetries: 10, retryDelay: 200
                })
            } catch (error) {
                console.log(`Preserved E2E working directory after cleanup failed: ${temporaryRoot}`)
                console.log(`Cleanup error: ${error.message}`)
            }
        } else if (temporaryRoot) {
            console.log(`Preserved E2E working directory: ${temporaryRoot}`)
        }
    })

    test('switches from Advanced Parameters back to Basic Parameters', async () => {
        try {
            const basic = await driver.findElement('.bTab')
            const advanced = await driver.findElement('.aTab')
            const content = await driver.findElement('.tabContent')
            const basicText = await driver.text(content)
            const basicScenario = await currentScenarioData(driver)
            assert.ok(basicScenario, 'Initial scenario data is unavailable')

            await driver.click(advanced)
            await waitUntil(async () => (await driver.attribute(advanced, 'class')).includes('Active'), {
                timeout: 5000,
                message: 'Advanced Parameters to become active'
            })
            await waitUntil(async () => (await driver.text(content)).includes('Hypervisor capacities'), {
                timeout: 5000,
                message: 'Advanced-only hypervisor fields to render'
            })
            const advancedText = await driver.text(content)
            assert.notEqual(advancedText, basicText, 'The Advanced form was not rendered')

            await driver.click(basic)
            await waitUntil(async () => (await driver.attribute(basic, 'class')).includes('Active'), {
                timeout: 5000,
                message: 'Basic Parameters to become active again'
            })
            assert.equal(await driver.text(content), basicText, 'The Basic form was not restored')
            assertScenarioDataPreserved(await currentScenarioData(driver), basicScenario)
        } catch (error) {
            preserveTemporaryRoot = true
            console.error(`Parameter tab diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            await driver.screenshot(path.join(artifacts, 'advanced-basic-regression.png'))
            throw error
        }
    })

    test('visits every VM in both parameter modes without changing its identity', async () => {
        const scenario = await currentScenarioData(driver)
        for (const vm of scenario.vm) {
            await selectVMTab(driver, vm.name)
            const advanced = await driver.findElement('.aTab')
            await driver.click(advanced)
            await waitUntil(async () => (await driver.attribute(advanced, 'class')).includes('Active'), {
                message: `${vm.name} Advanced Parameters`
            })
            const basic = await driver.findElement('.bTab')
            await driver.click(basic)
            await waitUntil(async () => (await driver.attribute(basic, 'class')).includes('Active'), {
                message: `${vm.name} Basic Parameters`
            })
            const current = await currentScenarioData(driver)
            assert.ok(current.vm.some(item => item['@id'] === vm['@id'] && item.name === vm.name))
        }
        await selectVMTab(driver, 'Hypervisor')
    })

    test('saves launch artifacts and reloads the scenario', async () => {
        try {
            const result = await saveScenario(driver, 120000, 2)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))

            const scenarioXML = await fs.readFile(path.join(workingFolder, 'scenario.xml'), 'utf8')
            assert.match(scenarioXML, /<acrn-config>/)
            assert.match(scenarioXML, /<name>ACRN_Service_VM<\/name>/)
            assert.match(scenarioXML, /<name>POST_STD_VM1<\/name>/)
            assert.match(scenarioXML, /<name>POST_STD_VM2<\/name>/)
            const summary = await fs.readFile(path.join(workingFolder, 'config_summary.rst'), 'utf8')
            assert.ok(summary.length > 0, 'config_summary.rst is empty')
            const files = await fs.readdir(workingFolder)
            const launchScripts = files.filter(file => /^launch.*\.sh$/.test(file))
            assert.equal(launchScripts.length, 2, `Unexpected launch scripts: ${launchScripts.join(', ')}`)
            assert.equal(await fs.readFile(path.join(workingFolder, 'keep.sh'), 'utf8'), 'user-owned script\n')

            await closeVisibleModal(driver)
            await backToWelcome(driver)
            await openWorkingFolder(driver)
            assert.match(await driver.bodyText(), /ACRN_Service_VM/)
            await driver.screenshot(path.join(artifacts, 'native-workflow.png'))
        } catch (error) {
            preserveTemporaryRoot = true
            console.error(`Save modal diagnostic: ${JSON.stringify(await driver.executeScript(`
                const modal = document.querySelector('.modal');
                return {
                    href: window.location.href,
                    body: document.body.innerText.slice(0, 500),
                    modalClass: modal && modal.className,
                    backdropCount: document.querySelectorAll('.modal-backdrop').length
                };
            `))}`)
            console.error(`Native diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            await driver.screenshot(path.join(artifacts, 'save-reload-regression.png'))
            throw error
        }
    })

    test('maximizes and restores the native window', async () => {
        await backToWelcome(driver)
        const controls = await driver.findElements('.controlButtons > *')
        // Release builds omit the developer-tools button.
        assert.equal(controls.length, 3)
        await waitForSettledViewport(driver)
        const initial = await windowState(driver)
        const mark = await diagnosticsMark(driver)
        if (windowManaged) {
            assert.equal(initial.maximized, false, 'the window must start restored')
        }
        await driver.click(controls[1])
        if (windowManaged) {
            await waitUntil(async () => (await windowState(driver)).maximized, {
                message: 'the window to report maximized'
            })
        }
        await waitForSettledViewport(driver)
        if (windowManaged) {
            const maximized = await windowState(driver)
            assert.deepEqual([maximized.width, maximized.height], [1920, 1080],
                'a maximized window must fill the 1920x1080 private display')
        }
        assert.deepEqual(await newRejections(driver, mark), [],
            'maximizing must not reject a window call')
        assert.ok((await driver.bodyText()).includes('Open Folder'),
            'the application must remain responsive after changing window size')
        await driver.click(controls[1])
        if (windowManaged) {
            await waitUntil(async () => !(await windowState(driver)).maximized, {
                message: 'the window to report restored'
            })
        }
        // The next test in this shard clicks by coordinates; let the window
        // manager finish resizing first so the click is not lost.
        await waitForSettledViewport(driver)
        if (windowManaged) {
            const restored = await windowState(driver)
            assert.deepEqual([restored.width, restored.height], [initial.width, initial.height],
                'restoring must return to the original window size')
        }
        assert.deepEqual(await newRejections(driver, mark), [],
            'restoring must not reject a window call')
        assert.ok((await driver.bodyText()).includes('Open Folder'),
            'the application must remain responsive after restoring window size')
    })

    test('creates a new working folder, imports a Board, and saves a new Scenario', async () => {
        const source = bundledFixtures.find(fixture =>
            fixture.board === 'nuc11tnbi5' && fixture.scenario === 'shared')
        assert.ok(source, 'The new-configuration fixture is missing')
        const newFolder = path.join(temporaryRoot, 'new-configuration')
        await fs.mkdir(newFolder, {recursive: true})
        await fs.writeFile(path.join(newFolder, 'scenario.xml'), 'old scenario')
        await fs.writeFile(path.join(newFolder, 'old.board.xml'), 'old board')
        await fs.writeFile(path.join(newFolder, 'launch_old.sh'), 'old launch')
        await fs.writeFile(path.join(newFolder, 'keep.txt'), 'user data\n')
        await resetHistory(driver)
        await backToWelcome(driver)
        await mockNativeDialogs(driver, {open: newFolder, confirm: false})
        try {
            let form = await welcomeForm(driver, 'Start a new configuration')
            await clickByTextWithin(driver, form, 'a', 'Browse for folder')
            const input = await driver.findElementWithin(form, 'input[type="text"]')
            await waitUntil(async () =>
                await driver.property(input, 'value') === newFolder + path.sep, {
                message: 'the browsed new working folder to be selected'
            })
            await clickByTextWithin(driver, form, 'button', 'Use this Folder')
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eConfirmMessages.length'), {message: 'new-folder confirmation'})
            assert.ok((await driver.bodyText()).includes('Start a new configuration'))
            assert.equal(await fs.readFile(path.join(newFolder, 'scenario.xml'), 'utf8'), 'old scenario')

            await setDialogResponses(driver, {open: newFolder, confirm: true})
            await clickByTextWithin(driver, form, 'button', 'Use this Folder')
            await waitUntil(async () =>
                (await driver.bodyText()).includes('No board information has been imported yet.'), {
                timeout: 60000,
                message: 'the new configuration route'
            })
            assert.equal(await driver.executeScript('return window.__e2eConfirmMessages[0]'),
                `Warning: delete previous config files in the following working folder: \n${newFolder + path.sep}?`)
            for (const removed of ['scenario.xml', 'old.board.xml', 'launch_old.sh']) {
                await assert.rejects(fs.access(path.join(newFolder, removed)), `${removed} was not cleaned`)
            }
            assert.equal(await fs.readFile(path.join(newFolder, 'keep.txt'), 'utf8'), 'user data\n')

            await clickByText(driver, 'button', 'Import Board File')
            assert.ok((await driver.bodyText()).includes('No board information has been imported yet.'))
            assert.equal(await currentScenarioData(driver), null)

            await setDialogResponses(driver, {open: source.boardPath, confirm: true})
            const browsedBoardSelected = async () => driver.executeScript(`
                return Array.from(document.querySelectorAll('select.form-select'))
                    .some(select => select.value === arguments[0]);
            `, [source.boardPath])
            // A WebDriver click can be lost while the Config view is still
            // settling after the folder was created. Re-find and re-issue the
            // same user action while the observable selection has not changed.
            await waitUntil(async () => {
                if (await browsedBoardSelected()) {
                    return true
                }
                await clickByText(driver, 'a', 'Browse for file')
                return waitUntil(browsedBoardSelected, {
                    timeout: 5000,
                    message: 'the browsed Board to be selected'
                }).then(() => true).catch(() => false)
            }, {timeout: 30000, message: 'the browsed Board to be selected'})
            await clickByText(driver, 'button', 'Import Board File')
            await waitUntil(async () =>
                (await driver.bodyText()).includes(`Current Board: ${newFolder}${path.sep}nuc11tnbi5.board.xml`), {
                timeout: 60000,
                message: 'the browsed Board to import'
            })
            await fs.access(source.boardPath)

            await clickByText(driver, 'button', 'Import Scenario')
            assert.equal(await currentScenarioData(driver), null,
                'An empty Scenario selection must not replace the current data')

            await clickByText(driver, 'button', 'Create Scenario')
            await waitUntil(async () =>
                (await driver.findElements('#newScenarioModal.show')).length === 1, {
                message: 'the new Scenario dialog'
            })
            await clickByText(driver, '#newScenarioModal label', 'Shared')
            const postLaunchInput = await driver.findElement('#newScenarioModal .vmNum input:last-of-type')
            await driver.clear(postLaunchInput)
            await driver.type(postLaunchInput, '2')
            await driver.clear(postLaunchInput)
            await driver.type(postLaunchInput, '1')
            await closeVisibleModal(driver)
            await waitUntil(async () => {
                const scenario = await currentScenarioData(driver)
                return scenario?.vm?.length === 2
            }, {message: 'the default shared Scenario to be created'})
            await selectVMTab(driver, 'Hypervisor')
            const invalidResult = await saveScenario(driver, 10000)
            assert.ok(invalidResult.body?.includes('Settings validate failed'), invalidResult.body)
            assert.ok(invalidResult.body?.includes('Scenario xml saved'), invalidResult.body)
            assert.ok(!invalidResult.body?.includes('Scenario xml save failed'), invalidResult.body)
            await closeVisibleModal(driver)
            const invalidScenario = await fs.readFile(path.join(newFolder, 'scenario.xml'), 'utf8')
            assert.match(invalidScenario, /<acrn-config/)
            await assert.rejects(fs.access(path.join(newFolder, 'config_summary.rst')),
                'An invalid Scenario must not generate a configuration summary')
            assert.equal((await fs.readdir(newFolder)).filter(file => /^launch.*\.sh$/.test(file)).length, 0,
                'An invalid Scenario must not generate launch scripts')
            await selectNaiveOption(driver, 'Build type', 'Release')
            await selectVMTab(driver, 'VM1')
            await setNamedFormValue(driver, 'VM name', 'E2E_POST_VM')
            await setFormControlValue(driver, '.tabContent select.form-select', 0)
            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            const scenarioXML = await fs.readFile(path.join(newFolder, 'scenario.xml'), 'utf8')
            assert.match(scenarioXML, /<name>E2E_POST_VM<\/name>/)
            assert.match(scenarioXML, /<pcpu_id>0<\/pcpu_id>/)
            assert.equal((await fs.readdir(newFolder)).filter(file => /^launch.*\.sh$/.test(file)).length, 1)

            await closeVisibleModal(driver)
            await backToWelcome(driver)
            await setDialogResponses(driver, {open: newFolder, confirm: true})
            form = await welcomeForm(driver, 'Use an existing configuration')
            await clickByTextWithin(driver, form, 'a', 'Browse for folder')
            const existingFolderSelect = await driver.findElementWithin(form, 'select')
            await waitUntil(async () =>
                await driver.property(existingFolderSelect, 'value') === newFolder + path.sep, {
                message: 'the new folder to be selected for reload'
            })
            await clickByTextWithin(driver, form, 'button', 'Open Folder')
            await waitUntil(async () => await currentScenarioData(driver) !== null, {
                timeout: 60000,
                message: 'the newly created Scenario to reload'
            })
            assert.match(await driver.bodyText(), /E2E_POST_VM/)
            const reloaded = await currentScenarioData(driver)
            assert.equal(reloaded.vm.find(vm => vm.name === 'E2E_POST_VM').cpu_affinity.pcpu[0].pcpu_id, 0)
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'new-configuration-regression.png')).catch(() => {})
            console.error(`New configuration diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            console.error(`New configuration DOM: ${JSON.stringify(await driver.executeScript(`
                return {
                    hash: window.location.hash,
                    modals: Array.from(document.querySelectorAll('.modal')).map(modal => ({
                        id: modal.id, classes: modal.className, text: modal.innerText
                    })),
                    backdrops: document.querySelectorAll('.modal-backdrop').length,
                    activeTab: document.querySelector('.TabBox .Tab.Active')?.innerText
                };
            `).catch(error => ({diagnosticError: error.message})))}`)
            throw error
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('creates, saves, and reloads a Hybrid Scenario from its template', async () => {
        const source = bundledFixtures.find(fixture =>
            fixture.board === 'nuc11tnbi5' && fixture.scenario === 'shared')
        assert.ok(source, 'The Hybrid Scenario fixture is missing')
        await stageFixture(temporaryRoot, historyDirectory, source)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await expandAccordion(driver, '2. Create new or import an existing scenario')
        await mockNativeDialogs(driver, {confirm: true})
        try {
            await clickByText(driver, 'button', 'Create Scenario')
            await waitUntil(async () =>
                (await driver.findElements('#my-modal.show')).length === 1, {
                message: 'the Hybrid Scenario overwrite dialog'
            })
            await closeVisibleModal(driver)
            await waitUntil(async () =>
                (await driver.findElements('#newScenarioModal.show')).length === 1, {
                message: 'the Hybrid Scenario template dialog'
            })
            await clickByText(driver, '#newScenarioModal label', 'Hybrid')
            const inputs = await driver.findElements('#newScenarioModal .vmNum input')
            assert.equal(inputs.length, 3, 'Hybrid must configure pre-launched, Service, and post-launched VMs')
            await setFormControlValue(driver, '#newScenarioModal .vmNum input', 1, 0)
            await setFormControlValue(driver, '#newScenarioModal .vmNum input', 1, 2)
            await closeVisibleModal(driver)
            await waitUntil(async () => {
                const scenario = await currentScenarioData(driver)
                return scenario?.vm?.length === 3
            }, {message: 'the Hybrid Scenario to contain all three VM types'})
            let scenario = await currentScenarioData(driver)
            assert.deepEqual(scenario.vm.map(vm => vm.load_order),
                ['PRE_LAUNCHED_VM', 'SERVICE_VM', 'POST_LAUNCHED_VM'])

            await selectVMTab(driver, 'Hypervisor')
            await selectNaiveOption(driver, 'Build type', 'Release')
            for (const [vmName, pcpuID] of [['VM0', 0], ['VM2', 1]]) {
                await selectVMTab(driver, vmName)
                await setFormControlValue(driver, '.cpu_affinity select', pcpuID)
            }
            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            await closeVisibleModal(driver)

            await backToWelcome(driver)
            await openWorkingFolder(driver)
            scenario = await currentScenarioData(driver)
            assert.deepEqual(scenario.vm.map(vm => vm.load_order),
                ['PRE_LAUNCHED_VM', 'SERVICE_VM', 'POST_LAUNCHED_VM'])
            assert.equal(scenario.vm[0].cpu_affinity.pcpu[0].pcpu_id, 0)
            assert.equal(scenario.vm[2].cpu_affinity.pcpu[0].pcpu_id, 1)
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'hybrid-scenario-regression.png')).catch(() => {})
            throw error
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('creates a missing home-relative folder and reports filesystem failures', async () => {
        const missingName = `acrn-e2e-missing-${path.basename(temporaryRoot)}`
        const missingFolder = path.join(temporaryRoot, 'home', missingName)
        const regularFile = path.join(temporaryRoot, 'not-a-directory')
        const uncleanable = path.join(temporaryRoot, 'uncleanable')
        await fs.writeFile(regularFile, 'not a directory\n')
        await fs.mkdir(uncleanable, {recursive: true})
        await fs.writeFile(path.join(uncleanable, 'scenario.xml'), 'preserve on failure')
        await backToWelcome(driver)
        await mockNativeDialogs(driver, {open: null, confirm: true})
        try {
            let form = await welcomeForm(driver, 'Start a new configuration')
            let input = await driver.findElementWithin(form, 'input[type="text"]')
            const originalFolder = await driver.property(input, 'value')
            await clickByTextWithin(driver, form, 'a', 'Browse for folder')
            assert.equal(await driver.property(input, 'value'), originalFolder,
                'Cancelling the folder picker must preserve the entered path')

            await setFormControlValue(driver, '.border-end-sm input[type="text"]', '')
            assert.equal(await driver.property(input, 'value'), '',
                'The working-folder input must be empty before using the default')
            await clickByTextWithin(driver, form, 'button', 'Use this Folder')
            await waitUntil(async () =>
                (await driver.bodyText()).includes('No board information has been imported yet.'), {
                timeout: 60000,
                message: 'the default working folder to be used when the input is empty'
            })
            await fs.access(path.join(temporaryRoot, 'home', 'acrn-work', 'MyConfiguration'))

            await backToWelcome(driver)
            form = await welcomeForm(driver, 'Start a new configuration')
            input = await driver.findElementWithin(form, 'input[type="text"]')
            await driver.clear(input)
            await driver.type(input, `~/${missingName}`)
            await clickByTextWithin(driver, form, 'button', 'Use this Folder')
            await waitUntil(async () =>
                (await driver.bodyText()).includes('No board information has been imported yet.'), {
                timeout: 60000,
                message: 'the home-relative working folder to be created'
            })
            await fs.access(missingFolder)

            // A bare "~" names the home directory itself. The E2E home holds
            // only the folders created above, so nothing is cleaned.
            const home = path.join(temporaryRoot, 'home') + path.sep
            await backToWelcome(driver)
            form = await welcomeForm(driver, 'Start a new configuration')
            input = await driver.findElementWithin(form, 'input[type="text"]')
            await driver.clear(input)
            await driver.type(input, '~')
            await clickByTextWithin(driver, form, 'button', 'Use this Folder')
            await waitUntil(async () => {
                const body = await driver.bodyText()
                return body.includes('No board information has been imported yet.') &&
                    body.includes(`Working folder: ${home}`)
            }, {
                timeout: 60000,
                message: 'the home directory to open as the working folder'
            })
            await fs.access(path.join(home, 'acrn-work', 'MyConfiguration'))
            await fs.access(missingFolder)

            await backToWelcome(driver)
            form = await welcomeForm(driver, 'Start a new configuration')
            input = await driver.findElementWithin(form, 'input[type="text"]')
            await driver.clear(input)
            await driver.type(input, regularFile)
            await clickByTextWithin(driver, form, 'button', 'Use this Folder')
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eAlerts.length === 1'), {message: 'folder creation failure alert'})
            assert.ok((await driver.bodyText()).includes('Start a new configuration'))

            await fs.chmod(uncleanable, 0o500)
            await driver.clear(input)
            await driver.type(input, uncleanable)
            await clickByTextWithin(driver, form, 'button', 'Use this Folder')
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eAlerts.length === 2'), {message: 'working-folder cleanup failure alert'})
            assert.equal(await fs.readFile(path.join(uncleanable, 'scenario.xml'), 'utf8'),
                'preserve on failure')
            assert.ok((await driver.bodyText()).includes('Start a new configuration'))
        } finally {
            await fs.chmod(uncleanable, 0o700).catch(() => {})
            await restoreNativeDialogs(driver)
        }
    })

    test('browses for and opens an existing working folder', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'hybrid_launch_2user_vm')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await resetHistory(driver)
        await backToWelcome(driver)
        await mockNativeDialogs(driver, {open: folder.slice(0, -1), confirm: true})
        try {
            const form = await welcomeForm(driver, 'Use an existing configuration')
            await clickByTextWithin(driver, form, 'a', 'Browse for folder')
            const select = await driver.findElementWithin(form, 'select')
            await waitUntil(async () => await driver.property(select, 'value') === folder, {
                message: 'the browsed existing folder to be added to history'
            })
            await clickByTextWithin(driver, form, 'button', 'Open Folder')
            // The previous test can leave a Scenario document in the store, so
            // a non-null document is not proof that this folder finished
            // loading. Wait for the rendered VM tab of the browsed fixture.
            await waitUntil(async () => /POST_STD_VM2/.test(await driver.bodyText()), {
                timeout: 60000,
                message: 'the browsed existing Scenario tabs to render'
            })
            assert.match(await driver.bodyText(), /POST_STD_VM2/)
            const history = JSON.parse(await fs.readFile(path.join(historyDirectory, 'config.json'), 'utf8'))
            assert.ok(history.history.working_folder.includes(folder))
            await driver.click(await driver.findElement('.ms-4 > *'))
            await waitUntil(async () => (await driver.bodyText()).includes('Open Folder'), {
                message: 'the Configurator back control to return to Welcome'
            })
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('cancels and confirms Board replacement without deleting the external source', async () => {
        const initial = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const replacement = bundledFixtures.find(item => item.board === 'cfl-k700-i7')
        const folder = await stageFixture(temporaryRoot, historyDirectory, initial)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await expandAccordion(driver, '1. Import a board configuration file')
        await selectVMTab(driver, 'Hypervisor')
        await waitUntil(async () => {
            if ((await driver.findElements('.aTab.Active')).length === 0) {
                await driver.click(await driver.findElement('.aTab'))
                return false
            }
            return (await driver.bodyText()).includes('Memory Isolation for Performance')
        }, {
            message: 'CAT to be open while replacing the Board'
        })
        await mockNativeDialogs(driver, {open: replacement.boardPath, confirm: true})
        try {
            const oldBoard = path.join(folder, 'nuc11tnbi5.board.xml')
            const newBoard = path.join(folder, 'cfl-k700-i7.board.xml')
            await clickByText(driver, 'button', 'Use a Different Board')
            await waitUntil(async () =>
                (await driver.bodyText()).includes('Board XML overwrite'), {message: 'Board overwrite dialog'})
            await closeVisibleModal(driver, '.btn-secondary')
            assert.match(await driver.bodyText(), /Current file: nuc11tnbi5\.board\.xml/)
            await fs.access(oldBoard)
            await assert.rejects(fs.access(newBoard))

            await clickByText(driver, 'button', 'Use a Different Board')
            await waitUntil(async () =>
                (await driver.findElements('.modal.show')).length === 1, {message: 'Board overwrite dialog'})
            await closeVisibleModal(driver)
            await waitUntil(async () =>
                (await driver.bodyText()).includes('Current file: cfl-k700-i7.board.xml'), {
                timeout: 60000,
                message: 'the replacement Board to load'
            })
            await waitUntil(async () => {
                try {
                    await fs.access(newBoard)
                    return true
                } catch {
                    return false
                }
            }, {message: 'the replacement Board file to be durable'})
            await fs.access(replacement.boardPath)
            await waitUntil(async () => {
                try {
                    await fs.access(oldBoard)
                    return false
                } catch {
                    return true
                }
            }, {message: 'the previous working-folder Board to be removed'})
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('keeps valid data and reports malformed Board and Scenario imports', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        const invalidBoard = path.join(temporaryRoot, 'invalid-board.xml')
        const invalidScenario = path.join(temporaryRoot, 'invalid-scenario.xml')
        await fs.writeFile(invalidBoard, '<acrn-config><board>')
        await fs.writeFile(invalidScenario, '<acrn-config><hv>')
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        const originalScenario = await currentScenarioData(driver)
        await mockNativeDialogs(driver, {open: null, confirm: true})
        try {
            await expandAccordion(driver, '1. Import a board configuration file')
            await clickByText(driver, 'button', 'Use a Different Board')
            assert.equal((await driver.findElements('.modal.show')).length, 0,
                'Cancelling the Board picker must not open the overwrite dialog')

            await setDialogResponses(driver, {open: invalidBoard, confirm: true})
            await clickByText(driver, 'button', 'Use a Different Board')
            await waitUntil(async () =>
                (await driver.bodyText()).includes('Board XML overwrite'), {message: 'Board overwrite dialog'})
            await closeVisibleModal(driver)
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eAlerts.length === 1'), {message: 'malformed Board error'})
            assert.match(await driver.executeScript('return window.__e2eAlerts[0]'),
                /Loading .*invalid-board\.xml failed:/)
            assert.match(await driver.bodyText(), /Current file: nuc11tnbi5\.board\.xml/)
            assert.deepEqual(await currentScenarioData(driver), originalScenario)

            await expandAccordion(driver, '2. Create new or import an existing scenario')
            await setDialogResponses(driver, {open: invalidScenario, confirm: true})
            await clickByText(driver, 'a', 'Browse for scenario file')
            await waitUntil(async () => await driver.executeScript(`
                return Array.from(document.querySelectorAll('select.form-select'))
                    .some(select => select.value === arguments[0]);
            `, [invalidScenario]), {message: 'the malformed Scenario to be selected'})
            await clickByText(driver, 'button', 'Import Scenario')
            await waitUntil(async () =>
                (await driver.bodyText()).includes('Scenario XML Overwrite'), {
                message: 'Scenario overwrite dialog'
            })
            await closeVisibleModal(driver)
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eAlerts.length === 2'), {message: 'malformed Scenario error'})
            assert.match(await driver.executeScript('return window.__e2eAlerts[1]'),
                /Loading .*invalid-scenario\.xml failed:/)
            assert.deepEqual(await currentScenarioData(driver), originalScenario)
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('ignores stale Board and Scenario history responses', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await mockNativeDialogs(driver, {open: null, confirm: true})
        try {
            await driver.executeScript(`
                const previousFetch = window.fetch;
                window.__e2eHistoryTransport = previousFetch;
                window.__e2eDelayedHistory = [];
                window.__e2eCompletedHistory = [];
                window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const command = url.startsWith('ipc://localhost/')
                        ? decodeURIComponent(url.slice('ipc://localhost/'.length)) : '';
                    const args = command === 'get_history' ? JSON.parse(init.body || '{}') : null;
                    const type = args?.historyType;
                    if ((type === 'Board' || type === 'Scenario') &&
                        !window.__e2eDelayedHistory.includes(type)) {
                        window.__e2eDelayedHistory.push(type);
                        const response = await previousFetch(input, init);
                        await new Promise(resolve => setTimeout(resolve, 1500));
                        window.__e2eCompletedHistory.push(type);
                        return response;
                    }
                    return previousFetch(input, init);
                };
            `)
            await openWorkingFolder(driver)
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eCompletedHistory.length === 2'), {
                timeout: 10000,
                message: 'both stale history responses to complete'
            })
            const selected = await driver.executeScript(`
                return Array.from(document.querySelectorAll('select.form-select')).map(select => select.value);
            `)
            assert.ok(selected.includes(path.join(folder, 'nuc11tnbi5.board.xml')),
                `Stale Board history replaced the current selection: ${selected}`)
            assert.ok(selected.includes(path.join(folder, 'scenario.xml')),
                `Stale Scenario history replaced the current selection: ${selected}`)
        } finally {
            await driver.executeScript(`
                if (window.__e2eHistoryTransport) window.fetch = window.__e2eHistoryTransport;
            `)
            await restoreNativeDialogs(driver)
        }
    })

    test('ignores stale Scenario loads that resolve or fail after a newer import', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const partitioned = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'partitioned')
        const slowValid = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'hybrid_launch_2user_vm')
        const fastValid = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared_launch_6user_vm')
        const slowInvalid = path.join(temporaryRoot, 'slow-invalid-scenario.xml')
        await fs.writeFile(slowInvalid, '<acrn-config><hv>')
        await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await expandAccordion(driver, '2. Create new or import an existing scenario')
        await mockNativeDialogs(driver, {open: null, confirm: true})
        try {
            await driver.executeScript(`
                const previousFetch = window.fetch;
                window.__e2eScenarioTransport = previousFetch;
                window.__e2eSlowPaths = [];
                window.__e2eSlowReadsStarted = [];
                window.__e2eSlowReadsCompleted = [];
                window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const command = url.startsWith('ipc://localhost/')
                        ? decodeURIComponent(url.slice('ipc://localhost/'.length)) : '';
                    const args = command === 'acrn_read' ? JSON.parse(init.body || '{}') : null;
                    if (window.__e2eSlowPaths.includes(args?.filePath)) {
                        const response = await previousFetch(input, init);
                        window.__e2eSlowReadsStarted.push(args.filePath);
                        await new Promise(resolve => setTimeout(resolve, 1500));
                        window.__e2eSlowReadsCompleted.push(args.filePath);
                        return response;
                    }
                    return previousFetch(input, init);
                };
            `)
            await driver.executeScript(`
                window.__e2eSlowPaths = [arguments[0], arguments[1]];
            `, [slowInvalid, slowValid.scenarioPath])

            const selectAndImport = async filePath => {
                await setDialogResponses(driver, {open: filePath, confirm: true})
                await clickByText(driver, 'a', 'Browse for scenario file')
                await waitUntil(async () => await driver.executeScript(`
                    return Array.from(document.querySelectorAll('select.form-select'))
                        .some(select => select.value === arguments[0]);
                `, [filePath]), {message: `${filePath} to be selected`})
                await clickByText(driver, 'button', 'Import Scenario')
                await waitUntil(async () =>
                    (await driver.findElements('#my-modal.show')).length === 1, {
                    message: 'the Scenario overwrite dialog'
                })
                await closeVisibleModal(driver)
            }

            await selectAndImport(slowInvalid)
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eSlowReadsStarted.includes(arguments[0])', [slowInvalid]), {
                message: 'the delayed malformed Scenario read'
            })
            await selectAndImport(partitioned.scenarioPath)
            await waitUntil(async () => (await currentScenarioData(driver))?.vm?.length === 2, {
                timeout: 60000,
                message: 'the newer partitioned import to win'
            })
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eSlowReadsCompleted.includes(arguments[0])', [slowInvalid]), {
                message: 'the stale malformed Scenario failure'
            })
            let alerts = await driver.executeScript('return window.__e2eAlerts')
            assert.ok(!alerts.some(message => message.includes(slowInvalid)), JSON.stringify(alerts))

            await selectAndImport(slowValid.scenarioPath)
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eSlowReadsStarted.includes(arguments[0])', [slowValid.scenarioPath]), {
                message: 'the delayed valid Scenario read'
            })
            await selectAndImport(fastValid.scenarioPath)
            await waitUntil(async () => (await currentScenarioData(driver))?.vm?.length === 7, {
                timeout: 60000,
                message: 'the newer shared import to win'
            })
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eSlowReadsCompleted.includes(arguments[0])', [slowValid.scenarioPath]), {
                message: 'the stale valid Scenario result'
            })
            // The success alert follows the initial validation, which the
            // engine worker finishes after the loaded document is shown.
            alerts = await waitUntil(async () => {
                const current = await driver.executeScript('return window.__e2eAlerts')
                return current.some(message => message.includes(fastValid.scenarioPath)) && current
            }, {message: 'the newer shared import success alert'})
            assert.ok(!alerts.some(message => message.includes(slowValid.scenarioPath)), JSON.stringify(alerts))
            assert.ok(alerts.some(message => message.includes(fastValid.scenarioPath)), JSON.stringify(alerts))
        } finally {
            await driver.executeScript(`
                if (window.__e2eScenarioTransport) window.fetch = window.__e2eScenarioTransport;
            `)
            await restoreNativeDialogs(driver)
        }
    })

    test('creates and imports replacement Scenarios through overwrite dialogs', async () => {
        const initial = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'hybrid_launch_2user_vm')
        const imported = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'partitioned')
        let folder = await stageFixture(temporaryRoot, historyDirectory, initial)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await expandAccordion(driver, '2. Create new or import an existing scenario')
        await mockNativeDialogs(driver, {open: imported.scenarioPath, confirm: true})
        try {
            await clickByText(driver, 'button', 'Create Scenario')
            await waitUntil(async () =>
                (await driver.bodyText()).includes('Scenario XML Overwrite'), {message: 'Scenario overwrite dialog'})
            await closeVisibleModal(driver, '.btn-secondary')
            assert.equal((await currentScenarioData(driver)).vm.length, 4)

            await clickByText(driver, 'button', 'Create Scenario')
            await waitUntil(async () =>
                (await driver.findElements('#my-modal.show')).length === 1, {message: 'Scenario overwrite dialog'})
            await closeVisibleModal(driver)
            await waitUntil(async () =>
                (await driver.findElements('#newScenarioModal.show')).length === 1, {message: 'new Scenario dialog'})
            await driver.executeScript(`document.querySelector('#newScenarioModal input[value="hybrid"]').click()`)
            await closeVisibleModal(driver)
            await waitUntil(async () => (await currentScenarioData(driver))?.vm?.length === 3, {
                message: 'the hybrid replacement Scenario'
            })
            const created = await currentScenarioData(driver)
            assert.deepEqual(created.vm.map(vm => vm.load_order), [
                'PRE_LAUNCHED_VM', 'SERVICE_VM', 'POST_LAUNCHED_VM'
            ])

            folder = await stageFixture(temporaryRoot, historyDirectory, initial)
            await backToWelcome(driver)
            await openWorkingFolder(driver)
            await expandAccordion(driver, '2. Create new or import an existing scenario')
            await clickByText(driver, 'a', 'Browse for scenario file')
            await waitUntil(async () => await driver.executeScript(`
                return Array.from(document.querySelectorAll('select.form-select'))
                    .some(select => select.value === arguments[0]);
            `, [imported.scenarioPath]), {message: 'the browsed Scenario to be selected'})
            await clickByText(driver, 'button', 'Import Scenario')
            await waitUntil(async () =>
                (await driver.findElements('#my-modal.show')).length === 1, {message: 'Scenario import overwrite dialog'})
            await closeVisibleModal(driver)
            await waitUntil(async () => {
                const scenario = await currentScenarioData(driver)
                return scenario?.vm?.length === 2 &&
                    scenario.vm.every(vm => vm.name.startsWith('PRE_STD_VM'))
            }, {
                timeout: 60000,
                message: 'the imported partitioned Scenario'
            })
            // The success alert follows the asynchronous initial validation.
            const alerts = await waitUntil(async () => {
                const current = await driver.executeScript('return window.__e2eAlerts')
                return current.some(message => message.includes('loaded success!')) && current
            }, {message: 'the Scenario import success alert'})
            assert.ok(alerts.some(message => message.includes('loaded success!')), JSON.stringify(alerts))
            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            const scenarioXML = await fs.readFile(path.join(folder, 'scenario.xml'), 'utf8')
            assert.doesNotMatch(scenarioXML, /<name>POST_STD_VM1<\/name>/)
            assert.equal((await fs.readdir(folder)).filter(file => /^launch.*\.sh$/.test(file)).length, 0)
            await closeVisibleModal(driver)
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'scenario-replacement-regression.png')).catch(() => {})
            console.error(`Scenario replacement diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            throw error
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('creates a partitioned Scenario and configures new VM and InterVM devices', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await expandAccordion(driver, '2. Create new or import an existing scenario')
        try {
            for (const vmCounts of [[0, 0], [1, 0]]) {
                await clickByText(driver, 'button', 'Create Scenario')
                await waitUntil(async () =>
                    (await driver.bodyText()).includes('Scenario XML Overwrite'), {
                    message: 'Scenario overwrite dialog'
                })
                await closeVisibleModal(driver)
                await waitUntil(async () =>
                    (await driver.findElements('#newScenarioModal.show')).length === 1, {
                    message: 'the new Scenario dialog'
                })
                await clickByText(driver, '#newScenarioModal label', 'Partitioned')
                await waitUntil(async () =>
                    (await driver.findElements('#newScenarioModal input[type="number"]')).length === 2, {
                    message: 'partitioned VM count inputs'
                })
                const inputs = await driver.findElements('#newScenarioModal input[type="number"]')
                for (let index = 0; index < inputs.length; index++) {
                    await driver.clear(inputs[index])
                    await driver.type(inputs[index], String(vmCounts[index]))
                }
                await closeVisibleModal(driver)
                await waitUntil(async () =>
                    (await currentScenarioData(driver))?.vm?.length === vmCounts[0] + vmCounts[1], {
                    message: `partitioned Scenario with ${vmCounts.join('/')} VMs`
                })
                if (vmCounts[0] === 0) {
                    const emptyResult = await saveScenario(driver)
                    assert.ok(emptyResult.body?.includes('Please add at least one VM'), emptyResult.body)
                    await closeVisibleModal(driver)
                }
            }

            const invalidPreLaunched = await saveScenario(driver)
            assert.ok(invalidPreLaunched.body?.includes('Settings validate failed'),
                invalidPreLaunched.body)
            assert.ok(invalidPreLaunched.body?.includes('Scenario xml saved'),
                invalidPreLaunched.body)
            assert.ok(!invalidPreLaunched.body?.includes('Scenario xml save failed'),
                invalidPreLaunched.body)
            await closeVisibleModal(driver)
            assert.match(await fs.readFile(path.join(folder, 'scenario.xml'), 'utf8'),
                /<load_order>PRE_LAUNCHED_VM<\/load_order>/,
                'The invalid pre-launched Scenario must still be saved')

            await selectVMTab(driver, 'VM0')
            await driver.click(await driver.findElement('.aTab'))
            await driver.click(await driver.findElement('.bTab'))
            await setFormControlValue(driver, '.cpu_affinity select', 0)
            await clickByText(driver, '.TabAdd', 'Post-launched VM')
            await waitUntil(async () => (await currentScenarioData(driver)).vm.length === 3, {
                message: 'a Service VM and post-launched VM to be added'
            })
            let scenario = await currentScenarioData(driver)
            assert.deepEqual(scenario.vm.map(vm => vm.load_order),
                ['PRE_LAUNCHED_VM', 'SERVICE_VM', 'POST_LAUNCHED_VM'])

            await selectVMTab(driver, 'Hypervisor')
            await selectNaiveOption(driver, 'Build type', 'Release')
            await clickToolInSet(driver, '.tabContent .ToolSet', 0, 1)
            await waitUntil(async () => (await driver.findElements('.VUART_SETTING')).length === 1, {
                message: 'the first vUART connection'
            })
            await setFormControlValue(driver, '.VUART_SETTING select', 'VM0', 0)
            await setFormControlValue(driver, '.VUART_SETTING select', 'VM2', 1)
            await setFormControlValue(driver, '.VUART_SETTING input', '00:0a.0', 0)
            await setFormControlValue(driver, '.VUART_SETTING input', '00:0b.0', 1)
            await clickWidgetTool(driver, '.VUART_SETTING', 1)
            await waitUntil(async () => (await driver.findElements('.VUART_SETTING')).length === 2, {
                message: 'a second new vUART connection'
            })
            await setFormControlValue(driver, '.VUART_SETTING select', 'VM0', 3)
            await setFormControlValue(driver, '.VUART_SETTING select', 'VM1', 4)
            await clickWidgetTool(driver, '.VUART_SETTING', 0, 1)
            await waitUntil(async () => (await driver.findElements('.VUART_SETTING')).length === 1, {
                message: 'the second new vUART connection to be removed'
            })

            await clickToolInSet(driver, '.tabContent .ToolSet', 0, 0)
            await waitUntil(async () => (await driver.findElements('.IVSH_REGION')).length === 1, {
                message: 'the first IVSHMEM region'
            })
            await setFormControlValue(driver, '.IVSH_REGION input', 'E2E_PARTITIONED', 0)
            await setFormControlValue(driver, '.IVSH_REGION select', 'VM0', 2)
            await setFormControlValue(driver, '.IVSH_REGION select', 'VM2', 3)
            await setFormControlValue(driver, '.IVSH_REGION input', '00:08.0', 2)
            await setFormControlValue(driver, '.IVSH_REGION input', '00:09.0', 3)

            await selectVMTab(driver, 'VM2')
            await setFormControlValue(driver, '.cpu_affinity select', 2)
            await clickAddControlByTitle(driver, 'Virtio network device')
            await setFormControlValue(driver, '.virtio_network input', 'E2E_PARTITIONED_NET')
            await clickAddControlByTitle(driver, 'Virtio console device')
            await setFormControlValue(driver, '.virtio_console select', 'file')
            await setFormControlValue(driver, '.virtio_console input', '/tmp/e2e-partitioned-console.log')
            await clickAddControlByTitle(driver, 'Virtio input device')
            await setFirstAvailableOption(driver, '.virtio_input select')
            await setFormControlValue(driver, '.virtio_input input', 'e2e-partitioned-input')

            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            await closeVisibleModal(driver)
            await backToWelcome(driver)
            await openWorkingFolder(driver)
            scenario = await currentScenarioData(driver)
            assert.equal(scenario.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0].NAME, 'E2E_PARTITIONED')
            assert.equal(scenario.hv.vuart_connections.vuart_connection.length, 1)
            const post = scenario.vm.find(vm => vm.name === 'VM2')
            assert.equal(post.cpu_affinity.pcpu[0].pcpu_id, 2)
            assert.equal(post.virtio_devices.network[0].interface_name, 'E2E_PARTITIONED_NET')
            assert.equal(post.virtio_devices.console[0].output_file_path, '/tmp/e2e-partitioned-console.log')
            assert.equal(post.virtio_devices.input[0].id, 'e2e-partitioned-input')
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'partitioned-workflow-regression.png')).catch(() => {})
            console.error(`Partitioned workflow diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            throw error
        }
    })

    test('adds, edits, deletes, and reloads a post-launched VM', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'hybrid_launch_2user_vm')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await mockNativeDialogs(driver, {confirm: false})
        try {
            await driver.executeScript(`
                document.querySelector('img[alt="Add Post-launched VM"]').closest('.TabAdd').click()
            `)
            await waitUntil(async () => (await currentScenarioData(driver)).vm.length === 5, {
                message: 'a post-launched VM to be added'
            })
            await setNamedFormValue(driver, 'VM name', 'E2E_EXTRA_VM')
            await setFormControlValue(driver, '.tabContent select.form-select', 2)
            await clickToolInSet(driver, '.cpu_affinity .ToolSet', 1)
            await waitUntil(async () =>
                (await driver.findElements('.cpu_affinity select.form-select')).length === 2, {
                message: 'a second pCPU affinity row'
            })
            await setFormControlValue(driver, '.cpu_affinity select.form-select', 3)
            assert.equal((await currentScenarioData(driver)).vm.find(
                vm => vm.name === 'E2E_EXTRA_VM').cpu_affinity.pcpu.length, 2)
            await clickToolInSet(driver, '.cpu_affinity .ToolSet', 0, 1)
            await waitUntil(async () =>
                (await driver.findElements('.cpu_affinity select.form-select')).length === 1, {
                message: 'the second pCPU affinity row to be removed'
            })
            await clickToolInSet(driver, '.cpu_affinity .ToolSet', 0)
            let result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            assert.match(await fs.readFile(path.join(folder, 'scenario.xml'), 'utf8'),
                /<name>E2E_EXTRA_VM<\/name>/)
            assert.equal((await fs.readdir(folder)).filter(file => /^launch.*\.sh$/.test(file)).length, 3)
            await closeVisibleModal(driver)
            await backToWelcome(driver)
            await openWorkingFolder(driver)
            await selectVMTab(driver, 'E2E_EXTRA_VM')

            await clickByText(driver, 'button.deleteVM', 'Delete VM')
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eConfirmMessages.length === 1'), {message: 'VM deletion confirmation'})
            assert.equal((await currentScenarioData(driver)).vm.length, 5)
            await setDialogResponses(driver, {confirm: true})
            await clickByText(driver, 'button.deleteVM', 'Delete VM')
            await waitUntil(async () => (await currentScenarioData(driver)).vm.length === 4, {
                message: 'the post-launched VM to be deleted'
            })
            result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            assert.doesNotMatch(await fs.readFile(path.join(folder, 'scenario.xml'), 'utf8'),
                /<name>E2E_EXTRA_VM<\/name>/)
            assert.equal((await fs.readdir(folder)).filter(file => /^launch.*\.sh$/.test(file)).length, 2)
            await closeVisibleModal(driver)
            await backToWelcome(driver)
            await openWorkingFolder(driver)
            assert.doesNotMatch(await driver.bodyText(), /E2E_EXTRA_VM/)
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'vm-edit-regression.png')).catch(() => {})
            console.error(`VM editing diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            throw error
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('cascades Service VM deletion to post-launched VMs and persists the result', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'hybrid_launch_2user_vm')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await mockNativeDialogs(driver, {confirm: true})
        try {
            await selectVMTab(driver, 'ACRN_Service_VM')
            await clickByText(driver, 'button.deleteVM', 'Delete VM')
            await waitUntil(async () => (await currentScenarioData(driver)).vm.length === 1, {
                message: 'Service VM deletion to cascade'
            })
            const scenario = await currentScenarioData(driver)
            assert.equal(scenario.vm[0].name, 'SAFETY_VM0')
            assert.equal(scenario.hv.vuart_connections?.vuart_connection?.length || 0, 0,
                'The deleted VM left a dangling vUART connection')
            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            const scenarioXML = await fs.readFile(path.join(folder, 'scenario.xml'), 'utf8')
            assert.doesNotMatch(scenarioXML, /ACRN_Service_VM|POST_STD_VM/)
            assert.equal((await fs.readdir(folder)).filter(file => /^launch.*\.sh$/.test(file)).length, 0)
            await closeVisibleModal(driver)
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('edits and persists Virtio network, console, and input devices', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared_launch_6user_vm')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await selectVMTab(driver, 'POST_STD_VM1')
        try {
            await clickCheckboxByText(driver, 'Exclusively owns physical CPUs')
            await clickCheckboxByText(driver, 'Exclusively owns physical CPUs')
            await setFirstAvailableOption(driver, '.virtio_network select')
            await setFormControlValue(driver, '.virtio_network input', 'E2E_NET')
            await clickWidgetTool(driver, '.virtio_network', 1)
            await waitUntil(async () => (await driver.findElements('.virtio_network')).length === 2, {
                message: 'a second Virtio network device'
            })
            await setFormControlValue(driver, '.virtio_network input', 'E2E_NET2')
            await clickWidgetTool(driver, '.virtio_network', 0, 1)
            await waitUntil(async () => (await driver.findElements('.virtio_network')).length === 1, {
                message: 'the second Virtio network device to be removed'
            })

            await clickAddControlByTitle(driver, 'Virtio console device')
            await waitUntil(async () => (await driver.findElements('.virtio_console')).length === 1, {
                message: 'a Virtio console device'
            })
            await setFormControlValue(driver, '.virtio_console select', 'Virtio console', 0)
            await setFormControlValue(driver, '.virtio_console select', 'file')
            await setFormControlValue(driver, '.virtio_console input', '/tmp/e2e-console.log')
            await clickWidgetTool(driver, '.virtio_console', 1)
            await waitUntil(async () => (await driver.findElements('.virtio_console')).length === 2, {
                message: 'a second Virtio console device'
            })
            await clickWidgetTool(driver, '.virtio_console', 0, 1)

            await clickAddControlByTitle(driver, 'Virtio input device')
            await waitUntil(async () => (await driver.findElements('.virtio_input')).length === 1, {
                message: 'a Virtio input device'
            })
            await setFirstAvailableOption(driver, '.virtio_input select')
            await setFormControlValue(driver, '.virtio_input input', 'e2e-input')
            await clickWidgetTool(driver, '.virtio_input', 1)
            await waitUntil(async () => (await driver.findElements('.virtio_input')).length === 2, {
                message: 'a second Virtio input device'
            })
            await clickWidgetTool(driver, '.virtio_input', 0, 1)

            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            await closeVisibleModal(driver)
            await backToWelcome(driver)
            await openWorkingFolder(driver)
            await selectVMTab(driver, 'POST_STD_VM1')
            const vm = (await currentScenarioData(driver)).vm.find(item => item.name === 'POST_STD_VM1')
            assert.equal(vm.virtio_devices.network[0].interface_name, 'E2E_NET')
            assert.equal(vm.virtio_devices.console[0].backend_type, 'file')
            assert.equal(vm.virtio_devices.console[0].output_file_path, '/tmp/e2e-console.log')
            assert.equal(vm.virtio_devices.input[0].id, 'e2e-input')
            assert.ok(vm.virtio_devices.input[0].backend_device_file)
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'virtio-devices-regression.png')).catch(() => {})
            console.error(`Virtio diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            throw error
        }
    })

    test('edits preconfigured Virtio console TTY and socket backends', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared_launch_6user_vm')
        const consoles = `
      <console>
        <use_type>Virtio console</use_type>
        <backend_type>tty</backend_type>
        <tty_device_path>/dev/ttyS0</tty_device_path>
      </console>
      <console>
        <use_type>Virtio console</use_type>
        <backend_type>sock server</backend_type>
        <sock_file_path>/tmp/e2e-console-before.sock</sock_file_path>
      </console>`
        await stageFixture(temporaryRoot, historyDirectory, fixture,
            text => text.replace('<console/>', consoles))
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await selectVMTab(driver, 'POST_STD_VM1')
        await waitUntil(async () => (await driver.findElements('.virtio_console')).length === 2, {
            message: 'the preconfigured TTY and socket consoles'
        })
        assert.equal((await driver.findElements('.virtio_console input')).length, 2)
        await setFormControlValue(driver, '.virtio_console input', '/dev/ttyS1', 0)
        await setFormControlValue(driver, '.virtio_console input', '/tmp/e2e-console-after.sock', 1)
        await waitUntil(async () => {
            const vm = (await currentScenarioData(driver)).vm.find(item => item.name === 'POST_STD_VM1')
            return vm.virtio_devices.console[0].tty_device_path === '/dev/ttyS1' &&
                vm.virtio_devices.console[1].sock_file_path === '/tmp/e2e-console-after.sock'
        }, {message: 'the console path edits to reach Scenario data'})
        const result = await saveScenario(driver)
        assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
        await closeVisibleModal(driver)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await selectVMTab(driver, 'POST_STD_VM1')
        const vm = (await currentScenarioData(driver)).vm.find(item => item.name === 'POST_STD_VM1')
        assert.equal(vm.virtio_devices.console[0].backend_type, 'tty')
        assert.equal(vm.virtio_devices.console[0].tty_device_path, '/dev/ttyS1')
        assert.equal(vm.virtio_devices.console[1].backend_type, 'sock server')
        assert.equal(vm.virtio_devices.console[1].sock_file_path, '/tmp/e2e-console-after.sock')
    })

    test('configures, reloads, and removes Virtio GPU displays', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared_launch_6user_vm')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await selectVMTab(driver, 'POST_STD_VM1')
        try {
            await clickAddControlByTitle(driver, 'Virtio GPU device')
            await waitUntil(async () => (await driver.findElements('.virtio_gpu')).length === 1, {
                message: 'a Virtio GPU device'
            })
            await setFormControlValue(driver, '.virtio_gpu select', 'Window')
            await waitUntil(async () => (await driver.findElements('.windowDisplay')).length === 1, {
                message: 'a Window GPU display'
            })
            await setFirstAvailableOption(driver, '.windowDisplay select')
            await setFormControlValue(driver, '.windowDisplay input', 0, 0)
            await setFormControlValue(driver, '.windowDisplay input', 0, 1)
            await clickToolInSet(driver, '.virtio_gpu_demo > div:has(> .ToolSet) > .ToolSet', 1)
            await waitUntil(async () => (await driver.findElements('.windowDisplay')).length === 2, {
                message: 'a second Window GPU display'
            })
            await setFirstAvailableOption(driver, '.windowDisplay select')
            await setFormControlValue(driver, '.windowDisplay input', 1920, 2)
            await setFormControlValue(driver, '.windowDisplay input', 1080, 3)
            await clickToolInSet(driver, '.virtio_gpu_demo > div:has(> .ToolSet) > .ToolSet', 0, 1)
            await waitUntil(async () => (await driver.findElements('.windowDisplay')).length === 1, {
                message: 'the second Window GPU display to be removed'
            })
            await clickToolInSet(driver, '.virtio_gpu_demo > div:has(> .ToolSet) > .ToolSet', 0)

            await setFormControlValue(driver, '.virtio_gpu_demo > .row select', 'Full screen')
            await setFirstAvailableOption(driver, '.virtio_gpu select')
            await clickToolInSet(driver, '.virtio_gpu_demo > div:has(> .ToolSet) > .ToolSet', 1)
            await waitUntil(async () => (await driver.findElements('.virtio_gpu select')).length === 3, {
                message: 'a second full-screen GPU display'
            })
            await setFirstAvailableOption(driver, '.virtio_gpu select')
            await clickToolInSet(driver, '.virtio_gpu_demo > div:has(> .ToolSet) > .ToolSet', 0, 1)
            await waitUntil(async () => (await driver.findElements('.virtio_gpu select')).length === 2, {
                message: 'the second full-screen GPU display to be removed'
            })
            await setFormControlValue(driver, '.virtio_gpu_demo > .row select', 'Window')

            let result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            await closeVisibleModal(driver)
            await backToWelcome(driver)
            await openWorkingFolder(driver)
            await selectVMTab(driver, 'POST_STD_VM1')
            let vm = (await currentScenarioData(driver)).vm.find(item => item.name === 'POST_STD_VM1')
            assert.equal(vm.virtio_devices.gpu[0].display_type, 'Window')
            assert.equal(vm.virtio_devices.gpu[0].displays.display.length, 1)
            assert.equal(String(vm.virtio_devices.gpu[0].displays.display[0].horizontal_offset), '0')
            assert.equal(String(vm.virtio_devices.gpu[0].displays.display[0].vertical_offset), '0')

            await clickWidgetTool(driver, '.virtio_gpu', 0)
            await waitUntil(async () => (await driver.findElements('.virtio_gpu')).length === 0, {
                message: 'the Virtio GPU device to be removed'
            })
            result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            await closeVisibleModal(driver)
            vm = (await currentScenarioData(driver)).vm.find(item => item.name === 'POST_STD_VM1')
            assert.equal(vm.virtio_devices.gpu?.length || 0, 0)
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'virtio-gpu-regression.png')).catch(() => {})
            console.error(`GPU diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            throw error
        }
    })

    test('updates IVSHMEM and vUART references and persists widget edits', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'whl-ipc-i5' && item.scenario === 'hybrid_rt_launch_1user_vm_waag')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        try {
            await selectVMTab(driver, 'POST_STD_VM1')
            await setNamedFormValue(driver, 'VM name', 'E2E_SHARED_VM')
            await waitUntil(async () => (await currentScenarioData(driver)).vm
                .some(vm => vm.name === 'E2E_SHARED_VM'), {message: 'the shared VM rename'})
            await selectVMTab(driver, 'Hypervisor')
            await waitUntil(async () => {
                const regions = (await currentScenarioData(driver)).hv.FEATURES.IVSHMEM.IVSHMEM_REGION
                return regions[0]?.IVSHMEM_VMS.IVSHMEM_VM
                    .some(vm => vm.VM_NAME === 'E2E_SHARED_VM')
            }, {message: 'the IVSHMEM rename propagation'})
            let scenario = await currentScenarioData(driver)
            assert.ok(scenario.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0].IVSHMEM_VMS.IVSHMEM_VM
                .some(vm => vm.VM_NAME === 'E2E_SHARED_VM'))

            await setNamedFormValue(driver, 'Region name', 'E2E_REGION')
            await clickToolInSet(driver, '.IVSH_REGION_CONTENT .ToolSet', 1)
            await waitUntil(async () =>
                (await driver.findElements('.IVSH_REGION_CONTENT .ToolSet')).length === 3, {
                message: 'a third IVSHMEM shared VM'
            })
            await clickIVSHMEMMinusForVM(driver, '')
            await waitUntil(async () =>
                (await currentScenarioData(driver)).hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0]
                    .IVSHMEM_VMS.IVSHMEM_VM.length === 2, {
                message: 'the empty IVSHMEM shared VM to be removed'
            })
            await clickIVSHMEMMinusForVM(driver, 'E2E_SHARED_VM')
            await clickWidgetTool(driver, '.IVSH_REGION', 1)
            await waitUntil(async () => (await driver.findElements('.IVSH_REGION')).length === 2, {
                message: 'a second IVSHMEM region'
            })
            await clickWidgetTool(driver, '.IVSH_REGION', 0, 1)
            await waitUntil(async () => (await driver.findElements('.IVSH_REGION')).length === 1, {
                message: 'the second IVSHMEM region to be removed'
            })
            scenario = await currentScenarioData(driver)
            assert.equal(scenario.hv.FEATURES.IVSHMEM.IVSHMEM_REGION.length, 1)
            assert.equal(scenario.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0].NAME, 'E2E_REGION')
            assert.deepEqual(scenario.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0]
                .IVSHMEM_VMS.IVSHMEM_VM.map(vm => vm.VM_NAME), ['PRE_RT_VM0', 'E2E_SHARED_VM'])

            await clickWidgetTool(driver, '.VUART_SETTING', 1)
            await waitUntil(async () => (await driver.findElements('.VUART_SETTING')).length === 2, {
                message: 'a second vUART connection'
            })
            await clickWidgetTool(driver, '.VUART_SETTING', 0, 1)
            await waitUntil(async () => (await driver.findElements('.VUART_SETTING')).length === 1, {
                message: 'the second vUART connection to be removed'
            })
            await setFormControlValue(driver, '.VUART_SETTING select', 'E2E_SHARED_VM', 0)
            await setFormControlValue(driver, '.VUART_SETTING select', 'PRE_RT_VM0', 1)
            await setFormControlValue(driver, '.VUART_SETTING select', 'pci')
            await waitUntil(async () => (await driver.findElements('.VUART_SETTING input')).length === 2, {
                message: 'PCI vUART BDF fields'
            })
            await setFormControlValue(driver, '.VUART_SETTING input', '00:08.0')
            await setFormControlValue(driver, '.VUART_SETTING input', '00:09.0')
            await setFormControlValue(driver, '.VUART_SETTING select', 'legacy')
            await setFormControlValue(driver, '.VUART_SETTING input', '0x2F8')
            await setFormControlValue(driver, '.VUART_SETTING input', '0x2F8')

            await selectVMTab(driver, 'PRE_RT_VM0')
            await setNamedFormValue(driver, 'VM name', 'E2E_PRE_RT')
            await waitUntil(async () => (await currentScenarioData(driver)).hv.vuart_connections
                .vuart_connection[0].endpoint[1].vm_name === 'E2E_PRE_RT', {
                message: 'the vUART endpoint rename propagation'
            }).catch(async error => {
                const scenario = await currentScenarioData(driver)
                console.error(`vUART rename state: ${JSON.stringify({
                    vms: scenario.vm.map(vm => ({name: vm.name, uid: vm.uid})),
                    endpoints: scenario.hv.vuart_connections?.vuart_connection?.[0]?.endpoint,
                })}`)
                throw error
            })

            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            await closeVisibleModal(driver)
            await backToWelcome(driver)
            await openWorkingFolder(driver)
            scenario = await currentScenarioData(driver)
            assert.equal(scenario.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0].NAME, 'E2E_REGION')
            assert.ok(scenario.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0].IVSHMEM_VMS.IVSHMEM_VM
                .some(vm => vm.VM_NAME === 'E2E_SHARED_VM'))
            assert.equal(scenario.hv.vuart_connections.vuart_connection.length, 1)
            assert.equal(scenario.hv.vuart_connections.vuart_connection[0].type, 'legacy')
            assert.equal(scenario.hv.vuart_connections.vuart_connection[0].endpoint[1].vm_name,
                'E2E_PRE_RT')

            await mockNativeDialogs(driver, {confirm: true})
            try {
                await selectVMTab(driver, 'E2E_SHARED_VM')
                await clickByText(driver, 'button', 'Delete VM')
                await waitUntil(async () => !(await currentScenarioData(driver)).vm
                    .some(vm => vm.name === 'E2E_SHARED_VM'), {
                    message: 'the shared VM and its references to be removed'
                })
                scenario = await currentScenarioData(driver)
                assert.equal(scenario.hv.FEATURES.IVSHMEM.IVSHMEM_REGION.length, 0)
                assert.equal(scenario.hv.vuart_connections.vuart_connection.length, 0)
                const deletionResult = await saveScenario(driver)
                assert.ok(deletionResult.body?.includes('All files successfully saved'), deletionResult.body)
                await closeVisibleModal(driver)
            } finally {
                await restoreNativeDialogs(driver)
            }
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'intervm-widgets-regression.png')).catch(() => {})
            console.error(`InterVM widget diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            throw error
        }
    })

    test('repairs an empty CPU affinity element through the VM form', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture, text => text
            .replace(/(<name>POST_STD_VM1<\/name>[\s\S]*?)<cpu_affinity>[\s\S]*?<\/cpu_affinity>/,
                '$1<cpu_affinity/>'))
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await selectVMTab(driver, 'POST_STD_VM1')
        await clickToolInSet(driver, '.cpu_affinity .ToolSet', 0)
        await waitUntil(async () => (await driver.findElements('.cpu_affinity select')).length > 0, {
            message: 'a new pCPU row for an empty affinity element'
        })
        await setFormControlValue(driver, '.cpu_affinity select', 0)
        const result = await saveScenario(driver)
        assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
        const scenarioXML = await fs.readFile(path.join(folder, 'scenario.xml'), 'utf8')
        assert.match(scenarioXML, /<name>POST_STD_VM1<\/name>[\s\S]*?<pcpu_id>0<\/pcpu_id>/)
        await closeVisibleModal(driver)
    })

    test('saves a Scenario with missing CAT CPU affinity and reports its validation errors', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'adl-asrock' && item.scenario === 'shared')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture, text => text
            .replace('<RDT_ENABLED>n</RDT_ENABLED>', '<RDT_ENABLED>y</RDT_ENABLED>')
            .replace(/(<name>POST_STD_VM1<\/name>[\s\S]*?)<cpu_affinity>[\s\S]*?<\/cpu_affinity>/, '$1'))
        const scenarioPath = path.join(folder, 'scenario.xml')
        const originalXML = await fs.readFile(scenarioPath, 'utf8')
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await selectVMTab(driver, 'Hypervisor')
        await driver.click(await driver.findElement('.aTab'))
        await waitUntil(async () => {
            const body = await driver.bodyText()
            return body.includes('VM POST_STD_VM1 has no CPU affinity setting') &&
                body.includes('Please set CPU affinity for all VMs')
        }, {message: 'the CAT CPU affinity diagnostic'})
        const result = await saveScenario(driver)
        assert.ok(result.body?.includes('Settings validate failed'), result.body)
        assert.ok(result.body?.includes('Scenario xml saved'), result.body)
        assert.ok(!result.body?.includes('Scenario xml save failed'), result.body)
        const savedXML = await fs.readFile(scenarioPath, 'utf8')
        assert.notEqual(savedXML, originalXML, 'The invalid Scenario must still be written')
        assert.match(savedXML, /<RDT_ENABLED>y<\/RDT_ENABLED>/)
        await assert.rejects(fs.access(path.join(folder, 'config_summary.rst')),
            'An invalid CAT Scenario must not generate a configuration summary')
        await closeVisibleModal(driver)
    })

    test('confirms CAT changes, applies cache defaults, and saves them', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'adl-asrock' && item.scenario === 'shared')
        const existingCacheRegion = `
            <CACHE_REGION>
              <CACHE_ALLOCATION>
                <CACHE_ID>0x0</CACHE_ID>
                <CACHE_LEVEL>3</CACHE_LEVEL>
                <POLICY><VM>ACRN_Service_VM</VM><VCPU>0</VCPU><TYPE>Unified</TYPE><CLOS_MASK>0x1fff</CLOS_MASK></POLICY>
                <POLICY><VM>POST_STD_VM1</VM><VCPU>0</VCPU><TYPE>Unified</TYPE><CLOS_MASK>0x1f</CLOS_MASK></POLICY>
                <POLICY><VM>POST_STD_VM2</VM><VCPU>0</VCPU><TYPE>Unified</TYPE><CLOS_MASK>0x1000</CLOS_MASK></POLICY>
                <POLICY><VM>POST_RT_VM1</VM><VCPU>0</VCPU><TYPE>Unified</TYPE><CLOS_MASK>0x0</CLOS_MASK></POLICY>
              </CACHE_ALLOCATION>
            </CACHE_REGION>`
        await stageFixture(temporaryRoot, historyDirectory, fixture,
            text => text.replace('</hv>', `${existingCacheRegion}</hv>`))
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await mockNativeDialogs(driver, {confirm: false})
        try {
            await clickByText(driver, '.TabAdd', 'Pre-launched VM')
            await waitUntil(async () => (await currentScenarioData(driver)).vm.length === 5, {
                message: 'a pre-launched VM for CAT affinity'
            })
            await setFormControlValue(driver, '.cpu_affinity select', 10, 0)
            await clickToolInSet(driver, '.cpu_affinity .ToolSet', 1)
            await setFormControlValue(driver, '.cpu_affinity select', 11, 1)
            await selectVMTab(driver, 'POST_RT_VM1')
            await setFormControlValue(driver, '.cpu_affinity select', 8, 0)
            await setFormControlValue(driver, '.cpu_affinity select', 9, 1)
            await selectVMTab(driver, 'POST_STD_VM1')
            await driver.click(await driver.findElement('.aTab'))
            await clickCheckboxByText(driver, 'VM Virtual Cache Allocation Tech')
            await setNamedFormValue(driver, 'Maximum virtual CLOS', 4)
            await waitUntil(async () => (await currentScenarioData(driver)).vm
                .find(vm => vm.name === 'POST_STD_VM1').virtual_cat_support === 'y', {
                message: 'VM VCAT support to be enabled'
            })
            await selectVMTab(driver, 'Hypervisor')
            await driver.click(await driver.findElement('.aTab'))
            await waitUntil(async () => (await driver.bodyText()).includes('Memory Isolation for Performance'), {
                message: 'CAT settings'
            })
            if ((await currentScenarioData(driver)).hv.FEATURES.RDT.RDT_ENABLED !== 'y') {
                await clickCheckboxByText(driver, 'Cache Allocation Technology')
                await waitUntil(async () =>
                    (await currentScenarioData(driver)).hv.FEATURES.RDT.RDT_ENABLED === 'y', {
                    message: 'CAT to be enabled'
                })
            }
            await waitUntil(async () => (await driver.findElements('.slider-handle')).length > 0, {
                timeout: 5000,
                message: `CAT allocation controls: ${JSON.stringify(await driver.executeScript(`
                    return {
                        regions: document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia?.state?.value?.scenario?.board?.CAT_INFO,
                        rdt: document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia?.state?.value?.scenario?.doc?.hv?.FEATURES?.RDT,
                        text: document.querySelector('.tabContent').innerText.slice(-1200)
                    };
                `))}`
            })
            await clickCheckboxByText(driver, 'Cache Allocation Technology')
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eConfirmMessages.length === 1'), {message: 'CAT disable confirmation'})
            assert.equal((await currentScenarioData(driver)).hv.FEATURES.RDT.RDT_ENABLED, 'y')
            assert.equal(await checkboxCheckedByText(driver, 'Cache Allocation Technology'), true)

            await setDialogResponses(driver, {confirm: true})
            await clickCheckboxByText(driver, 'Cache Allocation Technology')
            await waitUntil(async () =>
                (await currentScenarioData(driver)).hv.FEATURES.RDT.RDT_ENABLED === 'n', {
                message: 'CAT to be disabled'
            })
            await waitUntil(async () =>
                !(await checkboxCheckedByText(driver, 'Cache Allocation Technology')), {
                message: 'CAT checkbox to be unchecked in the rendered form'
            })
            assert.equal((await driver.findElements('.slider-handle')).length, 0)
            await clickCheckboxByText(driver, 'Code and Data Prioritization')
            await waitUntil(async () =>
                (await currentScenarioData(driver)).hv.FEATURES.RDT.CDP_ENABLED === 'y', {
                message: 'CDP to be enabled'
            })
            await clickCheckboxByText(driver, 'Code and Data Prioritization')
            await waitUntil(async () =>
                (await currentScenarioData(driver)).hv.FEATURES.RDT.CDP_ENABLED === 'n', {
                message: 'CDP to be disabled'
            })
            await waitUntil(async () =>
                !(await checkboxCheckedByText(driver, 'Code and Data Prioritization')), {
                message: 'CDP checkbox to be unchecked in the rendered form'
            })

            // Disabling the parent while CDP is enabled must clear both the
            // domain switches and the rendered controls, not just the store.
            await clickCheckboxByText(driver, 'Code and Data Prioritization')
            await waitUntil(async () =>
                (await currentScenarioData(driver)).hv.FEATURES.RDT.CDP_ENABLED === 'y', {
                message: 'CDP to be re-enabled with CAT'
            })
            await clickCheckboxByText(driver, 'Cache Allocation Technology')
            await waitUntil(async () => {
                const rdt = (await currentScenarioData(driver)).hv.FEATURES.RDT
                return rdt.RDT_ENABLED === 'n' && rdt.CDP_ENABLED === 'n'
            }, {message: 'CAT and CDP to be disabled together'})
            await waitUntil(async () =>
                !(await checkboxCheckedByText(driver, 'Cache Allocation Technology')) &&
                !(await checkboxCheckedByText(driver, 'Code and Data Prioritization')), {
                message: 'CAT and CDP checkboxes to be unchecked together'
            })
            await clickCheckboxByText(driver, 'Virtual Cache Allocation Technology')
            await waitUntil(async () =>
                (await currentScenarioData(driver)).hv.FEATURES.RDT.VCAT_ENABLED === 'y', {
                message: 'VCAT to be enabled'
            })
            await waitUntil(async () => (await driver.bodyText()).includes('Virtual CAT'), {
                message: 'the VM VCAT allocation policy'
            })
            await clickByText(driver, 'button', 'Apply basic real-time defaults')
            const upper = await driver.findElement('.slider-handle-upper')
            const lower = await driver.findElement('.slider-handle-lower')
            await driver.executeScript(`
                document.querySelector('.slider-handle-upper')?.scrollIntoView({block: 'center'});
            `)
            await driver.dragBy(upper, 60, 0)
            await driver.dragTo(upper, lower)
            await new Promise(resolve => setTimeout(resolve, 150))
            await driver.dragBy(upper, 40, 0)
            await driver.pressKeys([''])

            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            const saved = await currentScenarioData(driver)
            assert.equal(saved.hv.FEATURES.RDT.RDT_ENABLED, 'y')
            assert.equal(saved.hv.FEATURES.RDT.VCAT_ENABLED, 'y')
            const allocations = saved.hv.CACHE_REGION.CACHE_ALLOCATION
            assert.ok(allocations.some(allocation => allocation.POLICY
                .some(policy => policy.VM === 'POST_RT_VM1')))
            assert.ok(allocations.some(allocation => allocation.POLICY
                .some(policy => policy.VM === 'POST_STD_VM1')))
            await closeVisibleModal(driver)
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'cat-regression.png')).catch(() => {})
            console.error(`CAT diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            throw error
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('reports when real-time CAT policies exceed the cache capacity', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'adl-asrock' && item.scenario === 'shared')
        const affinity = `<cpu_affinity>${Array.from({length: 10}, () =>
            '<pcpu><pcpu_id>8</pcpu_id><real_time_vcpu>y</real_time_vcpu></pcpu>').join('')}</cpu_affinity>`
        await stageFixture(temporaryRoot, historyDirectory, fixture, text => text
            .replace(/(<name>POST_RT_VM1<\/name>[\s\S]*?)<cpu_affinity>[\s\S]*?<\/cpu_affinity>/,
                `$1${affinity}`))
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await selectVMTab(driver, 'Hypervisor')
        await driver.click(await driver.findElement('.aTab'))
        await mockNativeDialogs(driver, {confirm: true})
        try {
            await clickCheckboxByText(driver, 'Cache Allocation Technology')
            await waitUntil(async () => (await driver.findElements('.slider-handle')).length > 0, {
                message: 'CAT controls with excess real-time policies'
            })
            await clickByText(driver, 'button', 'Apply basic real-time defaults')
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eAlerts.length === 1'), {message: 'the CAT capacity alert'})
            const alerts = await driver.executeScript('return window.__e2eAlerts')
            assert.ok(alerts[0].includes('too many realtime cpu'), JSON.stringify(alerts))
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('initializes CAT controls for a new Scenario', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'adl-asrock' && item.scenario === 'shared')
        await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await expandAccordion(driver, '2. Create new or import an existing scenario')
        await clickByText(driver, 'button', 'Create Scenario')
        await waitUntil(async () =>
            (await driver.findElements('#my-modal.show')).length === 1, {
            message: 'the new Scenario overwrite dialog'
        })
        await closeVisibleModal(driver)
        await waitUntil(async () =>
            (await driver.findElements('#newScenarioModal.show')).length === 1, {
            message: 'the new Scenario template dialog'
        })
        await clickByText(driver, '#newScenarioModal label', 'Shared')
        await closeVisibleModal(driver)
        await waitUntil(async () => (await currentScenarioData(driver))?.vm?.length === 2, {
            message: 'the new Shared Scenario'
        })
        await selectVMTab(driver, 'Hypervisor')
        await driver.click(await driver.findElement('.aTab'))
        await waitUntil(async () => (await driver.bodyText()).includes('Memory Isolation for Performance'), {
            message: 'CAT defaults for the new Scenario'
        })
        const rdt = (await currentScenarioData(driver)).hv.FEATURES.RDT
        assert.deepEqual(rdt, {RDT_ENABLED: 'n', CDP_ENABLED: 'n', VCAT_ENABLED: 'n'})
        await clickCheckboxByText(driver, 'Cache Allocation Technology')
        await waitUntil(async () =>
            (await currentScenarioData(driver)).hv.FEATURES.RDT.RDT_ENABLED === 'y', {
            message: 'CAT to be enabled for the new Scenario'
        })
        await waitUntil(async () => (await driver.findElements('.slider-handle')).length > 0, {
            message: 'CAT allocation controls without a real-time VM'
        })
        await clickByText(driver, 'button', 'Apply basic real-time defaults')
    })

    test('normalizes incompatible CAT switches and reports unsupported CDP on save', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'adl-asrock' && item.scenario === 'shared')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture, text => text
            .replace('<CDP_ENABLED>n</CDP_ENABLED>', '<CDP_ENABLED>y</CDP_ENABLED>')
            .replace('<VCAT_ENABLED>n</VCAT_ENABLED>', '<VCAT_ENABLED>y</VCAT_ENABLED>'))
        const scenarioPath = path.join(folder, 'scenario.xml')
        const summaryPath = path.join(folder, 'config_summary.rst')
        const originalXML = await fs.readFile(scenarioPath, 'utf8')
        const previousSummary = 'Previous valid configuration summary\n'
        await fs.writeFile(summaryPath, previousSummary)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await selectVMTab(driver, 'Hypervisor')
        await driver.click(await driver.findElement('.aTab'))
        await waitUntil(async () => {
            const rdt = (await currentScenarioData(driver)).hv.FEATURES.RDT
            return rdt.RDT_ENABLED === 'y' && rdt.CDP_ENABLED === 'y' && rdt.VCAT_ENABLED === 'n'
        }, {message: 'incompatible CAT switches to be normalized'})
        await waitUntil(async () => (await driver.findElements('.slider-handle')).length > 0, {
            message: 'Code and Data CAT allocation controls'
        })
        assert.ok((await driver.bodyText()).includes('_Code'))
        assert.ok((await driver.bodyText()).includes('_Data'))
        await clickByText(driver, 'button', 'Apply basic real-time defaults')
        const result = await saveScenario(driver)
        assert.ok(result.body?.includes('Settings validate failed'), result.body)
        assert.ok(result.body?.includes('Scenario xml saved'), result.body)
        assert.ok(!result.body?.includes('Scenario xml save failed'), result.body)
        assert.ok((await driver.bodyText()).includes('Code and Data Prioritization can only be opened'))
        const savedXML = await fs.readFile(scenarioPath, 'utf8')
        assert.notEqual(savedXML, originalXML, 'The rejected CDP configuration must still be saved')
        assert.match(savedXML, /<CDP_ENABLED>y<\/CDP_ENABLED>/)
        assert.equal(await fs.readFile(summaryPath, 'utf8'), previousSummary,
            'An invalid CDP Scenario must not update an existing configuration summary')
        await closeVisibleModal(driver)
    })

    for (const fixture of bundledFixtures) {
        test(`round-trips bundled ${fixture.board}/${fixture.scenario}.xml`, async () => {
            let loaded
            let expected
            let actual
            const artifactBase = `${fixture.board}-${fixture.scenario}`.replace(/[^a-zA-Z0-9_.-]/g, '_')
            try {
                await stageFixture(temporaryRoot, historyDirectory, fixture)
                await backToWelcome(driver)
                await openWorkingFolder(driver)
                loaded = await currentScenarioData(driver)
                assert.ok(loaded, 'Loaded scenario data is unavailable')

                const result = await saveScenario(driver)
                assert.equal(result.alert, undefined, `Bundled Scenario was rejected: ${result.alert}`)
                assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
                expected = await currentScenarioData(driver)
                assert.ok(expected, 'Saved scenario data is unavailable')
                assertScenarioDataPreserved(expected, loaded)

                await closeVisibleModal(driver)
                await backToWelcome(driver)
                await openWorkingFolder(driver)
                actual = await currentScenarioData(driver)
                assert.deepEqual(actual, expected,
                    'Saved XML did not reload to semantically equivalent scenario data')
            } catch (error) {
                preserveTemporaryRoot = true
                if (expected) {
                    await fs.writeFile(path.join(artifacts, `${artifactBase}-expected.json`),
                        JSON.stringify(expected, null, 2))
                }
                if (actual) {
                    await fs.writeFile(path.join(artifacts, `${artifactBase}-actual.json`),
                        JSON.stringify(actual, null, 2))
                }
                await driver.screenshot(path.join(artifacts, `${artifactBase}-regression.png`)).catch(() => {})
                throw error
            }
        })
    }

    // Drive the real save path from an empty working folder: import the Board
    // and the Scenario through the UI, save, and compare the written artifacts
    // with the engine golden files. config_summary.rst and launch_*.sh must be
    // byte-identical. scenario.xml is compared semantically because the golden
    // file is the engine's populateDefaultValues output, which keeps the raw
    // sample's formatting, appends defaults at the end of each parent, and
    // keeps empty elements, while the application rebuilds the XML from its
    // JSON document with its own serializer (convertScenarioToXML): XML
    // declaration, two-space indentation, JSON key order, and no empty
    // elements. See normalizeXMLTree for the equivalences applied.
    for (const goldenCase of ['shared', 'hybrid']) {
        test(`imports generic_board/${goldenCase}.xml and saves the golden artifacts`, async () => {
            const fixture = bundledFixtures.find(item =>
                item.board === 'generic_board' && item.scenario === goldenCase)
            assert.ok(fixture, `The generic_board/${goldenCase}.xml fixture is missing`)
            const goldenDirectory = path.join(goldenArtifactRoot, 'generic_board', goldenCase)
            const folder = path.join(temporaryRoot, `golden-${goldenCase}`)
            await fs.rm(folder, {recursive: true, force: true})
            await fs.mkdir(folder, {recursive: true})
            await resetHistory(driver)
            await backToWelcome(driver)
            await mockNativeDialogs(driver, {open: folder, confirm: true})
            try {
                const form = await welcomeForm(driver, 'Start a new configuration')
                await clickByTextWithin(driver, form, 'a', 'Browse for folder')
                const input = await driver.findElementWithin(form, 'input[type="text"]')
                await waitUntil(async () =>
                    await driver.property(input, 'value') === folder + path.sep, {
                    message: 'the browsed golden working folder to be selected'
                })
                await clickByTextWithin(driver, form, 'button', 'Use this Folder')
                await waitUntil(async () =>
                    (await driver.bodyText()).includes('No board information has been imported yet.'), {
                    timeout: 60000,
                    message: 'the new configuration route'
                })

                await setDialogResponses(driver, {open: fixture.boardPath, confirm: true})
                const browsedBoardSelected = async () => driver.executeScript(`
                    return Array.from(document.querySelectorAll('select.form-select'))
                        .some(select => select.value === arguments[0]);
                `, [fixture.boardPath])
                await waitUntil(async () => {
                    if (await browsedBoardSelected()) {
                        return true
                    }
                    await clickByText(driver, 'a', 'Browse for file')
                    return waitUntil(browsedBoardSelected, {
                        timeout: 5000,
                        message: 'the browsed Board to be selected'
                    }).then(() => true).catch(() => false)
                }, {timeout: 30000, message: 'the browsed Board to be selected'})
                await clickByText(driver, 'button', 'Import Board File')
                await waitUntil(async () => (await driver.bodyText())
                    .includes(`Current Board: ${folder}${path.sep}generic_board.board.xml`), {
                    timeout: 60000,
                    message: 'the generic_board Board to import'
                })

                await setDialogResponses(driver, {open: fixture.scenarioPath, confirm: true})
                await clickByText(driver, 'a', 'Browse for scenario file')
                await waitUntil(async () => await driver.executeScript(`
                    return Array.from(document.querySelectorAll('select.form-select'))
                        .some(select => select.value === arguments[0]);
                `, [fixture.scenarioPath]), {message: 'the browsed Scenario to be selected'})
                await clickByText(driver, 'button', 'Import Scenario')
                const alerts = await waitUntil(async () => {
                    const current = await driver.executeScript('return window.__e2eAlerts')
                    return current.some(message => message.includes(fixture.scenarioPath)) && current
                }, {timeout: 60000, message: 'the Scenario import success alert'})
                assert.ok(alerts.some(message =>
                    message === `Scenario ${fixture.scenarioPath} loaded success!`), JSON.stringify(alerts))

                const result = await saveScenario(driver)
                assert.equal(result.alert, undefined, `The golden Scenario was rejected: ${result.alert}`)
                assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
                await closeVisibleModal(driver)

                assert.ok((await fs.readFile(path.join(folder, 'config_summary.rst')))
                    .equals(await fs.readFile(path.join(goldenDirectory, 'config_summary.rst'))),
                'config_summary.rst differs from the golden file')
                const expectedLaunchScripts = await launchScriptNames(path.join(goldenDirectory, 'launch'))
                assert.ok(expectedLaunchScripts.length > 0, 'The golden case has no launch scripts')
                assert.deepEqual(await launchScriptNames(folder), expectedLaunchScripts)
                for (const script of expectedLaunchScripts) {
                    assert.ok((await fs.readFile(path.join(folder, script)))
                        .equals(await fs.readFile(path.join(goldenDirectory, 'launch', script))),
                    `${script} differs from the golden file`)
                }

                const expectedScenario = await canonicalXML(driver,
                    await fs.readFile(path.join(goldenDirectory, 'scenario.xml'), 'utf8'),
                    'The golden scenario.xml')
                const actualScenario = await canonicalXML(driver,
                    await fs.readFile(path.join(folder, 'scenario.xml'), 'utf8'),
                    'The saved scenario.xml')
                assert.equal(firstXMLDifference(expectedScenario, actualScenario), null,
                    'The saved scenario.xml differs semantically from the golden file')
            } catch (error) {
                preserveTemporaryRoot = true
                await driver.screenshot(path.join(artifacts, `golden-${goldenCase}-regression.png`))
                    .catch(() => {})
                console.error(`Golden save diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
                throw error
            } finally {
                await restoreNativeDialogs(driver)
            }
        })
    }

    test('saves a loadable Scenario with duplicate VM names and reports the error', async () => {
        const source = bundledFixtures.find(fixture =>
            fixture.board === 'nuc11tnbi5' && fixture.scenario === 'hybrid_launch_2user_vm')
        assert.ok(source, 'The duplicate-name test fixture is missing')
        const fixture = {...source, scenario: 'duplicate-vm-name'}
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture, scenarioXML => {
            const invalidXML = scenarioXML.replace(
                '<name>POST_STD_VM2</name>', '<name>POST_STD_VM1</name>')
            assert.notEqual(invalidXML, scenarioXML, 'Failed to construct the invalid Scenario')
            return invalidXML
        })
        const scenarioPath = path.join(folder, 'scenario.xml')
        const originalXML = await fs.readFile(scenarioPath, 'utf8')
        await backToWelcome(driver)
        await openWorkingFolder(driver)

        const result = await saveScenario(driver)
        assert.ok(result.body?.includes('Multiple VMs have the same name: POST_STD_VM1'),
            `Expected a visible duplicate-name validation error, got: ${JSON.stringify(result)}`)
        assert.ok(result.body?.includes('Scenario xml saved'), result.body)
        assert.ok(result.body?.includes('Settings validate failed'), result.body)
        assert.ok(!result.body?.includes('Scenario xml save failed'), result.body)
        assert.notEqual(await fs.readFile(scenarioPath, 'utf8'), originalXML,
            'The duplicate-name Scenario must still be written')
        await assert.rejects(fs.access(path.join(folder, 'config_summary.rst')),
            'A duplicate-name Scenario must not generate a configuration summary')
        await closeVisibleModal(driver)
    })

    test('selects non-default recent working folders and scenarios', async () => {
        const shared = bundledFixtures.find(fixture =>
            fixture.board === 'nuc11tnbi5' && fixture.scenario === 'shared')
        const partitioned = bundledFixtures.find(fixture =>
            fixture.board === 'nuc11tnbi5' && fixture.scenario === 'partitioned')
        const alternate = bundledFixtures.find(fixture =>
            fixture.board === 'nuc11tnbi5' && fixture.scenario === 'shared_launch_6user_vm')
        const folderA = await stageFixture(temporaryRoot, historyDirectory, shared)
        const folderB = await stageFixture(temporaryRoot, historyDirectory, partitioned)
        const scenarioOne = path.join(temporaryRoot, 'recent-partitioned.xml')
        const scenarioTwo = path.join(temporaryRoot, 'recent-shared6.xml')
        await fs.writeFile(scenarioOne, await readBundledXML(partitioned.scenarioPath))
        await fs.writeFile(scenarioTwo, await readBundledXML(alternate.scenarioPath))
        await mockNativeDialogs(driver, {open: null, confirm: true})
        try {
            await backToWelcome(driver)
            for (const folder of [folderA, folderB]) {
                await setDialogResponses(driver, {open: folder.slice(0, -1), confirm: true})
                const form = await welcomeForm(driver, 'Use an existing configuration')
                await clickByTextWithin(driver, form, 'a', 'Browse for folder')
                const select = await driver.findElementWithin(form, 'select')
                await waitUntil(async () => await driver.property(select, 'value') === folder, {
                    message: `the browsed folder ${folder} to become the recent selection`
                })
            }
            // folderB is newest; explicitly choose the older folderA.
            await selectOptionByValue(driver, folderA)
            const form = await welcomeForm(driver, 'Use an existing configuration')
            assert.equal(await driver.property(await driver.findElementWithin(form, 'select'), 'value'),
                folderA)
            await clickByTextWithin(driver, form, 'button', 'Open Folder')
            await waitUntil(async () => (await driver.bodyText()).includes(`Working folder: ${folderA}`), {
                timeout: 60000,
                message: 'the explicitly selected recent working folder to open'
            })
            await waitUntil(async () => await currentScenarioData(driver) !== null, {
                timeout: 60000,
                message: 'the recent folder Scenario to load'
            })
            assert.match(await driver.bodyText(), /POST_STD_VM1/)

            await expandAccordion(driver, '2. Create new or import an existing scenario')
            for (const scenario of [scenarioOne, scenarioTwo]) {
                await setDialogResponses(driver, {open: scenario, confirm: true})
                await clickByText(driver, 'a', 'Browse for scenario file')
                await waitUntil(async () => await driver.executeScript(`
                    return Array.from(document.querySelectorAll('select.form-select'))
                        .some(select => select.value === arguments[0]);
                `, [scenario]), {message: `${scenario} to be selected`})
            }
            // scenarioTwo is newest; explicitly choose scenarioOne and import it.
            await selectOptionByValue(driver, scenarioOne)
            await clickByText(driver, 'button', 'Import Scenario')
            await waitUntil(async () =>
                (await driver.findElements('#my-modal.show')).length === 1, {
                message: 'the Scenario overwrite dialog'
            })
            await closeVisibleModal(driver)
            await waitUntil(async () => {
                const scenario = await currentScenarioData(driver)
                return scenario?.vm?.length === 2 &&
                    scenario.vm.every(vm =>
                        vm.load_order === 'PRE_LAUNCHED_VM' || vm.load_order === 'SERVICE_VM')
            }, {timeout: 60000, message: 'the explicitly selected recent Scenario to load'})
            // The success alert follows the asynchronous initial validation.
            const alerts = await waitUntil(async () => {
                const current = await driver.executeScript('return window.__e2eAlerts')
                return current.some(message => message.includes(scenarioOne)) && current
            }, {message: 'the explicitly selected Scenario import alert'})
            assert.ok(alerts.some(message => message.includes(scenarioOne)), JSON.stringify(alerts))
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('ignores a stale recent-working-folder history response', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        await stageFixture(temporaryRoot, historyDirectory, fixture)
        const newerFolder = path.join(temporaryRoot, 'newer-working-folder')
        await fs.mkdir(newerFolder, {recursive: true})
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await mockNativeDialogs(driver, {open: newerFolder, confirm: true})
        try {
            await driver.executeScript(`
                const previousFetch = window.fetch;
                window.__e2eWorkingFolderTransport = previousFetch;
                window.__e2eWorkingFolderDelayed = false;
                window.__e2eWorkingFolderCompleted = false;
                window.fetch = async (input, init) => {
                    const url = typeof input === 'string' ? input : input.url;
                    const command = url.startsWith('ipc://localhost/')
                        ? decodeURIComponent(url.slice('ipc://localhost/'.length)) : '';
                    const args = command === 'get_history' ? JSON.parse(init.body || '{}') : null;
                    if (args?.historyType === 'WorkingFolder' &&
                        !window.__e2eWorkingFolderDelayed) {
                        window.__e2eWorkingFolderDelayed = true;
                        const response = await previousFetch(input, init);
                        await new Promise(resolve => setTimeout(resolve, 1500));
                        window.__e2eWorkingFolderCompleted = true;
                        return response;
                    }
                    return previousFetch(input, init);
                };
            `)
            // Remounting Welcome starts the delayed first history load.
            await backToWelcome(driver)
            const form = await welcomeForm(driver, 'Use an existing configuration')
            await clickByTextWithin(driver, form, 'a', 'Browse for folder')
            const select = await driver.findElementWithin(form, 'select')
            await waitUntil(async () =>
                await driver.property(select, 'value') === newerFolder + path.sep, {
                message: 'the browsed working folder to become the recent selection'
            })
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eWorkingFolderCompleted === true'), {
                timeout: 10000,
                message: 'the delayed first history response to complete'
            })
            assert.equal(await driver.property(select, 'value'), newerFolder + path.sep,
                'A stale working-folder history response replaced the newer selection')
        } finally {
            await driver.executeScript(`
                if (window.__e2eWorkingFolderTransport) {
                    window.fetch = window.__e2eWorkingFolderTransport;
                }
            `)
            await restoreNativeDialogs(driver)
        }
    })

    test('guards re-entrant Board imports and cancelled Board pickers', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const cfl = bundledFixtures.find(item => item.board === 'cfl-k700-i7')
        const emptyFolder = path.join(temporaryRoot, 'empty-board-folder') + path.sep
        await fs.mkdir(emptyFolder, {recursive: true})
        const secondBoard = path.join(temporaryRoot, 'recent-cfl.board.xml')
        await fs.writeFile(secondBoard, await readBundledXML(cfl.boardPath))
        await backToWelcome(driver)
        await mockNativeDialogs(driver, {open: emptyFolder.slice(0, -1), confirm: true})
        try {
            const form = await welcomeForm(driver, 'Use an existing configuration')
            await clickByTextWithin(driver, form, 'a', 'Browse for folder')
            await waitUntil(async () => await driver.executeScript(`
                const select = Array.from(document.querySelectorAll('select'))
                    .find(candidate => Array.from(candidate.options)
                        .some(option => option.value === arguments[0]));
                return select?.value === arguments[0];
            `, [emptyFolder]), {message: 'the empty working folder to be selected'})
            await clickByTextWithin(driver, form, 'button', 'Open Folder')
            await waitUntil(async () =>
                (await driver.bodyText()).includes(`Working folder: ${emptyFolder}`), {
                timeout: 60000,
                message: 'the empty configuration to open'
            })
            await expandAccordion(driver, '1. Import a board configuration file')
            await waitUntil(async () =>
                (await driver.bodyText()).includes('No board information has been imported yet.'), {
                timeout: 30000,
                message: 'the empty Board state'
            })
            for (const board of [fixture.boardPath, secondBoard]) {
                await setDialogResponses(driver, {open: board, confirm: true})
                await clickByText(driver, 'a', 'Browse for file')
                await waitUntil(async () => await driver.executeScript(`
                    return Array.from(document.querySelectorAll('select.form-select'))
                        .some(select => select.value === arguments[0]);
                `, [board]), {message: `the browsed board ${board} to be selected`})
            }
            const dialogTitles = await driver.executeScript(
                'return window.__TAURI_INTERNALS__.invoke("e2e_dialog_open_count")')
            await selectOptionByValue(driver, fixture.boardPath)
            await installDelayedReads(driver, [fixture.boardPath], 1500)
            await driver.executeScript(`
                const button = Array.from(document.querySelectorAll('button'))
                    .find(item => item.textContent.includes('Import Board File'));
                if (button) {
                    button.click();
                    button.click();
                }
            `)
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eSlowReadsStarted.includes(arguments[0])',
                [fixture.boardPath]), {message: 'the delayed board read to start'})
            await clickByText(driver, 'a', 'Browse for file')
            assert.equal(
                await driver.executeScript(
                    'return window.__TAURI_INTERNALS__.invoke("e2e_dialog_open_count")'),
                dialogTitles,
                'Browse for file must be ignored while a Board import is in flight')
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eSlowReadsCompleted.includes(arguments[0])',
                [fixture.boardPath]), {timeout: 15000, message: 'the delayed board read to finish'})
            await waitUntil(async () =>
                (await driver.bodyText()).includes('Current file: nuc11tnbi5.board.xml'), {
                timeout: 30000,
                message: 'the imported Board to become current'
            })
            assert.equal(await driver.executeScript('return window.__e2eSlowReadsStarted.length'), 1,
                'A re-entrant Board import must not start a second read')
            assert.deepEqual(await driver.executeScript('return window.__e2eAlerts'), [])
            await fs.access(path.join(emptyFolder, 'nuc11tnbi5.board.xml'))
            await waitUntil(async () => {
                const buttons = await driver.findElements('button')
                for (const button of buttons) {
                    if ((await driver.text(button)).toLowerCase()
                        .includes('use a different board')) {
                        return !(await driver.property(button, 'disabled'))
                    }
                }
                return false
            }, {message: 'the Board import control to become usable again'})
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'board-guard-regression.png')).catch(() => {})
            console.error(`Board guard diagnostics: ${JSON.stringify({
                body: await driver.bodyText().catch(() => null),
                alerts: await driver.executeScript('return window.__e2eAlerts').catch(() => null),
                dialogs: await driver.executeScript(
                    'return window.__TAURI_INTERNALS__.invoke("e2e_dialog_open_count")')
                    .catch(() => null),
                diagnostics: await diagnosticMessages(driver).catch(() => null),
            })}`)
            throw error
        } finally {
            await restoreDelayedReads(driver)
            await restoreNativeDialogs(driver)
        }
    })

    test('discards a Board read superseded by a Scenario import', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const cfl = bundledFixtures.find(item => item.board === 'cfl-k700-i7')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        // This working folder is reused by every case with the same fixture, and
        // an earlier case may already have imported a cfl-k700-i7 board into it.
        // Clear that name so the assertion below can only observe this stale read.
        await fs.rm(path.join(folder, 'cfl-k700-i7.board.xml'), {force: true})
        const slowBoard = path.join(temporaryRoot, 'slow-cfl.board.xml')
        await fs.writeFile(slowBoard, await readBundledXML(cfl.boardPath))
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await mockNativeDialogs(driver, {open: slowBoard, confirm: true})
        try {
            await expandAccordion(driver, '1. Import a board configuration file')
            // Opening an existing configuration normally auto-imports its Board.
            // If that did not happen, use the same Import control a user would.
            const boardImported = async () =>
                (await driver.bodyText()).includes('Current Board:')
            if (!await boardImported()) {
                await driver.executeScript(`
                    const button = Array.from(document.querySelectorAll('button'))
                        .find(item => item.textContent.includes('Import Board File'));
                    button?.click();
                `)
            }
            await waitUntil(boardImported, {
                timeout: 30000,
                message: 'the seeded Board to finish importing'
            })
            // The seeded Board already occupies the Board picker, which is the
            // state a user reaches after opening an existing configuration.
            await installDelayedReads(driver, [slowBoard], 4000)
            await clickByText(driver, 'button', 'Use a Different Board')
            await waitUntil(async () =>
                (await driver.findElements('.modal.show')).length === 1, {
                message: 'the Board overwrite dialog'
            })
            await closeVisibleModal(driver)
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eSlowReadsStarted.includes(arguments[0])', [slowBoard]), {
                message: 'the delayed replacement board read to start'
            })
            await expandAccordion(driver, '2. Create new or import an existing scenario')
            await clickByText(driver, 'button', 'Import Scenario')
            await waitUntil(async () =>
                (await driver.findElements('#my-modal.show')).length === 1, {
                message: 'the Scenario overwrite dialog'
            })
            await closeVisibleModal(driver)
            await waitUntil(async () => await driver.executeScript(`
                return (window.__e2eAlerts || [])
                    .some(message => message.includes('loaded success!'));
            `), {timeout: 30000, message: 'the newer Scenario import to finish'})
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eSlowReadsCompleted.includes(arguments[0])', [slowBoard]), {
                timeout: 15000,
                message: 'the stale board read to finish'
            })
            // Let the guarded import path settle so a leaked write cannot land
            // between the completion flag and the assertions below.
            await new Promise(resolve => setTimeout(resolve, 500))
            assert.match(await driver.bodyText(), /Current file: nuc11tnbi5\.board\.xml/)
            await assert.rejects(fs.access(path.join(folder, 'cfl-k700-i7.board.xml')),
                'A stale Board read must not be written into the working folder')
            const alerts = await driver.executeScript('return window.__e2eAlerts')
            assert.ok(!alerts.some(message => message.includes(slowBoard)), JSON.stringify(alerts))
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'stale-board-regression.png')).catch(() => {})
            console.error(`Stale Board diagnostics: ${JSON.stringify({
                body: await driver.bodyText().catch(() => null),
                alerts: await driver.executeScript('return window.__e2eAlerts').catch(() => null),
                diagnostics: await diagnosticMessages(driver).catch(() => null),
            })}`)
            throw error
        } finally {
            await restoreDelayedReads(driver)
            await restoreNativeDialogs(driver)
        }
    })

    test('discards a malformed Board read superseded by a Scenario import', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        const malformedBoard = path.join(temporaryRoot, 'slow-invalid.board.xml')
        await fs.writeFile(malformedBoard, '<acrn-config><board>')
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await mockNativeDialogs(driver, {open: malformedBoard, confirm: true})
        try {
            await expandAccordion(driver, '1. Import a board configuration file')
            // Opening an existing configuration normally auto-imports its Board.
            // If that did not happen, use the same Import control a user would.
            const boardImported = async () =>
                (await driver.bodyText()).includes('Current Board:')
            if (!await boardImported()) {
                await driver.executeScript(`
                    const button = Array.from(document.querySelectorAll('button'))
                        .find(item => item.textContent.includes('Import Board File'));
                    button?.click();
                `)
            }
            await waitUntil(boardImported, {
                timeout: 30000,
                message: 'the seeded Board to finish importing'
            })
            await installDelayedReads(driver, [malformedBoard], 4000)
            await clickByText(driver, 'button', 'Use a Different Board')
            await waitUntil(async () =>
                (await driver.findElements('.modal.show')).length === 1, {
                message: 'the Board overwrite dialog'
            })
            await closeVisibleModal(driver)
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eSlowReadsStarted.includes(arguments[0])', [malformedBoard]), {
                message: 'the delayed malformed board read to start'
            })
            await expandAccordion(driver, '2. Create new or import an existing scenario')
            const overwriteDialogVisible = async () =>
                (await driver.findElements('#my-modal.show')).length === 1
            // A WebDriver click can be lost while the Board import is being
            // torn down. Re-issue the same user action until the overwrite
            // dialog, which is the deterministic outcome of this state, opens.
            await waitUntil(async () => {
                if (await overwriteDialogVisible()) {
                    return true
                }
                await clickByText(driver, 'button', 'Import Scenario')
                return waitUntil(overwriteDialogVisible, {
                    timeout: 5000,
                    message: 'the Scenario overwrite dialog'
                }).then(() => true).catch(() => false)
            }, {message: 'the Scenario overwrite dialog'})
            await closeVisibleModal(driver)
            await waitUntil(async () => await driver.executeScript(`
                return (window.__e2eAlerts || [])
                    .some(message => message.includes('loaded success!'));
            `), {timeout: 30000, message: 'the newer Scenario import to finish'})
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eSlowReadsCompleted.includes(arguments[0])',
                [malformedBoard]), {
                timeout: 15000,
                message: 'the stale malformed board read to finish'
            })
            const alerts = await driver.executeScript('return window.__e2eAlerts')
            assert.ok(!alerts.some(message => message.includes(malformedBoard)),
                JSON.stringify(alerts))
            assert.match(await driver.bodyText(), /Current file: nuc11tnbi5\.board\.xml/)
            await assert.rejects(fs.access(path.join(folder, 'slow-invalid.board.xml')),
                'A stale malformed Board read must not be written into the working folder')
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'stale-malformed-board.png')).catch(() => {})
            console.error(`Stale malformed Board diagnostics: ${JSON.stringify({
                body: await driver.bodyText().catch(() => null),
                alerts: await driver.executeScript('return window.__e2eAlerts').catch(() => null),
                diagnostics: await diagnosticMessages(driver).catch(() => null),
            })}`)
            throw error
        } finally {
            await restoreDelayedReads(driver)
            await restoreNativeDialogs(driver)
        }
    })

    test('keeps Board import working when history cannot be persisted', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const emptyFolder = path.join(temporaryRoot, 'readonly-history-folder') + path.sep
        await fs.mkdir(emptyFolder, {recursive: true})
        await backToWelcome(driver)
        await mockNativeDialogs(driver, {open: emptyFolder.slice(0, -1), confirm: true})
        try {
            const form = await welcomeForm(driver, 'Use an existing configuration')
            await clickByTextWithin(driver, form, 'a', 'Browse for folder')
            await waitUntil(async () => await driver.executeScript(`
                const select = Array.from(document.querySelectorAll('select'))
                    .find(candidate => Array.from(candidate.options)
                        .some(option => option.value === arguments[0]));
                return select?.value === arguments[0];
            `, [emptyFolder]), {message: 'the read-only-history folder to be selected'})
            await clickByTextWithin(driver, form, 'button', 'Open Folder')
            await waitUntil(async () =>
                (await driver.bodyText()).includes(`Working folder: ${emptyFolder}`), {
                timeout: 60000,
                message: 'the empty configuration to open'
            })
            await expandAccordion(driver, '1. Import a board configuration file')
            await waitUntil(async () =>
                (await driver.bodyText()).includes('No board information has been imported yet.'), {
                timeout: 30000,
                message: 'the empty Board state'
            })
            await setDialogResponses(driver, {open: fixture.boardPath, confirm: true})
            await clickByText(driver, 'a', 'Browse for file')
            await waitUntil(async () => await driver.executeScript(`
                return Array.from(document.querySelectorAll('select.form-select'))
                    .some(select => select.value === arguments[0]);
            `, [fixture.boardPath]), {message: 'the recent board to be selected'})
            await fs.chmod(historyDirectory, 0o500)
            await clickByText(driver, 'button', 'Import Board File')
            await waitUntil(async () =>
                (await driver.bodyText()).includes('Current file: nuc11tnbi5.board.xml'), {
                timeout: 60000,
                message: 'the Board import to succeed despite the history failure'
            })
            await waitUntil(async () => (await diagnosticMessages(driver)).some(message =>
                message.includes('Board imported, but its history could not be saved')), {
                timeout: 10000,
                message: 'the Board history warning'
            })
            await fs.access(path.join(emptyFolder, 'nuc11tnbi5.board.xml'))
        } finally {
            await fs.chmod(historyDirectory, 0o700).catch(() => {})
            await restoreNativeDialogs(driver)
        }
    })

    test('keeps references while a VM name is transiently cleared and renamed', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'whl-ipc-i5' && item.scenario === 'hybrid_rt_launch_1user_vm_waag')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolderWithSchema(driver)
        const referenceText = scenario => JSON.stringify({
            ivshmem: scenario.hv.FEATURES?.IVSHMEM?.IVSHMEM_REGION,
            vuart: scenario.hv.vuart_connections?.vuart_connection,
            cache: scenario.hv.CACHE_REGION,
        })
        try {
            await selectVMTab(driver, 'PRE_RT_VM0')
            await waitUntil(async () => await driver.executeScript(`
                return Array.from(document.querySelectorAll('.tabContent label'))
                    .some(label => label.textContent.trim().toLowerCase()
                        .startsWith('vm name'));
            `), {message: 'the VM name field'})
            assert.ok(referenceText(await currentScenarioData(driver)).includes('"PRE_RT_VM0"'),
                'the fixture must reference the VM before the edit')

            await setNamedFormValue(driver, 'VM name', '')
            await new Promise(resolve => setTimeout(resolve, 1000))
            assert.ok(referenceText(await currentScenarioData(driver)).includes('"PRE_RT_VM0"'),
                'a transient empty name must not delete InterVM references')

            await setNamedFormValue(driver, 'VM name', 'PRE_RT_VM0_NEW')
            await waitUntil(async () => {
                const scenario = await currentScenarioData(driver)
                return scenario && scenario.vm.some(vm => vm.name === 'PRE_RT_VM0_NEW')
            }, {message: 'the renamed VM to reach the Scenario'})
            const renamed = referenceText(await currentScenarioData(driver))
            assert.ok(renamed.includes('"PRE_RT_VM0_NEW"'),
                'typing a new name must rename the remembered references')
            assert.ok(!renamed.includes('"PRE_RT_VM0"'),
                'the old VM name must be gone from every reference')

            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved') ||
                result.body?.includes('Scenario xml saved'), JSON.stringify(result))
            const scenarioXML = await fs.readFile(path.join(folder, 'scenario.xml'), 'utf8')
            assert.match(scenarioXML, /PRE_RT_VM0_NEW/)
            assert.doesNotMatch(scenarioXML, /PRE_RT_VM0(?!_NEW)/)
            assert.doesNotMatch(scenarioXML, /VM_UID|<uid>/,
                'runtime uids must never be serialized into scenario.xml')
            await closeVisibleModal(driver)
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'empty-vm-name-regression.png')).catch(() => {})
            throw error
        }
    })

    test('renames only the edited VM when the new name passes through another VM name', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'whl-ipc-i5' && item.scenario === 'hybrid_rt_launch_1user_vm_waag')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolderWithSchema(driver)
        const ivshmemTargets = scenario => {
            const uidByName = new Map(scenario.vm.map(vm => [vm.name, vm.uid]))
            return scenario.hv.FEATURES.IVSHMEM.IVSHMEM_REGION
                .flatMap(region => region.IVSHMEM_VMS.IVSHMEM_VM)
                .map(entry => ({name: entry.VM_NAME, ownerUid: uidByName.get(entry.VM_NAME), uid: entry.VM_UID}))
        }
        try {
            const before = await currentScenarioData(driver)
            const vm1Uid = before.vm.find(vm => vm.name === 'POST_STD_VM1').uid
            assert.ok(ivshmemTargets(before).some(entry => entry.uid === vm1Uid),
                'the fixture must reference POST_STD_VM1 through IVSHMEM')

            await selectVMTab(driver, 'POST_STD_VM2')
            // A user typing "POST_STD_VM1x" passes through "POST_STD_VM1",
            // the name of another VM, one keystroke before the final name.
            for (const typed of ['POST_STD_VM1', 'POST_STD_VM1x']) {
                await setNamedFormValue(driver, 'VM name', typed)
                await waitUntil(async () => (await currentScenarioData(driver))
                    .vm.filter(vm => vm.name === typed).length >= 1, {
                    message: `the typed name ${typed} to reach the Scenario`
                })
            }
            await new Promise(resolve => setTimeout(resolve, 500))

            const after = await currentScenarioData(driver)
            const vm1 = after.vm.find(vm => vm.uid === vm1Uid)
            assert.equal(vm1.name, 'POST_STD_VM1', 'the other VM must keep its name')
            assert.deepEqual(after.vm.map(vm => vm.name).sort(),
                ['ACRN_Service_VM', 'POST_STD_VM1', 'POST_STD_VM1x', 'PRE_RT_VM0'])
            assert.ok(ivshmemTargets(after).some(entry =>
                entry.name === 'POST_STD_VM1' && entry.uid === vm1Uid),
            `the IVSHMEM reference must stay with POST_STD_VM1: ${JSON.stringify(ivshmemTargets(after))}`)
            const tabs = await driver.executeScript(`
                return Array.from(document.querySelectorAll('.TabBox .Tab'))
                    .map(tab => tab.textContent.trim());
            `)
            assert.ok(tabs.some(text => text.includes('POST_STD_VM1') && !text.includes('POST_STD_VM1x')),
                `the POST_STD_VM1 tab must keep its label: ${JSON.stringify(tabs)}`)
            assert.ok(tabs.some(text => text.includes('POST_STD_VM1x')), JSON.stringify(tabs))

            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            const scenarioXML = await fs.readFile(path.join(folder, 'scenario.xml'), 'utf8')
            assert.match(scenarioXML, /<name>POST_STD_VM1<\/name>/)
            assert.match(scenarioXML, /<name>POST_STD_VM1x<\/name>/)
            assert.match(scenarioXML, /<VM_NAME>POST_STD_VM1<\/VM_NAME>/)
            await closeVisibleModal(driver)
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'rename-through-name-regression.png')).catch(() => {})
            throw error
        }
    })

    test('toggles a real-time vCPU and persists it', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'whl-ipc-i5' && item.scenario === 'hybrid_rt_launch_1user_vm_waag')
        await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolderWithSchema(driver)
        try {
            await selectVMTab(driver, 'PRE_RT_VM0')
            await waitUntil(async () =>
                (await driver.findElements('.cpu_affinity input[type="checkbox"]')).length > 0, {
                message: 'the real-time vCPU checkboxes'
            })
            const boxes = await driver.findElements('.cpu_affinity input[type="checkbox"]')
            assert.ok(boxes.length >= 1, 'No real-time vCPU checkbox rendered')
            await driver.click(boxes[0])
            await waitUntil(async () => {
                const vm = (await currentScenarioData(driver)).vm
                    .find(item => item.name === 'PRE_RT_VM0')
                return String(vm.cpu_affinity.pcpu[0].real_time_vcpu) === 'n'
            }, {message: 'the first pCPU to leave the real-time set'})
            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            await closeVisibleModal(driver)
            await backToWelcome(driver)
            await openWorkingFolderWithSchema(driver)
            const vm = (await currentScenarioData(driver)).vm
                .find(item => item.name === 'PRE_RT_VM0')
            assert.equal(String(vm.cpu_affinity.pcpu[0].real_time_vcpu), 'n')
            assert.equal(String(vm.cpu_affinity.pcpu[1].real_time_vcpu), 'y')
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'rt-vcpu-regression.png')).catch(() => {})
            throw error
        }
    })

    test('clears a validation error once the edit that fixes it is made', async () => {
        const message = 'Select a hypervisor serial console port'
        const fixture = bundledFixtures.find(item =>
            item.board === 'adl-asrock' && item.scenario === 'shared')
        await stageFixture(temporaryRoot, historyDirectory, fixture, text => {
            assert.ok(text.includes('<SERIAL_CONSOLE>/dev/ttyS1</SERIAL_CONSOLE>'))
            return text.replace('<SERIAL_CONSOLE>/dev/ttyS1</SERIAL_CONSOLE>',
                '<SERIAL_CONSOLE>None</SERIAL_CONSOLE>')
        })
        await backToWelcome(driver)
        await openWorkingFolderWithSchema(driver)
        try {
            await selectVMTab(driver, 'Hypervisor')
            await waitUntil(async () => (await driver.bodyText()).includes(message), {
                message: 'the serial console error of the loaded Scenario'
            })
            await selectNaiveOption(driver, 'Serial console port', '/dev/ttyS1')
            await waitUntil(async () =>
                (await currentScenarioData(driver)).hv.DEBUG_OPTIONS.SERIAL_CONSOLE === '/dev/ttyS1', {
                message: 'the selected serial console port in the Scenario'
            })
            // No save: the edit alone must refresh the errors on screen.
            await waitUntil(async () => !(await driver.bodyText()).includes(message), {
                timeout: 30000,
                message: 'the serial console error to disappear after the edit'
            })
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'revalidate-after-edit.png')).catch(() => {})
            throw error
        }
    })

    test('edits IVSHMEM fields and both legacy vUART endpoints', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'whl-ipc-i5' && item.scenario === 'hybrid_rt_launch_1user_vm_waag')
        await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolderWithSchema(driver)
        try {
            await selectVMTab(driver, 'Hypervisor')
            await setFormControlValue(driver, '.IVSH_REGION select', 'Device Model', 0)
            await setFormControlValue(driver, '.IVSH_REGION select', '4', 1)
            await setFormControlValue(driver, '.IVSH_REGION input', '7', 1)
            await setFormControlValue(driver, '.VUART_SETTING select', 'legacy')
            await waitUntil(async () =>
                (await driver.findElements('.VUART_SETTING input')).length === 2, {
                message: 'legacy vUART endpoint ports'
            })
            await setFormControlValue(driver, '.VUART_SETTING input', '0x3E8', 0)
            await setFormControlValue(driver, '.VUART_SETTING input', '0x2E8', 1)
            await waitUntil(async () => {
                const scenario = await currentScenarioData(driver)
                const region = scenario.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0]
                const connection = scenario.hv.vuart_connections.vuart_connection[0]
                return String(region.PROVIDED_BY) === 'Device Model' &&
                    String(region.IVSHMEM_SIZE) === '4' &&
                    String(region.IVSHMEM_REGION_ID) === '7' &&
                    String(connection.endpoint[0].io_port) === '0x3E8' &&
                    String(connection.endpoint[1].io_port) === '0x2E8'
            }, {message: 'the edited InterVM values to reach Scenario data'})
            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            await closeVisibleModal(driver)
            await backToWelcome(driver)
            await openWorkingFolderWithSchema(driver)
            const scenario = await currentScenarioData(driver)
            const region = scenario.hv.FEATURES.IVSHMEM.IVSHMEM_REGION[0]
            assert.equal(String(region.PROVIDED_BY), 'Device Model')
            assert.equal(String(region.IVSHMEM_SIZE), '4')
            assert.equal(String(region.IVSHMEM_REGION_ID), '7')
            const connection = scenario.hv.vuart_connections.vuart_connection[0]
            assert.equal(String(connection.endpoint[0].io_port), '0x3E8')
            assert.equal(String(connection.endpoint[1].io_port), '0x2E8')
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'intervm-fields-regression.png')).catch(() => {})
            throw error
        }
    })

    test('edits Standard and Virtual CAT cache masks and persists them', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'adl-asrock' && item.scenario === 'shared')
        const workingFolder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolderWithSchema(driver)
        await mockNativeDialogs(driver, {confirm: true})
        try {
            await selectVMTab(driver, 'POST_STD_VM1')
            await driver.click(await driver.findElement('.aTab'))
            await clickCheckboxByText(driver, 'VM Virtual Cache Allocation Tech')
            // Each virtual CLOS takes one of the CLOS IDs of the Board.
            await setNamedFormValue(driver, 'Maximum virtual CLOS', 2)
            await waitUntil(async () => (await currentScenarioData(driver)).vm
                .find(vm => vm.name === 'POST_STD_VM1').virtual_cat_support === 'y', {
                message: 'VM VCAT support to be enabled'
            })
            await selectVMTab(driver, 'Hypervisor')
            await driver.click(await driver.findElement('.aTab'))
            await waitUntil(async () =>
                (await driver.bodyText()).includes('Memory Isolation for Performance'), {
                message: 'the CAT settings'
            })
            if ((await currentScenarioData(driver)).hv.FEATURES.RDT.RDT_ENABLED !== 'y') {
                await clickCheckboxByText(driver, 'Cache Allocation Technology')
            }
            await waitUntil(async () =>
                (await currentScenarioData(driver)).hv.FEATURES.RDT.RDT_ENABLED === 'y', {
                message: 'CAT to be enabled'
            })
            await clickCheckboxByText(driver, 'Virtual Cache Allocation Technology')
            await waitUntil(async () =>
                (await currentScenarioData(driver)).hv.FEATURES.RDT.VCAT_ENABLED === 'y', {
                message: 'VCAT to be enabled'
            })
            await waitUntil(async () => (await driver.bodyText()).includes('Virtual CAT'), {
                message: 'the Virtual CAT allocation policy'
            })
            await waitUntil(async () =>
                (await driver.findElements('.slider-handle-upper')).length > 0, {
                message: 'the CAT allocation sliders'
            })
            await clickByText(driver, 'button', 'Apply basic real-time defaults')
            const beforeStandard = await catMasksFor(driver, 'POST_STD_VM2')
            await markCatSlider(driver, 'Standard', 'POST_STD_VM2')
            await nudgeMarkedCatSlider(driver)
            const afterStandard = await catMasksFor(driver, 'POST_STD_VM2')
            assert.notDeepEqual(afterStandard, beforeStandard,
                `Changing the Standard CAT slider must change its mask ` +
                `(before ${JSON.stringify(beforeStandard)}, ` +
                `after ${JSON.stringify(afterStandard)})`)
            // A VM that uses virtual CAT has one row for the whole VM, as
            // wide as the cache, and none for its single vCPUs. The defaults
            // applied above keep it off the chunks of the two real-time vCPUs.
            assert.deepEqual(await catRowsFor(driver, 'POST_STD_VM1'),
                [{section: 'Virtual CAT', range: [2, 10], chunks: 10}])
            assert.ok((await driver.bodyText())
                .includes('the row selects the cache chunks of the whole VM'))
            const beforeVcat = await catMasksFor(driver, 'POST_STD_VM1')
            await markCatSlider(driver, 'Virtual CAT', 'POST_STD_VM1')
            await nudgeMarkedCatSlider(driver)
            const afterVcat = await catMasksFor(driver, 'POST_STD_VM1')
            assert.equal(afterVcat.length, 1, JSON.stringify(afterVcat))
            assert.deepEqual(await catMasksFor(driver, 'POST_STD_VM2'), afterStandard,
                'Changing the Virtual CAT slider must not change another row')
            assert.notDeepEqual(afterVcat, beforeVcat,
                `Dragging the Virtual CAT slider must change its mask ` +
                `(before ${JSON.stringify(beforeVcat)}, ` +
                `after ${JSON.stringify(afterVcat)})`)
            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved'), JSON.stringify(result))
            await closeVisibleModal(driver)
            const savedXML = await fs.readFile(path.join(workingFolder, 'scenario.xml'), 'utf8')
            const savedPolicies = Array.from(savedXML.matchAll(
                /<POLICY>\s*<VM>POST_STD_VM1<\/VM>\s*<VCPU>(\d+)<\/VCPU>\s*<TYPE>(\w+)<\/TYPE>\s*<CLOS_MASK>(\w+)<\/CLOS_MASK>/g
            )).map(match => [match[1], match[2], '0x' + Number.parseInt(match[3], 16).toString(16)])
            assert.deepEqual(savedPolicies, [['0', 'Unified', afterVcat[0]]],
                'A VM that uses virtual CAT is saved as one entry')
            await backToWelcome(driver)
            await openWorkingFolderWithSchema(driver)
            const reloadedStandard = await catMasksFor(driver, 'POST_STD_VM2')
            const reloadedVcat = await catMasksFor(driver, 'POST_STD_VM1')
            for (const mask of afterStandard) {
                assert.ok(reloadedStandard.includes(mask),
                    `The Standard cache mask ${mask} was not persisted ` +
                    `(edited ${JSON.stringify(afterStandard)}, ` +
                    `reloaded ${JSON.stringify(reloadedStandard)})`)
            }
            for (const mask of afterVcat) {
                assert.ok(reloadedVcat.includes(mask),
                    `The Virtual CAT cache mask ${mask} was not persisted ` +
                    `(edited ${JSON.stringify(afterVcat)}, ` +
                    `reloaded ${JSON.stringify(reloadedVcat)})`)
            }
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'cat-mask-regression.png')).catch(() => {})
            console.error(`CAT mask diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            throw error
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('derives CAT controls for a partitioned Scenario without a Service VM', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'adl-asrock' && item.scenario === 'shared')
        await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolderWithSchema(driver)
        await mockNativeDialogs(driver, {confirm: true})
        try {
            await expandAccordion(driver, '2. Create new or import an existing scenario')
            await clickByText(driver, 'button', 'Create Scenario')
            await waitUntil(async () =>
                (await driver.findElements('#my-modal.show')).length === 1, {
                message: 'the Scenario overwrite dialog'
            })
            await closeVisibleModal(driver)
            await waitUntil(async () =>
                (await driver.findElements('#newScenarioModal.show')).length === 1, {
                message: 'the new Scenario dialog'
            })
            await clickByText(driver, '#newScenarioModal label', 'Partitioned')
            await waitUntil(async () =>
                (await driver.findElements('#newScenarioModal input[type="number"]')).length === 2, {
                message: 'the partitioned VM count inputs'
            })
            const inputs = await driver.findElements('#newScenarioModal input[type="number"]')
            await driver.clear(inputs[0])
            await driver.type(inputs[0], '1')
            await driver.clear(inputs[1])
            await driver.type(inputs[1], '0')
            await closeVisibleModal(driver)
            await waitUntil(async () => (await currentScenarioData(driver))?.vm?.length === 1, {
                message: 'a partitioned Scenario with one pre-launched VM and no Service VM'
            })
            const scenario = await currentScenarioData(driver)
            assert.ok(scenario.vm.every(vm => vm.load_order === 'PRE_LAUNCHED_VM'))
            await selectVMTab(driver, 'VM0')
            await setFormControlValue(driver, '.cpu_affinity select', 0)
            await selectVMTab(driver, 'Hypervisor')
            await driver.click(await driver.findElement('.aTab'))
            await waitUntil(async () =>
                (await driver.bodyText()).includes('Memory Isolation for Performance'), {
                message: 'the CAT settings'
            })
            if ((await currentScenarioData(driver)).hv.FEATURES.RDT.RDT_ENABLED !== 'y') {
                await clickCheckboxByText(driver, 'Cache Allocation Technology')
            }
            await waitUntil(async () =>
                (await currentScenarioData(driver)).hv.FEATURES.RDT.RDT_ENABLED === 'y', {
                message: 'CAT to be enabled without a Service VM'
            })
            await waitUntil(async () =>
                (await driver.findElements('.slider-handle-upper')).length > 0, {
                message: 'the CAT allocation controls without a Service VM'
            })
            const result = await saveScenario(driver)
            assert.ok(result.body?.includes('All files successfully saved') ||
                result.body?.includes('Please check your configuration'), JSON.stringify(result))
            await closeVisibleModal(driver)
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'cat-no-service-regression.png')).catch(() => {})
            console.error(`CAT no-service diagnostics: ${JSON.stringify(await diagnosticMessages(driver))}`)
            throw error
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('re-selects the Shared template after another template', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolderWithSchema(driver)
        await expandAccordion(driver, '2. Create new or import an existing scenario')
        await mockNativeDialogs(driver, {confirm: true})
        try {
            await clickByText(driver, 'button', 'Create Scenario')
            await waitUntil(async () =>
                (await driver.findElements('#my-modal.show')).length === 1, {
                message: 'the Scenario overwrite dialog'
            })
            await closeVisibleModal(driver)
            await waitUntil(async () =>
                (await driver.findElements('#newScenarioModal.show')).length === 1, {
                message: 'the new Scenario dialog'
            })
            await clickByText(driver, '#newScenarioModal label', 'Hybrid')
            await closeVisibleModal(driver, '.btn-secondary')
            await waitUntil(async () =>
                (await driver.findElements('#newScenarioModal.show')).length === 0, {
                message: 'the cancelled Scenario dialog to close'
            })
            await clickByText(driver, 'button', 'Create Scenario')
            await waitUntil(async () =>
                (await driver.findElements('#my-modal.show')).length === 1, {
                message: 'the Scenario overwrite dialog'
            })
            await closeVisibleModal(driver)
            await waitUntil(async () =>
                (await driver.findElements('#newScenarioModal.show')).length === 1, {
                message: 'the reopened new Scenario dialog'
            })
            await clickByText(driver, '#newScenarioModal label', 'Shared')
            await closeVisibleModal(driver)
            await waitUntil(async () => {
                const scenario = await currentScenarioData(driver)
                return scenario?.vm?.length === 2 &&
                    scenario.vm.some(vm => vm.load_order === 'SERVICE_VM') &&
                    scenario.vm.some(vm => vm.load_order === 'POST_LAUNCHED_VM')
            }, {message: 'the re-selected Shared template Scenario'})
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('reports an engine failure for a structurally valid Scenario import', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        const scenarioPath = path.join(folder, 'scenario.xml')
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        const originalScenario = await currentScenarioData(driver)
        const validXML = await readBundledXML(fixture.scenarioPath)
        const invalidXML = validXML.replace(/<size>4096<\/size>/, '<size>not-a-number</size>')
        assert.notEqual(invalidXML, validXML, 'the fixture must contain an integer memory size')
        await fs.writeFile(scenarioPath, invalidXML)
        await mockNativeDialogs(driver, {open: null, confirm: true})
        try {
            await expandAccordion(driver, '2. Create new or import an existing scenario')
            await clickByText(driver, 'button', 'Import Scenario')
            await waitUntil(async () =>
                (await driver.bodyText()).includes('Scenario XML Overwrite'), {
                message: 'the Scenario overwrite dialog'
            })
            await closeVisibleModal(driver)
            await waitUntil(async () => await driver.executeScript(
                'return (window.__e2eAlerts || []).some(message => ' +
                'String(message).includes("invalid literal for int"))'), {
                timeout: 30000,
                message: 'the engine parse failure alert'
            })
            assert.deepEqual(await currentScenarioData(driver), originalScenario,
                'an engine failure must keep the previously loaded Scenario')
        } finally {
            await restoreNativeDialogs(driver)
        }
    })

    test('loads Board and Scenario when history writes fail', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        assert.ok(fixture, 'the nuc11 Shared fixture must exist')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        assert.ok(folder, 'the staged folder must be available')
        // Populate the in-memory history first, then reject every write the way
        // a damaged config.json does.
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await backToWelcome(driver)
        await disableHistoryWrites(driver)
        await mockNativeDialogs(driver, {open: null, confirm: true})
        try {
            await openWorkingFolder(driver)
            await waitUntil(async () => await currentBoardState(driver) !== null, {
                timeout: 60000,
                message: 'the Board to auto-load when history writes fail'
            })
            assert.ok((await driver.bodyText()).includes('Current scenario: scenario.xml'),
                'the Scenario must auto-load even when the history file cannot be written')
            // Both auto-loads tried to record their file and were refused.
            const rejected = await waitUntil(async () => {
                const current = await rejectedHistoryWrites(driver)
                return ['Board path could not be saved to history',
                    'Scenario path could not be saved to history'].every(prefix =>
                    current.warnings.some(message => message.includes(prefix))) && current
            }, {message: 'the Board and Scenario history warnings'})
            assert.ok(rejected.attempts >= 2, JSON.stringify(rejected))
        } finally {
            await enableHistoryWrites(driver)
            await restoreNativeDialogs(driver)
        }
    })

    test('keeps the Board picker usable when history writes fail', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const replacementBoard = bundledFixtures.find(item =>
            item.board === 'adl-asrock' && item.scenario === 'shared')
        assert.ok(fixture && replacementBoard, 'the fixture set must be available')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        // Populate the folder history, then remove both data files so the
        // "Browse for file" link is available on the next entry.
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await backToWelcome(driver)
        await fs.rm(path.join(folder, `${fixture.board}.board.xml`))
        await fs.rm(path.join(folder, 'scenario.xml'))
        await disableHistoryWrites(driver)
        await mockNativeDialogs(driver, {open: null, confirm: true})
        try {
            await clickByText(driver, 'button', 'Open Folder')
            await waitUntil(async () =>
                (await driver.bodyText()).includes(`Working folder: ${folder}`), {
                timeout: 60000,
                message: 'the folder without data files to open when history writes fail'
            })
            assert.equal(await currentBoardState(driver), null,
                'the folder must have no Board')
            await expandAccordion(driver, '1. Import a board configuration file')

            await setDialogResponses(driver, {open: replacementBoard.boardPath, confirm: true})
            await clickByText(driver, 'a', 'Browse for file')
            await waitUntil(async () => await driver.executeScript(`
                return Array.from(document.querySelectorAll('select.form-select'))
                    .some(select => select.value === arguments[0]);
            `, [replacementBoard.boardPath]), {
                message: 'the browsed Board to stay selectable when history writes fail'
            })
            const rejected = await rejectedHistoryWrites(driver)
            assert.ok(rejected.attempts >= 1, JSON.stringify(rejected))
            assert.ok(rejected.warnings.some(message =>
                message.includes('Board path could not be saved to history')), JSON.stringify(rejected))
        } finally {
            await enableHistoryWrites(driver)
            await restoreNativeDialogs(driver)
        }
    })

    test('removes unused IPC commands and enforces the Content Security Policy', async () => {
        const probeDirectory = path.join(temporaryRoot, 'ipc-removal-probe')
        await fs.mkdir(probeDirectory, {recursive: true})
        const attempts = await driver.executeScript(`
            const invoke = window.__TAURI_INTERNALS__.invoke;
            const attempts = [
                ['acrn_is_file', {path: '/'}],
                ['acrn_remove_dir', {path: arguments[0]}],
                ['set_working_folder', {workingFolder: arguments[1]}],
                ['write_board', {boardName: 'removed-command-probe', contents: 'probe'}]
            ];
            return Promise.all(attempts.map(([command, args]) => invoke(command, args)
                .then(() => ({command, rejected: false}),
                    error => ({command, rejected: true, error: String(error)}))));
        `, [probeDirectory, temporaryRoot])
        for (const attempt of attempts) {
            assert.equal(attempt.rejected, true,
                `${attempt.command} must not be registered: ${attempt.error}`)
        }
        await fs.access(probeDirectory)
        await assert.rejects(fs.access(path.join(temporaryRoot, 'removed-command-probe.board.xml')))

        const violation = await driver.executeScript(`
            return new Promise(resolve => {
                const timer = setTimeout(() => resolve(null), 5000);
                document.addEventListener('securitypolicyviolation', event => {
                    clearTimeout(timer);
                    resolve({
                        directive: event.violatedDirective,
                        blockedURI: event.blockedURI
                    });
                }, {once: true});
                fetch('https://example.com/').catch(() => {});
            });
        `)
        assert.ok(violation, 'an external fetch must raise a Content Security Policy violation')
        assert.match(violation.directive, /connect-src|default-src/,
            `unexpected CSP directive: ${violation.directive}`)
    })

    test('hides developer tools from release packages', async () => {
        const controlBar = await driver.executeScript(`
            const controls = document.querySelector('.controlButtons');
            return controls ? {
                children: controls.children.length,
                dragRegion: controls.hasAttribute('data-tauri-drag-region')
            } : null;
        `)
        assert.ok(controlBar, 'the window control bar must render')
        assert.equal(controlBar.dragRegion, false,
            'the window controls must not join the native drag region')
        assert.equal(controlBar.children, 3,
            'release packages must not render the developer tools button')
    })

    test('adds a VM to a structurally valid Scenario with no vm elements', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        assert.ok(fixture, 'the nuc11 Shared fixture must exist')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await fs.writeFile(
            path.join(folder, 'scenario.xml'),
            '<acrn-config>\n  <hv>\n    <RELEASE>n</RELEASE>\n  </hv>\n</acrn-config>\n'
        )
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await clickByText(driver, '.TabAdd', 'Pre-launched VM')
        await waitUntil(async () => {
            const scenario = await currentScenarioData(driver)
            return Array.isArray(scenario?.vm) && scenario.vm.length >= 1
        }, {timeout: 60000, message: 'a VM added to an empty Scenario document'})
    })

    test('initializes CAT controls when the Scenario has no RDT settings', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'adl-asrock' && item.scenario === 'shared')
        const transformed = await readBundledXML(fixture.scenarioPath)
        const withoutRDT = transformed.replace(/\s*<RDT>[\s\S]*?<\/RDT>/, '')
        assert.notEqual(withoutRDT, transformed, 'the fixture must contain an RDT block')
        await stageFixture(temporaryRoot, historyDirectory, fixture, () => withoutRDT)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await selectVMTab(driver, 'Hypervisor')
        await driver.click(await driver.findElement('.aTab'))
        await waitUntil(async () => (await driver.bodyText()).includes('Cache Allocation Technology'), {
            message: 'the CAT panel for a Scenario without RDT settings'
        })
        const defaults = (await currentScenarioData(driver)).hv.FEATURES.RDT
        assert.deepEqual(defaults, {RDT_ENABLED: 'n', CDP_ENABLED: 'n', VCAT_ENABLED: 'n'})
        await clickCheckboxByText(driver, 'Cache Allocation Technology')
        await waitUntil(async () =>
            (await currentScenarioData(driver)).hv.FEATURES.RDT.RDT_ENABLED === 'y', {
            message: 'CAT to be enabled for the Scenario without RDT settings'
        })
        await waitUntil(async () => (await driver.findElements('.slider-handle')).length > 0, {
            message: 'the CAT allocation sliders for the Scenario without RDT settings'
        })
        await clickByText(driver, 'button', 'Apply basic real-time defaults')
        await waitUntil(async () =>
            (await currentScenarioData(driver)).hv.CACHE_REGION?.CACHE_ALLOCATION?.length > 0, {
            message: 'the CAT defaults to populate CACHE_REGION from nothing'
        })
    })

    test('ships a Content Security Policy without the eval token', async () => {
        const config = JSON.parse(await fs.readFile(
            path.join(packageRoot, 'src-tauri', 'tauri.conf.json'), 'utf8'))
        for (const policyName of ['csp', 'devCsp']) {
            const policy = config.app.security[policyName]
            const scriptDirective = policy.split(';')
                .map(directive => directive.trim())
                .find(directive => directive.startsWith('script-src'))
            assert.ok(scriptDirective, `${policyName} must keep an explicit script-src directive`)
            const tokens = scriptDirective.split(/\s+/)
            assert.ok(!tokens.includes("'unsafe-eval'"),
                `${policyName} must not allow arbitrary eval: ${scriptDirective}`)
            // 'wasm-unsafe-eval' is the CSP Level 3 WebAssembly capability that
            // Pyodide needs; it does not permit JavaScript eval().
            assert.ok(tokens.includes("'wasm-unsafe-eval'"),
                `${policyName} must allow Pyodide to compile WebAssembly: ${scriptDirective}`)
        }
    })

    test('redirects away from working folders outside the approved history', async () => {
        const unapproved = path.join(temporaryRoot, 'not-approved')
        await fs.mkdir(unapproved, {recursive: true})
        await driver.executeScript(`
            window.location.hash = '#/config/' + encodeURIComponent(arguments[0]);
        `, [unapproved])
        await waitUntil(async () => (await driver.bodyText()).includes('Open Folder'), {
            timeout: 30000,
            message: 'the Welcome route after a denied working folder',
        })
        assert.ok(!(await driver.bodyText()).includes(`Working folder: ${unapproved}`),
            'a folder outside the recent history must not open')
    })

    test('covers Tauri platform ports and approved or denied workspace paths', async () => {
        const outcome = await runAppScript(driver, `
            const platform = globals.$platform;
            const folder = args[0];
            const scenario = args[1];
            const out = {};
            const invoke = window.__TAURI_INTERNALS__.invoke;
            try {
                out.home = await platform.getHome();
                out.join = platform.fs.join('a', '/b');
                out.defaultList = (await platform.fs.list(folder)).length;
                out.recursiveList = (await platform.fs.list(folder, true)).length;
                out.read = (await platform.fs.readText(scenario)).slice(0, 12);
                try {
                    await platform.fs.removeFile(folder + 'missing.txt');
                    out.missingRemove = 'resolved';
                } catch (error) {
                    out.missingRemove = String(error);
                }
                try {
                    await platform.fs.list(folder + 'missing-directory');
                    out.missingList = 'resolved';
                } catch (error) {
                    out.missingList = String(error);
                }
                try {
                    await platform.fs.openWorkingFolder('/definitely/not/approved');
                    out.openDenied = 'resolved';
                } catch (error) {
                    out.openDenied = String(error);
                }

                out.history = await platform.history.get('Board');
                // Tauri itself rejects arguments that do not deserialize with
                // a plain string, not with a structured CommandError.
                try {
                    await platform.history.get('NotAHistoryType');
                    out.invalidHistory = 'resolved';
                } catch (error) {
                    out.invalidHistory = String(error);
                    out.invalidHistoryCode = error.code;
                }
                await platform.history.add('Scenario', scenario);
                out.historyAfterAdd = await platform.history.get('Scenario');

                await window.__TAURI_INTERNALS__.invoke('e2e_set_dialog_response', {open: null, confirm: false});
                try {
                    await platform.fs.approveWorkingFolder(folder + 'approved-check');
                    out.approveDenied = 'resolved';
                } catch (error) {
                    out.approveDenied = String(error);
                    out.approveDeniedCode = error.code;
                }
                await window.__TAURI_INTERNALS__.invoke('e2e_set_dialog_response', {open: null, confirm: true});
                out.approved = await platform.fs.approveWorkingFolder(folder + 'approved-check');

                await window.__TAURI_INTERNALS__.invoke('e2e_set_dialog_response', {open: null, confirm: false});
                out.directoryPicker = await platform.dialog.open({directory: true});
                out.filterPicker = await platform.dialog.open({});
                out.titledPicker = await platform.dialog.open({
                    title: 'Pick a scenario',
                    filters: [{name: 'XML', extensions: ['xml']}],
                });

                try {
                    await platform.window.openDevtools();
                    out.openDevtools = 'resolved';
                } catch (error) {
                    out.openDevtools = String(error);
                }
                out.supportsDevtools = platform.supportsDevtools;
                return out;
            } finally {
                window.__TAURI_INTERNALS__.invoke = invoke;
            }
        `, [workingFolder, path.join(workingFolder, 'scenario.xml')])

        assert.equal(outcome.join, 'a/b')
        assert.ok(outcome.defaultList >= 1, 'listing a folder uses the default non-recursive flag')
        assert.ok(outcome.recursiveList >= 1)
        assert.ok(outcome.read.length > 0)
        assert.ok(outcome.missingRemove.length > 0,
            'removing a non-artifact file must be rejected')
        assert.ok(/not a Configurator artifact|No such file|does not exist/.test(
            outcome.missingRemove), outcome.missingRemove)
        assert.ok(outcome.missingList.length > 0)
        assert.ok(outcome.openDenied.includes('not in the Configurator')
            || outcome.openDenied.includes('No such file'), outcome.openDenied)
        assert.ok(Array.isArray(outcome.history))
        assert.equal(outcome.invalidHistoryCode, 'unknown', outcome.invalidHistory)
        assert.match(outcome.invalidHistory, /NotAHistoryType/)
        assert.ok(outcome.historyAfterAdd.includes(path.join(workingFolder, 'scenario.xml')))
        assert.equal(outcome.approveDenied, 'The working folder was not approved.')
        assert.equal(outcome.approveDeniedCode, 'not_approved')
        assert.ok(outcome.approved.endsWith('approved-check'), outcome.approved)
        assert.equal(outcome.directoryPicker, null)
        assert.equal(outcome.filterPicker, null)
        assert.equal(outcome.titledPicker, null)
        assert.equal(outcome.supportsDevtools, false)
        assert.equal(outcome.openDevtools, 'resolved',
            'the developer-tools command stays registered as a release no-op')
        assert.ok(outcome.home.length > 0)
    })

    test('completes a Scenario import while the user edits a field during the load', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared_launch_6user_vm')
        const replacement = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'partitioned')
        await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await mockNativeDialogs(driver, {open: replacement.scenarioPath, confirm: true})
        await installDelayedReads(driver, [replacement.scenarioPath], 3000)
        try {
            await selectVMTab(driver, 'POST_STD_VM1')
            await expandAccordion(driver, '2. Create new or import an existing scenario')
            await clickByText(driver, 'a', 'Browse for scenario file')
            await waitUntil(async () => await driver.executeScript(`
                return Array.from(document.querySelectorAll('select.form-select'))
                    .some(select => select.value === arguments[0]);
            `, [replacement.scenarioPath]), {message: 'the replacement Scenario to be selected'})
            await clickByText(driver, 'button', 'Import Scenario')
            await waitUntil(async () =>
                (await driver.findElements('#my-modal.show')).length === 1, {
                message: 'the Scenario overwrite dialog'
            })
            await closeVisibleModal(driver)
            await waitUntil(async () => await driver.executeScript(
                'return window.__e2eSlowReadsStarted.includes(arguments[0])',
                [replacement.scenarioPath]), {message: 'the delayed Scenario read to start'})

            // The loading overlay lets input through; an edit made now used
            // to cancel the import without any message.
            await setNamedFormValue(driver, 'VM name', 'EDITED_DURING_LOAD')
            await waitUntil(async () => (await currentScenarioData(driver))
                .vm.some(vm => vm.name === 'EDITED_DURING_LOAD'), {
                message: 'the edit to reach the Scenario before the import finishes'
            })
            assert.equal(await driver.executeScript(
                'return window.__e2eSlowReadsCompleted.includes(arguments[0])',
                [replacement.scenarioPath]), false, 'the edit must happen during the load')

            const alerts = await waitUntil(async () => {
                const current = await driver.executeScript('return window.__e2eAlerts')
                return current.some(message => message.includes('loaded success!')) && current
            }, {timeout: 60000, message: 'the Scenario import success message'})
            assert.ok(alerts.some(message => message.includes(replacement.scenarioPath)),
                JSON.stringify(alerts))
            const loaded = await currentScenarioData(driver)
            assert.equal(loaded.vm.length, 2, 'the partitioned Scenario must replace the edited one')
            assert.ok(!loaded.vm.some(vm => vm.name === 'EDITED_DURING_LOAD'))
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'edit-during-import-regression.png')).catch(() => {})
            throw error
        } finally {
            await restoreDelayedReads(driver)
            await restoreNativeDialogs(driver)
        }
    })

    test('blocks a save while a Virtio network device has no interface name', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared_launch_6user_vm')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        const scenarioPath = path.join(folder, 'scenario.xml')
        const originalXML = await fs.readFile(scenarioPath, 'utf8')
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        try {
            await selectVMTab(driver, 'POST_STD_VM1')
            await clickWidgetTool(driver, '.virtio_network', 1)
            await waitUntil(async () => (await driver.findElements('.virtio_network')).length === 2, {
                message: 'a second, unnamed Virtio network device'
            })
            await waitUntil(async () => (await currentScenarioData(driver)).vm
                .find(vm => vm.name === 'POST_STD_VM1').virtio_devices.network.length === 2, {
                message: 'the unnamed device to reach the Scenario'
            })
            await selectVMTab(driver, 'ACRN_Service_VM')

            const result = await saveScenario(driver)
            assert.ok(result.body?.includes(
                'Virtio network device 2 of VM POST_STD_VM1 needs a network interface name'),
            JSON.stringify(result))
            assert.ok(result.body?.includes('Scenario xml save failed'), result.body)
            await closeVisibleModal(driver)

            // The editor now shows the VM and the device that needs a name.
            const active = await driver.findElements('.TabBox .Tab.Active')
            assert.equal(active.length, 1)
            assert.match(await driver.text(active[0]), /POST_STD_VM1/)
            assert.equal(await driver.executeScript(`
                const inputs = document.querySelectorAll('.virtio_network input');
                return inputs[1] ? inputs[1].classList.contains('is-invalid') : null;
            `), true, 'the unnamed interface field must be marked invalid')

            assert.equal(await fs.readFile(scenarioPath, 'utf8'), originalXML,
                'scenario.xml must not be written')
            await assert.rejects(fs.access(path.join(folder, 'config_summary.rst')),
                'config_summary.rst must not be written')
            assert.deepEqual(await launchScriptNames(folder), [],
                'no launch script may be written')
        } catch (error) {
            preserveTemporaryRoot = true
            await driver.screenshot(path.join(artifacts, 'empty-interface-name-regression.png')).catch(() => {})
            throw error
        }
    })

    test('keeps the page responsive behind the save overlay while the worker saves', async () => {
        const fixture = bundledFixtures.find(item =>
            item.board === 'nuc11tnbi5' && item.scenario === 'shared')
        const folder = await stageFixture(temporaryRoot, historyDirectory, fixture)
        await backToWelcome(driver)
        await openWorkingFolder(driver)
        await waitUntil(async () => (await driver.findElements('.engine-busy-overlay')).length === 0, {
            message: 'the loading overlay to close'
        })
        const startedAt = Date.now()
        await driver.executeScript(`
            const button = Array.from(document.querySelectorAll('button'))
                .find(item => item.textContent.includes('Save Scenario and Launch Scripts'));
            button.scrollIntoView({block: 'center'});
            button.click();
        `)
        // Each probe is a WebDriver script that runs on the page's main
        // thread. With the engine in the page, a probe issued during the
        // save waited for the whole Python call (more than a second).
        const busyProbes = []
        let finished = null
        while (Date.now() - startedAt < 60000) {
            const probeStartedAt = Date.now()
            const state = await driver.executeScript(`
                const overlay = document.querySelector('.engine-busy-overlay');
                const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia;
                // Keyboard focus must not reach the editor either: an inert
                // subtree refuses focus().
                const editor = document.querySelector('[aria-busy="true"]');
                const field = editor && editor.querySelector('input, select, textarea');
                if (field) field.focus();
                return {
                    overlay: Boolean(overlay),
                    blocking: Boolean(overlay) && getComputedStyle(overlay).pointerEvents !== 'none',
                    message: overlay ? overlay.textContent.trim() : '',
                    saving: pinia.state.value.scenario.saving,
                    inert: Boolean(editor && editor.inert),
                    focusBlocked: Boolean(field) && document.activeElement !== field,
                    result: document.querySelectorAll('.modal.show').length > 0,
                };
            `)
            const roundTripMs = Date.now() - probeStartedAt
            if (state.overlay && state.saving) {
                busyProbes.push({...state, roundTripMs})
            }
            if (state.result) {
                finished = state
                break
            }
            await new Promise(resolve => setTimeout(resolve, 25))
        }
        const saveMs = Date.now() - startedAt
        const slowestProbeMs = Math.max(...busyProbes.map(probe => probe.roundTripMs))
        console.log(`Native save in the engine worker: ${saveMs} ms; ` +
            `${busyProbes.length} page probes answered during the save, slowest ${slowestProbeMs} ms`)
        assert.ok(finished, `the save must finish within 60 s (${busyProbes.length} probes)`)
        assert.ok(busyProbes.length >= 3,
            `the page must answer while the save runs: ${JSON.stringify(busyProbes)}`)
        assert.ok(busyProbes.every(probe => probe.blocking),
            'the save overlay must block pointer input to the editor')
        assert.ok(busyProbes.every(probe => probe.inert && probe.focusBlocked),
            `the editor must be inert and refuse focus while saving: ${JSON.stringify(busyProbes)}`)
        assert.equal(busyProbes[0].message, 'Saving the scenario and generating configuration files…')
        assert.ok(slowestProbeMs < 1000,
            `page probes must not wait for the engine: ${JSON.stringify(busyProbes)}`)
        assert.ok((await driver.bodyText()).includes('All files successfully saved'))
        assert.equal((await driver.findElements('.engine-busy-overlay')).length, 0,
            'the overlay must close when the save result is shown')
        await fs.access(path.join(folder, 'config_summary.rst'))
        await closeVisibleModal(driver)
    })

    // Keep the window-state test last: minimizing changes the native window
    // state and has occasionally destabilized the WebDriver session for later
    // tests. Running it last confines any such flake to the end of the suite.
    test('minimizes and restores the native window without developer tools', async () => {
        await backToWelcome(driver)
        const controls = await driver.findElements('.controlButtons > *')
        // Release packages hide the developer-tools button.
        assert.equal(controls.length, 3)
        const devtoolsResult = await driver.executeScript(`
            return window.__TAURI_INTERNALS__.invoke('open_devtools')
                .then(() => 'no-op', error => String(error));
        `)
        assert.equal(devtoolsResult, 'no-op',
            'the release devtools command must be a harmless no-op')
        const mark = await diagnosticsMark(driver)
        const clickControl = index => driver.executeScript(`
            document.querySelectorAll('.controlButtons > *')[arguments[0]].click();
        `, [index])
        // Without a window manager these clicks change nothing, so there is
        // no state to wait for; give each call time to settle instead.
        const settle = () => new Promise(resolve => setTimeout(resolve, 500))
        await clickControl(0)
        if (windowManaged) {
            await waitUntil(async () => (await windowState(driver)).minimized, {
                message: 'the window to report minimized'
            })
        } else {
            await settle()
        }
        // openbox keeps an iconified window minimized when it is maximized or
        // restored; the maximize button toggles the maximized state only.
        await clickControl(1)
        if (windowManaged) {
            await waitUntil(async () => (await windowState(driver)).maximized, {
                message: 'the minimized window to report maximized'
            })
        } else {
            await settle()
        }
        await clickControl(1)
        if (windowManaged) {
            await waitUntil(async () => !(await windowState(driver)).maximized, {
                message: 'the minimized window to report restored'
            })
        }
        await waitUntil(async () => (await driver.bodyText()).includes('Open Folder'), {
            message: 'the application to remain responsive after minimizing and restoring'
        })
        assert.deepEqual(await newRejections(driver, mark), [],
            'minimizing and restoring must not reject a window call')
    })
})
