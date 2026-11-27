import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export function safeTerminal(text: string): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

export class Terminal {
  private queue: string[] = [];
  private closed = false;
  private pending?: (value: string | null) => void;
  private reader;
  onInterrupt?: () => void;

  constructor(input: Readable, private output: Writable) {
    const terminal = Boolean((input as NodeJS.ReadStream).isTTY && (output as NodeJS.WriteStream).isTTY);
    this.reader = createInterface({ input, output, terminal });
    this.reader.on("line", (line) => {
      if (this.pending) this.pending(line);
      else this.queue.push(line);
    });
    this.reader.on("close", () => {
      this.closed = true;
      this.pending?.(null);
    });
    this.reader.on("SIGINT", () => {
      // With a SIGINT listener, readline keeps the line unless we clear it.
      if ("clearLine" in this.reader && typeof this.reader.clearLine === "function") {
        this.reader.clearLine();
      }
      this.onInterrupt?.();
    });
  }

  write(text: string): void {
    this.output.write(safeTerminal(text));
  }

  async read(prompt: string, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) return null;
    this.write(prompt);
    if (this.queue.length) return this.queue.shift()!;
    if (this.closed) return null;
    return await new Promise((resolve) => {
      const interrupt = () => finish(null);
      const finish = (value: string | null) => {
        this.pending = undefined;
        signal?.removeEventListener("abort", interrupt);
        resolve(value);
      };
      this.pending = finish;
      signal?.addEventListener("abort", interrupt, { once: true });
    });
  }

  close(): void {
    this.reader.close();
  }
}
