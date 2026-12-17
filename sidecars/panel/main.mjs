import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startSidecarServer } from "../../dist/sidecar/server.js";

function isDirectExecution() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const entryPath = realpathSync(fileURLToPath(import.meta.url));
    let invokedPath;
    try {
      invokedPath = realpathSync(argv1);
    } catch {
      invokedPath = resolve(argv1);
    }
    if (process.platform === "win32") {
      return entryPath.toLowerCase() === invokedPath.toLowerCase();
    }
    return entryPath === invokedPath;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const handle = await startSidecarServer();
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await handle.close();
    } catch {
      // Ignore close errors during shutdown.
    }
    process.exit(0);
  };
  process.once("SIGINT", () => {
    void shutdown();
  });
  process.once("SIGTERM", () => {
    void shutdown();
  });
}
