import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, jsonSchema, stepCountIs, streamText, tool } from "ai";
import type { LanguageModel, ModelMessage, ToolSet } from "ai";
import { defaultKeys } from "../config.js";
import type { Config } from "../config.js";
import type { Message, Provider } from "../types.js";

function modelMessages(history: Message[], provider: string): ModelMessage[] {
  return history.flatMap<ModelMessage>((message) => {
    if (message.role === "user") return [{ role: "user", content: message.text }];
    if (message.role === "tool") return [{
      role: "tool", content: [{
        type: "tool-result", toolCallId: message.id, toolName: message.name,
        output: { type: "text", value: JSON.stringify(message.result) },
      }],
    }];
    if (message.continuation?.provider === provider && Array.isArray(message.continuation.data)) {
      return message.continuation.data as ModelMessage[];
    }
    const content: Exclude<Extract<ModelMessage, { role: "assistant" }>["content"], string> = [];
    if (message.text) content.push({ type: "text", text: message.text });
    for (const call of message.calls) {
      content.push({ type: "tool-call", toolCallId: call.id, toolName: call.name, input: call.input });
    }
    return [{ role: "assistant", content }];
  });
}

export function liveProvider(config: Config, profile: string, env: NodeJS.ProcessEnv): Provider {
  if (!Object.hasOwn(config.models, profile)) throw new Error("Configure a model or select one with /model.");
  const { model: modelId, contextLimit } = config.models[profile];
  const providerId = profile.split("/")[0];
  const settings = config.providers[providerId];
  const keyEnv = settings.keyEnv ?? (settings.type === "openai-compatible" ? undefined : defaultKeys[settings.type]);
  const apiKey = keyEnv ? env[keyEnv] : undefined;
  if (keyEnv && !apiKey) throw new Error("Set " + keyEnv + " before using " + profile + ".");
  let model: LanguageModel;
  if (settings.type === "openai") model = createOpenAI({ apiKey }).responses(modelId);
  else if (settings.type === "anthropic") model = createAnthropic({ apiKey })(modelId);
  else if (settings.type === "google") model = createGoogle({ apiKey })(modelId);
  else {
    if (settings.type !== "openai-compatible") throw new Error("Unsupported provider: " + providerId);
    model = createOpenAICompatible({ name: providerId, baseURL: settings.baseURL, apiKey }).chatModel(modelId);
  }
  const providerOptions = settings.type === "openai"
    ? { openai: { store: false, include: ["reasoning.encrypted_content"] } } : undefined;
  return {
    async step({ system, messages, tools, signal, onText }) {
      const toolSet: ToolSet = Object.fromEntries(Object.entries(tools).map(([name, value]) => [
        name, tool({ description: value.description, inputSchema: jsonSchema(value.schema) }),
      ]));
      const stream = streamText({
        model, system, messages: modelMessages(messages, profile), tools: toolSet,
        providerOptions, abortSignal: signal, maxRetries: 1, stopWhen: stepCountIs(1),
        maxOutputTokens: Math.min(4_096, Math.floor(contextLimit / 4)),
      });
      for await (const part of stream.fullStream) {
        if (part.type === "text-delta") onText?.(part.text);
        if (part.type === "error") throw part.error;
      }
      const calls = (await stream.toolCalls).map((part) => ({ id: part.toolCallId, name: part.toolName, input: part.input }));
      const data = (await stream.response).messages.filter((message) => message.role === "assistant");
      const usage = await stream.usage;
      return { text: await stream.text, calls, continuation: { provider: profile, data },
        usage: { input: usage.inputTokens, output: usage.outputTokens } };
    },
    async summarize(system, prompt, signal) {
      const result = await generateText({ model, system, prompt, abortSignal: signal, providerOptions, maxOutputTokens: 1_000 });
      return result.text;
    },
  };
}
