import { createHash } from "node:crypto";
import type { AgentProfile, ModelConnectionTest } from "@qharness/shared";
import type { QHarnessDb } from "./db.js";

export function testFailure(error: unknown, timedOut: boolean): string {
  const reason = error instanceof Error ? error.message : String(error);
  if (timedOut || /timed?\s?out|timeout/i.test(reason)) return "连接超时，请检查服务地址和网络后重试";
  if (/ENOENT/i.test(reason)) return "找不到本地模型命令，请检查 CLI 路径";
  if (/\b429\b|rate.limit|quota|余额|insufficient.credit|\b402\b/i.test(reason)) return "配额不足或请求受限，请检查额度或稍后重试";
  if (/\b40[13]\b|unauthori[sz]ed|forbidden|authenticat|api.?key|credential|token.*expir|not logged in|oauth/i.test(reason))
    return "认证失败，请核对 API Key 或重新登录订阅账号";
  if (/\b404\b|model.*(?:not.found|does not exist|unsupported|unknown)|unknown model/i.test(reason))
    return "服务地址或模型 ID 无效，请核对连接配置";
  if (/ENOTFOUND|ECONN|network|fetch failed|dns|refused|TLS|certificate/i.test(reason))
    return "无法连接服务，请核对服务地址、网络和证书";
  if (/\b5\d\d\b/i.test(reason)) return "模型服务暂时不可用，请稍后重试";
  return "未收到有效答复，请核对服务地址与模型 ID 后重测";
}

export function configurationKey(db: QHarnessDb, p: AgentProfile): string {
  const fallback = db.getDeepSeekSettings();
  const credentials: Record<AgentProfile["provider"], string | undefined | null> = {
    "openai-compatible": process.env.OPENAI_API_KEY, openai: process.env.OPENAI_API_KEY,
    anthropic: process.env.ANTHROPIC_API_KEY, google: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY,
    deepseek: fallback.apiKey || process.env.DEEPSEEK_API_KEY,
    "openai-codex": db.getOAuthCredential("openai-codex"), "agy-acp": "",
  };
  return createHash("sha256").update(JSON.stringify([p.provider, p.baseUrl || (p.provider === "deepseek" ? fallback.baseUrl : ""),
    p.modelId, p.cliCommand, p.cliArgs, p.thinkingEnabled, p.reasoningEffort, p.apiKey || credentials[p.provider]])).digest("hex");
}

export function recordTest(db: QHarnessDb, agentId:string, signature:string, result:ModelConnectionTest) {
  db.db.prepare(`INSERT INTO model_connection_tests(agent_id,configuration,started_at,result)
    SELECT id,?,?,? FROM agent_profiles WHERE id=?
    ON CONFLICT(agent_id) DO UPDATE SET configuration=excluded.configuration, started_at=excluded.started_at,result=excluded.result
    WHERE excluded.started_at>=model_connection_tests.started_at`).run(signature,result.startedAt,JSON.stringify(result),agentId);
}

export function withLastTest(db: QHarnessDb, p:AgentProfile): AgentProfile {
  const row = db.db.prepare("SELECT configuration,result FROM model_connection_tests WHERE agent_id=?").get(p.id);
  if (!row || row.configuration !== configurationKey(db,p)) return p;
  return {...p, lastTest:JSON.parse(String(row.result)) as ModelConnectionTest};
}
