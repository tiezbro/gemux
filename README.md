<p align="center">
  <img src="./assets/readme/gemux.png" width="92" height="92" alt="gemux">
</p>

<h1 align="center">gemux</h1>

<p align="center"><strong>Gemini Multiplexer</strong></p>

<p align="center">
  <a href="https://github.com/tiezbro/gemux/releases/tag/v0.2.0"><img alt="gemux v0.2.0" src="https://img.shields.io/badge/gemux-v0.2.0-0969da?style=flat-square"></a>
  <a href="./LICENSE"><img alt="GPL-3.0-only" src="https://img.shields.io/badge/license-GPL--3.0--only-blue?style=flat-square"></a>
  <a href="./package.json"><img alt="Node.js 22.5.0 or newer" src="https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/blob/v0.2.0/src/mcp/contracts.ts"><img alt="MCP 2025-11-25" src="https://img.shields.io/badge/MCP-2025--11--25-6754bf?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/actions/workflows/ci.yml"><img alt="Continuous integration" src="https://github.com/tiezbro/gemux/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center"><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./CHANGELOG.md">Changelog</a>　｜　<a href="#how">Highlights</a> · <a href="#architecture">Architecture</a> · <a href="#sessions">Session wake-up</a> · <a href="#features">Capabilities</a> · <a href="#console">V3 console</a> · <a href="#setup">Setup</a> · <a href="#install-prompt">Install with an agent</a></p>

We built gemux to make the Gemini web app a **full-capability coding subagent** for the agents you already use.

**Connect `@gemux` once. Gemini follows the agent that delegates the work.** Your main agent might be on `main` while a subagent fixes sign-in on `fix/login`. When the subagent makes the call, Gemini works in its checkout, including the two files it edited but hasn't committed.

You can switch projects while Gemini changes the code, adds tests and runs checks. A finished answer goes back to the original conversation. If Gemini has to stop, the original caller continues from the last confirmed step. **Nobody has to do the finished work twice.**

<sub>Thanks to the <a href="https://github.com/DicSeek/gemlatch">GemLatch</a> team. Using their project gave us the idea for gemux.</sub>

<a name="how"></a>

## Highlights

| Capability | What gemux does |
| --- | --- |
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

## Deliver the answer without an extra model call

Suppose Gemini needs two rounds of fixes before the third check passes. gemux sends both failures straight back to Gemini. A host with direct delivery then displays the verified answer in the original conversation.

**Direct delivery needs no extra upstream model call.** Save the caller’s tokens for work that needs the caller’s judgment, such as combining results, resolving a conflict or finishing a task.

[![How a task flows from its caller to Gemini, then back as a finished answer or a handoff.](./assets/readme/delegation.svg)](./assets/readme/delegation.svg)

> Fix the redirect after sign-in, add a regression test and try it on the phone plugged into my laptop.

Only the original agent can reach the phone. It would be a shame to give it all the coding and testing just for that last step.

Gemini can track down the lost callback URL, add a failing test, fix the redirect and run the project checks. The caller gets the device test. It opens the same files Gemini just edited. There's no patch to forward or branch to switch.

**Development changes hands once.** The agent that delegated the work takes it back. If the caller was a subagent, its parent and siblings don't inherit the task. Gemini can still perform a separate read-only review.

[![OMP handoff with three of four steps complete and two file changes preserved](./assets/readme/handoff.png)](./assets/readme/handoff.png)

*The running V3 console with sample data. The original OMP session takes over the phone check.*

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
| Delegation | `manual` by default. Allow trusted automation with `auto`, keep the connection but disable delegation with `off`, or skip Gemini for one task. |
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

[Tool contracts](https://github.com/tiezbro/gemux/blob/v0.2.0/src/mcp/contracts.ts) · [Sample configuration](./gemux.example.yaml) · [Security](./SECURITY.md)

<a name="console"></a>

## V3 web console

Open the [local console](http://127.0.0.1:8788/) to see who is working, which tasks are waiting to write and where the caller needs to step in. You can close it while the service and browser host keep working.

[![V3 overview showing tasks, branches, callers, progress and resource use](./assets/readme/overview.png)](./assets/readme/overview.png)

*All console screenshots show the running v0.2.0 interface with isolated sample data. Select an image to see it full size.*

| Connections · Agents, Ego Lite and Gemini | Overview · Concurrent work and waiting time |
| :---: | :---: |
| [![Connection status for clients and Gemini](./assets/readme/connections.png)](./assets/readme/connections.png) | [![Timeline showing work in progress and queued tasks](./assets/readme/timeline.png)](./assets/readme/timeline.png) |
| **Model and execution · Choose a Task model** | **Verification and review · Set the repair budget** |
| [![Task model preferences and delegation mode](./assets/readme/model.png)](./assets/readme/model.png) | [![Independent review and automatic repair settings](./assets/readme/checks.png)](./assets/readme/checks.png) |
| **Browser resources · Limit tabs and concurrency** | **Task details · Check progress before taking over** |
| [![Browser capacity settings with a separate host](./assets/readme/preferences.png)](./assets/readme/preferences.png) | [![A partial result waiting for its original caller](./assets/readme/handoff.png)](./assets/readme/handoff.png) |

**Connections** lets you preview, install and restore client registrations. In the OMP or Hermes connection, set Gemini Web delegation to automatic, preview and apply. Ordinary new text requests received by the adapter can then go directly to Gemini. Commands, answers to pending questions and handoffs stay with the caller. See the adapter notes for image inputs, SDK calls and sessions that bypass input hooks.

**Settings** groups preferences, project scope, model choice, review, browser resources and advanced options. Preview changes and see which require a restart. Passwords and service autostart have separate controls. Important notifications appear in the open console.

**A paired browser host** can run on a separate computer. One host can be active at a time. The console shows its connection and slot usage. Tab and concurrency limits take effect after restarting gemux. The host offers up to seven task tabs, with a default concurrency cap of six. Background and idle settings only affect the built-in driver. Pair, start or replace a separate host on the browser computer.

<a name="setup"></a>

## From installation to the first delegation

Use Git and Node.js 22.5.0 or newer. The CLI enables SQLite when needed. For the paired host and Hermes, use a runtime that can import `node:sqlite` without a flag, such as Node.js 24. Before upgrading, back up your private configuration, credentials and state. Remove Chat preferences, `thinking` and `allow_chat_fallback`. Keep `mode: task`. Earlier Chat history remains visible. Start a fresh Task conversation for a former Chat binding.

[![Local management and upstream connections, with a separate HTTPS tool endpoint for Gemini](./assets/readme/connections.svg)](./assets/readme/connections.svg)

### 1. Install and initialize

Start at the root of a trusted disposable Git worktree. These commands create private configuration outside the worktree and start gemux in the foreground.

```sh
npm install --global @tiezbro/gemux@0.2.0
gemux --version
gemux --self-test
GEMUX_HOME="$HOME/.gemux-local"
gemux --init "$GEMUX_HOME" --project "$PWD"
gemux --config "$GEMUX_HOME/gemux.yaml" --env-file "$GEMUX_HOME/credentials.env" --state-dir "$GEMUX_HOME/state"
```

Alternatively, download the portable archive with its runtime dependencies from the [GitHub release](https://github.com/tiezbro/gemux/releases/tag/v0.2.0) and verify `SHA256SUMS` before unpacking. See [operations and upgrades](./examples/operations.md). The read-only `--self-test` runs locally without a Google account.

Open [http://127.0.0.1:8788/](http://127.0.0.1:8788/) and start setup as `admin`. Follow the [first sign-in instructions](./examples/operations.md#first-sign-in-and-password-changes) to confirm your browser on the service host, or use the private initial console code to set a password directly. The initial password only requests confirmation. You can change your password in Settings. Authenticated LAN access requires a separate trusted HTTPS configuration.

### 2. Prepare the HTTPS tool endpoint

Gemini calls tools from outside your network. Use an HTTPS domain you control and an appropriate proxy or fixed tunnel. Pass `--public-origin https://mcp.example.com` at initialization, or set `bridge.public_origin` in your private configuration and restart. Configure DNS, certificates and forwarding separately.

| Consumer | Default connection |
| --- | --- |
| Local console | `http://127.0.0.1:8788/` |
| Upstream adapter | Authenticated loopback at `http://127.0.0.1:8788/upstream/mcp` |
| Gemini custom app | `https://mcp.example.com/mcp/<secret>` with its path preserved to local port 8787 |
| Paired browser host | Authenticated loopback on port 8791. Use a private forward between computers |

Forward only the dedicated tool path. Keep management, upstream, browser bridge and debugging ports off this public tunnel. Verify reachability under Connections. Copy the actual connector address on the service host's loopback console or transfer it through your private credential channel. The complete address contains a secret. Keep it out of chats, screenshots and repositories.

### 3. Link Gemini and Ego Lite

1. Install [Ego Lite](https://lite.ego.app/) and check that `ego-browser` is available. Prepare a dedicated space and personally sign in to [Gemini](https://gemini.google.com/app).
2. In [Gemini connected apps](https://gemini.google.com/apps), add a custom app and paste the private tool address. Check the domain and tools including `claim_turn`, `batch_read` and `submit_turn` before granting access. Availability depends on the account.
3. Type `@` in a new chat to verify the app’s displayed name. Save that exact mention, such as `@gemux`, under Connections → Gemini custom app. Reuse it across projects.
4. Follow the [browser host pairing guide](./examples/operations.md#browser-and-connector) with an empty Gemini tab. Use the same dedicated space name for subsequent starts. Check the web channel under Connections → Ego Lite. No additional browser extension is required.

### 4. Register the upstream agent

`--init` creates initial configuration only. For [OMP](./examples/omp/README.md) or [Hermes](./examples/hermes/README.md), add distinct entries and credentials using the [registration example](./examples/operations.md#register-omp-or-hermes). Preview and apply the installation under Connections, then reload the client. See also the [Pi extension](./examples/pi/README.md) and [other local adapters](./examples/stdio/README.md).

OMP and Hermes support `policy_source: host` for permission inheritance in the caller’s current Git worktree. New worktrees need no per-directory registration. Existing projects retain their policies. The default check for an unregistered tree verifies change integrity only. Define trusted test presets on the service host and select required checks under Verification and review.

### 5. Verify a live round trip

Put a random line known only to you in `probe.txt` in the disposable worktree. From a persistent OMP or Hermes session in that tree, send the following request.

```text
/gemux --readonly Read probe.txt in this worktree and return the first line exactly.
```

Compare the original terminal output with the actual `claim_turn`, `batch_read` and `submit_turn` records. Repeat with a different line in a same-named file in another temporary worktree. Each caller should receive its own line. Check endpoint reachability, tool discovery, delivery receipts and terminal output separately.

<details>
<summary><strong>Where to look if a step fails</strong></summary>

| Symptom | Check |
| --- | --- |
| The console won't open | Confirm gemux runs on this machine and port 8788 is free. Loopback on another computer points to that computer. |
| Gemini can't reach the server | Check DNS, TLS, tunnel routing and the complete path to port 8787. A wrong path or secret returns an empty 404. |
| `@gemux` is missing | Check the account in the dedicated profile, the app toggle and its display name. Select it from the `@` list. |
| The agent lists tools but can't delegate | Check host credentials, actual working directory, project scope and delegation mode. `NOT_CONNECTED` means no executor is attached. |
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

The [repair test](https://github.com/tiezbro/gemux/blob/v0.2.0/test/gatekeeper-loop.test.ts) deliberately changes `40` to an incorrect `41`. The caller keeps waiting after the failed assertion. A retry with a stale fingerprint is refused. The executor rereads the file, writes `42`, verifies it and delivers. One delegation covers both checks.

</details>

[Continuous integration](https://github.com/tiezbro/gemux/actions/workflows/ci.yml) · [GPL-3.0-only](./LICENSE) · [Third-party notices](./NOTICE) · gemux is an independent project with no affiliation with Google.

<a name="install-prompt"></a>

## One-prompt setup

Copy this whole block into an agent that can operate your development machine. It defaults to the current agent and disposable test projects. Optionally add your approved agents, project directories, exclusions and existing public hostname. Leave all secrets out.

```text
Install and configure gemux on this machine. Verify a read-only delegation.
Official repository https://github.com/tiezbro/gemux

Carry out the authorized steps. Reuse existing configuration and resume
from the last completed step after interruptions. Never ask for or print
passwords, tokens, private MCP URLs or cookies in this conversation.

1. Check OS, architecture, Git, Ego Lite, existing gemux installations,
   ports and user-level agent configuration. Verify the release, installation
   procedure and checksum against the official repository. Reuse a compatible
   version. If no trusted release exists, report that and do not install an
   unrelated package with the same name.

2. Preview and back up configuration changes. Preserve existing MCP entries
   and user edits. Run a user service. Keep configuration, browser profile,
   secrets and state outside all worktrees. Generate or reuse separate secrets
   for the admin, the host and tool access. Open http://127.0.0.1:8788/
   and keep the management port local.

3. Reuse an approved stable HTTPS endpoint where possible. Route only
   /mcp/<secret> to 127.0.0.1:8787 without rewriting the path. Never expose
   port 8788 or browser debugging ports. If a domain, tunnel or new network
   approval is missing, finish independent preparation and list the gaps once.

4. Follow the release operations guide. Open https://gemini.google.com/apps
   in a dedicated Ego Lite space. I will sign in, link the app and approve
   permissions. Check the actual mention and pair the host with a blank tab.
   Verify a private forward for a separate machine and check host connectivity.

5. Use a dedicated credential and adapter for the authorized upstream client.
   OMP and Hermes need separate registration. Start with manual, read-only
   delegation and independent review off. Keep access limited to approved
   test projects. Preview and apply registration, then reload the client.
   Report any missing adapter.

6. Prepare different random contents for same-named files in two disposable,
   approved worktrees. Ask Gemini to read each without revealing either answer.
   Check native calls, worktree identity and output in both original terminals.
   Never count a mock or an upstream read as Gemini success. Keep real
   projects disabled if verification fails.

Clean up only the disposable data created for this check.
Report the installed version, console URL, agent setup, Gemini connection,
observed results, unfinished steps and rollback procedure. Distinguish
service startup, tool discovery and a successful live delegation.
```
