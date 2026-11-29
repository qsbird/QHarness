import type { TurnReference } from "@qharness/shared";

// Quoted paths may contain spaces and punctuation. An unquoted extension needs a
// delimiter, so text like "report.doc.bak" cannot become a different file.
const pathPattern = /["“‘'`]([a-z]:[\\/][^<>:"|?*\r\n]+?\.(?:docx?|md|txt|log))["”’'`]|(?<![\w:/\\])([a-z]:[\\/][^<>:"“”‘’'`|?*\r\n，；。！？、]+?\.(?:docx?|md|txt|log))(?=$|[\s"'“”‘’`,;!?，；。！？、）】)\]}]|\.(?=\s|$))/gi;

export function documentKey(path: string) {
  return path.replaceAll("/", "\\").toLowerCase();
}

export function documentPaths(text: string): string[] {
  const paths = new Map<string,string>();
  for (const match of text.matchAll(pathPattern)) {
    const path = (match[1] ?? match[2])!;
    if (!paths.has(documentKey(path))) paths.set(documentKey(path), path);
  }
  return [...paths.values()];
}

export function pendingDocumentPaths(text: string, references: TurnReference[] = [], pathsAsText: string[] = []) {
  const resolved = new Set(pathsAsText.map(documentKey));
  for (const ref of references) if (ref.kind === "text") resolved.add(documentKey(ref.name));
  return documentPaths(text).filter(path => !resolved.has(documentKey(path)));
}

export function mergeDocumentRefs(current: TurnReference[], additions: TurnReference[]): TurnReference[] {
  const merged = [...current];
  for (const next of additions) {
    if (next.kind !== "text") continue;
    const source = documentKey(next.name);
    const index = merged.findIndex(ref => ref.kind === "text" && documentKey(ref.name) === source);
    if (index >= 0) merged[index] = next;
    else {
      // The file chooser only exposes a basename. Keep the confirmed path when
      // both entry points have actually read the same name and bytes.
      const sameFile = merged.findIndex(ref => ref.kind === "text" && ref.content === next.content &&
        (documentKey(ref.name).split("\\").at(-1) === source || source.split("\\").at(-1) === documentKey(ref.name)));
      if (sameFile < 0) merged.push(next);
      else if (source.includes("\\")) merged[sameFile] = next;
    }
  }
  return merged;
}
