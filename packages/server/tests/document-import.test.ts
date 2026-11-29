import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createQHarnessServer } from "../src/app.js";

it("previews a document outside the project from its path or upload without adding task materials", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "qh-import-doc-"));
  const app = createQHarnessServer({ dataDir: path.join(dir, "data") });
  try {
    const rootPath = path.join(dir, "repo");
    await cp(path.resolve("fixtures/sample-cpp-cmake"), rootPath, { recursive: true });
    const { session } = await app.service.createProject({ rootPath });
    const { url } = await app.listen(0);
    const endpoint = url + "/api/sessions/" + session.id + "/import-document";
    const headers = { "Content-Type": "application/json", Origin: url };
    const post = (value: unknown, overrides?: Record<string, string>) =>
      fetch(endpoint, { method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(value) });
    const name = "需求 A.md", content = "工况\t验收条件\n压力保持十秒。\n";
    const file = path.join(dir, name);
    await writeFile(file, content);
    for (const source of [{ path: file }, { name, dataBase64: Buffer.from(content).toString("base64") }]) {
      const result = await post(source);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ name, content });
    }
    const wordName = "验收表.doc", wordFile = path.join(dir, wordName);
    const archive = Buffer.from(["MIME-Version: 1.0", 'Content-Type: multipart/related; boundary="qh-doc"',
      "", "--qh-doc", "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64",
      "", Buffer.from("<html><body><table><tr><td>验收条件</td><td>保持十秒</td></tr></table></body></html>").toString("base64"),
      "--qh-doc--", ""].join("\r\n"));
    await writeFile(wordFile, archive);
    for (const source of [{ path: wordFile }, { name: wordName, dataBase64: archive.toString("base64") }]) {
      const result = await post(source);
      expect(result.status).toBe(200);
      const parsed = await result.json() as { name: string; content: string };
      expect(parsed.name).toBe(wordName);
      expect(parsed.content).toMatch(/验收条件\s+保持十秒/);
    }
    const materials = await fetch(url + "/api/sessions/" + session.id + "/materials");
    expect(await materials.json()).toEqual({ materials: [] });
    expect((await post({ path: file }, { Origin: "https://foreign.example" })).status).toBe(403);
    expect((await post({ path: file }, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await post({ path: "\\\\server\\share\\test.doc" })).status).toBe(400);
    expect((await post({ path: path.join(dir, "absent.docx") })).status).toBe(404);
    expect((await post({ path: "relative.doc" })).status).toBe(400);
    expect((await post({ path: path.join(dir, "no.exe") })).status).toBe(415);
    expect((await post({ name, dataBase64: "QQ?=" })).status).toBe(400);
    expect((await post({ name, dataBase64: "/w==" })).status).toBe(422);
    expect((await post({ name: "../else.md", dataBase64: "QQ==" })).status).toBe(400);
    expect((await post({ name, dataBase64: "", path: file })).status).toBe(400);
    const oversized = path.join(dir, "large.doc");
    await writeFile(oversized, Buffer.alloc(16 * 1024 * 1024 + 1));
    expect((await post({ path: oversized })).status).toBe(413);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
