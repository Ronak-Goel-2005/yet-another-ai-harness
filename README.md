# Yet Another Harness

A local AI coding harness for Git repositories. Use a terminal to inspect code, approve edits and commands, review Git diffs, and resume sessions. The CLI supports OpenAI, Anthropic, Gemini, and tool-capable OpenAI-compatible endpoints.

## Start from source

Use Node.js 24 or later, Git, and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js demo
```

Enter `Fix the failing test` and approve the three actions. The demo reads a temporary Git fixture, runs a failing test, previews and applies the fix, then runs the test again. Use `/diff` to see the patch. The scripted demo runs without model credentials.

The fixture's folder is printed at startup. To try resume, open that folder, start the CLI again, use `/resume` to list sessions, then select one with `/resume <session-id>`.

## Work in a repository

Create `config.json` under `%LOCALAPPDATA%\yah` on Windows, `$XDG_CONFIG_HOME/yah` on Linux, or `~/.config/yah` if no system config directory is set. `YAH_HOME` overrides the location.

```json
{
  "defaultModel": "openai/coding",
  "models": {
    "openai/coding": { "model": "YOUR_OPENAI_MODEL_ID", "contextLimit": 32000 }
  },
  "checks": { "test": "npm test" }
}
```

Set `OPENAI_API_KEY` in your shell, replace the model ID, and launch `node <checkout>/dist/cli.js` from the target repository. Run `/help` for the full command list. `/permissions read-only` blocks edits and commands, `ask` prompts for actions, and `auto-edit` permits validated workspace edits while retaining approval for shell and MCP calls.

Approved shell commands execute under your host user account. A selected provider receives model context. Session history is stored locally.

## Develop and build the site

```sh
pnpm check
pnpm test
pnpm --filter yah-website dev
pnpm --filter yah-website build
pnpm --filter yah-website check
```

The site sources contain the quickstart, provider guides, permissions, and skills and MCP configuration.

## Release

Set GitHub Pages to use GitHub Actions. Tag the version in `package.json` as `v<version>`. The release workflow builds a tarball, installs it in temporary prefixes on Windows and Linux, runs the keyless demo, and then publishes the release asset and the matching site.
