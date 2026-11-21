import {spawn} from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import {WebDriverClient, waitUntil} from './webdriver.js'

const MINIBROWSER = process.env.MINIBROWSER_BINARY ||
    '/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser'
const WEBKIT_WEBDRIVER = process.env.WEBKIT_WEBDRIVER || '/usr/bin/WebKitWebDriver'

const CONTENT_TYPES = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.tar': 'application/x-tar',
    '.ttf': 'font/ttf',
    '.wasm': 'application/wasm',
    '.whl': 'application/zip',
    '.zip': 'application/zip',
}

export async function freePort() {
    const server = net.createServer()
    await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
    })
    const {port} = server.address()
    await new Promise(resolve => server.close(resolve))
    return port
}

/**
 * Serve a Vite build directory without any external dependency. The application
 * is a hash-router SPA, so only the root document needs an index fallback.
 */
export async function startStaticServer(root) {
    const rootDirectory = path.resolve(root)
    const sockets = new Set()
    const server = http.createServer(async (request, response) => {
        let pathname
        try {
            pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname)
        } catch {
            response.writeHead(400)
            response.end('bad request')
            return
        }
        if (pathname.endsWith('/')) {
            pathname += 'index.html'
        }
        const candidate = path.resolve(rootDirectory, '.' + pathname)
        const insideRoot = candidate === rootDirectory ||
            candidate.startsWith(rootDirectory + path.sep)
        if (!insideRoot) {
            response.writeHead(403)
            response.end('forbidden')
            return
        }
        try {
            const stats = await fsp.stat(candidate)
            const file = stats.isDirectory() ? path.join(candidate, 'index.html') : candidate
            const fileStats = await fsp.stat(file)
            response.writeHead(200, {
                'Cache-Control': 'no-store',
                'Content-Length': fileStats.size,
                'Content-Type': CONTENT_TYPES[path.extname(file).toLowerCase()] ||
                    'application/octet-stream',
            })
            fs.createReadStream(file).pipe(response)
        } catch {
            if (!path.extname(pathname)) {
                const index = path.join(rootDirectory, 'index.html')
                const stats = await fsp.stat(index)
                response.writeHead(200, {
                    'Cache-Control': 'no-store',
                    'Content-Length': stats.size,
                    'Content-Type': CONTENT_TYPES['.html'],
                })
                fs.createReadStream(index).pipe(response)
                return
            }
            response.writeHead(404)
            response.end('not found')
        }
    })
    server.on('connection', socket => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
    })
    await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
    })
    const {port} = server.address()
    const url = `http://127.0.0.1:${port}/`
    try {
        await waitUntil(async () => {
            const response = await fetch(url, {signal: AbortSignal.timeout(2000)})
            return response.ok
        }, {timeout: 15000, message: 'the static browser bundle server to serve index.html'})
    } catch (error) {
        // The caller only receives this handle after the function resolves, so
        // a failed readiness check must release the listener itself instead of
        // leaking it (and its keep-alive sockets) into the test runner.
        server.closeAllConnections?.()
        await new Promise(resolve => server.close(resolve))
        for (const socket of sockets) {
            socket.destroy()
        }
        throw error
    }
    return {
        url,
        port,
        async close() {
            // MiniBrowser keeps HTTP keep-alive sockets open; close them before
            // waiting for the listener so teardown cannot block the test runner.
            server.closeAllConnections?.()
            await new Promise(resolve => server.close(resolve))
            for (const socket of sockets) {
                socket.destroy()
            }
        },
    }
}

/**
 * Start WebKitWebDriver against MiniBrowser. The temporary HOME keeps the
 * driver's caches, cookies and configuration out of the user's profile.
 */
export async function startWebDriver({port, home, logPath, display, waylandDisplay}) {
    await fsp.mkdir(home, {recursive: true})
    const environment = {
        ...process.env,
        HOME: home,
        XDG_CACHE_HOME: path.join(home, '.cache'),
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_DATA_HOME: path.join(home, '.local', 'share'),
        TMPDIR: path.join(home, 'tmp'),
    }
    if (display) {
        environment.DISPLAY = display
    }
    if (waylandDisplay) {
        environment.WAYLAND_DISPLAY = waylandDisplay
    }
    await fsp.mkdir(environment.TMPDIR, {recursive: true})
    const log = fs.createWriteStream(logPath)
    const processHandle = spawn(WEBKIT_WEBDRIVER, [`--port=${port}`, '--host=127.0.0.1'], {
        detached: true,
        env: environment,
        stdio: ['ignore', 'pipe', 'pipe'],
    })
    processHandle.stdout.pipe(log)
    processHandle.stderr.pipe(log)
    let startupError = null
    processHandle.once('error', error => {
        startupError = error
        log.write(`Failed to start WebKitWebDriver: ${error.stack}\n`)
    })
    processHandle.once('exit', (code, signal) => {
        if (!startupError) {
            log.write(`WebKitWebDriver exited with code ${code}, signal ${signal}\n`)
        }
    })
    try {
        await waitUntil(async () => {
            if (startupError) {
                throw startupError
            }
            try {
                const response = await fetch(`http://127.0.0.1:${port}/status`, {
                    signal: AbortSignal.timeout(1000),
                })
                return response.ok
            } catch {
                return false
            }
        }, {timeout: 15000, message: 'WebKitWebDriver to listen'})
    } catch (error) {
        // The detached driver and its log stream are not visible to the caller
        // when startup fails, so shut them down before rethrowing.
        log.end()
        if (processHandle.pid) {
            try {
                process.kill(-processHandle.pid, 'SIGKILL')
            } catch {
                try {
                    processHandle.kill('SIGKILL')
                } catch {
                    // The driver already exited on its own.
                }
            }
        }
        throw error
    }
    return {
        process: processHandle,
        log,
        async stop() {
            log.end()
            if (!processHandle.pid) {
                return
            }
            try {
                process.kill(-processHandle.pid, 'SIGTERM')
            } catch {
                try {
                    processHandle.kill('SIGTERM')
                } catch {
                    return
                }
            }
            const exited = await Promise.race([
                new Promise(resolve => processHandle.once('exit', () => resolve(true))),
                new Promise(resolve => setTimeout(() => resolve(false), 5000)),
            ])
            if (!exited) {
                try {
                    process.kill(-processHandle.pid, 'SIGKILL')
                } catch {
                    // The process group is already gone.
                }
            }
        },
    }
}

/**
 * Create a real MiniBrowser session. Only the WebDriver transport is shared
 * with the native suite; the capabilities below select the browser frontend
 * instead of the Tauri application.
 */
export async function createBrowserSession({port, logPath}) {
    const baseURL = `http://127.0.0.1:${port}`
    let response
    try {
        response = await WebDriverClient.request(baseURL, 'POST', '/session', {
            capabilities: {
                alwaysMatch: {
                    browserName: 'MiniBrowser',
                    'webkitgtk:browserOptions': {
                        binary: MINIBROWSER,
                        args: ['--automation'],
                    },
                },
            },
        })
    } catch (error) {
        throw new Error(`Could not start MiniBrowser: ${error.message}`)
    }
    const sessionID = response.sessionId || response.value?.sessionId
    if (!sessionID) {
        throw new Error(`WebDriver did not return a session ID: ${JSON.stringify(response)}`)
    }
    if (logPath) {
        await fsp.writeFile(logPath, JSON.stringify({port, minibrowser: MINIBROWSER, sessionID}, null, 2))
    }
    return new WebDriverClient(baseURL, sessionID)
}
