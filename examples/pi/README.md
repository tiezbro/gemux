# Pi host adapter

Use the Pi extension in a trusted, saved Pi conversation outside the worktree. It records the original caller, session, branch, directory and delegation before dispatch. It verifies that context again before returning a result.

## Setup

1. Install `@tiezbro/gemux@0.2.0` globally with npm or build the checkout with `pnpm build`. Keep the example and `dist/` together.
2. Configure a dedicated native `pi` agent with `adapter: pi`, a private token reference and only the workspaces you authorize. Run gemux with a connected executor. Keep the upstream MCP listener on loopback.
3. For this standalone example, pass the dedicated host token through `GEMUX_PI_TOKEN` in a private launcher. Run `pi -e "$(npm root -g)/@tiezbro/gemux/examples/pi/gemux.js"` for a global install. A source build uses the absolute path to `examples/pi/gemux.js`. Keep the token out of prompts, command lines, the project and shell history. The example clears the variable on load. Relaunch through the private launcher to load it again. Other extensions in the same process share this trust boundary.
4. In a saved Pi session, run `/gemux --readonly Inspect the fixture`. Pi can delay creating a new session file until it records a conversational message. An unsaved session, an untrusted project, or a failed persistence check prevents dispatch.

The default trigger is manual. To offer the model a prompt-only `gemux_delegate` tool, set `GEMUX_PI_AUTO=1` in the standalone launcher. The managed Pi loader derives this option from the agent's delegation setting. Automatic dispatch requires the server, agent and trusted workspace to allow it.

## Commands

| Pi command | Behavior |
| --- | --- |
| `/gemux <task>` | Inherit current Pi editing and execution capabilities within the configured agent and workspace grants. The daemon enforces allowed paths, presets and fixed checks. |
| `/gemux --readonly <task>` | Request read-only work for this delegation. |
| `/gemux --attach "notes file.txt" --attach src/a.ts -- <task>` | Select up to eight text files in this worktree for this command only. Place `--readonly` first when needed. Automatic delegation never interprets prompt text as file approval. |
| `/gemux-resume <id>` | Recover the original delegation after a lost response. A saved delivery on the current branch is suppressed on replay. |
| `/gemux-answer <id> <answer>` | Answer the pending business question on this delegation. |
| `/gemux-finish <id> <body>` | Submit an upstream handoff result for validation. Text alone cannot prove a write, verification or review. |
| `/gemux-review changes` | Review current changes in a separate read-only turn. Other selectors are `path <path>`, `base <ref>` and `source <delegation_id>`. |
| `/gemux-reset [summary]` | Schedule a fresh Gemini binding after earlier work drains. Repeating the same command before another delegation reuses its operation ID. |

Direct manual delivery verifies the body's byte count and digest, then stores the text with `triggerTurn: false`. The host acknowledges a matching record in Pi's native session file. UI rendering remains a separate observation.

On explicit handoff or confirmed executor loss, an idle Pi session with a model and the `gemux_takeover` tool can continue automatically. The original caller claims the server checkpoint, reads current file versions, completes missing steps through guarded tools and submits the final result for validation. A model already handling automatic delegation receives the handoff as its tool result. The extension blocks other model tools during that continuation. If the model or tool is unavailable, the command shows the handoff state. Resume in the original branch with the required capabilities. Preserve peer changes and resolve uncertain effects before continuing.

## Local validation

Using an existing [Pi SDK](https://docs.pi.dev/latest/extensions) and installed checkout dependencies, run `node scripts/pi-smoke.mjs /path/to/node_modules/@earendil-works/pi-coding-agent --source`. Omit `--source` to check a fresh build. Add `--handoff` for the command-based read-only path, or `--takeover` for a deterministic offline Pi model that reads, patches, verifies and finishes through the registered tool. Each test uses a temporary home, synthetic worktree, loopback MCP endpoints and a synthetic Gemini executor. Live Gemini access and UI display require separate verification.
