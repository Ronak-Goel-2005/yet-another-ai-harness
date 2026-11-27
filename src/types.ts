export type ToolCall = { id: string; name: string; input: unknown };
export type ToolResult = { ok: true; value: unknown } | { ok: false; error: string };
export type Message =
  | { role: "user"; text: string; restoredPaths?: string[] }
  | { role: "assistant"; text: string; calls: ToolCall[]; continuation?: { provider: string; data: unknown }; usage?: { input?: number; output?: number } }
  | { role: "tool"; id: string; name: string; result: ToolResult };

export type ToolDefinition = { description: string; schema: Record<string, unknown> };
export type PreparedTool = { preview: string; execute(signal: AbortSignal): Promise<unknown> };
export type Tool = ToolDefinition & {
  kind: "read" | "edit" | "command" | "check" | "mcp" | "delegate-edit";
  prepare(input: unknown, signal: AbortSignal): Promise<PreparedTool>;
};
export type Tools = Record<string, Tool>;

export type ModelRequest = {
  messages: Message[];
  system: string;
  tools: Record<string, ToolDefinition>;
  signal: AbortSignal;
  onText?(delta: string): void;
};
export type ModelStep = Omit<Extract<Message, { role: "assistant" }>, "role">;
export type Provider = {
  step(request: ModelRequest): Promise<ModelStep>;
  summarize?(system: string, text: string, signal: AbortSignal): Promise<string>;
};

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
