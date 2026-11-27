import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

if (process.argv[2] === "child") {
  const server = createServer((socket) => socket.end());
  server.listen(0, "127.0.0.1", () => {
    writeFileSync("child-port", String(server.address().port));
  });
  // Bound the fixture lifetime if a regression leaves it running.
  setTimeout(() => server.close(), 12_000);
} else {
  spawn(process.execPath, [fileURLToPath(import.meta.url), "child"], { stdio: "inherit" });
}
