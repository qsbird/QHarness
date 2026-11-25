import { createQHarnessServer } from "./app.js";

export * from "./db.js";
export * from "./session-tree-service.js";
export * from "./app.js";

const isEntrypoint =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replaceAll("\\", "/").split("/").pop() ?? "__none__");

if (isEntrypoint && !process.env.VITEST) {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 24) {
    console.error(`QHarness requires Node.js >= 24.0.0 (current: ${process.version})`);
    process.exit(1);
  }

  const port = Number(process.env.PORT ?? 3840);
  const host = process.env.HOST ?? "127.0.0.1";
  const app = createQHarnessServer();
  const info = await app.listen(port, host);
  console.log(`QHarness Control Server listening at ${info.url}`);
}
