import { afterEach, expect, test, vi } from "vitest";
import type { Config } from "../src/config.js";
import { liveProvider } from "../src/providers/live.js";

const openaiTool = { type: "function_call", id: "fc_1", call_id: "call_1", name: "inspect" };

const fixtures = {
  openai: {
    key: "OPENAI_API_KEY",
    header: "authorization",
    prefix: "Bearer ",
    outputLimit: "max_output_tokens",
    events: [
      { type: "response.created", response: { id: "resp_1", model: "test-model", created_at: 1 } },
      { type: "response.output_item.added", output_index: 0, item: { ...openaiTool, arguments: "" } },
      { type: "response.output_item.done", output_index: 0, item: { ...openaiTool, arguments: "{}", status: "completed" } },
      { type: "response.completed", response: {} },
    ],
  },
  anthropic: {
    key: "ANTHROPIC_API_KEY",
    header: "x-api-key",
    prefix: "",
    outputLimit: "max_tokens",
    events: [
      { type: "message_start", message: { id: "msg_1", model: "test-model", role: "assistant", usage: { input_tokens: 2 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "inspect", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ],
  },
  google: {
    key: "GOOGLE_GENERATIVE_AI_API_KEY",
    header: "x-goog-api-key",
    prefix: "",
    outputLimit: "maxOutputTokens",
    events: [{ candidates: [{ index: 0, content: { role: "model", parts: [
      { functionCall: { id: "call_1", name: "inspect", args: {} } },
    ] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2, totalTokenCount: 4 } }],
  },
} as const;

afterEach(() => vi.unstubAllGlobals());

test.each(["openai", "anthropic", "google"] as const)("%s handles a native tool stream and canonical history", async (type) => {
  const fixture = fixtures[type];
  const requests: { body: string; credential: string | null }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push({ body: await request.text(), credential: request.headers.get(fixture.header) });
    return new Response(fixture.events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  const name = type + "/example";
  const config: Config = { home: "", models: { [name]: { model: "test-model", contextLimit: 8000 } },
    providers: { [type]: { type } }, mcp: {}, checks: {} };
  const provider = liveProvider(config, name, { [fixture.key]: "fixture-key" });
  const options = { system: "Inspect before editing.", tools: { inspect: { description: "Inspect", schema: { type: "object" } } },
    signal: new AbortController().signal };
  const task = { role: "user", text: "Read local code" } as const;
  const result = await provider.step({ ...options, messages: [task] });
  expect(result.calls).toHaveLength(1);
  expect(result.calls[0]).toMatchObject({ name: "inspect", input: {} });
  await provider.step({ ...options, messages: [
    task, { role: "assistant", text: "", calls: result.calls,
      continuation: { provider: "some-other-provider", data: ["must-not-leak"] } },
    { role: "tool", id: result.calls[0].id, name: "inspect", result: { ok: true, value: "local tool response" } },
  ] });
  expect(requests[0].credential).toBe(fixture.prefix + "fixture-key");
  expect(requests[0].body).toContain("Inspect before editing.");
  expect(requests[0].body).toContain(JSON.stringify(fixture.outputLimit) + ":2000");
  expect(requests[1].body).toContain("local tool response");
  expect(requests[1].body).not.toContain("must-not-leak");
});
