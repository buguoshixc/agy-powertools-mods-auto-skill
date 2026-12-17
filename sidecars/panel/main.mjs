import { pathToFileURL } from "node:url";
import { startSidecarServer } from "../../dist/sidecar/server.js";

const entryUrl = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";

if (import.meta.url === entryUrl) {
  await startSidecarServer();
}
