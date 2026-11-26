import type { Tool } from "./types.js";

export const profiles = ["read-only", "ask", "auto-edit"] as const;
export type Profile = typeof profiles[number];
export type Policy =
  | { profile: Profile }
  | { profile: "one-shot"; allowEdits: boolean; checks: ReadonlySet<string> };

export type Decision = "allow" | "ask" | "deny";

export function permission(policy: Policy, kind: Tool["kind"], input?: unknown): Decision {
  if (kind === "read") return "allow";
  if (policy.profile === "read-only") return "deny";
  if (policy.profile === "one-shot") {
    if (kind === "edit") return policy.allowEdits ? "allow" : "deny";
    if (kind !== "check" || policy.checks.size === 0) return "deny";
    if (input === undefined) return "allow";
    const name = (input as { name?: unknown } | null)?.name;
    return typeof name === "string" && policy.checks.has(name) ? "allow" : "deny";
  }
  if (kind === "edit" && policy.profile === "auto-edit") return "allow";
  return "ask";
}
