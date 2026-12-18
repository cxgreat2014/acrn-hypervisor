import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createWriteStream} from 'node:fs'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {after, before, describe, test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {protectFile} from './profileGuard.js'
import {waitUntil, WebDriverClient} from './webdriver.js'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const repositoryRoot = path.resolve(packageRoot, '../../..')
const application =
  process.env.TAURI_E2E_BINARY ||
  path.join(packageRoot, 'src-tauri', 'target', 'release', 'acrn-configurator.exe')
const tauriDriver = process.env.TAURI_DRIVER || 'tauri-driver'
// tauri-driver treats an explicit --native-driver value as a path relative to
// the working directory instead of searching PATH. Only pass the flag when an
// absolute path is configured; otherwise let tauri-driver find its platform
// default native driver on PATH.
const msEdgeDriver = process.env.MSEDGEDRIVER
const artifacts = path.join(packageRoot, 'test-results', 'e2e', 'windows')

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

function waitForExit(child, timeout) {
  return new Promise(resolve => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const timer = setTimeout(resolve, timeout)
    const finish = () => {
      clearTimeout(timer)
      resolve()
    }
    child.once('exit', finish)
    child.once('error', finish)
  })
}

async function writeFileWithRetry(target, contents) {
  let lastError
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await fs.writeFile(target, contents)
      return
    } catch (error) {
      lastError = error
      await delay(200)
    }
  }
  throw lastError
}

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

async function clickByTextWithin(driver, root, selector, text) {
  return waitUntil(async () => {
    for (const element of await driver.findElementsWithin(root, selector)) {
      if (await driver.displayed(element) &&
          (await driver.text(element)).toLowerCase().includes(text.toLowerCase())) {
        await driver.click(element)
        return element
      }
    }
    return false
  }, {timeout: 30000, message: `${selector} containing ${JSON.stringify(text)} in the form`})
}

async function welcomeForm(driver, title) {
  return waitUntil(async () => {
    for (const form of await driver.findElements('form')) {
      if ((await driver.text(form)).includes(title)) {
        return form
      }
    }
    return false
  }, {timeout: 30000, message: `the Welcome form ${JSON.stringify(title)}`})
}

// The e2e build answers its native folder, file and confirmation dialogs
// from this response instead of opening them.
async function setDialogResponse(driver, response) {
  await invoke(driver, 'e2e_set_dialog_response', response)
}

// The application reports canonical paths: Windows may add the \\?\ prefix,
// change the case, or expand an 8.3 short name such as RUNNER~1 (the temporary
// folder of a GitHub runner). Compare what both names resolve to.
async function samePath(left, right) {
  const resolve = async value => {
    const text = String(value || '').replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '')
    if (text === '') {
      return ''
    }
    return (await fs.realpath(text).catch(() => text)).toLowerCase()
  }
  return await resolve(left) === await resolve(right)
}

async function currentScenarioData(driver) {
  return driver.executeScript(`
    const pinia = document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia;
    const scenario = pinia?.state?.value?.scenario?.doc;
    return scenario && scenario.hv ? JSON.parse(JSON.stringify(scenario)) : null;
  `)
}

async function currentScenarioState(driver) {
  return driver.executeScript(`
    const pinia = document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia;
    const scenario = pinia?.state?.value?.scenario;
    if (!scenario) return null;
    const board = scenario.board;
    return {
      boardLoaded: Boolean(board && board.name && board.content),
      boardName: board?.name ?? null,
      schemasLoaded: Boolean(scenario.schemas),
      scenarioLoaded: Boolean(scenario.doc && scenario.doc.hv),
      vmCount: Array.isArray(scenario.doc?.vm) ? scenario.doc.vm.length : 0
    };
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
      .then(() => null, error => typeof error === 'string' ? error : error.message);
  `, [command, args])
}

async function installDiagnostics(driver) {
  await driver.executeScript(`
    window.__e2eDiagnostics = [];
    const record = entry => {
      window.__e2eDiagnostics.push({at: new Date().toISOString(), ...entry});
      if (window.__e2eDiagnostics.length > 100) window.__e2eDiagnostics.shift();
    };
    window.addEventListener('error', event => record({
      type: 'error',
      message: String(event.message),
      source: event.filename,
      line: event.lineno
    }));
    window.addEventListener('unhandledrejection', event => record({
      type: 'unhandledrejection',
      message: String(event.reason)
    }));
    if (!window.__e2eConsoleErrorInstalled) {
      const original = console.error.bind(console);
      console.error = (...args) => {
        record({type: 'console.error', message: args.map(String).join(' ')});
        original(...args);
      };
      window.__e2eConsoleErrorInstalled = true;
    }
    return true;
  `)
}

describe('Configurator Windows WebView2 workflow', {skip: process.platform !== 'win32'}, () => {
  let driver
  let driverProcess
  let driverLog
  let driverStartupError
  let temporaryRoot
  let workingFolder
  let outsideFile
  let historyDirectory
  let configPath
  let profileConfigPath = null
  let profileGuard = null
  let failed = false
  let preservingTemporaryRoot = false

  // node:test does not expose a failure flag to after(); track failures here so
  // a broken run keeps its temporary tree for inspection.
  function e2eTest(name, fn) {
    return test(name, async () => {
      try {
        await fn()
      } catch (error) {
        failed = true
        throw error
      }
    })
  }

  async function captureDiagnostics(prefix) {
    if (!driver) {
      return
    }
    try {
      await driver.screenshot(path.join(artifacts, `${prefix}-screen.png`))
    } catch (error) {
      console.error(`Could not capture the ${prefix} screenshot: ${error.message}`)
    }
    try {
      const body = await driver.bodyText()
      const diagnostics = await driver.executeScript(
        'return (window.__e2eDiagnostics || []).slice(-50)'
      )
      await fs.writeFile(
        path.join(artifacts, `${prefix}-diagnostics.json`),
        JSON.stringify({body, diagnostics}, null, 2)
      )
    } catch (error) {
      console.error(`Could not capture the ${prefix} diagnostics: ${error.message}`)
    }
  }

  async function stopDriverProcess() {
    if (!driverProcess) {
      return
    }
    if (process.platform === 'win32' && driverProcess.pid) {
      // tauri-driver installs no signal handling on Windows, so kill the app
      // and msedgedriver children together.
      try {
        const killer = spawn(
          'taskkill',
          ['/PID', String(driverProcess.pid), '/T', '/F'],
          {stdio: 'ignore'}
        )
        await waitForExit(killer, 5000)
      } catch (error) {
        console.error(`Could not terminate the tauri-driver process tree: ${error.message}`)
      }
    }
    if (driverProcess.exitCode === null && driverProcess.signalCode === null) {
      driverProcess.kill()
      await waitForExit(driverProcess, 10000)
    }
    if (driverLog) {
      await new Promise(resolve => {
        if (driverLog.closed || driverLog.destroyed) {
          resolve()
          return
        }
        driverLog.once('close', resolve)
        driverLog.end()
      })
    }
  }

  before(async () => {
    try {
      await fs.access(application)
      await fs.mkdir(artifacts, {recursive: true})
      temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'acrn-configurator-win-e2e-'))
      workingFolder = path.join(temporaryRoot, 'work') + path.sep
      outsideFile = path.join(temporaryRoot, 'outside-scenario.xml')
      await fs.mkdir(workingFolder, {recursive: true})

      const fixtureDirectory = path.join(repositoryRoot, 'misc', 'config_tools', 'data', 'nuc11tnbi5')
      const boardPath = path.join(workingFolder, 'nuc11tnbi5.board.xml')
      const scenarioPath = path.join(workingFolder, 'scenario.xml')
      await fs.copyFile(path.join(fixtureDirectory, 'nuc11tnbi5.xml'), boardPath)
      await fs.copyFile(path.join(fixtureDirectory, 'hybrid_launch_2user_vm.xml'), scenarioPath)
      await fs.writeFile(outsideFile, '<acrn-config/>')

      // dirs::config_dir() resolves FOLDERID_RoamingAppData through
      // SHGetKnownFolderPath, which ignores APPDATA overrides, so the E2E
      // build reads its config directory from ACRN_CONFIGURATOR_CONFIG_DIR
      // instead and the developer's own history is never touched. The guard
      // keeps a disk backup of the real history anyway: after() restores it
      // and fails if the application under test (for example an older E2E
      // build) wrote there, and the next run restores a backup a killed run
      // left behind.
      if (process.env.APPDATA) {
        profileConfigPath = path.join(process.env.APPDATA, '.acrn-configurator', 'config.json')
        profileGuard = await protectFile(profileConfigPath)
      }
      const configBase = path.join(temporaryRoot, 'config')
      historyDirectory = path.join(configBase, '.acrn-configurator')
      configPath = path.join(historyDirectory, 'config.json')
      await fs.mkdir(historyDirectory, {recursive: true})
      await writeFileWithRetry(configPath, JSON.stringify({
        history: {
          working_folder: [workingFolder],
          board_file: [boardPath],
          scenario_file: [scenarioPath],
        },
      }))

      const port = await freePort()
      const nativePort = await freePort()
      driverLog = createWriteStream(path.join(artifacts, 'tauri-driver.log'))
      driverLog.on('error', error => {
        console.error(`Could not write the tauri-driver log: ${error.message}`)
      })
      const driverArguments = ['--port', String(port), '--native-port', String(nativePort)]
      if (msEdgeDriver) {
        driverArguments.push('--native-driver', msEdgeDriver)
      }
      driverProcess = spawn(tauriDriver, driverArguments, {
        env: {
          ...process.env,
          ACRN_CONFIGURATOR_E2E: '1',
          ACRN_CONFIGURATOR_CONFIG_DIR: configBase,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let driverReady = false
      driverProcess.once('error', error => {
        driverStartupError = error
      })
      driverProcess.once('exit', (code, signal) => {
        if (!driverReady && !driverStartupError) {
          driverStartupError = new Error(
            `tauri-driver exited before the WebDriver session was created ` +
            `(code ${code}, signal ${signal}).`
          )
        }
      })
      driverProcess.stdout.pipe(driverLog)
      driverProcess.stderr.pipe(driverLog)

      try {
        await waitUntil(async () => {
          if (driverStartupError) {
            throw driverStartupError
          }
          try {
            const response = await fetch(`http://127.0.0.1:${port}/status`, {
              signal: AbortSignal.timeout(1000),
            })
            return response.ok
          } catch {
            return false
          }
        }, {timeout: 15000, message: 'tauri-driver to listen'})
      } catch (error) {
        if (driverStartupError) {
          throw new Error(`tauri-driver failed to start: ${driverStartupError.message}`)
        }
        throw error
      }

      driver = await WebDriverClient.create({port, application})
      driverReady = true
      await fs.writeFile(
        path.join(artifacts, 'webdriver-session.json'),
        JSON.stringify({port, nativePort, sessionID: driver.sessionID}, null, 2)
      )
      await waitForBody(driver, text => text.includes('Open Folder'), {
        timeout: 120000,
        message: 'Pyodide to initialize and the Welcome page to render',
      })
      try {
        await installDiagnostics(driver)
      } catch (error) {
        console.error(`Could not install the page diagnostics hooks: ${error.message}`)
      }
    } catch (error) {
      failed = true
      throw error
    }
  })

  after(async () => {
    preservingTemporaryRoot = failed
    await captureDiagnostics('final')
    if (driver) {
      await driver.close().catch(() => {})
    }
    await stopDriverProcess()
    // Restore the real history before anything else, but fail only after the
    // temporary root is cleaned up.
    const profile = profileGuard ? await profileGuard.verify() : {changed: false}
    try {
      await removeTemporaryRoot()
    } finally {
      assert.equal(profile.changed, false,
        `the application changed ${profileConfigPath}; it was restored from its backup`)
    }
  })

  async function removeTemporaryRoot() {
    if (!temporaryRoot) {
      return
    }
    if (!preservingTemporaryRoot) {
      try {
        await fs.rm(temporaryRoot, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 200,
        })
      } catch (error) {
        console.error(`Could not remove the temporary root ${temporaryRoot}: ${error.message}`)
      }
    } else {
      console.error(`Preserved the temporary root for inspection: ${temporaryRoot}`)
    }
  }

  e2eTest('renders the release window controls without developer tools', async () => {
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
    assert.equal(controls.noDrag, true,
      'the window controls must opt out of the drag region with -webkit-app-region: no-drag')
  })

  e2eTest('enforces the Content Security Policy', async () => {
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
    assert.equal(violation.directive, 'connect-src',
      'the external fetch must violate connect-src')
    assert.match(violation.blockedURI, /example\.com/i,
      'the CSP violation must name the blocked external URL')
  })

  e2eTest('loads the Board and Scenario from a Windows working folder', async () => {
    await waitUntil(async () => driver.executeScript(`
      const button = Array.from(document.querySelectorAll('button'))
        .find(candidate => candidate.textContent.trim().toLowerCase() === 'open folder');
      return Boolean(button && !button.disabled);
    `), {timeout: 60000, message: 'the Open Folder button to become enabled'})
    await clickByText(driver, 'button', 'Open Folder')
    await waitForBody(driver, text =>
      text.includes('Current scenario: scenario.xml') &&
      text.includes(`Working folder: ${workingFolder}`), {
      timeout: 120000,
      message: 'the Windows working folder to load',
    })
    await waitUntil(async () => {
      const state = await currentScenarioState(driver)
      return Boolean(state && state.scenarioLoaded && state.boardLoaded && state.schemasLoaded)
    }, {timeout: 60000, message: 'the Board, Scenario, and form schemas to load'})
    const state = await currentScenarioState(driver)
    assert.ok(state.scenarioLoaded, 'the Scenario document must load')
    assert.ok(state.boardLoaded, 'the Board must load alongside the Scenario')
    assert.ok(state.schemasLoaded, 'the Scenario form schemas must load')
    assert.ok(state.vmCount > 0, 'the staged Scenario must contain at least one VM')
    assert.ok((await bodyText(driver)).includes('Current file:'),
      'the Board form header must display the imported Board file')
    const scenario = await currentScenarioData(driver)
    assert.ok(Array.isArray(scenario.vm) && scenario.vm.length > 0)
  })

  // Continues from the Scenario the previous test loaded.
  e2eTest('saves the Scenario and launch scripts through the UI', async () => {
    const scenarioPath = path.join(workingFolder, 'scenario.xml')
    const before = await fs.readFile(scenarioPath, 'utf8')
    await clickByText(driver, 'button', 'Save Scenario and Launch Scripts')
    await waitUntil(async () =>
      (await driver.findElements('.modal.show')).length > 0 ||
      (await driver.alertText()) !== null, {timeout: 120000, message: 'the save result'})
    assert.equal(await driver.alertText(), null, 'saving must not raise an alert')
    await waitForBody(driver, text => text.includes('All files successfully saved'), {
      timeout: 60000,
      message: 'the save to report success',
    })
    await clickByText(driver, '.modal.show .modal-footer button', 'OK')

    const saved = await fs.readFile(scenarioPath, 'utf8')
    assert.notEqual(saved, before, 'the save must rewrite scenario.xml')
    for (const name of ['ACRN_Service_VM', 'POST_STD_VM1', 'POST_STD_VM2']) {
      assert.ok(saved.includes(`<name>${name}</name>`), `scenario.xml must keep ${name}`)
    }
    const summary = await fs.readFile(path.join(workingFolder, 'config_summary.rst'), 'utf8')
    assert.ok(summary.length > 0, 'config_summary.rst must not be empty')
    const launchScripts = (await fs.readdir(workingFolder))
      .filter(name => /^launch.*\.sh$/.test(name)).sort()
    assert.deepEqual(launchScripts, ['launch_user_vm_id1.sh', 'launch_user_vm_id2.sh'])
    // A Windows checkout has CRLF line endings; the generated header must
    // still match the LF golden file line for line.
    const golden = await fs.readFile(path.join(repositoryRoot, 'misc', 'config_tools', 'configurator',
      'engine', 'python', 'tests', 'golden', 'artifacts', 'nuc11tnbi5', 'hybrid_launch_2user_vm',
      'launch', 'launch_user_vm_id1.sh'), 'utf8')
    const script = await fs.readFile(path.join(workingFolder, 'launch_user_vm_id1.sh'), 'utf8')
    const header = text => text.replace(/\r\n/g, '\n').split('\n').slice(0, 12)
    assert.deepEqual(header(script), header(golden),
      'the launch script header must match the golden file')
  })

  e2eTest('confines file IPC to the approved working folder', async () => {
    // Grant the workspace explicitly: this test must not depend on the
    // navigation side effect of the preceding test for filtered or reordered
    // runs. The seeded history makes this call succeed.
    await invoke(driver, 'open_workspace', {path: workingFolder})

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
    const marker = `<!-- windows-e2e-write-${Date.now()} -->`
    await invoke(driver, 'acrn_write', {
      filePath: scenarioPath,
      contents: `${original}\n${marker}\n`,
    })
    const rewritten = await invoke(driver, 'acrn_read', {filePath: scenarioPath})
    assert.ok(rewritten.includes(marker),
      'writing the Scenario must persist the new contents')
    await invoke(driver, 'acrn_write', {filePath: scenarioPath, contents: original})

    const probePath = path.join(workingFolder, 'launch_probe.sh')
    const probe = '#!/bin/bash\necho windows-e2e-probe\n'
    await invoke(driver, 'acrn_write', {filePath: probePath, contents: probe})
    assert.equal(await invoke(driver, 'acrn_read', {filePath: probePath}), probe,
      'the written launch artifact must round-trip through the workspace')
    assert.ok((await invoke(driver, 'acrn_read_dir', {path: workingFolder}))
      .some(entry => entry.path.endsWith('launch_probe.sh')))
    await invoke(driver, 'acrn_remove_file', {path: probePath})
    assert.ok(!(await invoke(driver, 'acrn_read_dir', {path: workingFolder}))
      .some(entry => entry.path.endsWith('launch_probe.sh')),
      'the launch artifact must be removed from the working folder')
  })

  e2eTest('rejects writes to files that are not Configurator artifacts', async () => {
    const error = await invokeError(driver, 'acrn_write', {
      filePath: path.join(workingFolder, 'unexpected.txt'),
      contents: 'nope',
    })
    assert.match(error, /not a Configurator artifact/i)
  })

  // Runs last: it leaves the working folder of the tests above.
  e2eTest('imports a Board into a new working folder', async () => {
    const newFolder = path.join(temporaryRoot, 'new-configuration')
    await fs.mkdir(newFolder, {recursive: true})
    const sourceBoard = path.join(repositoryRoot, 'misc', 'config_tools', 'data',
      'nuc11tnbi5', 'nuc11tnbi5.xml')
    await driver.executeScript('window.confirm = () => true;')

    await setDialogResponse(driver, {open: newFolder, confirm: true})
    await driver.executeScript("window.location.hash = '/'")
    const form = await welcomeForm(driver, 'Start a new configuration')
    await clickByTextWithin(driver, form, 'a', 'Browse for folder')
    const input = await driver.findElementWithin(form, 'input[type="text"]')
    await waitUntil(async () => samePath(await driver.property(input, 'value'), newFolder), {
      timeout: 30000,
      message: 'the browsed new working folder to be selected',
    })
    // The application resolves the folder; what it shows is the plain path.
    const shownFolder = String(await driver.property(input, 'value'))
    assert.ok(!shownFolder.startsWith('\\\\?\\'),
      `A path shown to the user must not carry the \\\\?\\ prefix: ${shownFolder}`)
    await clickByTextWithin(driver, form, 'button', 'Use this Folder')
    await waitForBody(driver,
      text => text.includes('No board information has been imported yet.'), {
        timeout: 60000,
        message: 'the new configuration page',
      })

    await setDialogResponse(driver, {open: sourceBoard, confirm: true})
    const boardSelected = async () => driver.executeScript(`
      return Array.from(document.querySelectorAll('select.form-select'))
        .map(select => select.value).find(value => value.toLowerCase().includes('nuc11tnbi5')) || null;
    `)
    await waitUntil(async () => {
      if (await boardSelected()) {
        return true
      }
      await clickByText(driver, 'a', 'Browse for file')
      return false
    }, {timeout: 30000, interval: 2000, message: 'the browsed Board to be selected'})
    await clickByText(driver, 'button', 'Import Board File')
    const importedBoard = path.join(newFolder, 'nuc11tnbi5.board.xml')
    await waitForBody(driver, text => text.includes('Current Board:') &&
      text.toLowerCase().includes('nuc11tnbi5.board.xml'), {
      timeout: 120000,
      message: 'the Board to import',
    })
    const imported = await fs.readFile(importedBoard, 'utf8')
    assert.ok(imported.includes('<acrn-config'), 'the imported Board file must be Board XML')
    const state = await currentScenarioState(driver)
    assert.ok(state && state.boardLoaded, 'the imported Board must load into the store')
  })
})
