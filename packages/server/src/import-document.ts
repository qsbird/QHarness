import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { isIPv4 } from "node:net";
import path from "node:path";
import { extractDocumentText } from "./document-text.js";
import { issue } from "./workbench-store.js";

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil(MAX_FILE_BYTES / 3) * 4;
export const MAX_DOCUMENT_REQUEST_BYTES = MAX_BASE64_LENGTH + 16 * 1024;
const extensions = new Set([".doc", ".docx", ".txt", ".md", ".log"]);

function loopback(host: string): boolean {
  const address = host.replace(/^::ffff:/i, "");
  return address === "::1" || address === "[::1]" || (isIPv4(address) && address.startsWith("127."));
}

// The browser can explicitly request local documents outside the imported project.
// Require the local workbench as caller before reading the body or touching disk.
export function assertLocalDocumentRequest(req: IncomingMessage): void {
  const authority = req.headers.host ?? "";
  const address = req.socket.remoteAddress ?? "";
  const host = new URL("http://" + authority).hostname;
  if (!loopback(address) || (host !== "localhost" && !loopback(host))) {
    throw issue(403, "请在本机的 QHarness 工作台中导入文档。");
  }
  const origin = req.headers.origin;
  if ((origin !== undefined && origin !== "http://" + authority && origin !== "https://" + authority)
    || req.headers["sec-fetch-site"] === "cross-site") {
    throw issue(403, "请从当前 QHarness 工作台导入文档。");
  }
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw issue(415, "文档导入需要 JSON 请求。");
  }
}

function extensionOf(name: string): string {
  const extension = path.extname(name).toLowerCase();
  if (!extensions.has(extension)) throw issue(415, "请选择 .doc、.docx、.txt、.md 或 .log 文件。");
  return extension;
}

function validateLocalPath(value: string): void {
  if (!path.isAbsolute(value) || /^[\\/]{2}/.test(value) || value.includes("\0")) {
    throw issue(400, "请选择本机文件的绝对路径。");
  }
  if (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(value) || /[:*?"<>|]/.test(value.slice(2))
    || value.slice(3).split(/[\\/]/).some(p => /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\.|$)/i.test(p)))) {
    throw issue(400, "请选择本机磁盘上的普通文件。");
  }
}

async function readLocalDocument(file: string): Promise<Buffer> {
  validateLocalPath(file);
  const extension = extensionOf(file);
  try {
    const resolved = await realpath(file);
    validateLocalPath(resolved);
    if (extension !== extensionOf(resolved)) throw issue(400, "文件链接与目标的格式不一致。");
    const handle = await open(resolved, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NONBLOCK));
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw issue(400, "所选路径不是普通文件。");
      if (info.size > MAX_FILE_BYTES) throw issue(413, "单个文件最多 16 MiB。");
      // Read one extra byte to detect a growing file without allocating an unbounded buffer.
      const bytes = Buffer.alloc(info.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const result = await handle.read(bytes, length, bytes.length - length);
        if (result.bytesRead === 0) break;
        length += result.bytesRead;
      }
      if (length !== info.size) throw issue(409, "读取时文件发生变化，请重新导入。");
      return bytes.subarray(0, length);
    } finally {
      await handle.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw issue(404, "本机找不到该文件，请检查路径或重新选择。");
    if (code === "EACCES" || code === "EPERM") throw issue(403, "当前用户没有读取该文件的权限。");
    throw err;
  }
}

export async function importDocument(source: unknown): Promise<{ name: string; content: string }> {
  if (!source || typeof source !== "object") throw issue(400, "请选择文档或提供本机绝对路径。");
  let name: string, bytes: Buffer;
  if ("path" in source && typeof source.path === "string" && !("dataBase64" in source) && !("name" in source)) {
    name = path.basename(source.path);
    bytes = await readLocalDocument(source.path);
  } else if (!("path" in source) && "name" in source && typeof source.name === "string" && "dataBase64" in source && typeof source.dataBase64 === "string") {
    name = source.name;
    if (!name || name.length > 255 || /[\\/:*\x00-\x1f]/.test(name)) throw issue(400, "无效的文档名称。");
    extensionOf(name);
    const data = source.dataBase64;
    if (data.length > MAX_BASE64_LENGTH) throw issue(413, "单个文件最多 16 MiB。");
    if (data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data) || /=/.test(data.slice(0, -2))) {
      throw issue(400, "文档上传数据无效，请重新选择。");
    }
    bytes = Buffer.from(data, "base64");
    if (bytes.length > MAX_FILE_BYTES) throw issue(413, "单个文件最多 16 MiB。");
    if (bytes.toString("base64") !== data) throw issue(400, "文档上传数据不完整，请重新选择。");
  } else {
    throw issue(400, "请选择一个文档或提供一个本机绝对路径。");
  }
  if (!bytes.length) throw issue(422, "文件为空，没有可引用的正文。");
  const extension = extensionOf(name);
  if (extension === ".doc" || extension === ".docx") {
    return { name, content: await extractDocumentText(name, bytes) };
  }
  let content: string;
  try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw issue(422, "无法读取文本编码，请保存为 UTF-8 后重试。"); }
  if (content.includes("\0") || !content.trim()) throw issue(422, "文件没有可引用的 UTF-8 文本。");
  return { name, content };
}
