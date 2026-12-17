// SPDX-License-Identifier: BSD-3-Clause

import type { PyodideRuntime } from './host'

export default async function bootstrapPyodide(): Promise<PyodideRuntime> {
  // @ts-ignore -- this browser module is staged under Vite public at build time.
  const { loadPyodide } = await import(/* @vite-ignore */ '/third-party/pyodide/pyodide.mjs')
  const pyodide = await loadPyodide({
    indexURL: '/third-party/pyodide/',
  })
  await pyodide.loadPackage(['micropip', 'lxml', 'beautifulsoup4'])
  await pyodide.runPythonAsync(`
        import micropip

        # Every wheel is served from the application origin. Install without
        # dependency resolution so no request can reach an external index.
        await micropip.install([
            '/third-party/xmltodict-0.12.0-py2.py3-none-any.whl',
            '/third-party/elementpath-4.8.0-py3-none-any.whl',
            '/third-party/defusedxml-0.7.1-py2.py3-none-any.whl',
            '/third-party/xmlschema-3.4.5-py3-none-any.whl'
        ], deps=False)
        await micropip.install(
            '/third-party/acrn_config_tools-3.0-py3-none-any.whl',
            deps=False
        )
        await micropip.install(
            '/third-party/acrn_configurator_engine-0.1.0-py3-none-any.whl',
            deps=False
        )
    `)

  const version = pyodide.runPython(`
        import sys
        sys.version
    `)
  console.log(version)

  return pyodide
}
