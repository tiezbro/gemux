# Operating gemux

Use the [v0.3.4 downloads](https://github.com/tiezbro/gemux/releases/tag/v0.3.4) with this guide. Check `node dist/cli.js --help` and the Host's `--help` for the commands below. If you only have access to one machine, give the [browser prompt](../README.md#browser-prompt) to an agent on the other computer.

Use Git and Node.js 22.5+ on the development machine. The CLI enables SQLite when needed. For the Host scripts and Hermes, use a runtime that can import `node:sqlite` without a flag, such as Node.js 24. A standalone Host archive includes its own runtime. Start with a dedicated directory outside any working tree. Verify the release checksums before unpacking. From the unpacked portable directory, run the commands below. The npm package provides the same CLI as `gemux`.

## First run

```sh
node dist/cli.js --version
node dist/cli.js --self-test
node dist/cli.js --init "$HOME/.gemux-local" --project "$PROJECT" --public-origin "$HTTPS_ORIGIN" --verify scripts/check.mjs
```

Use the path of a project you trust and a stable HTTPS origin you control. The project must have a reviewed, self-contained Node verification script if you supply `--verify`. An ordinary check passes on a successful command exit. Test-count policies require a structured result for the current challenge. Omitting the script prepares the connection without enabling unchecked writes. Omitting the origin allows local setup first.

`--init` creates private credentials, a YAML configuration and a state directory. It never installs extensions, edits your working tree, creates a tunnel or signs you into a provider. Retry with the same arguments to validate a previous setup. Configure additional projects, explicit verification presets and trusted roots in the YAML. Protect this directory with owner-only permissions. The state directory and the project must be disjoint.

For guided OMP or Hermes installation, use the [preview and apply flow](#development-machine) in place of `--init`. Omit `--private-origin` when the browser is local.

```sh
home="$HOME/.gemux-local"
node dist/cli.js --config "$home/gemux.yaml" --env-file "$home/credentials.env" --state-dir "$home/state"
```

Open `http://127.0.0.1:8788` on the service host. Sign in as `admin`. For LAN management, configure an explicit private address and subnet in `console`. Place a trusted certificate and matching private key in `state/console-cert.pem` and `state/console-key.pem` before starting. Keep the key owner-only (0600). HTTP on the LAN serves the summary and the link to HTTPS. The northbound endpoint stays on loopback.

### First sign-in and password changes

Choose English or Simplified Chinese on the sign-in page or under **Settings → General → Local preferences → Language**. The preference stays in this browser for this console origin. Apply or discard drafts before switching languages. Sign-out and session expiry return you to the sign-in page. Plain HTTP on the LAN still shows only a redacted summary.

The initial password `888888` requests setup for a single browser. You must set a new password before you can access configuration, tasks or connectors. Confirm the device ID shown in **your own browser** from the service account on the server. The command below uses the same state directory as the first-run example. Adjust it if you used a different `--state-dir`.

```sh
gemux --approve-setup PASTE_DEVICE_ID_HERE --state-dir "$HOME/.gemux-local/state"
```

Alternatively, before initialization, the owner can enter the original private `console-login` code as the initial password to go straight to password setup. Save a password of 8–128 characters. This replaces the one-time code with a salted scrypt verifier and signs in the requesting browser. The default password and the old code both stop working. Keep this file private and include it in protected backups.

After setup, use **Settings → Advanced → Change password** (设置 → 高级设置 → 修改密码) with the current password. The change takes effect immediately, renews the current session and invalidates other browsers. Project configuration and MCP credentials are independent of this password.

## Deployment report

After starting gemux on the development machine, run the following with the **same** configuration and state as the running service.

```sh
home="$HOME/.gemux-local"
gemux --report --config "$home/gemux.yaml" --env-file "$home/credentials.env" --state-dir "$home/state"
```

An installing agent should start with a visible checklist and finish with a report in the original session even when setup stops early. Include a clickable management link, required access, component versions, selected agent modes, available checks and the next action. On the same computer use the loopback console. On another computer use the private Serve origin while connected to the same tailnet. Never give out the public MCP address as a management link. If the browser cannot reach the console, say which check failed.

Check the JSON field `daemon` first. An `unconfirmed` result gives only a configured address and suggested checks. For an online service, `primaryLinked` reflects a native claim observed in this process or a confirmed native delivery in the ledger. The `verified` and per-agent `autoVerified` flags summarize native receipts among recent delegations. Verify the actual answer, terminal output and upstream token usage separately.

For guided setup, append `/?page=connect&setup=1&focus=agent` to the management origin. Other connection targets include `mcp`, `network`, `host`, `browser`, `gemini` and `verify`. Open `/?page=overview&setup=1&focus=task` before sending the isolated probe.txt request, then `/?page=connect&focus=report` for the final report. The four diagnostic icons stay visible throughout setup and daily operation. Read-only diagnostics refresh with the visible dashboard roughly every eight seconds. Reopen a deployment report to refresh its snapshot. Editing forms keep their draft. Use **检查连接** to refresh the checks, **仅看异常** to filter them, and the return path to inspect the current verification. Use **Agent → 原会话收件** to review past receipts and display confirmations. **安装 Prompt** generates instructions for an agent. **Agent → 手动配置** opens the interactive setup steps. Leave `setup=1` out of the everyday link.

## Browser and connector

Use Task mode. The default model is Neon. **Settings → General** saves the selected model immediately for new delegations that inherit the global choice. Task, session, agent and project overrides can take precedence. Check existing overrides if the effective model differs. Check availability on the signed-in account before the first delegation. An upgrade prompt can cause the original agent to take over and use upstream tokens. Pick Auto, Carbon or Hydrogen explicitly if needed. Dispatch stops if the selected model cannot be verified. Before upgrading, remove `thinking` and `allow_chat_fallback` from all web settings. Omit `mode` or set it to `task`. Remove selectors for the retired modes. Existing Chat records stay in history. Use a fresh binding for new work.

Keep the public proxy limited to the exact connector hostname and the path pattern `^/mcp/[0-9a-f]{64}$` on the loopback data listener. Return 404 for everything else. Never forward the whole port range. The default generated configuration uses a paired browser host. On the computer running Ego Lite, sign in to the private console and use [Copy MCP link](#remote-app-association). Do not share it in a chat.

Choose [private remote pairing](#remote-development) or the loopback method below. For a fresh remote setup, pair first when supported. Use a fresh, empty Gemini page with no outstanding drafts as the Host anchor. Confirm the exact displayed app mention, including the leading @, in `server.app_mention`.

### Operation permissions

Open [Gemini Connected apps](https://gemini.google.com/apps) → Gemux → Actions → Write/Delete. Check the domain and each action (currently nine). You may keep per-action prompts or choose **Always allow** for a trusted app. This reduces prompts for actions including edits and approved commands without expanding task or worktree permissions. No agent should change your settings. If the option is unavailable or further approval is required, note it in the report.

An anonymous `tools/list` shows tool discovery only. Neither a native claim nor a successful operation proves a Google permission preference. The program reports `operationPermissions: "unverified"`. The `catalogServedAt` timestamp records a response to tool discovery. Neither field establishes app consent. In the original conversation the installing agent should separately report the owner’s stated choice for this session, skip repeated questions after confirmation and mark absent evidence unverified. Do not persist that choice.

### Loopback pairing

For automatic setup, after the development service has created its bridge key, run the following under the desktop user. Use the actual absolute state path. Omit `--install-service` to prepare the Host without registering a background service.

```sh
node scripts/ego-host.mjs --setup --space-name gemux --key "$HOME/.gemux-local/state/bridge-key" --install-service
```

If prompted, complete sign-in yourself, hand the dedicated space back to the agent and repeat the same command. When returning from a remote Host use the new local key described [below](#browser-computer).

For manual pairing from the package directory on the browser machine, use the space ID and anchor label.

```sh
node scripts/ego-host.mjs --space "$SPACE_ID" --anchor "$ANCHOR" --key "$PAIRING_FILE" --pair
```

The key comes from `state/bridge-key` and must be a private regular file. On a separate machine use an authenticated loopback-only forward to the bridge port, using the same port number at both ends. The first pairing pins the account. Omit `--pair` on subsequent starts. A login, consent or verification challenge requires the account owner. After resolving the prompt, verify the original task before issuing new work. A disconnected transport alone does not authorize a second write.

After pairing you can start a resident host by its dedicated Ego space name. Use the name of the same managed space used for pairing.

```sh
node scripts/ego-host.mjs --space-name "$SPACE_NAME" --key "$PAIRING_FILE"
```

The host resolves the current space handle, checks ownership and verifies the pinned Google account before receiving work. A confirmed missing space can be recreated after earlier operations settle. Changing the space owner, a sign-in challenge, or an unusual traffic page suspends browser operations. Let the account owner address the condition in Ego Lite and return control. Verify recovery before attempting a restart. Do not automate retries against a Google restriction.

The signed, private `.pages` index next to the pairing file helps reconcile existing tabs after a restart. The server owns the long-term chat binding. A cached tab does not confer authority to send a task or close a page. Archive requests come from the original host and wait for a confirmed, idle page. Restoration opens no page until the next dispatch.

## Remote development

Run gemux on the development machine with the agent and worktree. Run only Host and Ego Lite on the browser computer. Check Tailscale on both devices and install missing clients from [Tailscale](https://tailscale.com/download) with authorization. Sign in as the same user. Discovery requires reachable, online, untagged devices in the same tailnet. Shared devices are excluded.

### Development machine

Run `node dist/cli.js --network-plan`. This read-only check proposes origins and commands for Tailscale 1.52 or later. It never installs Tailscale or applies routes. Review `unknown` or `conflict` results before proceeding. Do not overwrite existing mappings.

Set `PRIVATE_ORIGIN` to the plan's `privateOrigin` (HTTPS on the device's ts.net name, port 8443). Use an approved public HTTPS origin or the proposed `publicOrigin` for `HTTPS_ORIGIN`. Omit paths. Set `PROJECT` to a trusted worktree. For `--setup` select one installed client, `omp` or `hermes`. Use this route only if you authorize [host inheritance](#register-omp-or-hermes).

```sh
home="$HOME/.gemux-local"
node dist/cli.js --setup "$home" --project "$PROJECT" --agent omp \
  --private-origin "$PRIVATE_ORIGIN" --public-origin "$HTTPS_ORIGIN"
```

The preview does not write files. Review the proposed changes, back up existing settings and set `REVISION` to the returned `revision`. Reuse the same arguments. Resolve any conflict or missing client before applying. This step prepares private configuration and installs the client adapter. It does not install OMP or Hermes itself. Enable the Hermes plugin if applicable. [Install the user service](#user-service) and recheck the adapter before reloading the client, or start gemux in the foreground and reload the client.

```sh
node dist/cli.js --setup "$home" --project "$PROJECT" --agent omp --apply "$REVISION" \
  --private-origin "$PRIVATE_ORIGIN" --public-origin "$HTTPS_ORIGIN"
node dist/cli.js --config "$home/gemux.yaml" --env-file "$home/credentials.env" --state-dir "$home/state"
```

For an existing installation back up the private files before editing `bridge.private_origin` in YAML and restarting. Repeating `--init` validates existing settings without adding missing registrations. Inspect a saved setup with `node dist/cli.js --network-plan --config "$home/gemux.yaml" --env-file "$home/credentials.env"`.

After gemux starts, apply only explicitly authorized routes with the running service's exact files. The example enables just private access. Replace `private` with `public` for Funnel alone, or `both` for both routes.

```sh
node dist/cli.js --network-apply private --config "$home/gemux.yaml" --state-dir "$home/state" --env-file "$home/credentials.env"
```

- [Serve](https://tailscale.com/docs/features/tailscale-serve) on **8443** forwards privately to the gateway on `127.0.0.1:8792`. Never expose 8788, 8791, 8792 or a debugging service publicly.
- [Funnel](https://tailscale.com/docs/features/tailscale-funnel) on **443** terminates TLS and forwards to the MCP-only listener on `127.0.0.1:8787` by default. Use the development machine's HTTPS ts.net origin, `tunnel.mode: off` and `server.public_host: 127.0.0.1`. Skip this step if using another HTTPS endpoint.

The command checks the running service's identity and reads back the mappings. Verify HTTPS reachability and actual Gemini tool use separately. Complete [first sign-in](#first-sign-in-and-password-changes) before approving the browser device.

### Browser computer

Finish Ego Lite onboarding so `ego-browser` is available. In the Host's Ego Lite profile, add `gemini.google.com` to the permanent exceptions of any installed tab discard extension, such as Auto Tab Discard. Reopen settings to verify. Preserve other exceptions and power settings. Skip this step if no such extension is installed.

Choose the standalone Host archive for the browser computer's OS and CPU. Verify its checksum, unpack it and run the following from its directory. It includes Node. With the full package and a compatible Node runtime, replace `bin/gemux-host` with `node scripts/ego-host.mjs` and `bin/gemux-host-service` with `node scripts/host-service.mjs`.

```sh
mkdir -m 700 -p "$HOME/.gemux-host"
key="$HOME/.gemux-host/device"
bin/gemux-host --setup --space-name gemux --key "$key" --remote auto --install-service
```

**Fresh remote setup** · If the server advertises `deferredAccount: true` and no account is pinned, the current Host pairs and starts its resident service before checking Google sign-in. For multiple matches run `bin/gemux-host --discover` and replace `auto` with the chosen private origin. Keep the setup process running. Within five minutes, match the request ID in the signed-in **Connections → Ego Lite → gemux Host** dialog before approving. The console disables approval when the countdown expires. Check the device list before requesting a new pairing. Keep the device credential in the private directory and reuse it on this device only. Never transfer the development machine's `bridge-key` here.

After pairing, verify the heartbeat. A setup result with `awaitingAccount: true` means the device has paired and is waiting to bind a Google account. An existing sign-in can be bound automatically. If prompted, sign in yourself in the dedicated space, complete [app association](#remote-app-association) and review permissions in one visit. Return control in Ego Lite once. The resident Host binds the account and resumes without another setup run. Local setup, older servers and an existing pinned account can require verification first. When replacing a device, verify the original account first. If the old active device is still unbound, resolve that pairing or explicitly revoke it before replacement. Only rerun setup if it exited and requested a retry.

Setup exits after preparation. With `--install-service` it also registers the user service. For a separate preview, omit that flag, then run `bin/gemux-host-service plan --remote auto --space-name gemux --key "$key"`. Replace `plan` with `install` to apply. Check `bin/gemux-host-service status`.

Approval is staged for five minutes. The current Host keeps its credentials until the approved computer has safely stored its own key and acknowledged activation. If the final response is lost, resume on that same computer with `bin/gemux-host --resume-pair --remote auto --key "$key"`. Revocation stops new claims without clearing unresolved sends or releasing their write locks. To return to a local Host after pairing, choose **本机** on Connections and use the newly generated `local-host-<id>` file under the private state directory. The old bridge key stays disabled.

The user service uses launchd on macOS or systemd on Linux where Ego Lite is available. Keep the package and Node executable in place. Use `bin/gemux-host-service restart` or `bin/gemux-host-service uninstall` to manage it. For foreground operation use `bin/gemux-host --remote auto --space-name gemux --key "$key"` instead. For a local service omit `--remote auto` and supply the existing loopback pairing file.

After pairing, `auto` reuses the recorded origin. Selecting the current location has no effect. A switch to remote shows the setup instructions. The selected location follows the actual device state. Confirm a switch back to local only after checking pending work and the effect on remote access. Before replacing a Host, settle active work and reconcile uncertain sends. Keep the same Google account. Revoking a device does not restore access with the old bridge key.

**Upgrading Host to a different directory** · Wait for active work to finish. Keep the private pairing file, its adjacent state files and the original space name. The service records absolute paths. Run `bin/gemux-host-service uninstall` from the old directory, then repeat the original setup with `--install-service` from the new directory using the same pairing file. Check service status and the heartbeat in Connections before removing the old package.

### Remote app association

If the same Gemini app works, keep it. Otherwise, disable clipboard history and synchronization on the computer running Ego Lite. Open the private console there and check the complete public origin in **Connections → Gemini MCP → HTTPS endpoint**. The secret path stays hidden. **Copy MCP link** writes to the clipboard of the device running the console browser. This action is available in the HTTPS endpoint dialog, step 2 of **Custom app** and manual setup. It works independently of the Host heartbeat. If disabled, check the public endpoint configuration. If the browser blocks copying, check clipboard permissions and the secure origin.

Wait for the copy confirmation. Take control of the dedicated space in Ego Lite if needed, paste the address only in the official Gemini app settings, clear the clipboard and review [operation permissions](#operation-permissions). Confirm the exact app mention. Never give an agent the clipboard contents.

**While you control Ego Lite** · The resident Host keeps sending authenticated heartbeats. The deployment report shows `hostOnline: true` and `waitingForHandback: true`. The Host checks space ownership without controlling your tabs or claiming new work. Return the space to the agent when finished. The Host rechecks the pinned account before resuming. If the heartbeat expires, check the service and private network before changing the pairing.

**Compatibility with the earlier remote copy flow** · The original remote copy flow requires an online, paired Host. Confirm the receiving computer and copy before taking control of Ego Lite. If direct copying is unavailable after installing the remote user service, run `"$HOME/.local/bin/gemux-host-connector"` from any directory. The managed command uses that device’s private pairing file. If you only paired the device without installing the service, use `bin/gemux-host-connector --key "$key"` from the standalone package directory, or `node scripts/host-connector.mjs --key "$key"` from the full package. The Host requests a single transfer for 60 seconds. In **Connections → Gemini MCP** match the device and request ID before approving. Only the requesting Host process can redeem this approval. Wait for the Host's copy confirmation, paste directly into Gemini, review the requested permissions, authorize the app yourself and clear the clipboard. Do not give clipboard contents to an agent.

A lost reply, expiry, revocation or configuration change in this legacy flow requires a fresh request. Approval alone does not prove that the address was copied or the app was linked.

Test a read-only delegation in an isolated worktree and confirm the result in the original session.

### Build the standalone Host locally

On the target macOS or Linux architecture, supply an official Node archive and its independently verified SHA-256 digest. Use a new, empty output directory. The build includes the runtime and license notices. It does not include your installation state, project or credentials.

```sh
pnpm host:package --node-archive "$NODE_ARCHIVE" --node-sha256 "$NODE_SHA256" --output-dir "$OUTPUT_DIR"
pnpm host:verify --node-archive "$NODE_ARCHIVE" --node-sha256 "$NODE_SHA256" --output-dir "$OUTPUT_DIR"
```

## Register OMP or Hermes

The example below explicitly selects manual delegation. Choose `auto` for automatic delegation or `off` to disable new delegations. New installs default to automatic delegation.

The initial `--init` configuration has a workspace named `project`. On new installations `--agent omp` or `--agent hermes` registers the selected adapter with its own credential. Skip that entry below. Back up the configuration before editing. Append the entries you need to the existing `upstream_agents` list in the private YAML file. Keep unrelated entries. Give each adapter its own token in the private environment file. Generate at least 32 random bytes per token locally, use hexadecimal encoding and keep both files owner-only. Never put token values in YAML or in chat.

```yaml
  - id: omp
    type: native
    adapter: pi
    token: "${GEMUX_OMP_TOKEN}"
    policy_source: host
    workspaces: [project]
    delegation: manual
  - id: hermes
    type: native
    adapter: stdio
    token: "${GEMUX_HERMES_TOKEN}"
    policy_source: host
    workspaces: [project]
    delegation: manual
```

Host inheritance permits delegation in other Git worktrees using the authenticated caller’s actual permissions. To limit initial access to the registered project, select `policy_source: config` and add `modes: [readonly]` to each agent entry. Restart gemux after changing credentials. On the machine that owns the worktree, use the console or preview registration with the same file paths that the running service uses.

```sh
home="$HOME/.gemux-local"
gemux --config "$home/gemux.yaml" --env-file "$home/credentials.env" --onboard omp --agent omp
gemux --config "$home/gemux.yaml" --env-file "$home/credentials.env" --onboard hermes --agent hermes
```

Apply only the selected client changes after reviewing the preview. Reload the OMP extension or enable the Hermes plugin and reload the local gateway. See [OMP](./omp/README.md) and [Hermes](./hermes/README.md). To test the paired browser host from a global npm installation, run the pairing commands from `$(npm root -g)/@tiezbro/gemux`. With a portable installation, use the unpacked directory. Keep that directory available to the host.

## Host integration and delivery

**Settings → General** changes the default for future connections. To change existing agents too, check **Apply to all**, then select a mode and preview the changes. Choosing a mode without checking the box leaves all existing agents alone. Change one agent under **Connections → Agent**. Only pending edits show **Apply changes** below the navigation. Review the differences before applying them, or discard the edits.

The header **Delegation** switch immediately pauses or resumes new delegations without interrupting current work or rewriting agent modes. It does not apply unrelated drafts. Switching off sets `server.pause_new`. Switching on clears that pause and also re-enables `server.enabled` if it was disabled. A legacy `server.delegation` value of `off` locks the switch. Agent and project permissions still apply. The service status beside the logo indicates whether gemux is running.

Project controls no longer appear as a settings scope. Keep explicit project restrictions in `gemux.yaml`. Review them before changing access. Configure independent review under **Settings → Checks & review**.

When editing YAML directly, `server.default_delegation` supplies the mode for an agent with no explicit `delegation`. The console preserves existing values when changing that default. Before changing the YAML default manually, give existing agents explicit modes if you want them to stay unchanged. Older files without the new field default to manual for missing modes. The existing `server.delegation` and workspace policies still constrain access.

Verify automatic delegation by sending plain text through an eligible input in a disposable worktree with read-only permissions. Request the first line of a new random file, keeping the value out of the prompt. Open the return path in Connections to inspect the latest read-only web delegation. Check the trigger, arrival, native claim, file read, submission and original session receipt for that one delegation. Compare the file content independently. Missing read evidence stays unverified even when the caller received a response. Terminal display is an optional check. Record it and upstream token usage only with supporting evidence. A successful manual command cannot establish automatic delegation.

Use [host setup](stdio/README.md), [Pi commands](pi/README.md), [Oh My Pi](omp/README.md) or [Hermes](hermes/README.md). Model-initiated dispatch requires automatic delegation to be enabled for the relevant scope. Use a persistent host session for manual dispatch. Verify a read of a synthetic file first, then test a reversible change and the registered checks in that same tree. Retain the original delegation ID for recovery. Use `createPiNorth().setArchived(actor, delegationId, archived)` only on a trusted host lifecycle event. Losing a connection does not imply archival.

For the authenticated OMP and Hermes adapters the service owner can set `policy_source: host` on the individual agent. The adapter supplies the active session, physical working directory and current tool permissions. Unregistered Git worktrees need no folder list. Existing explicit restrictions still apply. With this policy, choose automatic delegation in the agent's settings to route ordinary supported text inputs through gemux. Manual commands and lifecycle operations do not re-enter the automatic path.

For unregistered trees, `worktree-check` validates changed content and reports integrity findings. Run project tests explicitly before treating a change as functionally verified. A project can require additional original-caller checks with `gatekeeper.upstream_presets`. Each named preset needs manual usage. Include verify usage for a test preset with test-count or warning thresholds. List the fixed developer checks separately under `verify_presets`. Only the original caller may run the additional checks after fixed verification. A changed version needs fresh results.

## Checking the HTTPS connector

For an independently managed tunnel, leave `tunnel.mode` set to `off` and provide the dedicated public HTTPS origin in `bridge.public_origin`. Keep the existing connector name, credential and path rule. The authenticated Connections check sends a fresh, credential-free request and verifies that its exact random path reached this process. The probe must receive an empty 404. A generic denial at the edge alone cannot pass. A successful result stays fresh for 60 seconds. Opening Connections can start a check. The overview reads the latest status without starting another request.

The console deployment report and `gemux --report` wait for a check when evidence is missing or stale. Concurrent callers share a probe. The HTTPS deadline is six seconds and the CLI report deadline is twelve seconds. Read `tunnelStatus` alongside `tunnel`. Only `online` confirms reachability. For `unknown`, `checking` or `timeout`, use **Connection checks** to recheck before changing routing. For `unconfigured` or `failed`, inspect the endpoint configuration and diagnostics. A previous native claim proves tool use independently of this route check.

For a gemux-managed tunnel, choose `cloudflared`, set `tunnel.public_url` and supply `tunnel.token` via a private environment reference. Only use this option when no separate supervisor owns that tunnel. The host needs a trusted cloudflared installation supporting `--token-file` in a standard executable directory or the user's `~/.local/bin`. Configure ingress separately. Check the connection again after restart.

The paired browser host owns its own lifecycle. The built-in browser's headless and idle controls apply only to `egolite.launch: start`. Attaching to an existing browser is unsupported. The legacy `cdp_port` field does not open a listener. Native agents stay within the selected worktree even if a test profile has extra read roots. Test thresholds require a test preset with verification usage.

Linux script execution needs Python 3, libseccomp and a kernel supporting Landlock ABI 3 or newer. macOS uses sandbox-exec and limits execution to a single process and its threads. Checks run with protected source files and private temporary storage. A project requiring unsupported subprocesses, network access or unrestricted writes needs a compatible trusted checking environment. Check the reported capabilities for the actual project.

## User service

Stop a manually started instance before installing a service on the same ports. Run the installer from an unpacked release with its runtime dependencies.

```sh
node scripts/user-service.mjs install --dry-run --config "$home/gemux.yaml" --env-file "$home/credentials.env" --state-dir "$home/state"
node scripts/user-service.mjs install --config "$home/gemux.yaml" --env-file "$home/credentials.env" --state-dir "$home/state"
node scripts/user-service.mjs status
```

**Check the client adapter after service installation.** If you applied `--setup` before installing the user service, repeat the original preview from the same package, with the same directory, worktree, agent and origins. Omit `--apply`. The CLI detects the managed service path. A preview with `"adapter":"migrate"` means the adapter still points at the original package. Review the migration and back up the client settings. Repeat the command with `--apply REVISION` using only the newly returned `revision`. Preview once more without `--apply` and check for `"adapter":"reuse"` before reloading OMP or Hermes. Stop on conflicts. Do not reuse the initial revision or force a loader replacement.

Use `upgrade` with the same paths from a new release. Use `rollback` to switch back to a verified previous service version. Check the active version, reload host clients and run a fresh synthetic delegation after each change. Back up configuration and state together while the service is stopped before migrating an existing installation. A service rollback does not revert project edits.

**Rollback across v0.3.2 and v0.3.1** · First stop new delegations, settle in-flight work and stop both services. Protect the current configuration, credentials, state database and Host device files in a separate private backup. The v0.3.1 readers may not understand state created by a fresh v0.3.2 pairing with deferred account binding. Restore the matching pre-upgrade backups on both machines together with the corresponding service and Host versions. A binary-only downgrade or `user-service.mjs rollback` alone cannot restore the data. If no compatible backup exists, keep the current installation intact and plan recovery before downgrading. Recheck pairing, account identity, application association and a read-only delivery before enabling new work.

To retire the service, preview and remove its client registrations first. Run `node scripts/user-service.mjs uninstall --dry-run`, review the result, then run the same command without `--dry-run`. The installer preserves user data and refuses to replace a service it does not own. Remove any external proxy route and revoke the provider-side association separately.
