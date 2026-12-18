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
| `e2e-display.cjs` | Starts and stops the private virtual display (Xvfb plus openbox) that both runners give every Linux job. |
| `e2e-coverage.cjs` | Merges native and browser coverage and enforces the E2E gate. |
| `coverage.cjs`, `coverage-canonical.cjs` | Combine unit and E2E coverage. |

## Display environment

Both suites need a real display; `jsdom` or a headless DOM is not sufficient.
On Linux both runners (`e2e-parallel.cjs` for `yarn test:e2e` and
`yarn test:e2e:coverage`, `e2e-run.cjs` for `yarn test:e2e:serial`) give
every job attempt its own private X display: an Xvfb server with the openbox
window manager, started by `e2e-display.cjs`. No window appears on the
developer's desktop, and the developer's mouse, keyboard and focus changes
cannot reach the application under test, so the suites can run while the
machine is in use. Install the two packages once:

```bash
sudo apt-get install -y xvfb openbox
```

When a required program is missing, the runner stops before any suite starts
and prints the package to install. `E2E_DISPLAY` selects the display:

| `E2E_DISPLAY` | Display | Use |
| --- | --- | --- |
| `openbox` (default) | Private Xvfb + openbox per job | Normal local runs (CI runs no Linux E2E; only the Windows job runs E2E, on the desktop) |
| `xvfb` | Private Xvfb per job, no window manager | Diagnosis only; maximize/restore are no-ops |
| `host` | The caller's `DISPLAY` / `WAYLAND_DISPLAY`, unchanged | Debugging: watch the windows on the desktop (for example WSLg) |

For example, `E2E_DISPLAY=host yarn test:e2e` runs on the current desktop as
before. Windows ignores the variable and always uses the desktop.

The window-control tests in `configurator.e2e.js` read the native window
state through the window plugin. With `openbox` they assert that maximize
reports a maximized 1920x1080 window, that restore returns to the original
size, and that minimize reports a minimized window whose maximized state the
maximize button still toggles (openbox keeps the window minimized). With `xvfb` and `host` they only assert that no window call was
rejected, because those displays do not change the window the same way.

### How the private display works

- **Display number.** The helper scans upward from `:90` for a number that
  has no `/tmp/.X11-unix/X<n>` socket, no `/tmp/.X<n>-lock` lock file and no
  abstract socket in `/proc/net/unix`, and starts
  `Xvfb :<n> -displayfd 3 -screen 0 1920x1080x24 -nolisten tcp -nolisten unix -noreset`.
  The server's own lock file makes the claim atomic; if another process won
  the race, Xvfb exits and the helper tries the next number. Xvfb's automatic
  `-displayfd` search is not used because under WSLg `/tmp/.X11-unix` is a
  read-only mount and `:0` has a socket file but no lock file: the search
  would claim `:0` on the abstract socket, which X clients of the desktop try
  before the socket file. With `-nolisten unix` the server
  listens only on the abstract socket, so a killed server leaves no socket
  file behind.
- **Readiness.** The runner waits for Xvfb to write its display number to
  file descriptor 3, then starts `openbox --sm-disable` with an empty private
  `XDG_CONFIG_HOME` (the distribution `rc.xml`, not the developer's) and waits
  for its `--startup` command to create a marker file. Three displays start in
  about 0.1 s.
- **Environment.** `tauri-driver`, `WebKitWebDriver`, the application and
  `MiniBrowser` inherit `DISPLAY=:<n>`, `GDK_BACKEND=x11`, a private
  `XDG_RUNTIME_DIR` (mode 0700), `LIBGL_ALWAYS_SOFTWARE=1` and
  `WEBKIT_DISABLE_DMABUF_RENDERER=1`; `WAYLAND_DISPLAY` and `WAYLAND_SOCKET`
  are removed. The private runtime directory means GTK cannot find the
  desktop's `wayland-0` socket by default either. The session bus stays
  reachable: when `DBUS_SESSION_BUS_ADDRESS` was only implied by the old
  runtime directory, it is set explicitly.
- **One display per job.** Each native shard and the browser suite get their
  own display; a lost-session retry gets a fresh one. Separate displays keep
  the window-manager focus and stacking of one job away from the others. A
  shared display was measured as well (below) and was no faster.
- **Teardown.** The display of an attempt is stopped (openbox, then Xvfb;
  SIGTERM, then SIGKILL after 5 s) as soon as the attempt ends, whether it
  passed or failed, and its lock file and runtime directory are removed. On
  SIGINT, SIGTERM or SIGHUP the runner stops the suite processes and their
  drivers, waits for every display teardown and exits with 128 + the signal
  number. An `exit` handler kills anything left. If the runner itself is
  killed with SIGKILL, `setpriv --pdeathsig KILL` (util-linux) still stops
  Xvfb and openbox at once; the suite processes and their drivers then fail
  and exit on their own (the drivers took 20-60 s in the test), and the
  empty `/tmp/acrn-e2e-display-*` directories of that run remain.

The runner writes the display of every job to the job log
(`# E2E display :90 (...)`) and the mode to the summary line.

### Click fallbacks

When WebDriver reports a control as not interactable, the suites re-find it
and dispatch a DOM click so that a full run still passes. Each fallback
prints `E2E click fallback: <reason> (<selector> "<text>")`, and the summary
counts them per job in the `click-fallbacks` column, so a display that needs
the fallback shows up instead of passing silently. In the measured runs on
the private openbox displays all other clicks were real WebDriver clicks;
the fallbacks (0 to 4 per job, 2 to 5 per run) hit controls that had
just been re-rendered, mostly `Use a Different Board` right after a Bootstrap
modal closed, and now and then `Import Board File`, the `Hypervisor` tab or
the `Pre-launched VM` add button. Bare Xvfb and a shared display showed the same
pattern. The WSLg desktop was not counted, because the counter was added with
the private displays.

### Choosing the display: measurements

Measured on 2026-11-23 in WSL Ubuntu 24.04 (20 logical CPUs, 15 GiB,
WebKitGTK 2.52.6, GTK 3.24.41) with the non-coverage `yarn build:e2e`
binary. A probe started the native application through `tauri-driver` and a
MiniBrowser session on each candidate, clicked the maximize button twice,
clicked an input and a button with real WebDriver clicks, typed text, and took
a WebDriver screenshot:

| Candidate | Native window | Maximize / restore | Real clicks, typing | Screenshot | Notes |
| --- | --- | --- | --- | --- | --- |
| Xvfb alone | 1366x768, focused | no-op (stays 1366x768) | ok | ok (42 ms) | no window manager |
| Xvfb + openbox | 1366x768, focused | 1920x1080, back to 1366x768 | ok | ok (43 ms) | behaves like a desktop |
| Xvfb + matchbox | forced to 1920x1080 | no-op (always full screen) | ok | ok (55 ms) | changes every window size |
| Xvnc (TigerVNC) | 1366x768, focused | no-op | ok | ok (47 ms) | Xvfb plus a VNC server; no gain |
| Weston headless (Wayland) | 1366x805, `document.hasFocus()` false | 1920x1048, back to 1366x805 | ok | ok (80 ms) | no focus; Ubuntu 22.04 ships weston 9, whose options differ from weston 13 |
| Weston headless + Xwayland | not measured | | | | the probe did not detect the Xwayland display |
| GTK Broadway | negative viewport size | not run | `element not interactable` | broken | not usable |

Full `yarn test:e2e` runs on the same host (two native shards plus the browser
suite, 93 tests at the time, no retries in any run):

| Display | Result | Runner wall time | Click fallbacks |
| --- | --- | --- | --- |
| WSLg desktop (`:0`), the last two runs before this change | 93/93, 93/93 | 264.9 s, 265.7 s | not counted then |
| Private Xvfb per job, no window manager | 93/93 | 227.3 s | 2 |
| Private Xvfb + openbox per job (default) | 93/93 in all 6 runs | 224.9 s, 224.7 s, 217.0 s, 220.7 s, 223.8 s, 222.9 s | 3, 2, 5, 2, 2, 3 |
| One shared Xvfb + openbox for all jobs | 93/93 | 229.2 s | 3 |

`yarn test:e2e:coverage` on the default private displays passed 93/93 twice
(runner wall time 229.2 s and 227.3 s; 260.6 s and 254.6 s for the whole
command including the instrumented build) with the E2E gate at 97.03% statements,
95.56% branches, 97.92% functions and 97.06% lines, the same values as the
earlier WSLg coverage run.

During every private-display run a watcher sampled the desktop every 3-5 s: the
`:0` window tree kept its 3 toplevel windows, no X client connected to `:0`,
the number of connections to `wayland-0` stayed at its baseline of 1, and (in
every run except the first openbox run, whose watcher did not check it) every
`tauri-driver`, `WebKitWebDriver`, application and WebKit process had the
private `DISPLAY` and no `WAYLAND_DISPLAY`. The screenshots taken by the
suites show the rendered application.

Xvfb plus openbox was chosen: it passes the full suites with real clicks and
working screenshots, the window manager maps, focuses, maximizes and restores
windows like a desktop, it was about 15% faster than WSLg here, both packages
are small and available on Ubuntu 22.04 and 24.04, and nothing else is
needed. Weston would add a Wayland code path without focus and with
version-specific options; Broadway does not support WebDriver input. Earlier
notes (2026-11-22) observed the Tauri toplevel on a bare Xvfb as an unmapped
10x10 `InputOnly` window with failing clicks and 30-second screenshot
timeouts. The probe above did not reproduce that, but with a window manager
the suites no longer depend on it either way.

### Windows

The Windows suite (`tests/e2e/windows.e2e.js`) still opens the WebView2
window on the desktop. Hiding it is not implemented, because no low-risk
option was found:

- WebView2 has no headless mode for an embedded webview, and the WebView2
  options of msedgedriver (`additionalBrowserArguments`, `userDataFolder`,
  and so on) do not hide the host window.
- Making the window invisible or moving it off-screen needs a change in the
  application. The `e2e` build that the Windows suite runs adds only the
  dialog hook and the `ACRN_CONFIGURATOR_CONFIG_DIR` override; its window is
  the normal one. A hidden or occluded WebView2 also throttles rendering,
  which affects clicks and screenshots.
- A separate window station, desktop or logon session needs services or
  credentials, which a test runner should not set up.

Run the Windows suite in CI, in a virtual machine or in Windows Sandbox when
the desktop must stay free.

### Manual setup

To run a suite file by hand without the runners, start a display the same
way:

```bash
Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp &
DISPLAY=:99 openbox --sm-disable &
export DISPLAY=:99
unset WAYLAND_DISPLAY
export GDK_BACKEND=x11
export LIBGL_ALWAYS_SOFTWARE=1
export WEBKIT_DISABLE_DMABUF_RENDERER=1
```

Build the binaries first:

```bash
yarn build:e2e     # native suites (Linux and Windows); without the `e2e` feature the dialog hook is absent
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
exactly one shard. Every run that is not interrupted refreshes the timings
from the tests that passed, and the browser suite's duration when it passed
(each value is averaged with the previous one so one noisy run does not
reshuffle the plan). Tests that no longer exist are dropped. The files are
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

**Failures and retries.** A job fails when its process exits with a non-zero
status, when its TAP output reports a failed test (`# fail` above 0 or a
`not ok` line), or when it passed no test at all. A failed worker is retried,
once, on a fresh display, only when every test that failed lost its WebDriver
session (`invalid session id`, `session deleted`, `no such session` or
`session not created` in that test's error), or when no test reported a
failure but the output shows a lost session (the worker died before it could
report; node:test then reports only the test file, with its exit status).
A failed assertion (`ERR_ASSERTION`) is never a lost session, even if its
message or diff contains one of those phrases. The other workers keep
running and keep their results. A worker with any other failed test is not
retried, even if a lost session was also reported: the run fails, and the
summary, `summary.json` (`realFailures` per job) and stderr name those tests.
The decision is made by `scripts/e2e-retry.cjs`, from the error message,
error code and exit status the JSON reporter records for each failed test
(or from the TAP diagnostics when there are no JSON results). The first
attempt's log stays next to the retry log (`native-<n>.log`, `native-<n>.retry-1.log`),
and the completeness check uses the retry's manifest and results.
`e2e-run.cjs` (`test:e2e:serial`, `test:e2e:windows`) applies the same rule
per suite file, reading the failed tests from the TAP output: each file runs
in its own `node --test` process, in order, and only a file whose failures
are all lost sessions is run again. It passes `--test-reporter=tap` unless
the caller chose a reporter, because Node 24 prints the spec reporter even
when its output is piped.

When a `before()` or `after()` hook of a suite fails, node:test reports the
hook's error on the suite and marks its tests as cancelled. The cancelled
tests say nothing about the cause, so the hook's own error decides: a lost
session is retried, anything else is a real failure that names the suite.
The JSON reporter records only the cancelled tests, so `e2e-parallel.cjs`
falls back to the output in that case, as it does for a worker that died.

Under GitHub Actions `e2e-run.cjs` also prints each failed test, or the hook
that failed, as an `::error` annotation (at most 10, each cut to 4000
characters), or the last 40 lines of output when no test was reported.
Annotations are public; the job log needs a GitHub login.

**Summary.** At the end the runner prints, and writes to
`test-results/e2e/parallel/summary.json`, the display mode, the
test/pass/fail counts, attempts, start/end offsets, busy time and click
fallbacks of every job, the ten slowest tests, the retries, and any split
problem. The plan is in `parallel/plan.json`; keep it
together with the logs when reporting a failure, because the timing-balanced
split can group tests differently from one run to the next
(`E2E_BALANCE=round-robin` gives a fixed split). For every failed job the
runner also prints the path of its log and up to 20 `not ok` or `error:`
lines. It exits with 0 only when every job passed and the completeness check
found no problem; otherwise it exits with 1. An interrupted run (SIGINT,
SIGTERM or SIGHUP) neither refreshes the timings nor prints the summary, and
exits with 128 + the signal number.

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
been clean. The two idle-host benchmark sets below passed twice at N=3 and
twice at N=4, all on the same host; that supports such a setting on that
host, but is not yet enough evidence to change the default for every machine.

### Idle-host benchmark

Measured on 2026-11-23 in WSL Ubuntu 24.04 (20 logical CPUs, 15 GiB) on the
default private Xvfb + openbox displays, with nothing else of the workflow
running. The binary and `dist/` came from `yarn build:e2e && yarn build:web`
without `VITE_COVERAGE`. Each set of four `yarn test:e2e` runs was taken back
to back; every run passed all 95 tests (83 native + 12 browser) with no
retries. Runner wall time is the `E2E summary` line, yarn wall time the whole
command.

Set 1, code of `8124a93de` (1-minute load average 1.1 before the first run):

| Shards | Result | Runner wall | yarn wall | Per test | Click fallbacks |
| --- | --- | --- | --- | --- | --- |
| 2 (default) | 95/95 | 226.0 s | 226.1 s | 2.38 s | 5 |
| 2 (default) | 95/95 | 223.2 s | 223.4 s | 2.35 s | 4 |
| 3 | 95/95 | 157.5 s | 157.7 s | 1.66 s | 2 |
| 4 | 95/95 | 125.9 s | 126.0 s | 1.33 s | 5 |

Set 2, `60677f00f` (the same code; `yarn build:e2e` 21.5 s, `yarn build:web`
7.5 s; 1-minute load average 0.6 to 3.7 before the runs, mostly left over
from the previous run of the sequence):

| Shards | Result | Runner wall | yarn wall | Per test | Click fallbacks |
| --- | --- | --- | --- | --- | --- |
| 2 (default) | 95/95 | 226.1 s | 226.3 s | 2.38 s | 4 |
| 2 (default) | 95/95 | 224.8 s | 225.0 s | 2.37 s | 5 |
| 3 | 95/95 | 157.4 s | 157.5 s | 1.66 s | 4 |
| 4 | 95/95 | 127.3 s | 127.5 s | 1.34 s | 2 |

The second set reproduces the first within 1.6%. Per test is runner wall time
divided by the 95 tests. For comparison, the
WSLg baseline at N=2 took 280.8 s for 90 tests (3.12 s per test), and the six
earlier default runs on the private displays took 217.0-224.9 s for 93 tests
(mean 222.3 s, 2.39 s per test). Two default shards are therefore about 24%
faster per test than the WSLg baseline, and three and four shards cut the
whole run to 56% and 45% of the baseline wall time. In the four-shard run of
set 1 the lanes ended between 119.4 s and 125.9 s (the browser suite started at
87.2 s in the first free lane), so the balanced split kept the lanes within
about 7 s of each other.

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
| `E2E_DISPLAY` | Linux display: `openbox`, `xvfb` or `host` (see [Display environment](#display-environment)) | `openbox` |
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
