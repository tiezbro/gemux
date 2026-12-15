# Operating gemux v0.2.0

Use Git and Node.js 22.5+. The CLI enables SQLite when needed. For the browser host and Hermes, use a runtime that can import `node:sqlite` without a flag, such as Node.js 24. Start with a dedicated directory outside any working tree. Verify the release checksums before unpacking. From the unpacked portable directory, run the commands below. The npm package provides the same CLI as `gemux`.

## First run

```sh
node dist/cli.js --version
node dist/cli.js --self-test
node dist/cli.js --init "$HOME/.gemux-local" --project "$PROJECT" --public-origin "$HTTPS_ORIGIN" --verify scripts/check.mjs
```

Use the path of a project you trust and a stable HTTPS origin you control. The project must have a reviewed, self-contained Node verification script if you supply `--verify`. An ordinary check passes on a successful command exit. Test-count policies require a structured result for the current challenge. Omitting the script prepares the connection without enabling unchecked writes. Omitting the origin allows local setup first.

Initialization creates private credentials, a YAML configuration and a state directory. It never installs extensions, edits your working tree, creates a tunnel or signs you into a provider. Retry with the same arguments to validate a previous setup. Configure additional projects, explicit verification presets and trusted roots in the YAML. Protect this directory with owner-only permissions. The state directory and the project must be disjoint.

```sh
home="$HOME/.gemux-local"
node dist/cli.js --config "$home/gemux.yaml" --env-file "$home/credentials.env" --state-dir "$home/state"
```

Open `http://127.0.0.1:8788` on the service host. Sign in as `admin`. For LAN management, configure an explicit private address and subnet in `console`. Place a trusted certificate and matching private key in `state/console-cert.pem` and `state/console-key.pem` before starting. Keep the key owner-only (0600). HTTP on the LAN serves the summary and the link to HTTPS. The northbound endpoint stays on loopback.

### First sign-in and password changes

The initial password `123456` requests setup for a single browser. It grants no access to configuration, tasks or connectors. Confirm the device ID shown in **your own browser** from the service account on the server. The command below uses the same state directory as the first-run example. Adjust it if you used a different `--state-dir`.

```sh
node --input-type=module - 'PASTE_DEVICE_ID_HERE' <<'JS'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
const setupId = process.argv[2]
if (!/^[a-f0-9]{24}$/.test(setupId)) throw Error('Invalid device ID')
const code = (await readFile(homedir() + '/.gemux-local/state/console-login', 'utf8')).trim()
const origin = 'http://127.0.0.1:8788'
const response = await fetch(origin + '/console-api/login', {
  method: 'POST', redirect: 'error', headers: { origin, 'Content-Type': 'application/json' },
  body: JSON.stringify({ action: 'approve-setup', setupId, code }),
})
if (!response.ok) throw Error('Setup was not approved')
console.log('Set the password in the requesting browser.')
JS
```

Alternatively, before initialization, the owner can enter the original private `console-login` code as the initial password to go straight to password setup. Save a password of 8–128 characters. This replaces the one-time code with a salted scrypt verifier and signs in the requesting browser. The default password and the old code both stop working. Keep this file private and include it in protected backups.

After setup, use **Settings → Change password** (设置 → 修改密码) with the current password. The change takes effect immediately, renews the current session and invalidates other browsers. Project configuration and MCP credentials are independent of this password.

## Browser and connector

Use Task mode. The default model is Neon. Pick Auto, Carbon or Hydrogen explicitly if needed. Dispatch stops if the selected model cannot be verified. Before upgrading, remove `thinking` and `allow_chat_fallback` from all web settings. Omit `mode` or set it to `task`. Remove selectors for the retired modes. Existing Chat records stay in history. Use a fresh binding for new work.

Keep the public proxy limited to the exact connector hostname and the path pattern `^/mcp/[0-9a-f]{64}$` on the loopback data listener. Return 404 for everything else. Never forward the whole port range. The default generated configuration uses a paired browser host. On a desktop, use the authenticated loopback console's local clipboard action to prepare the private connector address. In a headless deployment, use your private secret-management channel to populate the connector address on the browser host. Do not share it in a chat.

Sign in to the dedicated Ego Lite space yourself, associate the custom Gemini app and review provider permissions. Set `server.app_mention` to the exact displayed name, including the leading @. Use a fresh, empty Gemini page with no outstanding drafts as the host anchor. On the browser machine run the following from the package directory.

```sh
node scripts/ego-host.mjs --space "$SPACE_ID" --anchor "$ANCHOR" --key "$PAIRING_FILE" --pair
```

The key comes from `state/bridge-key` and must be a private regular file. On a separate machine use an authenticated loopback-only forward to the bridge port, using the same port number at both ends. The first pairing pins the account. Omit `--pair` on subsequent starts. A login, consent or verification challenge requires the account owner. After resolving the prompt, verify the original task before issuing new work. A disconnected transport alone does not authorize a second write.

After pairing you can start a resident host by its dedicated Ego space name. Use the name of the same managed space used for pairing.

```sh
node scripts/ego-host.mjs --space-name "$SPACE_NAME" --key "$PAIRING_FILE"
```

The host resolves the current space handle, checks ownership and verifies the pinned Google account before receiving work. A confirmed missing space can be recreated after earlier operations settle. Changing the space owner, a sign-in challenge, or an unusual traffic page suspends browser operations. Let the account owner address the condition before restarting the host. Do not automate retries against a Google restriction.

The signed, private `.pages` index next to the pairing file helps reconcile existing tabs after a restart. The server owns the long-term chat binding. A cached tab does not confer authority to send a task or close a page. Archive requests come from the original host and wait for a confirmed, idle page. Restoration opens no page until the next dispatch.

## Register OMP or Hermes

The initial `--init` configuration has a workspace named `project`. It does not create OMP or Hermes credentials. Back up the configuration before editing. Append the entries you need to the existing `upstream_agents` list in the private YAML file. Keep unrelated entries. Give each adapter its own token in the private environment file. Generate at least 32 random bytes per token locally, use hexadecimal encoding and keep both files owner-only. Never put token values in YAML or in chat.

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

Use [host setup](stdio/README.md), [Pi commands](pi/README.md), [Oh My Pi](omp/README.md) or [Hermes](hermes/README.md). Model-initiated dispatch requires automatic delegation to be enabled for the relevant scope. Use a persistent host session for manual dispatch. Verify a read of a synthetic file first, then test a reversible change and the registered checks in that same tree. Retain the original delegation ID for recovery. Use `createPiNorth().setArchived(actor, delegationId, archived)` only on a trusted host lifecycle event. Losing a connection does not imply archival.

For the authenticated OMP and Hermes adapters the service owner can set `policy_source: host` on the individual agent. The adapter supplies the active session, physical working directory and current tool permissions. Unregistered Git worktrees need no folder list. Existing explicit restrictions still apply. With this policy, choose automatic delegation in the agent's settings to route ordinary supported text inputs through gemux. Manual commands and lifecycle operations do not re-enter the automatic path.

For unregistered trees, `worktree-check` validates changed content and reports integrity findings. Run project tests explicitly before treating a change as functionally verified. A project can require additional original-caller checks with `gatekeeper.upstream_presets`. Each named preset needs manual usage. Include verify usage for a test preset with test-count or warning thresholds. List the fixed developer checks separately under `verify_presets`. Only the original caller may run the additional checks after fixed verification. A changed version needs fresh results.

## Checking the HTTPS connector

For an independently managed tunnel, leave `tunnel.mode` set to `off` and provide the dedicated public HTTPS origin in `bridge.public_origin`. Keep the existing connector name, credential and path rule. The authenticated Connections check sends a fresh, credential-free request and verifies that its exact random path reached this process. The probe must receive an empty 404. A generic denial at the edge alone cannot pass. The result expires after 60 seconds.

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

Use `upgrade` with the same paths from a new release. Use `rollback` to switch back to a verified previous service version. Check the active version, reload host clients and run a fresh synthetic delegation after each change. Back up configuration and state together while the service is stopped before migrating an existing installation. A service rollback does not revert project edits.

To retire the service, preview and remove its client registrations first. Run `node scripts/user-service.mjs uninstall --dry-run`, review the result, then run the same command without `--dry-run`. The installer preserves user data and refuses to replace a service it does not own. Remove any external proxy route and revoke the provider-side association separately.
