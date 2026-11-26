import { expect, test } from "vitest";
import { runTurn } from "../src/agent.js";
import type { Message, Provider, Tool } from "../src/types.js";

test("feeds model tool results back and applies only approved actions", async () => {
  const requests: Message[][] = [];
  let sideEffects = 0;
  const provider: Provider = {
    async step(request) {
      requests.push(structuredClone(request.messages));
      if (requests.length === 1) return { text: "", calls: [
        { id: "1", name: "inspect", input: {} },
        { id: "2", name: "change", input: {} },
      ] };
      return { text: "Read complete", calls: [] };
    },
  };
  const makeTool = (kind: Tool["kind"]): Tool => ({
    kind,
    description: "Test tool",
    schema: { type: "object" },
    async prepare() {
      return { preview: "preview", async execute() {
        if (kind === "edit") sideEffects += 1;
        return "read value";
      } };
    },
  });
  const history: Message[] = [];
  const result = await runTurn({
    provider, system: "test", history, prompt: "inspect",
    tools: { inspect: makeTool("read"), change: makeTool("edit") },
    policy: { profile: "ask" },
    async confirm(details) {
      expect(details.preview).toBe("preview");
      return false;
    },
  });
  expect(result.reason).toBe("completed");
  expect(requests[1].slice(-2)).toEqual([
    { role: "tool", id: "1", name: "inspect", result: { ok: true, value: "read value" } },
    { role: "tool", id: "2", name: "change", result: { ok: false, error: "Approval denied." } },
  ]);
  expect(sideEffects).toBe(0);
});

test("read-only blocks execution even when a provider sends an unadvertised call", async () => {
  const provider: Provider = {
    async step(request) {
      expect(request.tools).not.toHaveProperty("shell");
      return request.messages.length === 1
        ? { text: "", calls: [{ id: "1", name: "shell", input: {} }] }
        : { text: "blocked", calls: [] };
    },
  };
  const history: Message[] = [];
  await runTurn({
    provider, system: "", history, prompt: "plan", policy: { profile: "read-only" },
    tools: { shell: { kind: "command", description: "", schema: {}, async prepare() { throw new Error("unexpected"); } } },
  });
  expect(history).toContainEqual({
    role: "tool", id: "1", name: "shell", result: { ok: false, error: "Blocked by permissions." },
  });
});

test("records a result for every call when the turn's limit is exceeded", async () => {
  const history: Message[] = [];
  const result = await runTurn({
    provider: { async step() {
      return { text: "", calls: [{ id: "one", name: "inspect", input: {} }, { id: "two", name: "inspect", input: {} }] };
    } },
    system: "", history, prompt: "read", tools: {}, policy: { profile: "read-only" }, maxTools: 1,
  });
  expect(result.reason).toBe("limit");
  expect(history.filter((message) => message.role === "tool").map((message) => message.id)).toEqual(["one", "two"]);
});
