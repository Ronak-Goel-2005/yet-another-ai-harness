# Yet Another Harness

Yet Another Harness is a local AI coding agent for Git repositories. It reads and edits files, runs approved project commands, and reports the result in a Git diff. The terminal keeps the model, permission profile, and session under your control. The same conversation can continue across OpenAI, Anthropic, Gemini, and compatible endpoints.

## What it does

- Streams model responses and runs a bounded model–tool loop. The harness validates tool calls and applies permissions before execution.
- Finds and reads project files, loads applicable `AGENTS.md` instructions, previews edits, and preserves unrelated changes and the Git index.
- Runs approved test, lint, or build commands in the project's shell or an optional offline Docker sandbox. Records exit codes and flags results that predate later edits.
- Saves file checkpoints so you can preview and undo an edit turn, including after a session restart.
- Delegates independent work to parallel read-only sub-agents. With approval, an editing sub-agent works from a pinned commit in a disposable Git worktree and returns a patch.
- Saves conversations, tool results, and approvals locally in SQLite. Resume a session after restarting and compact older context when needed.
- Loads `SKILL.md` instructions on demand and connects to configured MCP tools over stdio or Streamable HTTP.
- Provides a keyless demo, interactive terminal, one-shot JSON output, and a documentation site built with Astro and Starlight.

## Get started

Use **Node.js 24 or later**, **Git**, and **pnpm 11.25.0**. Host commands use PowerShell on Windows and the system shell on Linux.

```sh
git clone https://github.com/Ronak-Goel-2005/yet-another-ai-harness.git
cd yet-another-ai-harness
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js demo
```

### Try the keyless demo

1. Enter `Fix the failing test`. The scripted model reads a reproduction in a temporary Git repository.
2. Approve the first test run, inspect and approve the proposed edit, then approve the retest. The example test runs against the actual edited file.
3. Run `/diff` to review the change and `/status` to inspect the session and recorded check.
4. Quit with `/quit`. Open the printed demo folder and start the CLI from there using the absolute path to `dist/cli.js`. Use `/resume` to list its sessions and `/resume <session-id>` to reopen the run.

The demo uses a fixed scripted model. Live coding tasks use your selected provider.

## Configure a live model

Create `config.json` in the harness's user configuration directory. Set `YAH_HOME` to choose a different directory.

| OS | Default directory |
| --- | --- |
| Windows | `%LOCALAPPDATA%\yah` |
| Linux | `$XDG_CONFIG_HOME/yah` or `~/.config/yah` |

Add one or more model profiles. Use actual model IDs enabled for your account or local endpoint. Context limits depend on the model.

```json
{
  "defaultModel": "openai/coding",
  "providers": {
    "local": {
      "type": "openai-compatible",
      "baseURL": "http://localhost:11434/v1"
    }
  },
  "models": {
    "openai/coding": { "model": "YOUR_OPENAI_MODEL_ID", "contextLimit": 32000 },
    "anthropic/coding": { "model": "YOUR_ANTHROPIC_MODEL_ID", "contextLimit": 32000 },
    "google/coding": { "model": "YOUR_GEMINI_MODEL_ID", "contextLimit": 32000 },
    "local/coding": { "model": "YOUR_LOCAL_MODEL_ID", "contextLimit": 8192 }
  },
  "checks": { "test": "npm test" }
}
```

| Provider | API | Credential environment variable |
| --- | --- | --- |
| OpenAI | Responses | `OPENAI_API_KEY` |
| Anthropic | Messages | `ANTHROPIC_API_KEY` |
| Gemini | Gemini Developer API | `GOOGLE_GENERATIVE_AI_API_KEY` |
| OpenAI-compatible | Chat Completions at the configured base URL | Optional `keyEnv` supplied in the provider entry |

Set the relevant variable in the shell that launches the CLI. A compatible endpoint must support streaming and function calling. Model requests send the selected task and repository context to the active provider. Keep credentials in the environment.

Open the Git repository you want to work on, then run `node <absolute-harness-checkout>/dist/cli.js`. Use `/model` to list profiles or `/model anthropic/coding` to select one. Profile changes take effect on the next turn and reuse the session history.

## Terminal reference

| Command | Behavior |
| --- | --- |
| `/help` | List commands and usage. |
| `/model [provider/model]` · `/models` | List or select a model profile. |
| `/permissions [profile]` | Inspect or change the permission profile. |
| `/plan [prompt]` | Switch to read-only and optionally start a planning turn. |
| `/diff` | Show the working-tree diff, including new text files. |
| `/checkpoints` | List recent file-edit checkpoints and their paths. |
| `/undo [checkpoint-id]` | Preview and restore a checkpoint. Defaults to the latest edit turn. |
| `/status` | Show the workspace, session, model, profile, and latest check. |
| `/new` · `/clear` | Start a new session in the same repository. |
| `/resume [session-id]` · `/sessions` | List repository sessions or reopen one. |
| `/compact` | Condense eligible model context while retaining the full transcript. |
| `/mcp` · `/mcps` | Show configured servers and connection status. |
| `/quit` · `/exit` | Quit. Use Ctrl+C to cancel an active run. |

### Permission profiles

| Profile | Repository reads | File edits | Host commands and MCP calls |
| --- | --- | --- | --- |
| `read-only` | Allow | Deny | Deny |
| `ask` (default) | Allow | Preview and ask | Ask |
| `auto-edit` | Allow | Allow after validation | Ask |

Select a profile with `/permissions read-only`, `/permissions ask`, or `/permissions auto-edit`. File tools check workspace paths independently of the model. Approved host commands run with your user permissions and can access the filesystem and network. Inspect the exact command and working directory at the approval prompt.

### Docker command sandbox

Add `"commandSandbox": { "image": "node:24-bookworm-slim" }` to your user configuration to run approved shell commands and named checks in Linux Docker containers. Choose a trusted image already present in your local Docker Engine with `/bin/sh` and the tools your checks need. The sandbox mounts the Git workspace at `/workspace` as read-only, disables networking, and gives the command a temporary writable `/tmp`. Commands can read the mounted workspace, including Git-ignored files. Set `"writeWorkspace": true` in the sandbox settings if your checks need to write build artifacts into the workspace. Commands use POSIX shell syntax in sandbox mode, including on Windows. If the sandbox fails to start, the check reports a failure.

### Undo a turn's file edits

Use `/checkpoints` to see recent edit turns and their file paths. In an editing profile, `/undo` previews the latest checkpoint and asks for approval. Use `/undo <checkpoint-id>` to select an older turn. Checkpoints persist with the session. YAH checks the current files before restoring them and stops if it detects later changes. Undo covers changes made through YAH's file tools. Changes made by shell commands or MCP tools and the Git index are outside the file checkpoint.

### One-shot mode

```sh
yah run --prompt "Explain how the test runner is configured" --model openai/coding --json
yah run --prompt "Run the configured test check" --allow-check test --json
```

From source, replace `yah` with `node <absolute-harness-checkout>/dist/cli.js`. One-shot runs start with repository reads. `--allow-edits` grants file edits for that invocation. `--allow-check <name>` grants an exact configured check. Each grant is independent. Exit code zero reports that the runner completed normally. The JSON includes the stop reason, edited paths, and individual check outcomes.

## Repository instructions, skills, and MCP

- **Repository instructions.** Put project context in `AGENTS.md`. Root instructions inform turns, and file reads can return instructions applicable to nested directories. The built-in system prompt and runtime permissions still govern tool use.
- **Skills.** Put `SKILL.md` files under `.agents/skills/<name>/` in the repository or in your home directory. Provide YAML frontmatter with `name` and `description`. The model sees a catalog sized for its context window. It can page through additional entries with `list_skills` and load full instructions on demand.
- **MCP.** Declare trusted servers under `mcp` in user configuration. A stdio entry takes `type: "stdio"`, `command`, `args`, and an optional array of allowed environment variable names in `env`. An HTTP entry takes `type: "http"`, `url`, and optional `tokenEnv` for a bearer token. Use `/mcp` to inspect connections. Tool calls require approval, and servers stay inactive in read-only and one-shot runs.

## Sub-agents

In an interactive live-model session, ask YAH to delegate independent research or review tasks. Up to three read-only workers can run in parallel with fresh contexts. Configure `subagentModel` to use a separate model profile, or let workers inherit the session model. An editing worker requires approval even in auto-edit mode. Its approval shows the exact commit it will use, and its temporary worktree returns a patch for review. Worker results identify the task and model. The patch can be applied through the usual file tools and permission checks.

## Architecture

The harness runs as one local CLI process. Its main loop is small: call a model, handle the requested tools, and return their results to the model. The work around that loop keeps provider state, permissions, and local side effects consistent.

```mermaid
flowchart TB
    Input["Interactive terminal / one-shot invocation"]
    subgraph Local["Local CLI process"]
        Run["Select repository, model, and permission profile"]
        History[("SQLite: turns, approvals, profile, summaries")]
        Context["Assemble instructions, history, and eligible tools"]
        Loop["Stream a model step; run bounded tool loop"]
        Adapter["Translate messages, tool calls, and results"]
        Policy{"Allow, ask, or deny?"}
        Preparation["Validate inputs and prepare the action"]
        Tools["Execute the validated action"]
        Run --> Context --> Loop
        Run <--> History
        Context <--> History
        Loop <--> Adapter
        Loop --> Policy
        Policy -->|Eligible tool| Preparation
        Policy -->|Denied result| Loop
        Preparation -->|Allowed or approved| Tools
        Preparation -->|Invalid or denied result| Loop
        Tools -->|Tool result| Loop
        Loop -->|Persist messages and outcomes| History
    end
    Input --> Run
    Preparation -.->|Approval prompt when required| Input
    Adapter <--> API["Selected model API"]
    Tools --> Git["Working tree and Git"]
    Tools --> Shell["Host shell or Docker sandbox"]
    Tools <--> MCP["Configured MCP servers"]
```

### What happens in one turn

1. The [CLI](src/cli.ts) resolves the Git working tree and loads the model and permission profile. [Prompt assembly](src/prompt.ts) combines the system prompt, applicable repository context, history, and tool definitions. Compaction summarizes eligible older turns for the model while SQLite keeps the full transcript.
2. The [agent](src/agent.ts) requests one streamed step through a [provider adapter](src/providers/live.ts). The app keeps canonical messages and tool results in a provider-neutral format. The adapter reuses provider-specific continuation data only for the profile that produced it.
3. The [permission policy](src/permissions.ts) evaluates each complete tool call. If allowed or approved, the [tools](src/tools/) validate inputs and recheck workspace paths before side effects. A denied or failed tool returns a result to the loop. Commands execute in the selected host or Docker environment, and [MCP](src/integrations/mcp.ts) calls go to explicitly configured servers.
4. The loop streams results until the model finishes or a limit, error, or cancellation stops it. [Session storage](src/sessions.ts) records history and approval decisions. When a session resumes, unresolved calls are represented as interrupted results so the runner can continue without replaying their side effects.

The [website](website/) is a separate static Astro/Starlight build for installation and documentation. It does not participate in model requests or have access to local sessions.

## Development and verification

```sh
pnpm check
pnpm test
pnpm build
pnpm --filter yah-website dev
```

The automated suite covers workspace path validation, edit conflicts, CRLF preservation, approvals, host command exit codes, SQLite recovery, both MCP transports, and mocked provider requests. The package smoke test installs a tarball into a temporary prefix and runs the actual demo, diff, and resume flow. CI runs the CLI checks on Windows and Linux.

To build and check the static site:

```sh
pnpm --filter yah-website build
pnpm --filter yah-website check
```

The website sources include the [quickstart](website/src/content/docs/docs/quickstart.mdx), [provider setup](website/src/content/docs/docs/providers.md), [command reference](website/src/content/docs/docs/commands.md), and [configuration guide](website/src/content/docs/docs/configuration.md).

## Releases

The [release workflow](.github/workflows/release.yml) packages the compiled CLI and demo from a version tag, smoke-tests the tarball on Windows and Linux, and then publishes the GitHub release and documentation site. The site uses the same tested tarball for its install link. The release workflow expects GitHub Pages to be configured and the release asset to be accessible to visitors.
