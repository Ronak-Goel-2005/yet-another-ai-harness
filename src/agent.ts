import { permission } from "./permissions.js";
import type { Policy } from "./permissions.js";
import { errorText } from "./types.js";
import type { Message, Provider, Tool, ToolCall, ToolResult, Tools } from "./types.js";

export type TurnResult = {
  reason: "completed" | "cancelled" | "limit" | "error";
  message?: string;
};

type TurnOptions = {
  provider: Provider;
  system: string;
  history: Message[];
  prompt: string;
  tools: Tools;
  policy: Policy;
  signal?: AbortSignal;
  maxSteps?: number;
  maxTools?: number;
  confirm?(action: { name: string; preview: string }, signal: AbortSignal): Promise<boolean>;
  onText?(text: string): void;
  onMessage?(message: Message): void;
  modelContext?(history: Message[], signal: AbortSignal): Promise<Message[]>;
};

async function executeCall(
  options: TurnOptions, call: ToolCall, tool: Tool | undefined, signal: AbortSignal,
): Promise<ToolResult> {
  if (!tool) return { ok: false, error: "Unknown tool." };
  const decision = permission(options.policy, tool.kind, call.input);
  if (decision === "deny") return { ok: false, error: "Blocked by permissions." };
  try {
    const action = await tool.prepare(call.input, signal);
    signal.throwIfAborted();
    if (decision === "ask" && !await options.confirm?.({ name: call.name, preview: action.preview }, signal)) {
      return { ok: false, error: "Approval denied." };
    }
    signal.throwIfAborted();
    const value = await action.execute(signal);
    return { ok: true, value: value ?? null };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

export async function runTurn(options: TurnOptions): Promise<TurnResult> {
  const deadline = AbortSignal.timeout(600_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const tools = Object.fromEntries(Object.entries(options.tools)
    .filter(([, tool]) => permission(options.policy, tool.kind) !== "deny")
    .map(([name, tool]) => [name, { description: tool.description, schema: tool.schema }]));
  const append = (message: Message) => {
    options.onMessage?.(message);
    options.history.push(message);
  };
  const stopped = (): TurnResult | undefined => {
    if (options.signal?.aborted) return { reason: "cancelled" };
    if (deadline.aborted) return { reason: "limit", message: "Run deadline reached." };
  };
  let remaining = options.maxTools ?? 24;
  try {
    append({ role: "user", text: options.prompt });
    for (let index = 0; index < (options.maxSteps ?? 12); index++) {
      signal.throwIfAborted();
      const messages = options.modelContext
        ? await options.modelContext(options.history, signal)
        : options.history;
      const response = await options.provider.step({
        messages, system: options.system, tools, signal, onText: options.onText,
      });
      signal.throwIfAborted();
      append({ role: "assistant", ...response });
      if (!response.calls.length) return { reason: "completed", message: response.text };
      let exceeded = false;
      for (const call of response.calls) {
        let result: ToolResult;
        if (signal.aborted) {
          result = { ok: false, error: "Interrupted before execution." };
        } else if (remaining === 0) {
          exceeded = true;
          result = { ok: false, error: "Tool call limit reached." };
        } else {
          remaining--;
          const tool = Object.hasOwn(options.tools, call.name) ? options.tools[call.name] : undefined;
          result = await executeCall(options, call, tool, signal);
        }
        append({ role: "tool", id: call.id, name: call.name, result });
      }
      const result = stopped();
      if (result) return result;
      if (exceeded) return { reason: "limit", message: "Tool call limit reached." };
    }
    return { reason: "limit", message: "Model step limit reached." };
  } catch (error) {
    return stopped() ?? { reason: "error", message: errorText(error) };
  }
}
