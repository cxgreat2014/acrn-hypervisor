# E2E runner scripts

These scripts drive the suites in `tests/e2e/`. They never replace
application methods; the native suites use the real Tauri application through
`tauri-driver`, and the browser suite uses the production web build in a real
WebKitGTK `MiniBrowser`.

| Script | Purpose |
| --- | --- |
| `e2e-parallel.cjs` | Runs the native suite in duration-balanced isolated shards and the browser suite in the first free lane, then verifies and summarizes the run. |
| `e2e-results-reporter.mjs` | `node:test` reporter used by `e2e-parallel.cjs` to record each test's name, outcome and duration as JSON. |
| `e2e-run.cjs` | `node --test` wrapper that retries a suite file once only when the WebDriver session was lost. |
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

**Test split.** Every native worker registers the whole suite through
`tests/e2e/shard.js` and keeps only its own tests, in declaration order. The
runner builds a longest-processing-time-first plan from the per-test
durations in `test-results/e2e/timings.json` (`timings-coverage.json` for
`E2E_COVERAGE=true`, whose instrumented build is slower) and passes it as
`E2E_SHARD_PLAN`. Tests the plan does not name, and every test when there are
no timings or `E2E_BALANCE=round-robin` is set, fall back to
`ordinal % E2E_SHARDS`. All workers compute the same answer, so a test runs in
exactly one shard. Each passing run refreshes the timings (averaged with the
previous value so one noisy run does not reshuffle the plan); the files are
build output under `test-results/` and are not committed. Deleting them
returns to the round-robin split.

**Completeness check.** Each worker writes the list of registered tests and
their shards to `test-results/e2e/parallel/native-<n>.manifest.json`, and the
JSON reporter records the tests it actually ran. The run fails if the workers
disagree on the list or if any registered test did not run exactly once, even
when every executed test passed.

**Browser suite.** The browser suite starts in the lane of the first native
worker that finishes, so at most `E2E_SHARDS` WebKit sessions run at once.
The previous runner kept the browser suite out of the native phase because a
third WebKit process next to two native workers made WebDriver clicks flaky;
taking over a finished lane keeps the session count at the shard count. The
plan reserves the browser suite's measured duration in lane 0, so that lane
gets less native work and usually finishes first.

**Retries.** Only a worker whose failed output reports a lost WebDriver
session is retried, once; the other workers keep running and keep their
results. Any other failure is reported without a retry. The first attempt's
log stays next to the retry log (`native-<n>.log`, `native-<n>.retry-1.log`),
and the completeness check uses the retry's manifest and results.
`e2e-run.cjs` (`test:e2e:serial`, `test:e2e:windows`) applies the same rule
per suite file: each file runs in its own `node --test` process, in order, and
only a file whose session was lost is run again.

**Summary.** At the end the runner prints, and writes to
`test-results/e2e/parallel/summary.json`, the test/pass/fail counts, attempts,
start/end offsets and busy time of every job, the ten slowest tests, the
retries, and any split problem. The plan is in `parallel/plan.json`; keep it
together with the logs when reporting a failure, because the timing-balanced
split can group tests differently from one run to the next.

**Polling.** The native and browser `waitUntil` helpers poll every 100 ms
(`E2E_POLL_INTERVAL_MS`). With the former 250 ms interval each native shard
spent about 95 s of its ~250 s in poll sleeps (about 380 sleeps); at 100 ms
the shard sleeps about 700 times for about 70 s, and the back-to-back N=2 run
finished about 14 s sooner (one sample each on a loaded host). The Windows
suite keeps the 250 ms helper default.

`E2E_TIMEOUT_SCALE` multiplies the `waitUntil` timeouts in both native and
browser suites.

**Windows.** On Windows `e2e-parallel.cjs` runs `tests/e2e/windows.e2e.js` as
one job, as before: no timings, plan, manifest or completeness check, and the
same lost-session retry.

### Shard count

The default is **2** native shards on Linux and 1 on Windows; `E2E_SHARDS`
(1–8) overrides it. Stability comes first:

- With the browser suite in the first free lane, two shards never put more
  than two WebKit sessions on the display, the same load as the native phase
  of the earlier two-shard runner, whose WSLg baseline passed 90/90.
- Three and four shards were clearly faster in the preliminary measurements
  below, but each of them failed a UI race (one test in one run each, 2 of 10
  runs at N=3/4) before the latest waits were added. Four shards then passed
  three runs in a row, all on one loaded host. That is too little evidence
  for a default that every developer machine and CI runner inherits.
- More workers raise the CPU and display contention that those races depend
  on, and a smaller host has less headroom than the 20-thread measurement
  host.

Raise `E2E_SHARDS` to 3 or 4 on a host where repeated runs at that count have
been clean. The definitive benchmark on an idle host is still to be measured;
as a first data point, two back-to-back default runs on the same host with no
other jobs passed 90/90 in 268.4 s and 266.8 s (runner wall time).

### Measurements

Preliminary numbers, measured on 2026-11-23 on WSLg (20 logical CPUs, 15 GiB)
with the non-coverage `yarn build:e2e` binary **while three other build and
test jobs were loading the machine** (1-minute load average 3–13). Absolute
times are noisy and the raw logs were not kept; the runs were taken back to
back for comparison only. Wall time is the whole `yarn test:e2e` command.

| Runner | Shards | Split | Poll | Result | Wall time |
| --- | --- | --- | --- | --- | --- |
| previous (browser after all native workers) | 2 | round-robin | 250 ms | 89/1 | 301.4 s |
| current | 2 | round-robin (no timings yet) | 250 ms | 90/0 | 293.3 s |
| current | 2 | timings | 250 ms | 90/0 | 275.8 s |
| current | 2 | timings | 100 ms | 90/0 | 261.4 s |
| current | 3 | timings | 100 ms | 89/1, 90/0 | 206.7 s, 196.2 s |
| current | 4 | timings | 100 ms | 90/0, 90/0 | 152.1 s, 162.4 s |
| current + accordion wait | 4 | timings | 100 ms | 90/0, 90/0, 89/1 | 161.5 s, 163.3 s, 179.8 s |
| current + viewport wait | 4 | timings | 100 ms | 90/0, 90/0, 90/0 | 168.0 s, 161.3 s, 162.4 s |

The single failures were UI races, not split errors, as diagnosed from the
run logs at the time. Two timed out waiting for the Scenario overwrite dialog
after clicking a button inside an accordion that was still expanding, and one lost a click right after the window had been
maximized and restored. `expandAccordion` in both suites now also waits for
the Bootstrap `.collapsing` transition to end, and the maximize/restore test
waits until the viewport size has stayed the same for three polls after each
change. At N=4 the peak memory in use on the whole machine, including the
other jobs, was 6.8–9.5 GiB.

An earlier matrix (2026-11-22, before the click and dialog fixes) showed that
bare Xvfb at N=2–5 failed at least one test per run and that
`E2E_TIMEOUT_SCALE=2` did not clear those failures; after the fixes Xvfb passed
90/90 at N=2 (287 s), N=3 (twice, 215–225 s) and N=4 (176 s).

## Environment variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `E2E_SHARDS` | Native shard count (1–8) | 2 on Linux, 1 on Windows |
| `E2E_BALANCE` | `round-robin` ignores recorded timings | timing-balanced when timings exist |
| `E2E_POLL_INTERVAL_MS` | Poll interval of the native and browser `waitUntil` helpers | 100 |
| `E2E_TIMEOUT_SCALE` | Multiplier for E2E wait timeouts | 1 |
| `TAURI_E2E_BINARY` | Application under test | `src-tauri/target/release/acrn-configurator[.exe]` |
| `TAURI_DRIVER` | Tauri WebDriver adapter | `tauri-driver` |
| `WEBKIT_WEBDRIVER` | Linux native driver | `WebKitWebDriver` |
| `MINIBROWSER_BINARY` | Browser suite executable | distribution `MiniBrowser` |
| `BROWSER_E2E_DIST` | Browser bundle directory | `dist/` |

`E2E_SHARD`, `E2E_SHARD_PLAN` and `E2E_SHARD_MANIFEST` are set by
`e2e-parallel.cjs` for each worker and are not meant to be set by hand.

Artifacts and driver logs are written under `test-results/e2e/`; the runner's
logs, manifests, plan and summary are in `test-results/e2e/parallel/`.
