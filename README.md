<p align="center">
  <img src="./assets/readme/gemux.png" width="92" height="92" alt="gemux">
</p>

<h1 align="center">gemux</h1>

<p align="center"><strong>Gemini Multiplexer</strong></p>

<p align="center">
  <a href="https://github.com/tiezbro/gemux/releases/tag/v0.3.4"><img alt="gemux v0.3.4" src="https://img.shields.io/badge/gemux-v0.3.4-0969da?style=flat-square"></a>
  <a href="./LICENSE"><img alt="GPL-3.0-only" src="https://img.shields.io/badge/license-GPL--3.0--only-blue?style=flat-square"></a>
  <a href="./package.json"><img alt="Node.js 22.5.0 or newer" src="https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/blob/v0.3.4/src/mcp/contracts.ts"><img alt="MCP 2025-11-25" src="https://img.shields.io/badge/MCP-2025--11--25-6754bf?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/actions/workflows/ci.yml"><img alt="Continuous integration" src="https://github.com/tiezbro/gemux/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center"><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./CHANGELOG.md">Changelog</a>　｜　<a href="#how">Highlights</a> · <a href="#architecture">Architecture</a> · <a href="#sessions">Session wake-up</a> · <a href="#features">Capabilities</a> · <a href="#console">Console</a> · <a href="#setup">Setup</a> · <a href="#install-prompt">Install with an agent</a></p>

We built gemux to make the Gemini web app a **full-capability coding subagent** for the agents you already use.

**Connect `@gemux` once. Gemini follows the agent that delegates the work.** Your main agent might be on `main` while a subagent fixes sign-in on `fix/login`. When the subagent makes the call, Gemini works in its checkout, including the two files it edited but hasn't committed.

You can switch projects while Gemini changes the code, adds tests and runs checks. A finished answer goes back to the original conversation. If Gemini has to stop, the original caller continues from the last confirmed step. **Nobody has to do the finished work twice.**

<sub>Thanks to the <a href="https://github.com/DicSeek/gemlatch">GemLatch</a> team. Using their project gave us the idea for gemux.</sub>

**v0.3.4 · Give your agent the [installation prompt](#install-prompt) to configure both computers.** It checks the environment, reuses existing settings, sets up adapters and approved network routes, then returns a console link and verification report. Fresh remote setups pair first. If needed, take control of Ego Lite once to sign in, link Gemini and review permissions. Host binds the account and resumes when you return control.

New installations default to automatic delegation. Supported agents forward eligible new text requests and authorized task context to Gemini Web. Upgrades preserve existing delegation behavior.

Working in OMP on a remote Linux machine? Install gemux there and run gemux Host on the laptop where you're signed in to Gemini. The worktree, tools and original session stay on the development machine.

[**Copy the installer prompt**](#install-prompt) · [Choose local or remote setup](#setup) · [Download v0.3.4](https://github.com/tiezbro/gemux/releases/tag/v0.3.4)

[![Connections shows the development machine, private network, browser and Gemini Web above four configuration panels](./assets/readme/connections.en.png)](./assets/readme/connections.en.png)

*Remote setup in Connections. The English console screenshots use isolated demo data rendered by the v0.3.4 console. Select an image to enlarge it.*

<a name="how"></a>

## Highlights

| Capability | What gemux does |
| --- | --- |
| **Automated configuration** | One installation prompt guides your agent through environment checks, missing components, adapters and approved network routes. You sign in, confirm the device and authorize the app. The agent returns the console link and verification report to your session. |
| **Bilingual console** | Choose English or Simplified Chinese before signing in. The console remembers your choice and returns to sign-in when you sign out. |
| **Pair across networks** | Connect locally or discover the development machine through Tailscale. A paired Host reconnects automatically. Only Gemini MCP needs a public endpoint. |
| **Move the browser and keep the chat** | Activating the new computer retires the old one. Reuse the same Google account and app. gemux verifies the conversation before the next turn. |
| **Gemini takes the lead** | Gemini handles the edit, tests and checks it can perform. If the last step needs a local device, the caller takes just that step. |
| **Task only** | Gemini runs in Task mode with Neon by default. Choose a different model explicitly. If the selected model is unavailable, dispatch stops before sending. |
| **Set up once** | One Google account, one Ego Lite instance and one `@gemux` connection cover approved projects and linked worktrees. Host inheritance recognizes new worktrees. Project tests still need presets. |
| **Concurrent agents** | Each keeps a separate Gemini conversation. Writes to a shared worktree take turns. Other worktrees can run in parallel. |
| **Permission inheritance** | Gemini inherits the caller's delegable permissions. It can use the tools within that grant without asking again at each step. |
| **Wake the right session** | Switch windows while work runs. Results, questions and handoffs wake the originating session. |
| **Automatic repair** | Failed checks go straight to Gemini for up to three repair attempts. No one has to relay the errors. |
| **Recovery and handoff** | Check the plan, file versions and outstanding operations. The original agent resumes unfinished work once it is safe to write. |
| **Persistent conversations** | Archiving releases the tab but preserves the binding. The next delegation restores the conversation. |
| **Direct delivery, zero extra model turns** | A host can display the verified answer without asking another model to paraphrase it. |
| **Background operation** | Ego Lite keeps working when you close the local management page. |

[**Copy the installer prompt**](#install-prompt) · [Set up Gemini manually](#setup) · [Open the local console](http://127.0.0.1:8788/)

## Let Gemini Web handle agent reasoning and aim for zero upstream tokens

In an OMP or local interactive Hermes session with automatic delegation enabled, type “Find out why the login redirect fails.” The adapter can intercept eligible text before the upstream model runs. Gemini Web handles reasoning and tool calls. A compatible client can display the result directly.

The goal is to minimize **upstream model** usage. Gemini Web still performs inference. Resolving conflicts, taking over or combining results can still use upstream tokens.

**One live read-only check · Hydrogen, 39 seconds.** We sent plain text in an interactive OMP session asking Gemini Web to read `probe-h.txt` in an isolated worktree. We kept the random first line out of the prompt. The original session received the correct answer and the terminal displayed it once. OMP’s request observer recorded **zero upstream model requests** for this automatic delegation. We did not check provider billing. Gemini Web still performed inference.

**Model availability matters.** The membership on this test account had expired. When we tried the default Neon model, Gemini displayed an upgrade prompt. OMP took over and used upstream tokens. Choose a model available to your account. This observation does not establish restrictions for other accounts.

Suppose Gemini needs two rounds of fixes before the third check passes. gemux sends both failures straight back to Gemini. A host with direct delivery then displays the verified answer in the original conversation.

**Direct delivery needs no extra upstream model call.** Save the caller’s tokens for work that needs the caller’s judgment, such as combining results, resolving a conflict or finishing a task.

[![How a task flows from its caller to Gemini, then back as a finished answer or a handoff.](./assets/readme/delegation.svg)](./assets/readme/delegation.svg)

> Fix the redirect after sign-in, add a regression test and try it on the phone plugged into my laptop.

Only the original agent can reach the phone. It would be a shame to give it all the coding and testing just for that last step.

Gemini can track down the lost callback URL, add a failing test, fix the redirect and run the project checks. The caller gets the device test. It opens the same files Gemini just edited. There's no patch to forward or branch to switch.

**Development changes hands once.** The agent that delegated the work takes it back. If the caller was a subagent, its parent and siblings don't inherit the task. Gemini can still perform a separate read-only review.

[![OMP handoff with three of four steps complete and two file changes preserved](./assets/readme/handoff.en.png)](./assets/readme/handoff.en.png)

*The original OMP session takes over the phone check.*

### Four outcomes in OMP and Hermes

We delegated work to Gemini on the web from OMP 19.4.8 and Hermes Agent 0.23.6 in their regular interactive terminals. Each client ran all four scenarios in isolated Git worktrees with real application code. We deliberately interrupted a receipt and introduced a competing edit.

| Scenario | What the original caller saw |
| --- | --- |
| Gemini completes the task | Gemini fixed the code, added tests and passed 14 checks. The result appeared once in the terminal. |
| Only the caller can finish | Gemini changed two files and passed 14 checks. The caller ran only its three remaining checks. All 17 passed on an independent rerun. |
| Receipt lost after the first write | After revocation and confirmation that pending operations had drained, the caller kept the first file and completed only the second. |
| A peer edits the same code | The caller preserved the competing edit and reported a conflict instead of delivering a false success. |

In a separate Hermes run, one Gemini development chat repaired its work three times. All 13 checks passed on the fourth attempt. A separate read-only conversation approved the same revision before delivery. OMP also passed required review with 14 checks. These staged runs did not cover every optional model or a full rejection, repair and re-review sequence.

<a name="architecture"></a>

## Three conversations, two worktrees, one `@gemux`

[![Agents delegate through the upstream MCP. Dedicated Gemini conversations use one connector to reach the right worktree after each request is verified.](./assets/readme/architecture.svg)](./assets/readme/architecture.svg)

A and B are both working on sign-in. A is investigating a redirect. B is rewriting error messages. One chat per project would mix their discussions. A fresh chat per task would make A explain the bug again tomorrow.

**The worktree decides which files to use. The session decides which conversation to continue. The grant decides what Gemini can do this turn.**

| Question | How gemux resolves it |
| --- | --- |
| **Which files?** | Follow the direct caller’s Git worktree, branch and approved subdirectory. A and B share files. C can work on the cache in a separate worktree without waiting. |
| **Which chat?** | Bind the caller, native session, fork and working context to a Gemini conversation. A and B keep their own chats. Returning to a verified worktree can restore the original conversation. |
| **Which permissions?** | Recheck the caller, role and grant on each turn. Yesterday’s conversation can continue without carrying yesterday’s write access into a read-only task. |

The caller delegates through the upstream MCP. gemux creates a random `turn_id` for each execution stage. Ego Lite sends one wake to the intended chat and confirms delivery before the task can be claimed. Gemini calls tools through the shared custom app. Each result returns in the original MCP response. Plain text and JSON in web replies cannot trigger development tools.

**Keep active tickets and the connector address private.** gemux uses the ticket to locate the worktree and checks the grant and scope on each operation. Anyone with the connector address and a valid ticket can act within that grant. Never forward a wake message. The caller retains control of branches and worktrees.

<a name="sessions"></a>

## You've switched projects. Where does the answer go?

You delegate an export feature in OMP, then open a different window to work on an API. Gemini needs one decision. Should an empty CSV still include a header?

The question appears in the OMP session where you asked for the export. Reply “yes” and Gemini picks up the existing plan. You don't have to find its browser tab or resend the brief.

**Waking a session and calling its model are two different things.**

- **The test is fixable.** The failing assertion goes back to Gemini. The caller keeps waiting.
- **The answer is ready.** A host that supports direct delivery displays the original text after safety checks. The goal for a single finished answer is zero extra model turns.
- **A person needs to decide.** The original conversation explains what's missing. You handle Google sign-in and consent on Google's own pages.
- **The caller needs to take over.** The original agent gets the plan, confirmed changes, conflicts and remaining steps. It spends its reasoning budget on the work that still needs doing.

If the session disconnects, the caller can retrieve the result by delegation ID. A lost receipt doesn't start the task over or send the answer to whichever window happens to be in front.

### Archive on Friday, pick up on Monday

[![A first delegation binds a chat. The answer wakes its caller. Archiving releases the tab, and a later delegation restores the same chat.](./assets/readme/session.svg)](./assets/readme/session.svg)

Archive the sign-in conversation on Friday and gemux closes its tab once outstanding work settles. Unarchive it on Monday to check the discussion and the browser stays quiet.

Then you ask for a regression test covering an expired session. Now gemux reopens the original Gemini chat, checks the account and worktree, and issues a fresh grant. You still have the edits. Gemini still has the discussion about why you made them.

Hermes supports native archive notifications. In OMP 19.4.8 use `/gemux-archive` and `/gemux-unarchive` in the original session. Closing a terminal or switching windows does not archive it. A temporary disconnect or expired login preserves the binding. If a chat is missing, verify the account and conversation before requesting a reset.

<a name="features"></a>

## Full capability list

### Three MCP tools for the upstream agent

| Tool | Purpose |
| --- | --- |
| `delegate_turn` | Start a delegation, resume it, answer a question or submit the result of an explicit handoff. |
| `cross_review` | Ask a separate read-only session to review selected files, a Git diff or a completed delegation. |
| `reset_session` | Start a fresh Gemini conversation after earlier work drains in order. |

### Nine MCP tools for Gemini

When Gemini claims a task, it gets the capabilities available for that turn. A read-only caller delegates read access. If you allow edits in `src/` but want to control the test command, define a project preset. Gemini can submit its edit for verification without getting permission to run arbitrary commands.

| Tool | What it does |
| --- | --- |
| `claim_turn` | Retrieve the goal, constraints, plan, progress, worktree snapshot and required checks. |
| `code_search` | Search by text or regular expression with locations and surrounding lines. |
| `code_outline` | Find classes, functions, signatures and nesting before reading a full file. |
| `batch_read` | Read files or line ranges in batches. Redact sensitive values and fingerprint the original bytes. |
| `git_diff` | Inspect working, staged, base-relative or turn-specific changes. |
| `safe_patch` | Check the plan and file version, take a snapshot and apply precise edits. Reject stale patches. |
| `rollback_turn` | Restore a snapshot or a turn while protecting later work by others. |
| `scoped_exec` | Run an approved preset within its worktree, scope and time budget. |
| `submit_turn` | Submit a plan, ask a question, request verification, hand off, deliver or report a failure. |

### Automation and runtime behavior

| Capability | Behavior |
| --- | --- |
| Delegation | Off (`off`) stops new delegations. Manual (`manual`) lets you choose when to delegate. Automatic (`auto`) uses the capabilities of each adapter. |
| Permission inheritance | Allow only capabilities the caller holds, can delegate and the environment can enforce. Revocation takes effect immediately. Broader grants apply to new tasks. |
| Worktree routing | Verify the working directory, branch, linked worktree and session fork. Stop on ambiguity instead of guessing a repository root. |
| Scheduling | Serialize a development session and admit one managed writer per physical worktree. Independent trees run concurrently. Waiting tasks use no execution slots. |
| Persistent sessions | Reuse conversations in the same working context. Release tabs on archive, then restore on the next delegation. |
| Models | Task only. Select Neon, Auto, Carbon or Hydrogen. The host verifies the requested model before sending. |
| Preferences | Resolve each setting in order from task, session, agent, project and global preferences, then check the combination. |
| Text attachments | Verify approved paths and versions. Redact before upload. Up to eight UTF-8 text files and 8 MiB total per batch. |
| Verification and repair | One initial verification and up to three repairs. Return fixable failures to the same conversation. If only the final answer is missing, request just that answer. |
| Independent review | `off` by default. Use `advisory` for feedback or `required` for explicit approval. Review does not return development to Gemini after a handoff. |
| Recovery | Check fingerprints before writing and reuse confirmed outcomes on retries. Undo a partial batch in reverse order, preserving conflicting edits. |
| Browser resources | Retain sign-in in a dedicated profile. Adjust warm tabs and concurrent work separately. Protect active pages, drafts and pending confirmations. |
| Configuration and records | Keep static settings in one `gemux.yaml`. SQLite stores bindings, tasks, snapshots and operation records. Preview, back up and revert configuration changes. |

[Tool contracts](https://github.com/tiezbro/gemux/blob/v0.3.4/src/mcp/contracts.ts) · [Sample configuration](./gemux.example.yaml) · [Security](./SECURITY.md)

<a name="console"></a>

## Management console

Open the [local console](http://127.0.0.1:8788/) or the development machine’s private Serve URL. Choose English or Simplified Chinese on the sign-in page or under **Settings → General → Local preferences → Language**. Signing out returns you to the sign-in page. This browser remembers your language choice.

[![Sign in to gemux and choose the console language](./assets/readme/login.en.png)](./assets/readme/login.en.png)

Overview shows jobs, branches and progress. Select a task to inspect completed steps, changed files and handoffs. The service and Host keep working after you close the console.

[![Overview with concurrent work, branches and delivery status](./assets/readme/overview.en.png)](./assets/readme/overview.en.png)

Use the **Delegation** switch in the header to pause or resume new delegations immediately. Running tasks continue and each agent keeps its mode. The service status beside the logo is independent of this switch.

Under **Settings → General**, choose **Neon**, **Auto**, **Carbon** or **Hydrogen**. The global preference takes effect immediately for new tasks that inherit it. Explicit task, session, agent and project choices retain priority. Manage independent review under **Checks & review** and change your password under **Advanced**.

**Apply changes** appears below the navigation only when you have pending edits. Open it to review the differences, then apply or discard them. The switch and model picker do not apply other edits.

An external Host provides up to seven task tabs, with a default concurrency cap of six. Restart gemux after changing these limits. Browser residency and background controls apply only to the built-in driver.

| Timeline · parallel work and waits | Browser resources · tabs and concurrency |
| :---: | :---: |
| [![Timeline · parallel work and waits](./assets/readme/timeline.en.png)](./assets/readme/timeline.en.png) | [![Browser resources · tabs and concurrency](./assets/readme/preferences.en.png)](./assets/readme/preferences.en.png) |

<details>
<summary>Choose a Task model and set the repair and review policy</summary>

| General · Hydrogen selected, new delegations paused | Checks · repair and independent review |
| :---: | :---: |
| [![General · Hydrogen selected, new delegations paused](./assets/readme/model.en.png)](./assets/readme/model.en.png) | [![Checks · repair and independent review](./assets/readme/checks.en.png)](./assets/readme/checks.en.png) |

</details>

<a name="setup"></a>

## From installation to the first delegation

**Quick start** · Give the [installation prompt](#install-prompt) to an agent that can operate the development machine. Already in the console? Open **Connections → Setup prompt**, choose automatic setup and copy the prompt. You can also choose local, development machine or browser computer. Automatic setup covers installation. Automatic delegation controls everyday requests.

The agent starts with an execution plan and opens Connections once the console is reachable. The four icons stay visible after setup. Gray means unconfigured or offline, orange means partially ready or awaiting verification, and green means all required checks passed. Click an icon for details. One verified target agent is sufficient. For guided manual setup, open **Agent → Manual setup**.

Select **Connection checks** to update the four icons. Select **Issues only** to focus on outstanding issues. Read-only diagnostics in the visible console follow the roughly eight-second refresh cycle. Forms and open reports retain their contents. Copy a repair prompt for the affected component when needed.

[![Read-only diagnostics for the browser device, Host and account](./assets/readme/diagnostics.en.png)](./assets/readme/diagnostics.en.png)

| Setup | Development machine | Browser computer |
| --- | --- | --- |
| Local | Agent, gemux, gemux Host and Ego Lite communicate over loopback | Same machine |
| Remote | Agent, worktree, gemux and Tailscale | Ego Lite, gemux Host and Tailscale |

If the agent only has access to the development machine, give the [browser prompt](#browser-prompt) to an agent on the other computer. You can install Host before you can reach the remote console.

[![Setup wizard with a scoped prompt to copy into the agent session](./assets/readme/wizard.en.png)](./assets/readme/wizard.en.png)

### 1. Install gemux on the development machine

Start with Git, Node.js 22.5.0 or later and a disposable Git worktree you trust. We recommend Node.js 24, especially for Hermes or Host scripts. The standalone Host includes Node.

```sh
npm install --global @tiezbro/gemux@0.3.4
gemux --version
gemux --self-test
gemux --network-plan
```

The self-test uses a synthetic executor. The last command reads Tailscale status and suggests endpoints. For the portable archive with runtime dependencies, see [GitHub Releases](https://github.com/tiezbro/gemux/releases/tag/v0.3.4). Verify `SHA256SUMS` before extracting. Upgrading? Back up configuration, credentials and state together. Keep the same state directory to retain the password and pairing. See [service upgrades](./examples/operations.md#user-service).

### 2. Plan the network and start gemux

Reuse an approved public HTTPS endpoint, or use [Tailscale](https://tailscale.com/download) Funnel on the development machine. For remote setup, sign both computers in as the same Tailscale user on the same reachable tailnet. Run `gemux --network-plan` again after installation or sign-in.

| Purpose | Local | Remote |
| --- | --- | --- |
| Agent MCP | Loopback 8788 | Stays on the development machine |
| Console | http://127.0.0.1:8788/ | Private Serve on 8443 |
| Host | Loopback 8791 | Private Serve on 8443 to gateway 8792 |
| Gemini MCP | Existing HTTPS or Funnel on 443 | Only the tool endpoint is public, forwarded to 8787 by default |

**Expose only Gemini MCP publicly.** In the [development machine guide](./examples/operations.md#development-machine), set `--public-origin` to the stable HTTPS origin. Add `--private-origin` using the plan’s `privateOrigin` for remote use. Omit paths from both. Start gemux before applying the authorized `private`, `public` or `both` mappings.

[![Check Serve and Funnel separately in Tailscale details](./assets/readme/network.en.png)](./assets/readme/network.en.png)

<details>
<summary>Manual setup · start gemux in a disposable worktree</summary>

Enter the disposable worktree on the development machine. This example assumes a local browser, OMP installed and permission to inherit host policy. Set `PUBLIC_ORIGIN` to the chosen public HTTPS origin first. For remote use add `--private-origin "$PRIVATE_ORIGIN"` to both preview and apply. Substitute `hermes` for `omp` when appropriate.

```sh
GEMUX_HOME="$HOME/.gemux-local"
gemux --setup "$GEMUX_HOME" --project "$PWD" --agent omp --public-origin "$PUBLIC_ORIGIN"
```

Review the preview. Repeat the command with `--apply REVISION`, replacing `REVISION` with the returned `revision`. Reload the client, then start gemux in the same terminal.

```sh
gemux --config "$GEMUX_HOME/gemux.yaml" --env-file "$GEMUX_HOME/credentials.env" \
  --state-dir "$GEMUX_HOME/state"
```

Leave it running. Apply any required [network mappings](./examples/operations.md#development-machine) in a second terminal. To initialize configuration alone, use [`--init`](./examples/operations.md#first-run).

If you run `--setup` before installing the [user service](./examples/operations.md#user-service), repeat the same `--setup` preview after service installation. If `adapter` is `migrate`, review the change and back up the adapter. Use the new preview’s `revision` with `--apply REVISION`, preview again to check for `adapter` set to `reuse`, then reload the client.

</details>

### 3. Set your password and connect an agent

Open the [local console](http://127.0.0.1:8788/) on the development machine or use `privateOrigin`. For new installs, request first-time setup with `admin` and `888888`. Verify the browser’s device ID and run its `gemux --approve-setup` command on the development machine. **Set a new password before managing gemux.** Existing users keep their passwords. See [first sign-in](./examples/operations.md#first-sign-in-and-password-changes).

Under **Connections → Agent**, select **Detect** to check Codex, Claude Code, Pi, Antigravity, OMP and Hermes. The read-only check lists program detection, registration and adapter setup separately. Preview missing client configuration, apply it and reload the client. Choose **Off / Manual / Auto** on each agent row. Open the gear for advanced options. Use **Local communication** for registration and adapter details, and **Original session receipt** for recent delivery records.

**Settings → General** sets the default for newly connected agents. Existing agents keep their modes even if they matched the previous default. To update everyone, check **Apply to all** first, then select a mode and use **Apply changes** to review and confirm. You can select the current mode again. Checking the box alone changes nothing. Use the header switch for a temporary pause.

[![General settings with Apply to all selected and Apply changes below the navigation](./assets/readme/delegation-default.en.png)](./assets/readme/delegation-default.en.png)

OMP and local interactive Hermes sessions can automatically delegate ordinary new text requests. Commands, follow-up answers and handoffs keep their existing paths. Other clients depend on their adapters.

OMP and Hermes support `policy_source: host` for permission inheritance in the caller’s current Git worktree. New worktrees need no per-directory registration. Existing projects retain their policies. The caller supplies the worktree, so the console has no project selector. The default check for an unregistered tree verifies change integrity only. Define trusted test presets on the service host and select required checks under **Checks & review**.

[Register an existing installation](./examples/operations.md#register-omp-or-hermes) · [OMP](./examples/omp/README.md) · [Hermes](./examples/hermes/README.md) · [Pi](./examples/pi/README.md) · [stdio](./examples/stdio/README.md)

### 4. Install Host on the browser computer

Install [Ego Lite](https://lite.ego.app/), complete onboarding and verify `ego-browser` is available. Choose the **browser computer’s** `gemux-host-0.3.4-OS-ARCH.tar.gz` on the [v0.3.4 downloads page](https://github.com/tiezbro/gemux/releases/tag/v0.3.4). Select `darwin` for macOS or `linux` for Linux, then `arm64` or `x64`. Verify `SHA256SUMS`, extract to a permanent location and enter that directory.

**Local browser** · Use the existing local bridge key.

```sh
bin/gemux-host --setup --space-name gemux \
  --key "$HOME/.gemux-local/state/bridge-key" --install-service
```

**Remote browser** · Use a private device file on the browser computer. Choose a new file on first pairing and reuse it later.

```sh
mkdir -p -m 700 "$HOME/.gemux-host"
bin/gemux-host --setup --space-name gemux \
  --key "$HOME/.gemux-host/device" --remote auto --install-service
```

**Fresh remote install** · When both ends support deferred account binding, pair the device and start the resident Host first. Discovery checks reachable, online, untagged devices owned by the same user. Use `--discover` to choose among multiple matches. Keep the command running. Within five minutes, open **Connections → Ego Lite → gemux Host**, match the request ID and fingerprint, select **Pair** and confirm before the countdown expires. Check the heartbeat. An expired request cannot be approved. Check the device list and request pairing again if necessary. An online Host confirms device communication only.

Host can verify an existing Google sign-in automatically. If necessary, take control of the dedicated space in Ego Lite and sign in yourself. Continue through step 5 before returning control once. The resident Host binds the account and resumes automatically. Local setups, older servers and replacements of an account-bound device may require account verification first. Only repeat setup after sign-in and handback if the command exited and instructed you to rerun it. Keep the original account when replacing devices.

[![Approve the matching Host fingerprint in the console](./assets/readme/pair.en.png)](./assets/readme/pair.en.png)

Under **Ego Lite**, open **gemux Host** to manage pairing, **Browser** for the space, control and resources, or **Google account** for account verification.

**Keep Gemini awake.** The installer prompt asks the agent to check the Host’s Ego Lite profile for extensions such as Auto Tab Discard. If installed, add only `gemini.google.com` to each permanent exception list and reopen settings to verify. Skip existing entries and absent extensions. Preserve other sites and global power settings. For manual installation, do this in the extension.

<details>
<summary>Recover a Host, change computers or switch back to local</summary>

Run `bin/gemux-host-service status` in the installation directory. Restore private connectivity before changing a pairing. One Host is active at a time. Settle pending work, then pair the replacement with the same Google account. The old device retires after the new one saves credentials and activates. Use the newly issued credential when switching back to local. After you return control, Host tries to restore a missing Gemini home tab while preserving chats and drafts. Changing just the management terminal? Open the same private console. Selecting the current location leaves it unchanged. Selecting remote opens setup instructions. Check the actual location after activation. Switching back to local requires confirmation that the remote device will lose access. See [devices and upgrades](./examples/operations.md#browser-computer).

</details>

### 5. Link the Gemini custom app and review permissions

Reuse an existing association if it works. For a new link, disable clipboard sync and history on the computer running Ego Lite and sign in to the private console there. Under **Connections → Gemini MCP → HTTPS endpoint**, check the full public hostname and port. Keep the secret tool path private.

**Copy MCP link** in the HTTPS endpoint dialog, step 2 of **Custom app**, and manual setup writes to the clipboard on the computer running the console browser. Copying works without an online Host or a separate device approval. If unavailable, check the endpoint configuration and clipboard permission. Wait for success before pasting.

| Step 2 · Copy MCP link | Current browser · simulated clipboard confirmation |
| :---: | :---: |
| [![Gemini custom app instructions](./assets/readme/connector.en.png)](./assets/readme/connector.en.png) | [![Simulated clipboard confirmation in the console browser](./assets/readme/approve.en.png)](./assets/readme/approve.en.png) |

If needed, take control of the dedicated Ego Lite space. Open [Gemini connected apps](https://gemini.google.com/apps), add a custom app and paste the tool address. Check the domain and tools, approve access yourself and clear the clipboard. The address contains a secret. Keep it out of agent prompts. Type `@` in a new chat and save the exact mention, such as `@gemux`, in **Connections → Gemini MCP → Custom app**. Reuse it across projects. Availability depends on your account. gemux provides MCP icon metadata. The client decides whether to display the logo.

**Review tool permissions separately**

In Gemini, open **Connected apps → Gemux → Actions → Write/Delete**. Verify the server and each tool (currently nine, depending on your account). You can keep per-action prompts or personally choose **Always allow** for a trusted app. This may reduce confirmations for edits and command execution. gemux still checks the worktree and task grant on each call. The installing agent must leave this choice to you. When finished, return control in Ego Lite.

The resident Host keeps sending heartbeats during user control and pauses new browser claims. After handback it binds or verifies the account before resuming. An anonymous `tools/list` confirms only that the tool catalog was served. Tool discovery, linking and successful calls do not establish your Google permission settings. The installing agent should record your stated choice separately in the session report, skip repeat questions and mark missing evidence unverified.

### 6. Verify the answer in the original session

Select **Connection checks** to inspect each component. **Test delegation** generates a read-only prompt for the original agent session. Copy it there to run the test. You can also verify manually.

The deployment report checks HTTPS on demand when the previous result expires. A timeout leaves connectivity unconfirmed. Select **Connection checks** to check again before changing the network.

The cloud node and Gemini MCP panel share a readiness check. After confirming HTTPS, verify a native claim. Select the return path to inspect the latest read-only web delegation. The seven checks cover dispatch, arrival in Gemini Web, native claim, file read, submission, receipt by the originating session and optional terminal display. Missing evidence stays unverified. See **Agent → Original session receipt** for delivery history.

[![One read-only delegation with receipt confirmed and file read and terminal display still unverified](./assets/readme/verification.en.png)](./assets/readme/verification.en.png)

**Automatic delegation** · Prepare a random first line in `probe.txt` in an isolated worktree with read-only permissions. In a persistent OMP or local Hermes session configured for automatic delegation, send plain text.

```text
Read only probe.txt in this worktree. Return the first line exactly. Do not modify files.
```

**Manual delegation** · In manual mode, try `/gemux --readonly Read probe.txt and return the first line exactly.` This tests only the manual path.

Check the trigger, native claim, file read, submission and delivery receipt. Terminal display is a separate optional check. Repeat in another disposable worktree with different content. Each terminal should show only its own answer once. Check upstream model calls and token usage independently. Mark them unverified when evidence is missing.

**Deployment report** · The installing agent should send a [report](./examples/operations.md#deployment-report) in the original conversation with a clickable console link, access requirements, agent modes, verified results and next steps. For remote use, connect to the matching Tailscale network and use the development machine’s private Serve URL. You can also open **View report** in Connections. The address pictured here is illustrative.

[![Deployment report separates reachability, native claims and receipt by the caller](./assets/readme/report.en.png)](./assets/readme/report.en.png)

<details>
<summary><strong>Where to look if a step fails</strong></summary>

| Symptom | Check |
| --- | --- |
| The console won't open | Confirm gemux runs on this machine and port 8788 is free. Loopback on another computer points to that computer. |
| Gemini can't reach the server | Check DNS, TLS, tunnel routing and the complete path to port 8787. A wrong path or secret returns an empty 404. |
| `@gemux` is missing | Check the account in the dedicated profile, the app toggle and its display name. Select it from the `@` list. |
| The agent lists tools but can't delegate | Check host credentials, actual working directory, project permissions, header switch and delegation mode. `NOT_CONNECTED` means no executor is attached. |
| A reply is missing | Look up the original delegation ID. Check whether the work landed or the result was delivered before submitting anything again. |

Pi uses `/gemux-resume` for an existing delegation, `/gemux-answer` for clarification and `/gemux-finish` only after an explicit handoff.

</details>

<details>
<summary><strong>Verify the local protocol and repair loop from source</strong></summary>

Use Git, Node.js 22.5.0 or newer and pnpm 10.34.10. These checks run in temporary directories with a synthetic executor and require no Google account.

```sh
git clone https://github.com/tiezbro/gemux.git
cd gemux
pnpm install --frozen-lockfile
pnpm test test/gatekeeper-loop.test.ts
pnpm typecheck
pnpm test
pnpm build
pnpm smoke
```

The [repair test](https://github.com/tiezbro/gemux/blob/v0.3.4/test/gatekeeper-loop.test.ts) deliberately changes `40` to an incorrect `41`. The caller keeps waiting after the failed assertion. A retry with a stale fingerprint is refused. The executor rereads the file, writes `42`, verifies it and delivers. One delegation covers both checks.

</details>

[Continuous integration](https://github.com/tiezbro/gemux/actions/workflows/ci.yml) · [GPL-3.0-only](./LICENSE) · [Third-party notices](./NOTICE) · gemux is an independent project with no affiliation with Google.

<a name="install-prompt"></a>

## One-prompt setup

Copy this whole block into an agent that can operate your development machine. It defaults to the current agent and disposable test projects. Optionally add your approved agents, project directories, exclusions and existing public hostname. Leave all secrets out.

```text
Determine whether Ego Lite is local or remote. Install gemux v0.3.4 on the
development machine and verify a read-only delegation.
Official repository https://github.com/tiezbro/gemux

Start with a visible plan and update it as you check the environment, install,
configure networking, sign in, register the agent, pair Host, link Gemini,
verify plain-text delegation and deliver the report. Mark waiting steps.
Explain that automatic delegation on new installations sends eligible text
and authorized task context to Gemini Web. Preserve existing modes on upgrade.
Carry out the authorized steps. Reuse existing configuration and resume
from the last completed step after interruptions. Never ask for or print
passwords, tokens, private MCP URLs or cookies in this conversation.

1. Check OS, architecture, Git, Ego Lite, existing gemux installations,
   ports and user-level agent configuration. Verify the release, installation
   procedure and checksum against the official repository. Reuse a compatible
   version. If no trusted release exists, report that and do not install an
   unrelated package with the same name.

2. Check access to both machines. Install Tailscale only as needed and guide me
   through sign-in. Run gemux --network-plan first. When supported, preview
   gemux --setup DIR --project ROOT --agent omp
   (or hermes) with the approved --public-origin and, for a remote browser,
   --private-origin. Apply only the reviewed revision with --apply REVISION.
   Back up configuration changes. Preserve existing MCP entries
   and user edits. Run a user service. Keep configuration, browser profile,
   secrets and state outside all worktrees. Generate or reuse separate secrets
   for the admin, the host and tool access. Keep the management port private.
   If you install the user service after --setup, repeat the same --setup preview.
   For adapter=migrate, review and back up the adapter, apply with the fresh revision,
   preview again to verify adapter=reuse and reload the client.

3. Reuse an approved stable HTTPS endpoint where possible. Route only
   /mcp/<secret> to 127.0.0.1:8787 without rewriting the path. Never expose
   port 8788 or browser debugging ports. If needed, use --network-plan and
   verify local listeners. Use private Serve for remote access. Only enable
   Funnel for the tool service with approval. Finish independent steps first
   if the installed version lacks a feature or a permission is missing.
   On my computer, open http://127.0.0.1:8788/ locally or use private Serve.
   Append /?page=connect&setup=1&focus=agent to the origin. Follow the current
   step with focus=network, host, browser, gemini or verify. If you cannot
   control my browser, give me a clickable link.
   Let me choose my language on the sign-in page. Help me confirm the browser and change the password on first sign-in.

4. Install or reuse Ego Lite and the standalone Host for the browser computer.
   Check the Host's Ego Lite profile for Auto Tab Discard or similar extensions.
   For each one found, add only gemini.google.com to its permanent exceptions.
   Skip existing entries and absent extensions. Preserve other rules and power
   settings. Reopen settings to verify and report any gaps. Continue setup.
   Run bin/gemux-host --setup --space-name NAME --key FILE --install-service
   with the local bridge key, or add --remote auto with the browser computer's
   own private key file. On a fresh remote setup with deferred account binding,
   match the fingerprint, approve pairing and verify the heartbeat. Then I will sign
   in to Google in the dedicated space if needed. Reuse working associations.
   Local setups, older servers and device replacements may need account checks
   first. Only repeat setup if it exits and asks for a retry after handback.
   For a new link, disable clipboard sync and history. On the computer running Ego Lite,
   open the private console and guide me to Connections → Gemini MCP → Custom app
   → Copy MCP link (step 2).
   After copying succeeds, I will paste the address at
   https://gemini.google.com/apps, approve the app and clear the clipboard.
   Never read my clipboard. Verify the actual mention.
   Review tool permissions separately. Skip choices I already confirmed in this session.
   I can keep per-action prompts or choose Always allow after checking the domain
   and tools in Gemini → Connected apps → Gemux → Actions → Write/Delete (currently
   nine actions). Never grant access for me or require a change. Record my stated
   choice in the report, or mark it unverified. Discovery and successful calls do
   not establish my Google settings. I will return control once in Ego Lite.
   Check account binding, heartbeat and browser readiness.
   If you cannot operate the other device, give me a prompt to continue there.

5. Verify each approved adapter has separate credentials, has been reloaded
   and uses the intended delegation mode. Keep existing permissions intact.
   Respect the global Delegation switch. If paused, ask me before resuming.
   Check Task model availability. If membership restricts access, report it
   and let me choose an available model.

6. In an isolated worktree, create probe.txt with a random line. Grant the
   delegated task read-only permissions.
   Open /?page=overview&setup=1&focus=task first. In automatic mode, type
   “Read probe.txt and return the first line exactly” in the original session.
   Use no command prefix and keep the answer private. Check the trigger,
   native calls, file comparison and receipt. If observable, check that the
   terminal shows the result exactly once. Otherwise mark display unverified.
   If only manual delegation is supported or authorized, use /gemux --readonly
   and mark automatic delegation unverified. Never count an upstream read
   or a mock as success. Remove only temporary files created by this test.

7. Report in the original conversation on success, partial setup or failure.
   When possible, run gemux --report --config FILE --env-file FILE --state-dir DIR/state
   on the development machine. Report HTTPS timeouts as unconfirmed.
   Do not reconfigure the network solely because of a timeout.
   Open /?page=connect&focus=report. Include a clickable
   regular console link and access requirements. For remote users prefer the
   private Tailscale Serve URL. Include versions, first sign-in guidance, agent
   modes, usage, verified results, blockers and next steps. Report what you
   observed even if the command fails. Mark missing evidence, including upstream
   token counts, unverified.
```

<a name="browser-prompt"></a>

**Browser computer handoff** if your development agent cannot operate the second computer

```text
Follow examples/operations.md at https://github.com/tiezbro/gemux for this
browser computer only. Show a plan, update it as you go and open the private
console on my computer when available. Check the release. Reuse Tailscale,
Ego Lite and any existing pairing. Back up settings before changing them. Check ego-browser.
If Auto Tab Discard or a similar extension is installed in the Host profile,
add only gemini.google.com to its permanent exceptions and verify it after saving.
Keep existing exceptions and global power settings. Skip absent extensions.
Use the matching gemux Host to discover the development machine privately.
Run bin/gemux-host --setup --space-name NAME --key FILE --remote auto --install-service
from the unpacked Host directory with a private device file. Let me choose among
multiple matches. On a fresh remote setup with deferred account binding,
match the fingerprint, pair and verify the heartbeat before I sign in to Google.
Older servers and device replacements may require the original account first.
Only repeat setup if it exits and requests a retry after handback. Leave Funnel
and the gemux daemon on the development machine. Keep secrets and complete
MCP URLs out of chat. Report the console link, connectivity and outstanding steps.
For a new link, disable clipboard sync and history. Open the private console
on this computer and guide me to Copy MCP link in step 2 of the custom app dialog.
Once copied, I will paste the address into Gemini and clear the clipboard. Never read my clipboard.
Review tool permissions separately. Skip choices I already confirmed in this session.
I can keep per-action prompts or choose Always allow after checking the domain
and tools in Gemini → Connected apps → Gemux → Actions → Write/Delete (currently
nine actions). Never grant access for me or require a change. Record my stated
choice in the report, or mark it unverified. Discovery and successful calls do
not establish my Google settings. I will return control once in Ego Lite.
Check account binding, heartbeat and browser readiness.
The original agent session will run the isolated read-only delegation.
```
