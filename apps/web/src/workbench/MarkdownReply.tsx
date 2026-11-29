import { memo, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import "./reading.css";

const components: Components = {
  pre({ node, children }) {
    const block = node?.children[0];
    if (block?.type !== "element" || block.tagName !== "code") return <pre>{children}</pre>;
    const content = block.children.map(c => c.type === "text" ? c.value : "").join("").replace(/\n$/, "");
    const classes = block.properties.className;
    const language = Array.isArray(classes) ? classes.find(c => typeof c === "string" && c.startsWith("language-")) : undefined;
    return <CopyableCode code={content} language={String(language ?? "").replace(/^language-/, "")} />;
  },
  a: ({ children, href }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
  img: ({ alt }) => <span>{alt || "图片"}</span>,
};

function CopyableCode({ code, language }: {code: string; language: string}) {
  const [copied, setCopied] = useState<string | null>(null);
  const [error, setError] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(code);
      setError(false);
    } catch { setError(true); }
  }
  return <div className="reply-code">
    <header><small>{language || "代码"}</small><button onClick={() => void copy()}>{copied === code ? "已复制" : "复制代码"}</button></header>
    <pre><code>{code}</code></pre>
    {error && <small role="status">剪贴板不可用，可选中代码复制。</small>}
  </div>;
}

const plugins = [remarkGfm];
export const RichText = memo(function RichText({ text }: { text: string }) {
  return <div className="reply-markdown"><Markdown components={components} remarkPlugins={plugins} skipHtml>{text}</Markdown></div>;
});
