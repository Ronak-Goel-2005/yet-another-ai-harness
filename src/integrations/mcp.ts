import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { Config } from "../config.js";
import { errorText } from "../types.js";
import type { Tools } from "../types.js";

type Settings = Config["mcp"][string];
type Connected = { client: Client; tools: Tools };

export class McpConnections {
  private readonly connections = new Map<string, Connected>();
  private readonly errors = new Map<string, string>();
  private readonly validator = new AjvJsonSchemaValidator();

  constructor(private settings: Config["mcp"], private env: NodeJS.ProcessEnv, private cwd?: string) {}

  status(): string {
    return Object.keys(this.settings).map((name) => {
      const connection = this.connections.get(name);
      if (connection) return name + ": connected (" + Object.keys(connection.tools).join(", ") + ")";
      return name + ": " + (this.errors.get(name) ?? "inactive");
    }).join("\n") || "No MCP servers configured.";
  }

  async tools(signal: AbortSignal): Promise<Tools> {
    const tools = await Promise.all(Object.entries(this.settings).map(async ([name, settings]) => {
      const existing = this.connections.get(name);
      if (existing) return existing.tools;
      const client = new Client({ name: "yet-another-harness", version: "0.1.0" });
      try {
        signal.throwIfAborted();
        await client.connect(this.transport(settings), { signal, timeout: 5_000 });
        const response = await client.listTools(undefined, { signal, timeout: 5_000 });
        const entries = response.tools.slice(0, 40).map((remote) => {
          const prefix = (name + "_" + remote.name).replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 52);
          const hash = createHash("sha256").update(name + "\0" + remote.name).digest("hex").slice(0, 7);
          const validate = this.validator.getValidator<Record<string, unknown>>(remote.inputSchema);
          return ["mcp_" + prefix + "_" + hash, {
            kind: "mcp",
            description: name + "/" + remote.name + ": " + (remote.description ?? "").slice(0, 2_000),
            schema: remote.inputSchema,
            async prepare(input) {
              const result = validate(input);
              if (!result.valid) throw new Error("Invalid MCP arguments: " + result.errorMessage);
              return {
                preview: name + "/" + remote.name + "\n" + JSON.stringify(result.data, null, 2),
                async execute(signal) {
                  const resultPayload = await client.callTool({
                    name: remote.name, arguments: result.data,
                  }, undefined, { signal, timeout: 60_000 });
                  const json = JSON.stringify(resultPayload);
                  return json.length <= 24_000 ? resultPayload : { output: json.slice(0, 24_000), truncated: true };
                },
              };
            },
          }] as const satisfies readonly [string, Tools[string]];
        });
        const tools: Tools = Object.fromEntries(entries);
        this.connections.set(name, { client, tools });
        this.errors.delete(name);
        return tools;
      } catch (error) {
        await client.close().catch(() => {});
        this.errors.set(name, "unavailable: " + errorText(error));
        return {};
      }
    }));
    signal.throwIfAborted();
    return Object.assign({}, ...tools);
  }

  private transport(settings: Settings) {
    if (settings.type === "stdio") {
      const env = Object.fromEntries(settings.env.flatMap((name) => {
        const value = this.env[name];
        return value === undefined ? [] : [[name, value]];
      }));
      return new StdioClientTransport({ command: settings.command, args: settings.args, env, cwd: this.cwd, stderr: "ignore" });
    }
    const token = settings.tokenEnv ? this.env[settings.tokenEnv] : undefined;
    if (settings.tokenEnv && !token) throw new Error("Set " + settings.tokenEnv + " to connect.");
    return new StreamableHTTPClientTransport(new URL(settings.url), token
      ? { requestInit: { headers: { Authorization: "Bearer " + token } } }
      : undefined);
  }

  async close(): Promise<void> {
    const close = [...this.connections.values()].map(({ client }) => client.close());
    this.connections.clear();
    await Promise.allSettled(close);
  }
}
