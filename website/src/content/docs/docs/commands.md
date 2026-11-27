---
title: Commands and permissions
description: Review changes, select models, and control tool approval.
---

| Command | Behavior |
| --- | --- |
| `/help` | List commands. |
| `/model [provider/model]` or `/models` | List or select model profiles. |
| `/permissions [profile]` | Show or change the active permission profile. |
| `/plan [prompt]` | Select read-only mode and optionally submit a task. |
| `/status` | Show the current workspace, model, session, and recorded check. |
| `/new` or `/clear` | Start a fresh session. |
| `/resume [session-id]` or `/sessions` | List sessions or resume one. |
| `/compact` | Summarize older model context and retain the transcript. |
| `/diff` | Show the working-tree diff. |
| `/checkpoints` | List recent file-edit checkpoints. |
| `/undo [checkpoint-id]` | Preview and restore a checkpoint. Defaults to the latest edit turn. |
| `/mcp` or `/mcps` | Show configured MCP connections and tools. |
| `/quit` or `/exit` | Quit. |

Use Ctrl+C to cancel an active run. Use `/checkpoints` to identify an edit turn. In an editing profile, use `/undo` for the latest checkpoint or `/undo <checkpoint-id>` to select an older one. YAH previews the reversal before approval. Undo checks each path for later changes and works after session resume. Shell and MCP side effects require separate recovery.

| Profile | Read files | Edit files | Run a host command or MCP tool |
| --- | --- | --- | --- |
| `read-only` | Allow | Deny | Deny |
| `ask` (default) | Allow | Ask | Ask |
| `auto-edit` | Allow | Allow | Ask |

For example, switch with `/permissions auto-edit`. `/permissions plan` is an alias for `read-only` and `/permissions edit` is an alias for `ask`.

Approved host commands use your user permissions and the project's existing tooling. When the Docker command sandbox is configured, approvals show the sandbox, image, and workspace mount mode. Review the command and working directory before approving.

Ask the interactive agent to delegate independent investigations to read-only workers. Editing workers require approval and return patches from disposable worktrees at the commit shown in the approval prompt. The parent agent can review and apply the changes through its existing file tools.

## One-shot mode

```sh
yah run --prompt "Find the source of the bug" --model openai/coding --json
```

One-shot runs allow repository reads by default. Add `--allow-edits` for workspace file edits or `--allow-check NAME` for a named check in trusted configuration. A run that completed normally exits with zero. Individual check exit codes remain in the JSON output.
