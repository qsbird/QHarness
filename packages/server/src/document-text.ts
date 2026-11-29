import { Worker } from "node:worker_threads";

/** Read a Word document locally, including Word's HTML web archives saved as .doc. */
export async function extractDocumentText(name: string, bytes: Buffer): Promise<string> {
  if (!/\.docx?$/i.test(name)) throw new Error("请选择 .doc 或 .docx 文件");
  if (bytes.byteLength > 16 * 1024 * 1024) throw new Error("Word 文件超过 16 MiB");
  if (bytes.byteLength === 0) throw new Error("Word 文件为空");

  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../scripts/document-parser.mjs", import.meta.url), {
      workerData: bytes,
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    const timer = setTimeout(() => {
      reject(new Error("Word 文档解析超时，请将文档分成较小的文件"));
      void worker.terminate();
    }, 10_000);
    worker.once("message", (result: { text: string } | { error: string }) => {
      clearTimeout(timer);
      if ("error" in result) reject(new Error(result.error));
      else resolve(result.text);
    });
    worker.once("error", () => {
      clearTimeout(timer);
      reject(new Error("Word 解析器异常退出，文档可能已损坏或过大"));
    });
    worker.once("exit", () => {
      clearTimeout(timer);
      reject(new Error("Word 解析器退出，未返回正文"));
    });
  });
}
