import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { extractDocumentText } from "../src/document-text.js";

const fixture = new URL("./fixtures/word-text.docx", import.meta.url);

describe("local Word text extraction", () => {
  it("reads a quoted-printable Word web archive saved as .doc, keeping rows and ignoring attachments", async () => {
    const html = '<html><head><style>.hidden { color:red }</style></head><body><p>中文 &amp; A</p>' +
      '<table><tr><td><p>名称</p></td><td>值</td></tr><tr><td>B</td><td>2</td></tr></table>' +
      '<img src="file:///missing-image"><script>throw Error()</script></body></html>';
    const quoted = Array.from(Buffer.from(html), (byte) => "=" + byte.toString(16).padStart(2, "0")).join("");
    const archive = [
      "MIME-Version: 1.0", 'Content-Type: multipart/related; boundary="word"', "",
      "--word", "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "",
      quoted.match(/.{1,72}/g)!.join("=\r\n"), "--word", "Content-Type: image/png",
      "Content-Transfer-Encoding: base64", "", "bm90LXRleHQ=", "--word--", "",
    ].join("\r\n");
    const text = await extractDocumentText("需求.DOC", Buffer.from(archive));
    expect(text).toBe("中文 & A\n名称\t值\nB\t2");
  });

  it("keeps Chinese characters across decode boundaries, table cells and footnotes in DOCX", async () => {
    const text = await extractDocumentText("需求.docx", await readFile(fixture));
    expect(text).toBe("正文" + "汉".repeat(1500) + "\n型号\t甲\n\n注释");
  });

  it("reports invalid or image-only documents without returning guessed text", async () => {
    await expect(extractDocumentText("损坏.doc", Buffer.from([0, 1]))).rejects.toThrow("无法识别 Word");
    await expect(extractDocumentText("扫描.doc", Buffer.from('<html><body><img src="x"></body></html>')))
      .rejects.toThrow("没有可读取的正文");
  });

  it("rejects oversized files and excessive declared extraction sizes", async () => {
    await expect(extractDocumentText("大.doc", Buffer.alloc(16 * 1024 * 1024 + 1))).rejects.toThrow("16 MiB");
    const bytes = await readFile(fixture);
    const centralDirectory = bytes.indexOf(Buffer.from("504b0102", "hex"));
    bytes.writeUInt32LE(100 * 1024 * 1024, centralDirectory + 24);
    await expect(extractDocumentText("大.docx", bytes)).rejects.toThrow("展开后过大");
  });
});
