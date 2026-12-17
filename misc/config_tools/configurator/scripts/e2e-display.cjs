// SPDX-License-Identifier: BSD-3-Clause

/**
 * Private virtual displays for the Linux E2E suites.
 *
 * By default every E2E job on Linux gets its own X virtual framebuffer (Xvfb)
 * with the openbox window manager, so no window appears on the developer's
 * desktop and the developer's mouse, keyboard and focus changes cannot reach
 * the application under test. The window manager maps, focuses, maximizes
 * and restores the toplevel windows like a desktop session does; a bare Xvfb
 * leaves maximize/restore as no-ops (scripts/README.md, "Display
 * environment").
 *
 * E2E_DISPLAY selects the display:
 *   openbox  Xvfb plus openbox (default on Linux)
 *   xvfb     Xvfb without a window manager (diagnosis only)
 *   host     the caller's DISPLAY / WAYLAND_DISPLAY, unchanged (debugging)
 * Other platforms always use the host display.
 *
 * Display numbers are chosen by scanning from FIRST_DISPLAY for a number that
 * has no socket file, lock file or abstract socket. Xvfb's own -displayfd
 * search is not used: under WSLg /tmp/.X11-unix is read-only, so the search
 * skips every file socket and would claim the abstract socket of display :0,
 * which the host clients would then connect to. The server listens only on
 * the Linux abstract socket (-nolisten unix), so a killed server leaves no
 * socket file behind; binding that socket is atomic, and a lost race just
 * moves on to the next number.
 */
'use strict'

const {spawn, spawnSync} = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const MODES = ['openbox', 'xvfb', 'host']
const SCREEN = '1920x1080x24'
const FIRST_DISPLAY = 90
const DISPLAY_ATTEMPTS = 50
const READY_TIMEOUT_MS = 15000
const STOP_TIMEOUT_MS = 5000
// Executable -> Ubuntu/Debian package that provides it.
const PACKAGES = {Xvfb: 'xvfb', openbox: 'openbox'}

const active = new Set()
const reserved = new Set()

function displayMode(env = process.env) {
    if (process.platform !== 'linux') {
        return 'host'
    }
    const requested = String(env.E2E_DISPLAY || 'openbox').trim().toLowerCase()
    if (!MODES.includes(requested)) {
        throw new Error(`E2E_DISPLAY must be one of ${MODES.join(', ')}; got "${env.E2E_DISPLAY}".`)
    }
    return requested
}

function findExecutable(name, env = process.env) {
    for (const directory of String(env.PATH || '').split(path.delimiter)) {
        if (!directory) {
            continue
        }
        const candidate = path.join(directory, name)
        try {
            fs.accessSync(candidate, fs.constants.X_OK)
            return candidate
        } catch {
            // Not in this PATH entry.
        }
    }
    return null
}

/**
 * Fail early, before any suite starts, when a tool of the selected mode is
 * missing. The message names the package to install and the opt-out.
 */
function checkTools(mode, env = process.env) {
    const needed = mode === 'openbox' ? ['Xvfb', 'openbox'] : mode === 'xvfb' ? ['Xvfb'] : []
    const missing = needed.filter(name => !findExecutable(name, env))
    if (missing.length === 0) {
        return
    }
    const packages = missing.map(name => PACKAGES[name])
    throw new Error(
        `E2E_DISPLAY=${mode} runs the E2E suites on a private virtual display and needs ` +
        `${missing.join(' and ')}, which ${missing.length > 1 ? 'are' : 'is'} not on PATH.\n` +
        `Install: sudo apt-get install -y ${packages.join(' ')}\n` +
        'Or set E2E_DISPLAY=host to run on the current DISPLAY (windows will appear on the desktop).')
}

function displayInUse(number, unixSockets) {
    const socket = `/tmp/.X11-unix/X${number}`
    return fs.existsSync(socket) || fs.existsSync(`/tmp/.X${number}-lock`) ||
        unixSockets.some(entry => entry === socket || entry === `@${socket}`)
}

function listUnixSockets() {
    try {
        return fs.readFileSync('/proc/net/unix', 'utf8').split('\n')
            .map(line => line.trim().split(/\s+/)[7])
            .filter(Boolean)
    } catch {
        return []
    }
}

function quoteForGShell(value) {
    return `'${value.replace(/'/g, "'\\''")}'`
}

// Kill the servers if this process dies without running its handlers (e.g.
// SIGKILL). setpriv is part of util-linux and present on every Ubuntu.
function withParentDeathSignal(command, args, env) {
    const setpriv = findExecutable('setpriv', env)
    return setpriv
        ? [setpriv, ['--pdeathsig', 'KILL', '--', command, ...args]]
        : [command, args]
}

function waitForExit(child, timeout) {
    if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve(true)
    }
    return new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), timeout)
        child.once('exit', () => {
            clearTimeout(timer)
            resolve(true)
        })
    })
}

async function terminate(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
        return
    }
    try {
        child.kill('SIGTERM')
    } catch {
        return
    }
    if (!await waitForExit(child, STOP_TIMEOUT_MS)) {
        try {
            child.kill('SIGKILL')
        } catch {
            // Already gone.
        }
        await waitForExit(child, STOP_TIMEOUT_MS)
    }
}

/**
 * Start Xvfb on `number`. Resolves with the server once it reports readiness
 * through -displayfd, or with null when it exits first (the number was taken
 * in the meantime).
 */
function startServer(xvfb, number, log, env) {
    const [command, args] = withParentDeathSignal(xvfb, [
        `:${number}`, '-displayfd', '3', '-screen', '0', SCREEN,
        '-nolisten', 'tcp', '-nolisten', 'unix', '-noreset',
    ], env)
    const server = spawn(command, args, {env, stdio: ['ignore', log, log, 'pipe']})
    return new Promise((resolve, reject) => {
        let output = ''
        const timer = setTimeout(() => {
            server.kill('SIGKILL')
            reject(new Error(`Xvfb :${number} did not become ready within ${READY_TIMEOUT_MS} ms`))
        }, READY_TIMEOUT_MS)
        server.stdio[3].on('data', chunk => {
            output += chunk
            if (output.includes('\n')) {
                clearTimeout(timer)
                resolve(server)
            }
        })
        server.once('error', error => {
            clearTimeout(timer)
            reject(error)
        })
        server.once('exit', () => {
            clearTimeout(timer)
            resolve(null)
        })
    })
}

function startWindowManager(openbox, display, runtimeDirectory, log, env) {
    const ready = path.join(runtimeDirectory, 'openbox.ready')
    const [command, args] = withParentDeathSignal(openbox, [
        '--sm-disable', '--startup', `touch ${quoteForGShell(ready)}`,
    ], env)
    // An empty XDG_CONFIG_HOME makes openbox use the distribution rc.xml
    // instead of the developer's own configuration.
    const manager = spawn(command, args, {
        env: {...env, DISPLAY: display, XDG_CONFIG_HOME: path.join(runtimeDirectory, 'wm-config')},
        stdio: ['ignore', log, log],
    })
    return new Promise((resolve, reject) => {
        const started = Date.now()
        const poll = setInterval(() => {
            if (fs.existsSync(ready)) {
                clearInterval(poll)
                resolve(manager)
            } else if (manager.exitCode !== null || manager.signalCode !== null) {
                clearInterval(poll)
                reject(new Error(`openbox exited during startup (${manager.exitCode ?? manager.signalCode})`))
            } else if (Date.now() - started > READY_TIMEOUT_MS) {
                clearInterval(poll)
                manager.kill('SIGKILL')
                reject(new Error(`openbox did not start within ${READY_TIMEOUT_MS} ms`))
            }
        }, 25)
    })
}

/**
 * Environment for the suites on a private display: X11 only, no route to the
 * host Wayland compositor (WAYLAND_DISPLAY unset and a private
 * XDG_RUNTIME_DIR, where a default "wayland-0" cannot be found) and software
 * rendering, as Xvfb has no GPU.
 */
function displayEnvironment(base, display, runtimeDirectory) {
    const env = {...base, DISPLAY: display, GDK_BACKEND: 'x11', XDG_RUNTIME_DIR: runtimeDirectory}
    delete env.WAYLAND_DISPLAY
    delete env.WAYLAND_SOCKET
    // Keep the session bus reachable when it was only implied by the old
    // runtime directory.
    if (!env.DBUS_SESSION_BUS_ADDRESS && base.XDG_RUNTIME_DIR &&
        fs.existsSync(path.join(base.XDG_RUNTIME_DIR, 'bus'))) {
        env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${path.join(base.XDG_RUNTIME_DIR, 'bus')}`
    }
    env.LIBGL_ALWAYS_SOFTWARE = env.LIBGL_ALWAYS_SOFTWARE || '1'
    env.WEBKIT_DISABLE_DMABUF_RENDERER = env.WEBKIT_DISABLE_DMABUF_RENDERER || '1'
    return env
}

/**
 * Start a display for one E2E job. Returns {mode, display, env, stop()}; in
 * host mode env is the base environment and stop() does nothing.
 */
async function startDisplay({mode = displayMode(), env = process.env, logPath} = {}) {
    if (mode === 'host') {
        return {mode, display: env.DISPLAY || null, env: {...env}, async stop() {}}
    }
    checkTools(mode, env)
    const xvfb = findExecutable('Xvfb', env)
    const runtimeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'acrn-e2e-display-'))
    fs.chmodSync(runtimeDirectory, 0o700)
    const log = fs.openSync(logPath || path.join(runtimeDirectory, 'display.log'), 'a')
    const session = {
        mode, display: null, env: null, server: null, manager: null, number: null, runtimeDirectory,
    }
    let stopped = null
    // The session stays in `active` until it is fully stopped, so a signal
    // handler that calls stopAllDisplays() while an attempt is already
    // stopping its display still waits for that teardown to finish.
    session.stop = () => {
        stopped = stopped || (async () => {
            await terminate(session.manager)
            await terminate(session.server)
            if (session.number !== null) {
                reserved.delete(session.number)
                removeOwnLockFile(session.number, session.server)
            }
            try {
                fs.closeSync(log)
            } catch {
                // Already closed.
            }
            fs.rmSync(runtimeDirectory, {recursive: true, force: true})
            active.delete(session)
        })()
        return stopped
    }
    active.add(session)
    try {
        let number = FIRST_DISPLAY
        for (let attempt = 0; attempt < DISPLAY_ATTEMPTS && !session.server; attempt += 1) {
            const sockets = listUnixSockets()
            while (reserved.has(number) || displayInUse(number, sockets)) {
                number += 1
            }
            reserved.add(number)
            const server = await startServer(xvfb, number, log, env)
            if (server) {
                session.server = server
                session.number = number
            } else {
                reserved.delete(number)
                number += 1
            }
        }
        if (!session.server) {
            throw new Error(`Could not start Xvfb on any display from :${FIRST_DISPLAY} to :${number}`)
        }
        session.display = `:${session.number}`
        if (mode === 'openbox') {
            session.manager = await startWindowManager(
                findExecutable('openbox', env), session.display, runtimeDirectory, log, env)
        }
        session.env = displayEnvironment(env, session.display, runtimeDirectory)
        return session
    } catch (error) {
        await session.stop()
        throw error
    }
}

function removeOwnLockFile(number, server) {
    const lock = `/tmp/.X${number}-lock`
    try {
        if (server && Number.parseInt(fs.readFileSync(lock, 'utf8'), 10) === server.pid) {
            fs.rmSync(lock, {force: true})
        }
    } catch {
        // No lock file was written.
    }
}

/** Stop every display that is still running (signal and failure paths). */
function stopAllDisplays() {
    return Promise.all([...active].map(session => session.stop()))
}

/** Last-resort synchronous cleanup for process.on('exit'). */
function killAllDisplaysNow() {
    for (const session of active) {
        for (const child of [session.manager, session.server]) {
            try {
                child?.kill('SIGKILL')
            } catch {
                // Already gone.
            }
        }
        if (session.number !== null) {
            removeOwnLockFile(session.number, session.server)
        }
        fs.rmSync(session.runtimeDirectory, {recursive: true, force: true})
    }
    active.clear()
}

/**
 * All live descendants of `pid` (Linux /proc). Used on signals to stop the
 * whole tree of a job, including drivers that run in their own process
 * group.
 */
function descendants(pid) {
    const children = new Map()
    let entries = []
    try {
        entries = fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))
    } catch {
        return []
    }
    for (const entry of entries) {
        try {
            const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8')
            const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])
            if (!children.has(parent)) {
                children.set(parent, [])
            }
            children.get(parent).push(Number(entry))
        } catch {
            // The process exited while scanning.
        }
    }
    const result = []
    const pending = [pid]
    while (pending.length > 0) {
        for (const child of children.get(pending.pop()) || []) {
            result.push(child)
            pending.push(child)
        }
    }
    return result
}

/**
 * The command that stops a whole process tree where /proc does not exist:
 * taskkill on Windows (signals there end only the direct child). Null on
 * platforms that use the /proc walk.
 */
function treeKillCommand(platform, pid) {
    return platform === 'win32' ? ['taskkill', ['/PID', String(pid), '/T', '/F']] : null
}

/** Send `signal` to a process and all of its descendants. */
function signalTree(pid, signal) {
    const command = treeKillCommand(process.platform, pid)
    if (command) {
        // Windows has no graceful signal for a tree; end it at once.
        spawnSync(command[0], command[1], {stdio: 'ignore', timeout: STOP_TIMEOUT_MS})
        return
    }
    for (const target of [pid, ...descendants(pid)]) {
        try {
            process.kill(target, signal)
        } catch {
            // Already gone.
        }
    }
}

function describeMode(mode) {
    return {
        openbox: 'private Xvfb + openbox display per job',
        xvfb: 'private Xvfb display per job (no window manager)',
        host: 'host display',
    }[mode]
}

module.exports = {
    checkTools,
    describeMode,
    displayMode,
    killAllDisplaysNow,
    signalTree,
    startDisplay,
    stopAllDisplays,
    treeKillCommand,
}
