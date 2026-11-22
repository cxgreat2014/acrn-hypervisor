/**
 * Read the Istanbul counters of the engine Web Worker.
 *
 * The worker has its own global scope, so its instrumented modules (the
 * Pyodide bootstrap and the engine host) never appear in window.__coverage__.
 * The worker answers a `coverage` message on a MessageChannel port with its
 * own counters. Resolves to null when the page has no engine or the worker no
 * longer answers (for example after the engine was disposed).
 */
export async function readEngineWorkerCoverage(driver, timeoutMs = 5000) {
    return driver.executeAsyncScript(`
        const done = arguments[arguments.length - 1];
        const timeoutMs = arguments[0];
        const root = document.querySelector('#app');
        const app = root && root.__vue_app__;
        const engine = app && app.config.globalProperties.$engine;
        const worker = engine && engine.client && engine.client.worker;
        if (!worker) {
            done(null);
            return;
        }
        const channel = new MessageChannel();
        const timer = setTimeout(() => done(null), timeoutMs);
        channel.port1.onmessage = event => {
            clearTimeout(timer);
            done(event.data || null);
        };
        worker.postMessage({type: 'coverage', port: channel.port2}, [channel.port2]);
    `, [timeoutMs])
}
