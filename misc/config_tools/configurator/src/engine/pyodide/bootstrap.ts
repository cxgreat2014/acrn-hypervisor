import type {PyodideRuntime} from "./client";

export default async function bootstrapPyodide(): Promise<PyodideRuntime> {
    // @ts-ignore -- this browser module is staged under Vite public at build time.
    const {loadPyodide} = await import(/* @vite-ignore */ '/third-party/pyodide/pyodide.mjs');
    const pyodide = await loadPyodide({
        indexURL: '/third-party/pyodide/'
    });
    await pyodide.loadPackage(['micropip', 'lxml', 'beautifulsoup4']);
    await pyodide.runPythonAsync(`
        import inspect
        import micropip

        # Pyodide 0.20 micropip predates dependency opt-out. Preserve that API for
        # private URL wheels without resolving dependencies from an index.
        if "deps" not in inspect.signature(micropip.install).parameters:
            from micropip._micropip import (
                PACKAGE_MANAGER,
                PackageMetadata,
                _install_wheel,
                _parse_wheel_url,
                fetch_bytes,
            )

            _legacy_micropip_install = micropip.install

            async def _compatible_micropip_install(requirements, keep_going=False, deps=True):
                if deps:
                    return await _legacy_micropip_install(
                        requirements, keep_going=keep_going
                    )

                urls = [requirements] if isinstance(requirements, str) else requirements
                for url in urls:
                    name, wheel, version = _parse_wheel_url(url)
                    name = name.lower()
                    wheel["wheel_bytes"] = await fetch_bytes(url)
                    await _install_wheel(name, wheel)
                    PACKAGE_MANAGER.installed_packages[name] = PackageMetadata(
                        name=name, version=str(version), source=url
                    )

            micropip.install = _compatible_micropip_install
        await micropip.install([
            '/third-party/xmltodict-0.12.0-py2.py3-none-any.whl',
            '/third-party/elementpath-2.5.0-py3-none-any.whl',
            '/third-party/defusedxml-0.7.1-py2.py3-none-any.whl',
            '/third-party/xmlschema-1.9.2-py3-none-any.whl'
        ])
        await micropip.install(
            '/third-party/acrn_config_tools-3.0-py3-none-any.whl',
            deps=False
        )
        await micropip.install(
            '/third-party/acrn_configurator_engine-0.1.0-py3-none-any.whl',
            deps=False
        )
    `);

    const version = pyodide.runPython(`
        import sys
        sys.version
    `);
    console.log(version);

    return pyodide;
}
