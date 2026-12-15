# Local host registration

Use a built or installed gemux CLI on the machine that owns the upstream worktree. The host adapter runs over stdio and talks to the daemon over authenticated loopback HTTP. Keep the daemon’s upstream port private. An installed entry records configuration only. Verify the host reload, its tool catalog, the actual worktree, a real delegation and delivery separately.

## Register an agent

Add a unique entry under `upstream_agents` in your private `gemux.yaml`. For example, start with an existing, explicitly trusted test workspace named `example` and a dedicated private token reference.

```yaml
upstream_agents:
  - id: codex
    type: native
    adapter: stdio
    token: "${GEMUX_CODEX_TOKEN}"
    workspaces: [example]
    delegation: auto
    modes: [readonly]
```

Use separate IDs and credentials for each host. Each token needs at least 32 non-whitespace ASCII characters. Keep the environment file outside all worktrees, readable only by its owner. The generated client files store absolute paths and credential references. The local adapter and hook run as the user and can read the referenced configuration. Install them only into trusted local clients.

Model-initiated tools always count as `auto`. They require `delegation: auto` on the server, agent and trusted workspace. The default policy is manual. For explicit manual commands see [Pi](../pi/README.md). Native Pi uses `adapter: pi` with the same preview and backup flow.

## Preview, apply and remove

Set the paths to the existing configuration and environment file. The daemon and client must resolve the same configuration and credential references.

```sh
config="$HOME/.config/gemux/gemux.yaml"
env_file="$HOME/.config/gemux/private.env"
gemux --config "$config" --env-file "$env_file" --onboard list
gemux --config "$config" --env-file "$env_file" --onboard codex --agent codex
```

Review `path`, optional `hookPath`, `diff` and `revision`. Repeat the preview command with `--apply <revision>` to confirm exactly that change. A successful write returns a backup ID. Use the same command with `--remove` to preview removing the managed entries, or with `--restore <backup-id>` to preview an exact undo. Repeat that new command with its new `--apply <revision>`. A concurrent change invalidates the preview. A conflicting or manually modified managed entry requires reconciliation. Other entries stay in place. Exact undo requires both files to match their recorded post-write versions. The private backups in `~/.gemux/host-backups/` can contain existing client secrets.

To configure multiple clients in one pass, pair comma-separated hosts with their respective agent IDs, for example `--onboard codex,claude --agent codex,claude`. Review all changes and apply the batch revision. Each client retains its own backup ID for independent restoration. If a later write fails, gemux attempts to restore each unchanged earlier write. A competing edit can prevent restoration. In that case, `HOST_PARTIAL_WRITE` requires checking the affected client files before retrying.

## Client-specific requirements

| `--onboard` | User-level files | Invocation evidence and limits |
| --- | --- | --- |
| `codex` | `~/.codex/config.toml` | [Codex MCP](https://developers.openai.com/codex/mcp/) uses a stdio server. The [native call metadata](https://github.com/openai/codex/blob/main/codex-rs/core/src/mcp_tool_call.rs) must include `threadId`. The adapter uses the real process directory, derives retry IDs from `callId` when available, and narrows access to read-only unless the host reports `workspace-write` or `danger-full-access`. |
| `claude` | `~/.claude.json` and `~/.claude/settings.json` | [Claude Code user scope](https://code.claude.com/docs/en/mcp#user-scope) and [PreToolUse](https://code.claude.com/docs/en/hooks#pretooluse) require user-scope server provenance, available in Claude Code 2.1.274 or later. The callback supplies the current session, caller and directory. `acceptEdits` permits patches within configured grants. `bypassPermissions` also permits eligible execution. Other modes and custom or child agents stay read-only. Keep your normal permission mode. Claude can refuse modified inputs in auto mode. |
| `antigravity` | `~/.gemini/config/mcp_config.json` and `~/.gemini/config/hooks.json` | [Eager registration](https://antigravity.google/docs/mcp/#configure-eager-tools) gives each tool its own name. [PreToolUse](https://antigravity.google/docs/hooks/) must report the conversation, root conversation, directory and mounted workspaces. Root IDs require compatible clients, including App 2.38.0+ or CLI 1.5.22+. The directory must match exactly one mounted root. Only explicit agent `modes` can grant effects to the root conversation. Children stay read-only. |
| `pi` | `~/.pi/agent/extensions/gemux.js` | The [native extension](https://docs.pi.dev/latest/extensions) requires a trusted project and a persistent session. Use `/reload` after applying a change. |

Reload the client or start a fresh session after applying a change. Check the host’s MCP and hooks panels. Complete any required workspace trust or hook review in the host. The managed Claude and Antigravity hooks match only gemux’s `delegate_turn`, `cross_review` and `reset_session`. They leave the client’s permission decision in place. The adapter rejects a missing, changed, expired or reused reference. Declined calls can leave unused private records for up to five minutes plus the time until the next hook invocation. A tool reply confirms protocol delivery only. UI rendering and extra model calls require separate verification.

## Other trusted local launchers

A trusted embedding can spawn one dedicated process per effective caller with `gemux --stdio <agent-id> --config <file> --env-file <file>`. Supply `GEMUX_HOST_CONTEXT` as JSON in that child’s private environment using the actual host callback. Required fields are `caller`, `session_id`, `cwd`, `trigger` and `modes`. Add `controller`, `parent` and `branch_id` where applicable. Set the process directory to the same physical directory. Use `manual` only for a direct user command. Restart the dedicated process when caller, branch, scope or capabilities change. Keep this context out of project files, shared static server entries, prompts and model-supplied tool arguments.
