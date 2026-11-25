import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { ShadowGitEngine } from "@qharness/runtime-daemon";

export class OperationError extends Error {
  constructor(
    message: string,
    readonly statusCode = 409,
  ) {
    super(message);
  }
}

export function validateRelativePath(name: string) {
  if (
    typeof name !== "string" ||
    !name ||
    name.includes("\\") ||
    name.includes("\0") ||
    name
      .split("/")
      .some(
        (part) =>
          !part ||
          /^[ .]+$|[ .]$|[<>:"|?*]|^\.git$|^git~\d+$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(
            part,
          ),
      )
  ) {
    throw new OperationError("Invalid workspace path: " + name, 400);
  }
}

function checkedPath(root: string, name: string) {
  validateRelativePath(name);
  let current = realpathSync(root);
  for (const part of name.split("/")) {
    current = path.join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) throw new OperationError("Reparse points cannot be changed: " + name);
  }
  const entry = lstatSync(current, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new OperationError("Destination is not a regular file: " + name);
  return current;
}

export function diskContents(root: string, name: string): Buffer | null {
  const file = checkedPath(root, name);
  try {
    return readFileSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

export const blobOf = (data: Buffer | null) =>
  data === null ? null : ShadowGitEngine.computeBlobHash(data);

/** Rename each completed file into place so recovery sees either old or new bytes. */
export function replaceChecked(root: string, name: string, before: string | null, bytes: Buffer | null) {
  const file = checkedPath(root, name);
  if (blobOf(diskContents(root, name)) !== before)
    throw new OperationError("File changed during apply: " + name);
  if (bytes === null) {
    if (before !== null) unlinkSync(file);
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = path.join(path.dirname(file), ".qh-write-" + randomUUID());
  try {
    writeFileSync(temporary, bytes, {
      flag: "wx",
      flush: true,
      mode: lstatSync(file, { throwIfNoEntry: false })?.mode,
    });
    if (blobOf(diskContents(root, name)) !== before)
      throw new OperationError("File changed during apply: " + name);
    renameSync(temporary, file);
  } finally {
    if (existsSync(temporary)) rmSync(temporary);
  }
}
