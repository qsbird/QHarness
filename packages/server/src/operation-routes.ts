import type { OperationInput } from "@qharness/shared";
import type { WorkspaceOperations } from "./workspace-operations.js";
import { OperationError } from "./operation-files.js";

export async function handleOperationRoute(
  ops: WorkspaceOperations,
  sessionId: string,
  suffix: string,
  method: string,
  url: URL,
  body: Record<string, unknown>,
) {
  const parts = suffix.replace(/^\/+/, "").split("/");
  const result = (body: unknown, status = 200) => ({ body, status });
  if (parts[0] === "nodes" && parts[2] === "file" && method === "GET") {
    return result(
      await ops.file(
        sessionId,
        parts[1]!,
        (url.searchParams.get("side") as "old" | "new") ?? "new",
        url.searchParams.get("path") ?? "",
      ),
    );
  }
  if (parts[0] !== "operations") return;
  if (!parts[1] && method === "GET")
    return result({ operations: ops.list(sessionId, url.searchParams.get("nodeId")) });
  if (parts[1] === "baseline-status" && method === "GET")
    return result(await ops.baselineStatus(sessionId));
  if (parts[2] === "conflicts" && method === "GET")
    return result(await ops.conflictContents(sessionId, parts[1]!, url.searchParams.get("path") ?? ""));
  if (parts[2] === "resolve" && method === "POST") {
    if (!body.resolutions || typeof body.resolutions !== "object" || Array.isArray(body.resolutions))
      throw new OperationError("Missing conflict resolutions", 400);
    return result(
      await ops.resolve(sessionId, parts[1]!, body.resolutions as Parameters<typeof ops.resolve>[2]),
      201,
    );
  }
  if (parts[1] === "preview" && method === "POST") {
    if (
      typeof body.sourceNodeId !== "string" ||
      !body.sourceNodeId ||
      (body.includeCode !== undefined && typeof body.includeCode !== "boolean")
    )
      throw new OperationError("Invalid operation input", 400);
    return result(await ops.preview(sessionId, body as unknown as OperationInput), 201);
  }
  if (parts.length === 2 && method === "GET") return result(ops.get(sessionId, parts[1]!));
  if (parts[2] === "apply" && method === "POST") return result(await ops.apply(sessionId, parts[1]!));
  if (parts[2] === "verify" && method === "POST") return result(await ops.verify(sessionId, parts[1]!));
  if (parts[2] === "refresh" && method === "POST") return result(await ops.refreshEdit(sessionId, parts[1]!),201);
  if (parts[2] === "discard" && method === "POST")
    return result(await ops.discard(sessionId, parts[1]!));
}
