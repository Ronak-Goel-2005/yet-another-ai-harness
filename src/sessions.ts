import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Message } from "./types.js";
import type { Profile } from "./permissions.js";

export type Session = { id: string; root: string; model: string | null; profile: Profile; created: string };

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class Sessions {
  private db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, root TEXT NOT NULL, model TEXT, profile TEXT NOT NULL, created TEXT NOT NULL, pid INTEGER, summary TEXT, compacted_count INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS messages (sequence INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id), body TEXT NOT NULL); CREATE INDEX IF NOT EXISTS messages_session ON messages(session, sequence);");
    this.db.exec("CREATE TABLE IF NOT EXISTS approvals (sequence INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id), tool TEXT NOT NULL, allowed INTEGER NOT NULL, created TEXT NOT NULL)");
  }

  create(root: string, model?: string): Session {
    const entry: Session = { id: randomUUID(), root, model: model ?? null, profile: "ask", created: new Date().toISOString() };
    this.db.prepare("INSERT INTO sessions (id, root, model, profile, created) VALUES (?, ?, ?, ?, ?)")
      .run(entry.id, entry.root, entry.model, entry.profile, entry.created);
    return entry;
  }

  open(id: string, root: string): Session | undefined {
    return this.db.prepare("SELECT id, root, model, profile, created FROM sessions WHERE id=? AND root=?").get(id, root) as Session | undefined;
  }

  list(root: string): Session[] {
    return this.db.prepare("SELECT id, root, model, profile, created FROM sessions WHERE root=? ORDER BY created DESC").all(root) as Session[];
  }

  update(session: Session) {
    this.db.prepare("UPDATE sessions SET model=?, profile=? WHERE id=?").run(session.model, session.profile, session.id);
  }

  begin(id: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT pid FROM sessions WHERE id=?").get(id);
      if (!row) throw new Error("Session does not exist.");
      if (typeof row.pid === "number" && processExists(row.pid)) throw new Error("This session is already running.");
      this.db.prepare("UPDATE sessions SET pid=? WHERE id=?").run(process.pid, id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  end(id: string): void {
    this.db.prepare("UPDATE sessions SET pid=NULL WHERE id=? AND pid=?").run(id, process.pid);
  }

  append(id: string, message: Message): void {
    this.db.prepare("INSERT INTO messages (session, body) VALUES (?, ?)").run(id, JSON.stringify(message));
  }

  recordApproval(id: string, tool: string, allowed: boolean): void {
    this.db.prepare("INSERT INTO approvals (session, tool, allowed, created) VALUES (?, ?, ?, ?)")
      .run(id, tool, allowed ? 1 : 0, new Date().toISOString());
  }

  approvals(id: string): { tool: string; allowed: boolean; created: string }[] {
    return this.db.prepare("SELECT tool, allowed, created FROM approvals WHERE session=? ORDER BY sequence").all(id)
      .map((row) => ({ tool: String(row.tool), allowed: row.allowed === 1, created: String(row.created) }));
  }

  history(id: string): Message[] {
    const history: Message[] = [];
    let missing: Extract<Message, { role: "assistant" }>["calls"] = [];
    const fillInterrupted = () => {
      for (const call of missing) {
        history.push({ role: "tool", id: call.id, name: call.name, result: {
          ok: false, error: "Previous run was interrupted. This tool action may not have completed and was not replayed.",
        } });
      }
      missing = [];
    };
    for (const row of this.db.prepare("SELECT body FROM messages WHERE session=? ORDER BY sequence").all(id)) {
      const message = JSON.parse(String(row.body)) as Message;
      if (message.role !== "tool") fillInterrupted();
      if (message.role === "assistant") missing = message.calls;
      if (message.role === "tool") missing = missing.filter((call) => call.id !== message.id);
      history.push(message);
    }
    fillInterrupted();
    return history;
  }

  readSummary(id: string): { text: string | null; count: number } {
    const row = this.db.prepare("SELECT summary, compacted_count FROM sessions WHERE id=?").get(id);
    return { text: typeof row?.summary === "string" ? row.summary : null, count: Number(row?.compacted_count ?? 0) };
  }

  saveSummary(id: string, text: string, count: number): void {
    this.db.prepare("UPDATE sessions SET summary=?, compacted_count=? WHERE id=?").run(text, count, id);
  }

  close(): void {
    this.db.close();
  }
}
