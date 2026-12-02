import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const pageLimit = 1024 * 1024;

function checkOid(oid: string): string {
  if (!oidPattern.test(oid)) throw new Error("无效 Git 对象标识: " + oid);
  return oid;
}
function blobHasher(oid: string, size: number) {
  return createHash(oid.length === 64 ? "sha256" : "sha1").update("blob " + size + "\0");
}

export class GitFiles {
  constructor(private root: string, private env: NodeJS.ProcessEnv) {}

  size(oid: string): number {
    const size = Number(execFileSync("git", ["--no-replace-objects", "cat-file", "-s", checkOid(oid)], {
      cwd: this.root, env: this.env, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    }).trim());
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("Git 对象长度无效");
    return size;
  }

  readPage(oid: string, offset: number, limit: number): { bytes: Buffer; size: number } {
    const size = this.size(oid);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size || !Number.isSafeInteger(limit) ||
        limit <= 0 || limit > pageLimit) throw new Error("Git 快照分页范围无效");
    if (size <= pageLimit) {
      const content = execFileSync("git", ["--no-replace-objects", "cat-file", "blob", oid], {
        cwd: this.root, env: this.env, windowsHide: true, maxBuffer: pageLimit + 4096, stdio: ["ignore", "pipe", "pipe"],
      });
      if (content.length !== size || blobHasher(oid, size).update(content).digest("hex") !== oid) throw new Error("Git 快照内容损坏: " + oid);
      return { bytes: content.subarray(offset, offset + limit), size };
    }
    // A helper drains Git's stream so the synchronous caller only buffers the requested page.
    const bytes = execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--read-blob-page", oid, String(offset), String(limit), String(size)], {
      cwd: this.root, env: this.env, windowsHide: true, maxBuffer: limit + 4096, stdio: ["ignore", "pipe", "pipe"],
    });
    return { bytes, size };
  }
}

async function streamPage(oid: string, offset: number, limit: number, size: number) {
  const git = spawn("git", ["--no-replace-objects", "cat-file", "blob", checkOid(oid)], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise<number | null>((resolve, reject) => { git.once("error", reject); git.once("close", resolve); });
  const hash = blobHasher(oid, size);
  const pieces: Buffer[] = [];
  let cursor = 0;
  const read = async () => {
    for await (const chunk of git.stdout) {
      const bytes = chunk as Buffer;
      const start = Math.max(0, offset - cursor);
      const end = Math.min(bytes.length, offset + limit - cursor);
      if (end > start) pieces.push(bytes.subarray(start, end));
      hash.update(bytes);
      cursor += bytes.length;
    }
  };
  const [code] = await Promise.all([exited, read()]);
  if (code !== 0 || cursor !== size || hash.digest("hex") !== oid) throw new Error("Git 快照内容损坏: " + oid);
  process.stdout.write(Buffer.concat(pieces));
}

if (process.argv[2] === "--read-blob-page" && process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await streamPage(process.argv[3]!, Number(process.argv[4]), Number(process.argv[5]), Number(process.argv[6]));
}
