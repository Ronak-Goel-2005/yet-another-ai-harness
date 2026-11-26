---
title: Configuration and troubleshooting
description: Configure user settings, named checks, skills, and MCP.
---

## User configuration

Place `config.json` in the YAH configuration directory. On Windows this defaults to `%LOCALAPPDATA%\yah`. On Linux it defaults to `$XDG_CONFIG_HOME/yah` or `~/.config/yah`. Set `YAH_HOME` for a custom directory. The CLI also stores its local `sessions.sqlite` there.

```json
{
  "defaultModel": "openai/coding",
  "models": {
    "openai/coding": { "model": "YOUR_OPENAI_MODEL_ID", "contextLimit": 32000 }
  },
  "checks": { "test": "npm test" },
  "mcp": {}
}
```

## Repository context

Put project instructions in `AGENTS.md`. The model receives applicable repository context, tool definitions, and the built-in system prompt. Put reusable skill instructions in `.agents/skills/<name>/SKILL.md` with frontmatter containing `name` and `description`. The harness lists skill metadata first and loads the body when selected.

## MCP

Set `mcp` entries in user configuration. Local stdio entries use `type: "stdio"`, an executable `command`, optional `args`, and optional names of environment variables in `env`. Streamable HTTP entries use `type: "http"`, a `url`, and optional `tokenEnv` for a bearer token. Choose servers you trust. The CLI starts enabled local servers as user processes and asks before tool calls in interactive edit profiles.

## Troubleshooting

- **Command not found.** Check that npm's executable directory is on your shell path, then run `yah --version`.
- **No model configured.** Add a [provider profile](../providers/) or use `yah demo` without a key.
- **Credentials missing.** Set the profile's key environment variable in the shell that starts `yah`.
- **Tool denied.** Run `/permissions` to inspect the profile. Read-only mode blocks edits, commands, and MCP.
- **Check failed.** Use the check's exit code and output. It reports what happened when the command ran.
