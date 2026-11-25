import { randomUUID } from "node:crypto";
import { Failure, get, http, post, project } from "./client.mjs";

export async function management(args, flags) {
  const [cmd, sub, id] = args;
  if (cmd === "model" && sub === "test") {
    if (!id) throw new Failure(2, "需要模型名称或 ID");
    const { agents } = await get("agents");
    const match = agents.find((a) => a.id === id) ?? agents.find((a) => a.name === id);
    if (!match) throw new Failure(2, "找不到模型 " + id);
    return post("agents/" + encodeURIComponent(match.id) + "/test");
  }
  if (cmd === "project" && sub === "settings") {
    const selected = await project(flags.project),
      route = "projects/" + encodeURIComponent(selected.id) + "/settings";
    if (flags.approval === undefined) return get(route);
    if (!["policy", "ask"].includes(flags.approval))
      throw new Failure(2, "--approval 需要 policy 或 ask");
    return http("PUT", route, {
      approval: flags.approval,
      requestId: flags["request-id"] ?? randomUUID(),
    });
  }
  if (cmd !== "permission") return;
  if (sub === "list") {
    const query = new URLSearchParams();
    if (id) query.set("runId", id);
    if (flags.task) query.set("sessionId", flags.task);
    if (flags.project) query.set("projectId", (await project(flags.project)).id);
    return get("permissions?" + query);
  }
  if (!id || !["allow", "deny"].includes(sub))
    throw new Failure(2, "需要 permission list [RUN]、allow ID --once 或 deny ID");
  if (sub === "allow" && !flags.once) throw new Failure(2, "单次授权需要 --once");
  return post("permissions/" + encodeURIComponent(id) + "/decision", {
    decision: sub === "allow" ? "allow_once" : "deny",
  });
}
