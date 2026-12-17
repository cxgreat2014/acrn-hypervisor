// SPDX-License-Identifier: BSD-3-Clause

import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import BootstrapVue3 from 'bootstrap-vue-3'
import naive from 'naive-ui'
import scenarioJSONSchema from '../generated/scenario.json'
import { PyodideClient, PyodideEngine } from './engine/pyodide/client'
import { createTauriPlatform } from './platform/tauri'
import { installWebMock } from './platform/webMock'
import { createServicePlugin } from './stores/services'
import { useWorkspaceStore } from './stores/workspace'

async function main() {
  let platform
  if (window.__TAURI_INTERNALS__) {
    platform = createTauriPlatform()
  } else {
    const mockData = (await import('./platform/webMockData.json')).default
    platform = installWebMock({ files: mockData.files, history: mockData.history })
  }

  console.log('Pyodide Load Begin')
  const startedAt = Date.now()
  const serializedScenarioSchema = JSON.stringify(scenarioJSONSchema)
  // Pyodide runs in a dedicated module worker so engine calls never block
  // the page. Vite bundles the worker and rewrites this URL relative to the
  // page, which holds for tauri://localhost, http://tauri.localhost and a
  // static web server alike.
  const client = new PyodideClient(
    () =>
      new Worker(new URL('./engine/pyodide/worker.ts', import.meta.url), {
        type: 'module',
        name: 'acrn-configurator-engine',
      }),
    () => serializedScenarioSchema
  )
  await client.ready
  console.log('Pyodide Load Time: ' + (Date.now() - startedAt) + 'ms')
  const engine = new PyodideEngine(client)

  router.beforeEach(async (to) => {
    if (to.name === 'Config') {
      try {
        await platform.fs.openWorkingFolder(String(to.params.WorkingFolder ?? ''))
      } catch (error) {
        console.warn(`Working folder is not approved: ${error}`)
        return { name: 'Welcome' }
      }
    }
    return true
  })

  const app = createApp(App)
  const pinia = createPinia()
  pinia.use(createServicePlugin({ engine, platform }))
  app.use(pinia)
  app.use(BootstrapVue3)
  app.use(naive)
  app.use(router)
  app.config.unwrapInjectedRef = true

  await useWorkspaceStore(pinia).initialize()
  app.mount('#app')
}

main()
