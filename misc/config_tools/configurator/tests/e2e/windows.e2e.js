import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {after, before, describe, test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {waitUntil, WebDriverClient} from './webdriver.js'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const repositoryRoot = path.resolve(packageRoot, '../../..')
const application =
  process.env.TAURI_E2E_BINARY ||
  path.join(packageRoot, 'src-tauri', 'target', 'release', 'acrn-configurator.exe')
const tauriDriver = process.env.TAURI_DRIVER || 'tauri-driver'
const msEdgeDriver = process.env.MSEDGEDRIVER || 'msedgedriver.exe'
const artifacts = path.join(packageRoot, 'test-results', 'e2e', 'windows')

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

async function bodyText(driver) {
  return driver.bodyText()
}

async function waitForBody(driver, predicate, {timeout = 60000, message = 'page content'} = {}) {
  return waitUntil(async () => predicate(await bodyText(driver)), {timeout, message})
}

async function clickByText(driver, selector, text) {
  return waitUntil(async () => {
    for (const element of await driver.findElements(selector)) {
      if (await driver.displayed(element) &&
          (await driver.text(element)).toLowerCase().includes(text.toLowerCase())) {
        await driver.click(element)
        return element
      }
    }
    return false
  }, {timeout: 30000, message: `${selector} containing ${JSON.stringify(text)}`})
}

async function currentScenarioData(driver) {
  return driver.executeScript(`
    const pinia = document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia;
    const scenario = pinia?.state?.value?.scenario?.doc;
    return scenario && scenario.hv ? JSON.parse(JSON.stringify(scenario)) : null;
  `)
}

async function invoke(driver, command, args = {}) {
  return driver.executeScript(
    'return window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1])',
    [command, args]
  )
}

async function invokeError(driver, command, args = {}) {
  return driver.executeScript(`
    return window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1])
      .then(() => null, error => String(error));
  `, [command, args])
}

describe('Configurator Windows WebView2 workflow', {skip: process.platform !== 'win32'}, () => {
  let driver
  let driverProcess
  let driverLog
  let temporaryRoot
  let workingFolder
  let outsideFile

  before(async () => {
    await fs.access(application)
    await fs.mkdir(artifacts, {recursive: true})
    temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'acrn-configurator-win-e2e-'))
    workingFolder = path.join(temporaryRoot, 'work') + path.sep
    const home = path.join(temporaryRoot, 'home')
    const configHome = path.join(temporaryRoot, 'config')
    const historyDirectory = path.join(configHome, '.acrn-configurator')
    outsideFile = path.join(temporaryRoot, 'outside-scenario.xml')
    await fs.mkdir(workingFolder, {recursive: true})
    await fs.mkdir(home, {recursive: true})
    await fs.mkdir(historyDirectory, {recursive: true})

    const fixtureDirectory = path.join(repositoryRoot, 'misc', 'config_tools', 'data', 'nuc11tnbi5')
    const boardPath = path.join(workingFolder, 'nuc11tnbi5.board.xml')
    const scenarioPath = path.join(workingFolder, 'scenario.xml')
    await fs.copyFile(path.join(fixtureDirectory, 'nuc11tnbi5.xml'), boardPath)
    await fs.copyFile(path.join(fixtureDirectory, 'hybrid_launch_2user_vm.xml'), scenarioPath)
    await fs.writeFile(outsideFile, '<acrn-config/>')
    await fs.writeFile(path.join(historyDirectory, 'config.json'), JSON.stringify({
      history: {
        working_folder: [workingFolder],
        board_file: [boardPath],
        scenario_file: [scenarioPath],
      },
    }))

    const port = await freePort()
    const nativePort = await freePort()
    driverLog = await fs.open(path.join(artifacts, 'tauri-driver.log'), 'w')
    driverProcess = spawn(tauriDriver, [
      '--port', String(port),
      '--native-port', String(nativePort),
      '--native-driver', msEdgeDriver,
    ], {
      env: {
        ...process.env,
        ACRN_CONFIGURATOR_E2E: '1',
        USERPROFILE: home,
        APPDATA: configHome,
        LOCALAPPDATA: configHome,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    driverProcess.stdout.on('data', chunk => driverLog.write(chunk))
    driverProcess.stderr.on('data', chunk => driverLog.write(chunk))

    await waitUntil(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/status`, {
          signal: AbortSignal.timeout(1000),
        })
        return response.ok
      } catch {
        return false
      }
    }, {timeout: 15000, message: 'tauri-driver to listen'})

    driver = await WebDriverClient.create({port, application})
    await waitForBody(driver, text => text.includes('Open Folder'), {
      timeout: 120000,
      message: 'Pyodide to initialize and the Welcome page to render',
    })
  })

  after(async () => {
    if (driver) {
      await driver.close().catch(() => {})
    }
    if (driverProcess && !driverProcess.killed) {
      driverProcess.kill()
    }
    if (driverLog) {
      await driverLog.close()
    }
    if (temporaryRoot) {
      await fs.rm(temporaryRoot, {recursive: true, force: true, maxRetries: 10, retryDelay: 200})
    }
  })

  test('renders the release window controls without developer tools', async () => {
    const controls = await driver.executeScript(`
      const bar = document.querySelector('.controlButtons');
      return bar ? {
        children: bar.children.length,
        dragRegion: bar.hasAttribute('data-tauri-drag-region'),
        noDrag: Array.from(document.styleSheets).some(sheet => {
          let rules;
          try { rules = sheet.cssRules; } catch { return false; }
          return Array.from(rules).some(rule => rule.cssText &&
            rule.cssText.includes('.controlButtons') &&
            rule.cssText.includes('no-drag'));
        })
      } : null;
    `)
    assert.ok(controls, 'the window control bar must render')
    assert.equal(controls.children, 3,
      'release packages must not render the developer tools button')
    assert.equal(controls.dragRegion, false,
      'the window controls must not join the native drag region')
    const devtoolsResult = await invoke(driver, 'open_devtools')
    assert.ok(devtoolsResult === undefined || devtoolsResult === null,
      'the release devtools command must be a harmless no-op')
  })

  test('enforces the Content Security Policy', async () => {
    const violation = await driver.executeScript(`
      return new Promise(resolve => {
        const timer = setTimeout(() => resolve(null), 5000);
        document.addEventListener('securitypolicyviolation', event => {
          clearTimeout(timer);
          resolve({directive: event.violatedDirective, blockedURI: event.blockedURI});
        }, {once: true});
        fetch('https://example.com/').catch(() => {});
      });
    `)
    assert.ok(violation, 'an external fetch must raise a Content Security Policy violation')
    assert.match(violation.directive, /connect-src|default-src/)
  })

  test('loads the Board and Scenario from a Windows working folder', async () => {
    await clickByText(driver, 'button', 'Open Folder')
    await waitForBody(driver, text =>
      text.includes('Current scenario: scenario.xml') &&
      text.includes(`Working folder: ${workingFolder}`), {
      timeout: 120000,
      message: 'the Windows working folder to load',
    })
    await waitUntil(async () => await currentScenarioData(driver) !== null, {
      timeout: 60000,
      message: 'the Scenario document to load',
    })
    const scenario = await currentScenarioData(driver)
    assert.ok(Array.isArray(scenario.vm) && scenario.vm.length > 0)
  })

  test('confines file IPC to the approved working folder', async () => {
    const outsideRead = await invokeError(driver, 'acrn_read', {filePath: outsideFile})
    assert.match(outsideRead, /outside the approved scopes|Refusing to read/i,
      'reading an external file must be rejected')

    const outsideWrite = await invokeError(driver, 'acrn_write', {
      filePath: path.join(temporaryRoot, 'scenario.xml'),
      contents: 'outside',
    })
    assert.match(outsideWrite, /outside every approved working folder|Refusing to write/i,
      'writing outside the working folder must be rejected')

    const outsideList = await invokeError(driver, 'acrn_read_dir', {path: temporaryRoot})
    assert.match(outsideList, /not an approved working folder/i,
      'listing an external directory must be rejected')

    const scenarioPath = path.join(workingFolder, 'scenario.xml')
    const original = await invoke(driver, 'acrn_read', {filePath: scenarioPath})
    assert.ok(original.includes('<acrn-config'))
    await invoke(driver, 'acrn_write', {filePath: scenarioPath, contents: original})
    await invoke(driver, 'acrn_write', {
      filePath: path.join(workingFolder, 'launch_probe.sh'),
      contents: '#!/bin/bash\n',
    })
    assert.ok((await invoke(driver, 'acrn_read_dir', {path: workingFolder}))
      .some(entry => entry.path.endsWith('launch_probe.sh')))
    await invoke(driver, 'acrn_remove_file', {
      filePath: path.join(workingFolder, 'launch_probe.sh'),
    })
  })

  test('rejects writes to files that are not Configurator artifacts', async () => {
    const error = await invokeError(driver, 'acrn_write', {
      filePath: path.join(workingFolder, 'unexpected.txt'),
      contents: 'nope',
    })
    assert.match(error, /not a Configurator artifact/i)
  })
})
