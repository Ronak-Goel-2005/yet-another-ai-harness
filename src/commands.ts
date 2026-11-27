export const commands = {
  help: { aliases: [], usage: "/help", description: "Show available commands." },
  model: { aliases: ["models"], usage: "/model [provider/model]", description: "List or select models." },
  permissions: { aliases: [], usage: "/permissions [read-only|ask|auto-edit]", description: "Show or set the permission profile." },
  plan: { aliases: [], usage: "/plan [prompt]", description: "Use read-only permissions and optionally submit a plan request." },
  status: { aliases: [], usage: "/status", description: "Show the current session and checks." },
  new: { aliases: ["clear"], usage: "/new", description: "Start a new session." },
  resume: { aliases: ["sessions"], usage: "/resume [session-id]", description: "List or reopen saved sessions." },
  compact: { aliases: [], usage: "/compact", description: "Summarize older context." },
  diff: { aliases: [], usage: "/diff", description: "Show the working-tree diff." },
  checkpoints: { aliases: [], usage: "/checkpoints", description: "List the session's file-edit checkpoints." },
  undo: { aliases: [], usage: "/undo [checkpoint-id]", description: "Preview and restore a file-edit checkpoint." },
  mcp: { aliases: ["mcps"], usage: "/mcp", description: "Show configured MCP servers." },
  quit: { aliases: ["exit"], usage: "/quit", description: "Exit the CLI." },
} as const;

export function parseCommand(line: string) {
  const [verb] = line.slice(1).split(/\s+/);
  const name = (Object.keys(commands) as (keyof typeof commands)[]).find((key) =>
    key === verb || (commands[key].aliases as readonly string[]).includes(verb));
  return { name, argument: line.slice(verb.length + 1).trim(), verb };
}

export function commandHelp(): string {
  return Object.values(commands).map((command) => {
    const aliases = command.aliases.length ? " (/" + command.aliases.join(", /") + ")" : "";
    return command.usage + aliases + "  " + command.description;
  }).join("\n");
}
