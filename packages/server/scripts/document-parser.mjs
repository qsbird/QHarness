import { parentPort, workerData } from "node:worker_threads";
import { parseDocument } from "htmlparser2";
import PostalMime from "postal-mime";
import { SaxesParser } from "saxes";
import WordExtractor from "word-extractor";
import yauzl from "yauzl";

const hidden = new Set(["head", "script", "style", "title", "xml", "noscript", "template"]);
const blocks = new Set(["p", "div", "section", "article", "blockquote", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table"]);

function htmlText(node, depth = 0) {
  if (depth > 256) throw new Error("Word 网页嵌套层数过多");
  if (node.type === "text") return node.data.replace(/\s+/gu, " ");
  if (!node.children || hidden.has(node.name)) return "";
  if (node.name === "br") return "\n";
  if (node.name === "img") return node.attribs.alt || "";
  if (node.name === "tr") {
    const cells = node.children.filter((n) => n.name === "td" || n.name === "th");
    return "\n" + cells.map((n) => htmlText(n, depth + 1).trim().replace(/\s+/gu, " ")).join("\t") + "\n";
  }
  const body = node.children.map((n) => htmlText(n, depth + 1)).join("");
  return blocks.has(node.name) ? "\n" + body + "\n" : body;
}

function cleanHtml(html) {
  return htmlText(parseDocument(html)).replace(/ +/g, " ").replace(/ *\n */g, "\n").replace(/\n{2,}/g, "\n");
}

const wordNamespaces = new Set([
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "http://purl.oclc.org/ooxml/wordprocessingml/main",
]);

function readWordXml(bytes, expectedRoot) {
  const encoding = (bytes[0] === 0xff || bytes[1] === 0) ? "utf-16le"
    : (bytes[0] === 0xfe || bytes[0] === 0) ? "utf-16be" : "utf-8";
  const parser = new SaxesParser({ xmlns: true });
  const parts = [];
  let level = 0;
  let deleted = 0;
  let isText = false;
  parser.on("opentag", (tag) => {
    level++;
    const name = wordNamespaces.has(tag.uri) ? tag.local : "";
    if (level === 1 && name !== expectedRoot) throw new Error("Word XML 的正文类型无效");
    if (name === "del") deleted++;
    isText = !deleted && name === "t";
    if (deleted) return;
    if (name === "br" || name === "cr") parts.push("\n");
    if (name === "tab") parts.push("\t");
  });
  parser.on("text", (value) => { if (isText) parts.push(value); });
  parser.on("closetag", (tag) => {
    level--;
    isText = false;
    const name = wordNamespaces.has(tag.uri) ? tag.local : "";
    if (!deleted) {
      if (name === "p") parts.push("\n");
      if (name === "tc" || name === "tr") {
        if (parts.at(-1) === (name === "tc" ? "\n" : "\t")) parts.pop();
        parts.push(name === "tc" ? "\t" : "\n");
      }
    }
    if (name === "del") deleted--;
  });
  parser.write(new TextDecoder(encoding, { fatal: true }).decode(bytes)).close();
  return parts.join("");
}

// Inflate only text-bearing parts. yauzl also validates actual output against the entry size.
function extractDocx(bytes) {
  const mainParts = new Map([
    ["word/document.xml", "document"], ["word/footnotes.xml", "footnotes"], ["word/endnotes.xml", "endnotes"],
  ]);
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, archive) => {
      if (error) return reject(error);
      let totalSize = 0;
      const found = new Map();
      const fail = (error) => { archive.close(); reject(error); };
      archive.once("error", reject);
      archive.once("end", () => {
        if (!found.has("word/document.xml")) return reject(new Error("Word 压缩包缺少正文"));
        resolve(Array.from(mainParts.keys(), (name) => found.get(name)).filter(Boolean).join("\n"));
      });
      archive.on("entry", (entry) => {
        totalSize += entry.uncompressedSize;
        if (archive.entryCount > 4096 || totalSize > 64 * 1024 * 1024) {
          return fail(new Error("Word 压缩包展开后过大或条目过多"));
        }
        const root = mainParts.get(entry.fileName);
        if (!root) return archive.readEntry();
        if (found.has(entry.fileName)) return fail(new Error("Word 压缩包有重复的正文条目"));
        archive.openReadStream(entry, async (error, stream) => {
          if (error) return fail(error);
          try {
            const chunks = [];
            for await (const chunk of stream) chunks.push(chunk);
            found.set(entry.fileName, readWordXml(Buffer.concat(chunks), root));
            archive.readEntry();
          } catch (error) { fail(error); }
        });
      });
      archive.readEntry();
    });
  });
}

function validateOle(bytes) {
  if (bytes.length < 512) throw new Error("Word 二进制文件头不完整");
  const sectorShift = bytes.readUInt16LE(30);
  if (![9, 12].includes(sectorShift) || bytes.readUInt16LE(32) !== 6) {
    throw new Error("Word 二进制文件头无效");
  }
  const sectors = Math.floor(bytes.length / (2 ** sectorShift));
  if ([44, 64, 72].some((offset) => bytes.readUInt32LE(offset) > sectors)) {
    throw new Error("Word 二进制文件的扇区数量无效");
  }
}

async function parseWord(bytes) {
  const header = bytes.subarray(0, 8192).toString("latin1");
  if (/^content-type:\s*multipart\/related\b/im.test(header)) {
    const { html } = await PostalMime.parse(bytes);
    if (!html) throw new Error("Word 网页归档缺少 HTML 正文");
    return cleanHtml(html);
  }
  if (/^\s*(?:<!doctype\s+html[^>]*>\s*)?<html\b/i.test(header.replace(/^\xEF\xBB\xBF/, ""))) {
    const charset = header.match(/<meta\b[^>]*\bcharset\s*=\s*["']?([\w.-]+)/i)?.[1] || "utf-8";
    return cleanHtml(new TextDecoder(charset, { fatal: true }).decode(bytes));
  }
  if (bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4]))) {
    return extractDocx(bytes);
  } else if (bytes.subarray(0, 8).equals(Buffer.from("d0cf11e0a1b11ae1", "hex"))) {
    validateOle(bytes);
  } else {
    throw new Error("无法识别 Word 文档格式，请使用 Word 另存为 .docx 后重试");
  }
  const doc = await new WordExtractor().extract(bytes);
  const options = { filterUnicode: false };
  return [doc.getBody(options), doc.getTextboxes(options), doc.getFootnotes(options), doc.getEndnotes(options)]
    .filter(Boolean).join("\n");
}

try {
  const extracted = await parseWord(Buffer.from(workerData.buffer, workerData.byteOffset, workerData.byteLength));
  const text = extracted.replace(/\r\n?/g, "\n").trim();
  if (!text) throw new Error("Word 文档中没有可读取的正文，扫描件需先进行文字识别");
  parentPort.postMessage({ text });
} catch (error) {
  // Some parser errors include the input XML. Keep diagnostics free of document contents.
  const message = error instanceof Error && /^(Word |无法识别 Word )/.test(error.message)
    ? error.message : "Word 文档解析失败，请检查文档是否已损坏或加密，或另存为 .docx 后重试";
  parentPort.postMessage({ error: message });
}
