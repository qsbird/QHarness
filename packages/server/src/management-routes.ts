import type { SessionTreeService } from "./session-tree-service.js";
import type { WorkbenchStore } from "./workbench-store.js";

export async function managementRoute(
  service: SessionTreeService,
  store: WorkbenchStore,
  method: string,
  url: URL,
  parts: string[],
  readBody: () => Promise<Record<string, any>>,
): Promise<{ status: number; body: unknown } | undefined> {
  const [api, resource, id, action] = parts;
  if (api !== "api") return;
  if (resource === "projects" && id && action === "settings" && parts.length === 4) {
    const project = service.getProjectOrThrow(id);
    const result = () => ({
      status: 200,
      body: { project, approval: service.management.approval(id), presets: store.presets(id) },
    });
    if (method === "GET") return result();
    if (method === "PUT") {
      const body = await readBody();
      return store.mutate(id, "PUT project settings", body, async () => {
        service.management.settings(id, body.approval);
        return result();
      });
    }
  }
  if (resource === "agents" && id && action === "test" && parts.length === 4 && method === "POST") {
    return { status: 200, body: await service.testModel(id) };
  }
  if (resource !== "permissions") return;
  if (!id && method === "GET") {
    const filter = (k: string) => url.searchParams.get(k) || undefined;
    const requests = service.management.list({
      sessionId: filter("sessionId"),
      runId: filter("runId"),
      projectId: filter("projectId"),
      ...(filter("status") === "pending" ? { status: "pending" } : {}),
    });
    return { status: 200, body: { requests } };
  }
  if (id && action === "decision" && parts.length === 4 && method === "POST") {
    const body = await readBody();
    return { status: 200, body: { request: service.management.decide(id, body.decision) } };
  }
}
