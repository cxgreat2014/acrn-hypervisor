# E2E runner scripts

These scripts drive the suites in `tests/e2e/`. They never replace
application methods; the native suites use the real Tauri application through
`tauri-driver`, and the browser suite uses the production web build in a real
WebKitGTK `MiniBrowser`.

| Script | Purpose |
| --- | --- |
| `e2e-parallel.cjs` | Runs the native suite in isolated shards, then the browser suite. |
| `e2e-run.cjs` | `node --test` wrapper that retries a suite once only when the WebDriver session was lost. |
| `e2e-coverage.cjs` | Merges native and browser coverage and enforces the E2E gate. |
| `coverage.cjs`, `coverage-canonical.cjs` | Combine unit and E2E coverage. |

## Display environment

Both suites need a real display; `jsdom` or a headless DOM is not sufficient.
WSLg works with its normal environment (`DISPLAY=:0`,
`WAYLAND_DISPLAY=wayland-0`). An X virtual framebuffer also works. Start it
with a display of your choice and export the variables below; no
machine-specific path is required:

```bash
Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp &
export DISPLAY=:99
unset WAYLAND_DISPLAY
export GDK_BACKEND=x11
export WEBKIT_DISABLE_COMPOSITING_MODE=1
export LIBGL_ALWAYS_SOFTWARE=1
export WEBKIT_DISABLE_DMABUF_RENDERER=1
```

The software-rendering variables keep WebKitGTK stable when no GPU is
available. Under Xvfb, unset `WAYLAND_DISPLAY` so clients do not try the
Wayland path.

A bare Xvfb has no window manager, so the Tauri window can be reported as an
unmapped `InputOnly` 10x10 toplevel. Direct WebDriver clicks then fail with
`element not interactable`, and screenshot requests can time out after 30
seconds. None of the rendering variables changes that mapping; the suites
re-find the element and fall back to a DOM click, so full runs pass, but
failure screenshots under bare Xvfb are not reliable.

Build the binaries first:

```bash
yarn build:e2e     # Linux native suite; without the `e2e` feature the dialog hook is absent
yarn build:web     # browser suite bundle in dist/
```

## Parallelism

`e2e-parallel.cjs` gives every native shard its own `E2E_SHARD` /
`E2E_SHARDS`, temporary `HOME` and `XDG_*` directories, ports, and artifacts.
The browser suite runs after the native workers finish so three WebKit
processes do not compete for the display.

`E2E_SHARDS` overrides the shard count (1–8). The default is 2 on Linux and 1
on Windows. The default was measured on 2026-11-22 with the non-coverage
`yarn build:e2e` binary, before the click and dialog fixes:

| Display | Shards | Repeats (pass/fail) | Wall time |
| --- | --- | --- | --- |
| WSLg | 2 | 90/0 | 280.8 s |
| Xvfb | 2 | 89/1, 87/3 | ~333 s |
| Xvfb | 3 | 87/3, 87/3 | ~262 s |
| Xvfb | 4 | 89/1, 88/2 | ~196 s |
| Xvfb | 5 | 89/1, 89/1 | ~180 s |

Only the WSLg N=2 baseline repeated cleanly in that matrix; no Xvfb N had a
zero-failure repeat. `E2E_TIMEOUT_SCALE=2` reruns of the failing shard counts
produced 89/1, 87/3, 87/3, and 87/3, so a larger timeout does not clear the
remaining failures. After the fixes, Xvfb passed 90/90 at N=2 (287 s), N=3
(twice, 215–225 s), and N=4 (176 s). Keep the default at 2 for headroom and
raise `E2E_SHARDS` explicitly on a host that can take the extra flake risk.

`E2E_TIMEOUT_SCALE` multiplies the `waitUntil` timeouts in both native and
browser suites.

## Environment variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `E2E_SHARDS` | Native shard count (1–8) | 2 on Linux, 1 on Windows |
| `E2E_TIMEOUT_SCALE` | Multiplier for E2E wait timeouts | 1 |
| `TAURI_E2E_BINARY` | Application under test | `src-tauri/target/release/acrn-configurator[.exe]` |
| `TAURI_DRIVER` | Tauri WebDriver adapter | `tauri-driver` |
| `WEBKIT_WEBDRIVER` | Linux native driver | `WebKitWebDriver` |
| `MINIBROWSER_BINARY` | Browser suite executable | distribution `MiniBrowser` |
| `BROWSER_E2E_DIST` | Browser bundle directory | `dist/` |

Artifacts and driver logs are written under `test-results/e2e/`.
