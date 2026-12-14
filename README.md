<p align="center">
  <img src="./assets/readme/gemux.png" width="92" height="92" alt="gemux">
</p>

<h1 align="center">gemux</h1>

<p align="center"><strong>Gemini Multiplexer</strong></p>

<p align="center">
  <a href="./LICENSE"><img alt="GPL-3.0-only" src="https://img.shields.io/badge/license-GPL--3.0--only-blue?style=flat-square"></a>
  <a href="./package.json"><img alt="Node.js 22.5.0 or newer" src="https://img.shields.io/badge/Node.js-%3E%3D22.5.0-339933?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/blob/v0.1.0/src/mcp/contracts.ts"><img alt="MCP 2025-11-25" src="https://img.shields.io/badge/MCP-2025--11--25-6754bf?style=flat-square"></a>
  <a href="https://github.com/tiezbro/gemux/actions/workflows/ci.yml"><img alt="Continuous integration" src="https://github.com/tiezbro/gemux/actions/workflows/ci.yml/badge.svg?branch=main"></a>
</p>

<p align="center"><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>　｜　<a href="#install">Install</a> · <a href="#how">Highlights</a> · <a href="#architecture">Architecture</a> · <a href="#sessions">Session wake-up</a> · <a href="#features">Capabilities</a> · <a href="#setup">Setup</a> · <a href="#install-prompt">Install with an agent</a></p>

We built gemux to make the Gemini web app a **full-capability coding subagent** for the agents you already use.

**Gemini should follow the agent that delegates the work.** Your main agent might be on `main` while its sign-in subagent works on `fix/login`. When the subagent delegates, we want Gemini to pick up its checkout, right down to the two files it edited but hasn't committed.

<sub>Thanks to the <a href="https://github.com/DicSeek/gemlatch">GemLatch</a> team. Using their project gave us the idea for gemux.</sub>

> **Release scope**　v0.1.0 ships the CLI, local execution core, Pi integration example and Ego Lite driver. Access to real projects through Gemini remains disabled pending verification of each incoming tool call’s origin. The diagrams show the product design. The console screenshots come from the V3 prototype.

<a name="install"></a>

## Install v0.1.0 and run a local delegation

Start with Git, Node.js 22.5.0 or newer and npm. Once installed, the self-test runs without pnpm, a Google account or a public endpoint.

```sh
npm install --global gemux@0.1.0
gemux --version
gemux --help
gemux --self-test
```

The self-test creates a temporary Git worktree and starts two local MCP endpoints. A synthetic executor claims a task, reads a file and returns the original text. The test then checks SQLite WAL. It leaves your project alone and makes no model calls. You can also [ask your agent to install it](#install-prompt).

Alternatively, download `gemux-0.1.0.tgz` and `SHA256SUMS` from the [GitHub release](https://github.com/tiezbro/gemux/releases/tag/v0.1.0). Put both files in the same directory and verify the download before installing.

```sh
shasum -a 256 -c SHA256SUMS &&
npm install --global ./gemux-0.1.0.tgz &&
gemux --self-test
```

[Configure the local listeners](#setup) · [Pi integration](./examples/pi/README.md)

<a name="how"></a>

## Highlights

| Capability | What it means | v0.1.0 coverage |
| --- | --- | --- |
| **Gemini takes the lead** | If the last step needs a device, the caller takes just that step. | Synthetic executor |
| **Set up once** | Locate approved projects and linked worktrees across sessions. | Core support, automatic setup planned |
| **Concurrent agents** | Writes to the same worktree take turns. Other trees run in parallel. | Two isolated local channels |
| **Permission inheritance** | A read-only caller delegates read access. | Host grants and per-call checks |
| **Wake the right session** | Return results and questions to the caller. | Pi extension and local protocol |
| **Automatic repair** | Fixable failures return to the executor for up to three repairs. | Trusted test projects |
| **Recovery and handoff** | Check for outstanding writes and verify files before handing back. | Core and read-only Pi tests |
| **Persistent conversations** | Release an idle tab and reopen its conversation on demand. | Page manager and host event hooks |
| **Direct delivery, zero extra model turns** | Display the verified answer without a model call to paraphrase it. | Manual Pi commands |
| **Background operation** | One dedicated browser instance can host multiple independent tabs. | Offline Ego Lite fixtures |

[**Copy the installer prompt**](#install-prompt) · [Connect to local MCP](#setup) · [Console design preview](#console)

## Getting upstream token use as close to zero as possible

In the Pi SDK smoke test, five manual commands produced four dispatches. One command retrieved an existing result. In the separate handoff test, three commands produced just one dispatch. Both used synthetic executors. Pi displayed the results without calling its model again.

Suppose Gemini needs two rounds of fixes before the third check passes. gemux sends both failures straight back to Gemini. A host with direct delivery then displays the verified answer in the original conversation.

**From dispatch to delivery, the upstream agent can use zero additional tokens** when the host displays the answer directly. This counts extra upstream inference for polling, retrying and paraphrasing. The initial request, independent review, synthesis, clarification and remaining development have their own costs.

### Design walkthrough · One last test needs a device

[![How a task flows from its caller to Gemini, then back as a finished answer or a handoff.](./assets/readme/delegation.svg)](./assets/readme/delegation.svg)

> Fix the redirect after sign-in, add a regression test and try it on the phone plugged into my laptop.

Only the original agent can reach the phone. It would be a shame to give it all the coding and testing just for that last step.

Gemini can track down the lost callback URL, add a failing test, fix the redirect and run the project checks. The caller gets the device test. It opens the same files Gemini just edited. There's no patch to forward or branch to switch.

**Development changes hands once.** The agent that delegated the work takes it back. If the caller was a subagent, its parent and siblings don't inherit the task. Gemini can still perform a separate read-only review.

![Handoff example. Codex resumes at step four with three completed steps and two changed files.](./assets/readme/handoff.png)

*V3 prototype with sample data. The original Codex session picks up at step four with both edits intact.*

### We cut the connection right after the first file landed

In an early experiment that inspired gemux, Pi delegated a parser bug to Gemini. The plan had two steps. Write a regression test, then fix the parser. Just after the test reached disk, we cut the connection before Gemini could report back.

**Pi never got a handoff message. It still knew which file to edit next.**

After confirming that Gemini had stopped writing, Pi inspected the worktree. The new test was there. The parser hadn't changed. Seven tests passed and seven failed. Pi changed only the parser. All 14 tests passed, and a separate Gemini session approved the change in a read-only review. Nobody typed “continue.”

We ran it again with another agent editing the same line first. Seven passed, seven failed. This time Pi kept the other agent’s work, and the review returned `CHANGES_REQUESTED`.

The same seven failures called for an edit in one run and a stop in the other. **A checklist tells you what someone did. The files tell you whether it's safe to pick up where they left off.**

<a name="architecture"></a>

## Three conversations, two worktrees, one `@gemux`

The diagram shows the target architecture. In v0.1.0, two local test channels read separate files with the same name and rejected both swapped credentials. The multi-host setup and shared Gemini connector shown here are design goals.

[![Agents delegate through the upstream MCP. Dedicated Gemini conversations use one connector to reach the right worktree after each request is verified.](./assets/readme/architecture.svg)](./assets/readme/architecture.svg)

A and B are both working on sign-in. A is investigating a redirect. B is rewriting error messages. One chat per project would mix their discussions. A fresh chat per task would make A explain the bug again tomorrow.

**The worktree decides which files to use. The session decides which conversation to continue. The grant decides what Gemini can do this turn.**

| Question | How gemux resolves it |
| --- | --- |
| **Which files?** | Follow the direct caller’s Git worktree, branch and approved subdirectory. A and B share files. C can work on the cache in a separate worktree without waiting. |
| **Which chat?** | Bind the caller, native session, fork and working context to a Gemini conversation. A and B keep their own chats. Returning to a verified worktree can restore the original conversation. |
| **Which permissions?** | Recheck the caller, role and grant on each turn. Yesterday’s conversation can continue without carrying yesterday’s write access into a read-only task. |

That’s the **Multiplexer** in Gemini Multiplexer. The upstream MCP accepts delegations. Gemini uses the shared `@gemux` connection to call the tool MCP. Before any read or write, gemux verifies the conversation, the working directory and the current grant.

gemux runs independently. Pi is the first native integration example. Adapters for Codex, Claude Code, Antigravity and orchestration environments such as Paseo, Orca and T3 Code are planned.

<a name="sessions"></a>

## You've switched projects. Where does the answer go?

Consider a host that can deliver events to the original session. The Pi example supports direct display and retrieval by delegation ID. Automatic wake-up, archive and failure signals depend on host integration.

You delegate an export feature in Pi, then open a different window to work on an API. Gemini needs one decision. Should an empty CSV still include a header?

The question appears in the Pi session where you asked for the export. Reply “yes” and Gemini picks up the existing plan. You don't have to find its browser tab or resend the brief.

**Waking a session and calling its model are two different things.**

- **The test is fixable.** The failing assertion goes back to Gemini. The caller keeps waiting.
- **The answer is ready.** A host that supports direct delivery displays the original text after safety checks. The goal for a single finished answer is zero extra model turns.
- **A person needs to decide.** The original conversation explains what's missing. You handle Google sign-in and consent on Google's own pages.
- **The caller needs to take over.** The original agent gets the plan, confirmed changes, conflicts and remaining steps. It spends its reasoning budget on the work that still needs doing.

If the session disconnects, the caller can retrieve the result by delegation ID. A lost receipt doesn't start the task over or send the answer to whichever window happens to be in front.

### Archive on Friday, pick up on Monday

[![A first delegation binds a chat. The answer wakes its caller. Archiving releases the tab, and a later delegation restores the same chat.](./assets/readme/session.svg)](./assets/readme/session.svg)

When a trusted host reports an archive on Friday, gemux closes the tab once outstanding work settles. Unarchive it on Monday to check the discussion and the browser stays quiet.

Then you ask for a regression test covering an expired session. Now gemux reopens the original Gemini chat, checks the account and worktree, and issues a fresh grant. You still have the edits. Gemini still has the discussion about why you made them.

Only confirmed deletion triggers a replacement conversation, using the minimum approved context from the host. A login timeout or a slow page leaves the original binding intact.

<a name="features"></a>

## Full capability list

These are the protocol tools and policies in this release. Each invocation requires a verified role, worktree and grant. Editing, command execution and fixed checks are tested with trusted fixtures. Native hosts still lack a confined script runner, so project scripts and writes requiring those checks remain disabled.

### Three MCP tools for the upstream agent

| Tool | Purpose |
| --- | --- |
| `delegate_turn` | Start a delegation, resume it, answer a question or submit the result of an explicit handoff. |
| `cross_review` | Ask a separate read-only session to review selected files, a Git diff or a completed delegation. |
| `reset_session` | Start a fresh Gemini conversation after earlier work drains in order. |

### Nine MCP tools for the executor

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
| Persistent sessions | Reuse conversations in the same working context. Release tabs on archive, restore on demand and rebind only after confirmed deletion. |
| Models | Prefer Task with Neon. An explicit High request requires a verifiable Chat + Neon High combination. Consider fallback only before sending. |
| Preferences | Resolve each setting in order from task, session, agent, project and global preferences, then check the combination. |
| Text attachments | Verify approved paths and versions. Redact before upload. Up to eight UTF-8 text files and 8 MiB total per batch. |
| Verification and repair | One initial verification and up to three repairs. Return fixable failures to the same conversation. If only the final answer is missing, request just that answer. |
| Independent review | `off` by default. Use `advisory` for feedback or `required` for explicit approval. Review does not return development to Gemini after a handoff. |
| Recovery | Check fingerprints before writing and reuse confirmed outcomes on retries. Undo a partial batch in reverse order, preserving conflicting edits. |
| Browser resources | Retain sign-in in a dedicated profile. Adjust warm tabs and concurrent work separately. Protect active pages, drafts and pending confirmations. |
| Configuration and records | Keep static settings in one `gemux.yaml`. SQLite stores bindings, tasks, snapshots and operation records. The configuration manager backs up changes before editing. |

[Tool contracts](https://github.com/tiezbro/gemux/blob/v0.1.0/src/mcp/contracts.ts) · [Sample configuration](./gemux.example.yaml) · [Security](./SECURITY.md)

<a name="console"></a>

## Local web console · V3 design preview

These are the planned screens for inspecting tasks and adjusting preferences while Ego Lite runs Gemini in the background. Port 8788 in v0.1.0 offers the upstream MCP and management API only. It has no console at the root URL.

![Local web console showing projects, branches, callers, task progress and resource use.](./assets/readme/overview.png)

*Illustrative screens with sample data. Select an image below to enlarge it.*

| Connections · Inspect the agent and Gemini links | Overview · Find tasks waiting for the same worktree |
| :---: | :---: |
| [![Agent and Gemini app connections](./assets/readme/connections.png)](./assets/readme/connections.png) | [![Concurrent work and queued writes](./assets/readme/timeline.png)](./assets/readme/timeline.png) |
| **Settings · Warm tabs and concurrency** | **Settings · Verification and review** |
| [![Browser and resource settings](./assets/readme/preferences.png)](./assets/readme/preferences.png) | [![Verification and review settings](./assets/readme/checks.png)](./assets/readme/checks.png) |

If you register ten projects and work in two today, the other eight don't need to occupy memory. One project might also have three conversations. Which pages to keep, how many tasks to run and who can write depend on session activity, system load and worktree ownership respectively.

<a name="setup"></a>

## Configure the local listeners

`gemux --self-test` exits on completion. For local tool discovery, start the listeners against an empty, disposable project. On macOS or Linux with Git and OpenSSL, the following example creates a new private directory and credentials on each run. Stop it with Ctrl+C.

```sh
(
  set -eu
  umask 077
  demo="$(mktemp -d)"
  git init -q "$demo/project"
  cp "$(npm root -g)/gemux/gemux.example.yaml" "$demo/gemux.yaml"
  export GEMUX_WORKSPACE_ROOT="$demo/project"
  export GEMUX_MCP_SECRET="$(openssl rand -hex 32)"
  export GEMUX_ADMIN_TOKEN="$(openssl rand -hex 32)"
  export GEMUX_AGENT_TOKEN="$(openssl rand -hex 32)"
  printf 'gemux %s\n' "$demo"
  gemux --config "$demo/gemux.yaml" --state-dir "$demo/state"
)
```

This uses the read-only template in the global installation. The state directory belongs to this instance and remains under the printed temporary directory after exit. The standalone CLI reports `NOT_CONNECTED` when the listeners are ready without an executor. Clients can discover tools, but the CLI alone cannot dispatch a task to Gemini.

| Example address | Who uses it |
| --- | --- |
| `http://127.0.0.1:8788/upstream/mcp` | A trusted host delegates over Streamable HTTP with its own bearer credential. Its adapter supplies the caller, session and actual working directory. |
| `http://127.0.0.1:8788/api/health` | A local administrator checks the process with a separate credential. Health does not establish executor readiness. |
| `http://127.0.0.1:8787/mcp/<secret>` | A local test executor needs independent identity evidence in addition to the path secret. |

Keep private configuration, credentials, state and dedicated browser profiles outside your projects. Retain the example’s loopback bindings. Never forward these ports publicly or paste the complete tool URL into a chat. The example disables the browser and tunnel.

### Connect a trusted host

The [Pi extension](./examples/pi/README.md) registers four manual commands in a trusted, saved Pi session. Use `/gemux` to delegate, `/gemux-resume` to retrieve the original task, `/gemux-answer` for clarification and `/gemux-finish` to return an answer only after an explicit handoff. The extension does not supply a Gemini executor.

To complete a delegation, embed `startDaemon` in a trusted application with host identity resolution and a controlled executor. See the [dual MCP example](https://github.com/tiezbro/gemux/blob/v0.1.0/src/self-test.ts) and [Pi SDK example](https://github.com/tiezbro/gemux/blob/v0.1.0/scripts/pi-smoke.mjs), which uses a synthetic executor. MCP tool discovery in a generic client does not establish its session or worktree identity.

### Ego Lite sign-in and checks

Stop any instance using the same state directory. In your private `gemux.yaml`, set `egolite.launch` to `start`. Configure the absolute browser path in `executable`, an environment reference for `account`, a dedicated profile name in `profile` and [selectors matching your page](https://github.com/tiezbro/gemux/blob/v0.1.0/src/browser/ego.ts). Only the user signs in through the dedicated window. Both commands visit Gemini without sending a model request. Set `CONFIG` and `STATE` to your private paths first.

```sh
gemux --config "$CONFIG" --state-dir "$STATE" --browser-login
gemux --config "$CONFIG" --state-dir "$STATE" --browser-check
```

A ready page means the account and page checks passed. The output `source: unverified` and `dispatched: false` means no request source was confirmed and no task was sent. Web execution also needs a trusted host to supply an independent `PageSource`. Enabling browser startup alone cannot provide that evidence.

<details>
<summary><strong>Design preview · One @gemux registration</strong></summary>

This diagram shows the intended connections. The console, automatic setup and public HTTPS route are not enabled in v0.1.0. Do not expose ports based on this diagram.

[![Planned connections for the management page, upstream MCP and Gemini tools](./assets/readme/connections.svg)](./assets/readme/connections.svg)

The dedicated Ego Lite profile opens the [Gemini web app](https://gemini.google.com/app). The proposed setup links a custom app under [Connected Apps](https://gemini.google.com/apps). The user reviews the dedicated HTTPS tool URL, permissions and available actions, then confirms the name `gemux`. Projects share the connector while the administration and upstream interfaces stay local.

</details>

<details>
<summary><strong>Verify the local protocol and repair loop from source</strong></summary>

Use Git, Node.js 22.5.0 or newer and pnpm 10.34.10. These checks run in temporary directories with a synthetic executor and require no Google account.

```sh
git clone --branch v0.1.0 --depth 1 https://github.com/tiezbro/gemux.git
cd gemux
pnpm install --frozen-lockfile
pnpm test test/gatekeeper-loop.test.ts
pnpm typecheck
pnpm test
pnpm build
pnpm smoke
```

The [repair test](https://github.com/tiezbro/gemux/blob/v0.1.0/test/gatekeeper-loop.test.ts) deliberately changes `40` to an incorrect `41`. The caller keeps waiting after the failed assertion. A retry with a stale fingerprint is refused. The executor rereads the file, writes `42`, verifies it and delivers. One delegation covers both checks.

</details>

[Continuous integration](https://github.com/tiezbro/gemux/actions/workflows/ci.yml) · [GPL-3.0-only](./LICENSE) · [Third-party notices](./NOTICE) · gemux is an independent project with no affiliation with Google.

<a name="install-prompt"></a>

## One-prompt setup

Paste this into an agent that can run commands on your machine. It installs a pinned version, checks one local read-only delegation and leaves your existing projects and agent configuration alone.

```text
Install gemux v0.1.0 on this development machine and run its local read-only self-test.
Official repository https://github.com/tiezbro/gemux

1. Check Git, Node.js (at least 22.5.0), npm, any existing gemux and user-level
   install access. Reuse a verified 0.1.0 installation. Do not overwrite another version.
2. Verify that gemux@0.1.0 on npm matches the official repository and release record.
   If unavailable, download gemux-0.1.0.tgz and SHA256SUMS from the official
   v0.1.0 GitHub release and run shasum -a 256 -c SHA256SUMS in that directory.
   Stop on an unverifiable source or a failed check. Never substitute a similar package.
3. Run npm install --global gemux@0.1.0 without automatic privilege escalation.
   For the verified archive, use npm install --global ./gemux-0.1.0.tgz instead.
   Run gemux --version, gemux --help and gemux --self-test in order.
4. Check the version, exit status and output. Report the local dual MCP and SQLite checks.
   A passing synthetic delegation does not establish live Gemini connectivity.

Do not inspect my projects, change agent settings, connect personal accounts or expose
network endpoints. Never request or display keys, cookies or tokens. Report the install
location, verification results and how to uninstall this version.
```
