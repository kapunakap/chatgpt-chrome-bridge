# ChatGPT Chrome Bridge

<img width="1672" height="941" alt="ChatGPT → Secure MCP Tunnel → Chrome on Personal Mac" src="https://github.com/user-attachments/assets/6ddbd299-ef4a-4fad-941b-7b3864252e3d" />

Control your existing signed-in Chrome on your Mac from ChatGPT through OpenAI Secure MCP Tunnel and [BrowserJack](https://github.com/stickerdaniel/browserjack).

**Uses OpenAI's existing official Chrome extension. No additional Chrome extension is installed.**

This is an **unofficial, experimental bridge**. It opens no public inbound port, runs no hosted browser, and installs no extra browser extension. ChatGPT reaches a local stdio MCP server through OpenAI's official `tunnel-client`; BrowserJack then reuses the browser runtime already installed by the official ChatGPT/Codex desktop app.

## Architecture

```text
ChatGPT
  -> OpenAI Secure MCP Tunnel
  -> tunnel-client on your Mac
  -> BrowserJack stdio MCP
  -> OpenAI browser runtime
  -> existing signed-in Chrome
```

## Compatibility

The bridge is deliberately fail-closed to an exact browser-runtime fingerprint rather than a marketing app version. The signed plugin metadata is feature-detected from either `extension-ids.json` or the legacy `extension-id.json`; the Chrome store ID is selected from the signed Chrome entry, never from the first native-host origin. The browser service can live under the signed `chrome` or `browser` plugin in the current app.

The desktop's v2 runtime catalogue can contain only historical app registrations after an update. The bridge never uses those older executable paths. It resolves the current signed app directly in that case, with the same signature, fingerprint, native-host byte-identity, extension-origin, and containment checks. A registration for the current app remains authoritative: invalid identities, protocols, or duplicate current entries still fail closed. The bridge does not rewrite OpenAI's registries or Chrome's registration.

When the browser fingerprint is already approved, a new app version/build is tested once by the local BrowserJack runtime and cached as an exact per-build result. A new fingerprint requires a live doctor check and a real Chrome smoke test. Local Chrome can run that review automatically after the Mac owner opts in. Identity, signature, byte-identity, and containment mismatches always fail closed.

The Local Chrome supervisor watches the signed app generation. After a compatible update, it revalidates the new generation and exits instead of swapping BrowserJack under the existing process-affine stdio connection. `tunnel-client` then shuts down, and the launchd `KeepAlive` service starts a fresh tunnel-client process, supervisor, BrowserJack child, and MCP session. An unapproved or incompatible generation remains fail-closed in the existing supervisor with explicit unavailable errors, without repeatedly exiting into a launchd restart loop.

BrowserJack 0.3.0 does not understand the current OpenAI desktop layout/signing behavior used by this tested build. `scripts/prepare-browserjack.sh` builds a pinned BrowserJack checkout with the narrow compatibility adaptation used by this project and makes the live doctor require a real Chrome backend. The tested build continues to run BrowserJack inside its restricted outer Codex sandbox. No OpenAI binary, extension, browser profile, or app bundle is modified or redistributed.

## Requirements

Successful `js_reset` responses and the live `js` tool description include the current signed-app bootstrap URL. If ChatGPT cached a versioned path in the current user's OpenAI Chrome plugin cache, the bridge can replace a leading literal import with the current signed client before execution. The replacement must match the serving runtime's verified hash. The rest of the request runs once. Update recovery can therefore reuse the existing tool list.

`BRIDGE_LOCAL_READY=1` covers startup and backend discovery only. Page-operation acceptance requires `node scripts/browserjack-mcp-smoke.mjs`; failures include the exact smoke stage.

- macOS on Apple Silicon for the hosted service. The standalone DevKit Chrome review build also supports native Intel Node (x64) on Intel Macs with matching signed Chrome components. Rosetta is unsupported.
- official ChatGPT/Codex desktop app installed at `/Applications/ChatGPT.app`
- the official ChatGPT/Codex Chrome integration already installed and working in Chrome
- Homebrew
- Node.js 22+ (the bootstrap script installs Homebrew `node@22` when needed)
- official OpenAI `tunnel-client 0.0.14` (the bootstrap upgrades through `openai/tools` and fails closed on another version)
- an OpenAI Secure MCP Tunnel associated with your Platform organization and ChatGPT workspace
- a runtime API key with **Tunnels Read + Use**, stored in a local mode-`600` file
- ChatGPT developer mode / permission to create a custom app

Official tunnel documentation: [OpenAI Secure MCP Tunnels](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels).

## 1. Provision the OpenAI tunnel

Do this once in the OpenAI Platform organization you want to use:

1. Open **OpenAI Platform → Tunnels** and create a tunnel.
2. Associate it with the ChatGPT workspace where you will create the browser app.
3. Copy the resulting `tunnel_...` ID.
4. Create or use a runtime API key for a principal with **Tunnels Read + Use**.
5. Store that key outside this repository and restrict it to your user.

For example:

```bash
mkdir -p "$HOME/.config/chatgpt-browser-bridge"
chmod 700 "$HOME/.config/chatgpt-browser-bridge"
umask 077
cat > "$HOME/.config/chatgpt-browser-bridge/runtime-api-key"
# paste the runtime API key, then press Ctrl-D
chmod 600 "$HOME/.config/chatgpt-browser-bridge/runtime-api-key"
```

Never commit the key or paste it into GitHub issues, logs, screenshots, or shell commands that would expose the value in process arguments.

## 2. Install the local bridge

```bash
git clone https://github.com/kapunakap/chatgpt-chrome-bridge.git
cd chatgpt-chrome-bridge
bash scripts/bootstrap-local.sh
```

The bootstrap installs/validates local prerequisites and builds the pinned BrowserJack compatibility runtime under:

```text
~/.codex/chatgpt-browser-bridge/browserjack/8ee11377-compat-v1
```

It does not modify `ChatGPT.app`, Chrome, the OpenAI Chrome extension, or your browser profile.

### Review a real browser-runtime change

For an unattended review, set `BROWSERJACK_AUTO_REVIEW_SIGNED_UPDATES=true` in the Local Chrome LaunchAgent environment. The service installer accepts and saves this opt-in. The existing supervisor reviews changed fingerprints, so an additional background job is unnecessary. It verifies the Apple-issued OpenAI signature and signed browser assets, checks the Chrome extension registration, and opens and closes one disposable Example Domain tab. Local Chrome resumes after the test passes and the fingerprint is saved.

For a manual review of changed component hashes, use:

```bash
bash scripts/review-browserjack-update.sh
```

The command verifies the fixed identities, shows only non-secret hashes, stages the candidate for the live doctor and direct Chrome smoke test, and writes the exact approved fingerprint to a private mode-`600` file only after both checks pass. If bootstrap reports an unapproved fingerprint, complete this review and rerun bootstrap. After the review restarts the service, make a Local Chrome call in ChatGPT before checking `bash scripts/status.sh`. A failed review restores the earlier local compatibility state and leaves Local Chrome stopped.

Local approvals are stored outside the repository at `~/.config/chatgpt-browser-bridge/browser-runtime-approvals.json`. App version/build changes with an already approved fingerprint need no command or repository edit. BrowserJack self-tests each new build once. With automatic review enabled, it also handles new fingerprints that pass the same signed-runtime and browser tests. Temporary browser connection failures are retried with backoff. Review failures are reported in the Local Chrome service log.
The prepared adapter and bridge-owned BrowserJack verified-build cache live under `${CODEX_HOME:-$HOME/.codex}/chatgpt-browser-bridge/browserjack` because the OpenAI Browser sandbox allows writes under `CODEX_HOME`. Launchd logs and unrelated outer state remain unchanged.

## 3. Connect the tunnel

Set your own tunnel ID and connect:

```bash
CONTROL_PLANE_TUNNEL_ID=tunnel_... bash scripts/connect-tunnel.sh
```

Optional overrides:

- `TUNNEL_ALIAS` — default `local-chrome`
- `CONTROL_PLANE_RUNTIME_API_KEY_FILE` — default `~/.config/chatgpt-browser-bridge/runtime-api-key`
- `BROWSERJACK_COMMAND` — default `scripts/browserjack-discovery-compat.mjs`
- `CHATGPT_APP_PATH` — default `/Applications/ChatGPT.app`
- `BROWSERJACK_PATCHED_ROOT` — override the prepared BrowserJack runtime path

The bridge waits until `tunnel-client` reports the managed runtime as running, healthy, and ready.

### Keep Local Chrome running

After the first connection succeeds, install the user-level macOS LaunchAgent:

```bash
bash scripts/service.sh install
```

The installer reuses the existing `local-chrome` profile and runtime-key file. It stops the manually managed runtime before loading launchd, then waits for the launchd-owned main service to be loaded, running, and stable. Startup reports `browser_readiness=pending-hosted-initialize` because a fresh stdio session intentionally buffers non-`initialize` MCP messages until hosted ChatGPT initializes it; the installer and `service.sh start|restart` do not use the private BrowserJack probe as a startup gate. The LaunchAgent starts at login and restarts `tunnel-client` if the process exits. This whole-stack restart is also how a compatible ChatGPT app generation change gets a fresh stdio MCP session after validation; a manual non-launchd connection must be started again by the user.

Use `bash scripts/service.sh status` or `bash scripts/status.sh` after the hosted session exists for strict readiness. Those checks require tunnel health plus the BrowserJack probe, current-user binding, and `tabs.list()`; a started launchd process alone is not bridge readiness.

The service runs the checked-in `tunnel-client-current.sh` launcher. It requires tunnel-client `0.0.14` and enables `MCP_STDIO_SEND_INITIALIZED_NOTIFICATION=true`, the upstream opt-in that completes a hosted stdio initialization when ChatGPT omits `notifications/initialized` and suppresses a later duplicate.

The installer runs the selected `node` to verify it starts and is version 22 or newer. If the Node on `PATH` is broken, it checks installed Homebrew `node@24` and `node@22` executables, then pins the working Node directory in both launchd jobs. If none work, repair Node or install `node@24`/`node@22` before reinstalling. A valid `LOCAL_CHROME_SERVICE_PATH` override remains preferred.

The idle timer is off by default. If you opt in by setting `BROWSERJACK_IDLE_TIMEOUT_MS` in the LaunchAgent, the supervisor resets the worker's JavaScript state after that interval. Chrome tabs stay open and ChatGPT can reconnect by tab ID. The health watcher leaves intentionally sleeping workers asleep. A live status check can wake them.

Do not run `connect-tunnel.sh` after persistence is installed. launchd must be the only owner of the tunnel process; use the service commands below instead. If you used a custom `TUNNEL_ALIAS`, `TUNNEL_CLIENT_PROFILE_DIR`, or `CONTROL_PLANE_RUNTIME_API_KEY_FILE`, pass the same override when installing or operating the service.

This is a per-user service. Local Chrome is unavailable while the Mac is powered off, logged out, asleep without network access, or unable to reach OpenAI over outbound HTTPS.

### Hosted `server/discover` and health compatibility

[OpenAI tunnel-client issue #41](https://github.com/openai/tunnel-client/issues/41) tracks a hosted ChatGPT compatibility problem with legacy MCP servers. The default wrapper immediately rejects `server/discover` with JSON-RPC `-32601` and forwards every other ordinary MCP message unchanged. It also owns the one running BrowserJack child and exposes a current-user health socket at `~/.config/chatgpt-browser-bridge/browserjack-live-health.sock`. The socket directory is mode `700`, the socket is mode `600`, and the protocol accepts only the fixed `{"op":"probe"}` operation. It has no TCP listener and accepts no caller-supplied JavaScript, MCP payload, browser content, URL, or credential. Internal health calls deliberately omit turn metadata so BrowserJack supplies its stable stdio-child session metadata. The fixed health code reuses an existing `globalThis.agent`, does not rename an existing serving browser session, and creates an agent plus startup session name only when no usable serving agent exists.

The default connection command uses this wrapper. An explicit equivalent is:

```bash
CONTROL_PLANE_TUNNEL_ID=tunnel_... \
BROWSERJACK_COMMAND="$PWD/scripts/browserjack-discovery-compat.mjs" \
bash scripts/connect-tunnel.sh
```

Hosted ChatGPT acceptance for build `26.825.51511` (`7377`) on August 30, 2026 used official tunnel-client `0.0.13`, the initialized-notification compatibility opt-in, the stable `8ee11377-compat-v1` adapter, this discovery wrapper, and Chat mode. ChatGPT completed the real Chrome tool call and returned `Example Domain` without a response-deadline or client-internal `502` event. The wrapper deliberately does not deduplicate initialization; an earlier accepted trace received two harmless hosted `initialize` requests before `notifications/initialized` and `tools/list`.

## 4. Connect it in ChatGPT

In ChatGPT:

1. Open **Plugins → Create app**.
2. Name it something like **Local Chrome**.
3. Choose **Tunnel** as the connection type.
4. Select the tunnel you provisioned above.
5. Choose **No Auth** for the MCP app itself.
6. Accept the custom-MCP warning and create/connect the app.

Smoke test:

```text
Use Local Chrome to navigate my existing Chrome to https://example.com and return the page title.
```

Expected title: `Example Domain`.

## Watch it working

Follow the tunnel log in another terminal:

```bash
tail -f "$HOME/Library/Application Support/tunnel-client/logs/local-chrome.log"
```

Validate the local BrowserJack handshake and managed runtime:

```bash
bash scripts/status.sh
```

When checking a launchd-managed Local Chrome service from inside Codex, use:

```bash
bash scripts/service-check.sh doctor
bash scripts/service-check.sh smoke
bash scripts/service-check.sh status
```

These run the same checks as temporary, one-shot launchd jobs with the existing service's environment. Codex shells can inherit chat-scoped browser-access settings; passing those into a standalone diagnostic produces a misleading `native pipe closed before response` (`untrusted-process-ancestry`) error. The service check does not copy or replay those settings, disable peer authorization, or change the main service configuration. It prints only check/readiness fields and removes its private temporary output and job afterward. `status` still requires an initialized hosted ChatGPT session for full readiness.

For interactive fingerprint review from a chat-scoped terminal, use `bash scripts/review-browserjack-update.sh --launchd /absolute/installed/checkout`. The command checks the installed LaunchAgent's launcher path before pausing it. Only the doctor and smoke jobs receive the temporary fingerprint approval. Both checks must pass before the fingerprint is saved.

This also fails closed unless tunnel-client is exactly `0.0.14` and reports the initialized-notification compatibility mode enabled.

The direct smoke test accepts permission decisions in an interactive terminal, including SSH with a terminal allocated. For the exact persistent https://example.com request, type `REMEMBER` to save the decision after a successful test or `ALLOW` to approve without saving locally. Enter declines. A new signed runtime fingerprint requires a new decision. Hosted sessions, noninteractive jobs, custom launchers and the DevKit agent cannot use this choice.

To revoke the direct verifier’s saved permission, run `node scripts/browserjack-mcp-smoke.mjs --forget-example`. This leaves runtime trust, pairing, and site grants unchanged.

Run the direct MCP/Chrome smoke test:

```bash
node scripts/browserjack-mcp-smoke.mjs
```

Inspect the persistent service:

```bash
bash scripts/service.sh status
```

Restart it under launchd:

```bash
bash scripts/service.sh restart
```

Temporarily pause it for the current login session:

```bash
bash scripts/stop.sh
```

Resume it:

```bash
bash scripts/service.sh start
```

Disable it across future logins, then stop it:

```bash
launchctl disable "gui/$(id -u)/com.kapunakap.chatgpt-chrome-bridge.local-chrome"
bash scripts/service.sh stop
```

Re-enable and start it:

```bash
launchctl enable "gui/$(id -u)/com.kapunakap.chatgpt-chrome-bridge.local-chrome"
bash scripts/service.sh start
```

Uninstall only the LaunchAgent while preserving the tunnel profile, runtime-key file, and logs:

```bash
bash scripts/service.sh uninstall
```

The tunnel log remains at:

```text
~/Library/Application Support/tunnel-client/logs/local-chrome.log
```

LaunchAgent stdout and stderr are private mode-`600` files under:

```text
~/Library/Application Support/chatgpt-browser-bridge/launchd/
```

After moving this repository, uninstall the service from the old checkout, reconnect once from the new checkout so the profile points at the new BrowserJack launcher, then install the service again. To refresh the supported tunnel-client version, run `bash scripts/bootstrap-local.sh`, then rerun `bash scripts/service.sh install` so launchd uses the checked-in version guard and compatibility environment.

## Security

This bridge gives a remote AI client control of a browser that may already be authenticated to sensitive sites. Treat access to the ChatGPT app/workspace connection as equivalent to access to those browser sessions, and assume webpage content can attempt prompt injection.

The runtime API key stays in a local file and is passed to `tunnel-client` by file reference. The compatibility launcher checks the fixed OpenAI/Chrome identities plus approved browser-client, browser-service, and native-host hashes before starting. Every new app build then passes BrowserJack's one-time live self-test. See [SECURITY.md](SECURITY.md) for the full trust boundary and reporting guidance.

## Source projects

- [BrowserJack](https://github.com/stickerdaniel/browserjack)
- [OpenAI tunnel-client](https://github.com/openai/tunnel-client)
- [OpenAI Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

## License

MIT. See [LICENSE](LICENSE).

## Experimental DevKit action socket (opt-in, not a public release)

DevKit can optionally reuse this bridge's **already running BrowserJack MCP session**. It never
starts a second BrowserJack process. A separate private Unix socket provides only three
strictly typed operations: `tabs_list`, `read`, and `navigate` (new tab only).
There is **no** generic JS, CDP, shell, cookie, password, or raw MCP operation endpoint.

The default hosted mode still needs the normal hosted MCP initialization described
above. The separate experimental DevKit-owned mode below initializes its own child
session. Neither mode borrows another session's metadata.

Actions use a 3.5-second total deadline, including queue time. The bridge drops queued work after a detected disconnect or expired deadline. An already dispatched browser write can finish after its caller times out. The receipt then reports an unknown outcome. The bridge retains up to 100 write request IDs per process and never repeats a cached write.

Tab listing uses fresh user-tab observations and filters them locally to granted
origins. A read claims only the exact selected, matching user tab. The browser
binding stays fixed; an ambiguous browser choice fails until the user resolves it.

This integration is disabled by default. To allow the socket when installing the
per-user LaunchAgent, explicitly run from this checkout:

```sh
BROWSERJACK_DEVKIT_ACTIONS_ENABLED=true bash scripts/service.sh install
```

The installed plist remembers the opt-in. `bash scripts/service.sh restart` then reuses it.
To disable it, reinstall the service without the flag and confirm
`~/.config/chatgpt-browser-bridge/devkit-actions.sock` is gone. This operation
is NOT required for normal Local Chrome use.

DevKit's own Mac agent requires a separate local flag and **per-origin grants**:

```sh
DEVKIT_LOCAL_CHROME_ENABLED=true devkit run
devkit chrome allow https://example.com read
devkit chrome allow https://example.com navigate
devkit chrome allow https://example.com interact
devkit chrome grants
devkit chrome revoke https://example.com
```

Grants live only in the running DevKit Agent, expire after 15 minutes, and clear
on disconnect or restart. `read` allows listing and reading on that origin.
`navigate` opens a new tab. `interact` allows entering ordinary text and clicking
a native checkbox by exact visible label. Read the target tab before interacting.
The extended action capability separates page controls, screenshots and file transfer.
Use a local control grant for button clicks, same-origin links, scrolling, selection,
supported keys and closing a DevKit-created tab. Capture permits a compact JPEG.
Transfer permits a one-use Mac-selected text upload or a same-origin download.
Navigation URLs use public HTTPS without credentials, query parameters or fragments.
Writes use a fresh request ID. Inspect the current tab after an unknown outcome.

**Release gate:** this is a private technical prototype requiring review of the exact
browser control surface, threat model and signed runtime compatibility before public
DevKit distribution. The public DevKit Code app and normal bridge remain independent
and unchanged. See the DevKit repository issue #23.

### Experimental DevKit-owned session

An explicit service mode lets DevKit own the existing tunnel-launched BrowserJack
child. It sends ordinary MCP `initialize`, `notifications/initialized` and
`tools/list`, then checks the one observed Chrome backend. The browser context is
pinned for subsequent private-socket actions. It does not start another runtime,
add a browser profile, or require selecting the separate Local Chrome ChatGPT app.
The installed bridge, signed ChatGPT browser client, Chrome extension and existing
OpenAI tunnel service remain dependencies.

The mode reserves the child for DevKit. Hosted Local Chrome requests are rejected
and never forwarded to it; only the existing bounded health/action sockets can
reach that child. Startup fails when another wrapper owns the session or an
existing bridge socket is live. The original fingerprint launcher, supervisor,
native authorization and per-origin DevKit grants still apply.

After applying and validating this candidate on the intended Mac, the explicit
mode selection is:

```sh
BROWSERJACK_DEVKIT_ACTIONS_ENABLED=true \
BROWSERJACK_DEVKIT_SESSION_OWNER=devkit \
bash scripts/service.sh install
```

The existing installer stops the prior service before starting its replacement.
DevKit mode waits for the tunnel-launched child to prove it owns the native
Chrome session and that the private action socket accepts connections.
Do not launch a second daemon. Switching back uses the same command with
`BROWSERJACK_DEVKIT_SESSION_OWNER=hosted`. The installed plist remembers the mode.
No session IDs, authentication metadata or credentials are copied from ChatGPT.

Pure lifecycle and ownership tests cover initialization, failure handling,
exclusive ownership, context selection and metadata isolation. They do not prove
Mac startup, native authorization, a real page action, or ChatGPT integration.
Synthetic wrapper fixtures cover handshake order, socket readiness gating,
hosted input rejection, private output isolation and shutdown with an unfinished
health connection. Their fake MCP child performs no real browser operation.
In a live macOS check on Node 24, the managed tunnel and its DevKit-owned child
started cold, passed strict service readiness, and read a public test tab opened
through regular Chrome. The local DevKit agent denied the next read after the
origin grant was revoked. The reviewer’s graphical session and ChatGPT cases
are required before public release. A denied native or host action remains a
denial.

Run the existing native checks from a normal Mac Terminal with `node scripts/devkit-native-check.mjs`. It runs doctor and smoke from this candidate checkout, then checks the installed service using this checkout by default. When the service was installed from a different checkout, select that known checkout explicitly:

```sh
node scripts/devkit-native-check.mjs --installed-service-root /absolute/path/to/installed/checkout
```

Only status runs from the selected installed checkout. Its existing launcher-path and readiness checks remain unchanged; no checkout is inferred from configuration or substituted after a failure. The receipt records each check's root and scope, reports candidate doctor/smoke separately from installed-service status, and records whether the two roots match. Passing status for a different checkout does not show that the candidate is installed or that DevKit-owned actions work.

Checks stop on the first failure and return a nonzero exit code. Every run saves a new private `output/devkit-native-check-<timestamp>-<id>.json` receipt; the original `output/devkit-native-check.json` and earlier receipts are preserved. Only fixed readiness fields and safe failure codes are saved or printed. The checker does not install or reconfigure the service. Passing prerequisites or fixture tests is not full candidate integration acceptance.
