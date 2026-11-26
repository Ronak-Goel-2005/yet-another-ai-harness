# Yet Another Harness

Yet Another Harness is a local AI coding agent for Git repositories. It reads and edits files, runs approved project commands, and reports the result in a Git diff. The terminal keeps the model, permission profile, and session under your control. The same conversation can continue across OpenAI, Anthropic, Gemini, and compatible endpoints.

## What it does

- Streams model responses and runs a bounded model–tool loop. The harness validates tool calls and applies permissions before execution.
- Finds and reads project files, loads applicable `AGENTS.md` instructions, previews edits, and preserves unrelated changes and the Git index.
- Runs test, lint, or build commands in the project's existing shell. Records exit codes and marks older results after later harness edits.
- Saves conversations, tool results, and approvals locally in SQLite. Resume a session after restarting and compact older context when needed.
- Loads `SKILL.md` instructions on demand and connects to configured MCP tools over stdio or Streamable HTTP.
- Provides a keyless demo, interactive terminal, one-shot JSON output, and a documentation site built with Astro and Starlight.

## Get started

Use **Node.js 24 or later**, **Git**, and **pnpm 11.25.0**. Host commands use PowerShell on Windows and the system shell on Linux.

```sh
git clone https://github.com/Ronak-Goel-2005/yet-another-harness.git
cd yet-another-harness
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

### One-shot mode

```sh
yah run --prompt "Explain how the test runner is configured" --model openai/coding --json
yah run --prompt "Run the configured test check" --allow-check test --json
```

From source, replace `yah` with `node <absolute-harness-checkout>/dist/cli.js`. One-shot runs start with repository reads. `--allow-edits` grants file edits for that invocation. `--allow-check <name>` grants an exact configured check. Each grant is independent. Exit code zero reports that the runner completed normally. The JSON includes the stop reason, edited paths, and individual check outcomes.

## Repository instructions, skills, and MCP

- **Repository instructions.** Put project context in `AGENTS.md`. Root instructions inform turns, and file reads can return instructions applicable to nested directories. The built-in system prompt and runtime permissions still govern tool use.
- **Skills.** Put `SKILL.md` files under `.agents/skills/<name>/` in the repository or in your home directory. Provide YAML frontmatter with `name` and `description`. The model sees a catalog first and loads selected instructions on demand.
- **MCP.** Declare trusted servers under `mcp` in user configuration. A stdio entry takes `type: "stdio"`, `command`, `args`, and an optional array of allowed environment variable names in `env`. An HTTP entry takes `type: "http"`, `url`, and optional `tokenEnv` for a bearer token. Use `/mcp` to inspect connections. Tool calls require approval, and servers stay inactive in read-only and one-shot runs.

## Architecture

```mermaid
flowchart LR
    CLI["Terminal or one-shot CLI"] --> Agent["Agent loop"]
    Context["System prompt and repository context"] --> Agent
    Agent <--> Model["Provider adapter"]
    Agent --> Policy["Tool validation and permissions"]
    Policy --> Tools["Workspace, shell, skills, and MCP"]
    Tools --> Agent
    Agent --> History["Local SQLite sessions"]
```

| Area | Responsibility |
| --- | --- |
| [Agent runtime](src/agent.ts) | Stream one model step, execute validated tool calls, feed results back, and enforce cancellation and run limits. |
| [Prompt and context](src/prompt.ts) | Assemble the system prompt and scoped task context. Compact completed turns for the active model. |
| [Provider adapters](src/providers/) | Translate neutral messages and tool calls into provider requests. Keep provider-specific continuation data scoped to its originating model profile. |
| [Permissions and tools](src/permissions.ts) | Decide whether each tool is allowed, denied, or needs approval. [Workspace tools](src/tools/) handle file operations, Git review, and host commands. |
| [Session storage](src/sessions.ts) | Persist messages, approvals, selected profiles, and compaction summaries. Record interrupted actions without re-executing them on resume. |
| [Website](website/) | Static landing page and searchable documentation using Astro and Starlight. |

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
