import { useState } from "react";
import type {
  AiZoneScanProposal,
  FileDiffEntry,
  FileTreeEntry,
  ScratchArtifact,
  TurnNode,
  ZoneKind,
  ZonePolicy,
  ZoneRule,
} from "@qharness/shared";

interface ZoneAndDiffPaneProps {
  projectId: string | null;
  policy: ZonePolicy | null;
  inspectedNode: TurnNode | null;
  diffs: FileDiffEntry[];
  tree: FileTreeEntry[];
  artifacts: ScratchArtifact[];
  onTriggerAiScan: () => Promise<AiZoneScanProposal>;
  onUpdatePolicy: (policy: ZonePolicy) => Promise<void>;
  onHygieneAction: (
    nodeId: string,
    filePath: string,
    action: "move_to_scratch" | "add_scratch_rule" | "keep",
  ) => Promise<void>;
  onReadFile: (relPath: string) => Promise<{ path: string; content: string; zone: string }>;
  onReadArtifact: (name: string) => Promise<{ name: string; content: string }>;
  onPromoteArtifact: (name: string, targetRelPath: string) => Promise<void>;
}

const ZONE_LABEL: Record<ZoneKind, string> = {
  readonly: "只读",
  workspace: "工作区",
  scratch: "临时区",
  hidden: "隐藏",
};

export function ZoneAndDiffPane(props: ZoneAndDiffPaneProps) {
  const [tab, setTab] = useState<"diff" | "tree" | "scratch">("diff");
  const [scanProposal, setScanProposal] = useState<AiZoneScanProposal | null>(null);
  const [scanning, setScanning] = useState(false);
  const [previewFile, setPreviewFile] = useState<{ path: string; content: string; zone: string } | null>(null);
  const [previewArtifact, setPreviewArtifact] = useState<{ name: string; content: string } | null>(null);
  const [promoteTarget, setPromoteTarget] = useState("");

  const changePathZone = async (relPath: string, isDir: boolean, nextZone: ZoneKind) => {
    if (!props.policy) return;
    const pattern = isDir ? `${relPath}/**` : relPath;
    const filtered = props.policy.rules.filter(
      (r) => !(r.source === "user" && r.pattern.toLowerCase() === pattern.toLowerCase()),
    );
    const newRule: ZoneRule = {
      id: `user-${Date.now()}`,
      pattern,
      zone: nextZone,
      ...(nextZone === "scratch" ? { category: "temp" as const } : {}),
      reason: "用户在文件树手动设置",
      source: "user",
    };
    await props.onUpdatePolicy({
      ...props.policy,
      rules: [...filtered, newRule],
    });
  };

  const renderTreeNodes = (entries: FileTreeEntry[], depth = 0) =>
    entries.map((entry) => (
      <div key={entry.path}>
        <div className="tree-row" style={{ paddingLeft: 4 + depth * 14 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              overflow: "hidden",
              flex: 1,
              cursor: entry.kind === "file" && entry.zone !== "hidden" ? "pointer" : "default",
            }}
            title={entry.reason}
            onClick={async () => {
              if (entry.kind === "file" && entry.zone !== "hidden") {
                setPreviewFile(await props.onReadFile(entry.path));
              }
            }}
          >
            <span>{entry.kind === "dir" ? "📁" : "📄"}</span>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {entry.name}
            </span>
            <span className={`badge badge-${entry.zone}`}>{ZONE_LABEL[entry.zone]}</span>
          </div>

          <select
            className="select"
            style={{ padding: "1px 4px", fontSize: 11 }}
            value={entry.zone}
            onChange={(e) =>
              void changePathZone(entry.path, entry.kind === "dir", e.target.value as ZoneKind)
            }
          >
            <option value="readonly">只读</option>
            <option value="workspace">工作区</option>
            <option value="scratch">临时区</option>
            <option value="hidden">隐藏</option>
          </select>
        </div>
        {entry.children && entry.children.length > 0 && renderTreeNodes(entry.children, depth + 1)}
      </div>
    ));

  return (
    <section className="pane">
      <div className="pane-header">
        <div className="tabs">
          <button
            className={`tab-btn ${tab === "diff" ? "active" : ""}`}
            onClick={() => setTab("diff")}
          >
            节点 Diff ({props.diffs.length})
          </button>
          <button
            className={`tab-btn ${tab === "tree" ? "active" : ""}`}
            onClick={() => setTab("tree")}
          >
            三区文件树
          </button>
          <button
            className={`tab-btn ${tab === "scratch" ? "active" : ""}`}
            onClick={() => setTab("scratch")}
          >
            Scratch ({props.artifacts.length})
          </button>
        </div>

        {props.projectId && (
          <button
            className="btn btn-xs"
            disabled={scanning}
            onClick={async () => {
              setScanning(true);
              try {
                setScanProposal(await props.onTriggerAiScan());
              } finally {
                setScanning(false);
              }
            }}
          >
            {scanning ? "扫描中..." : "AI 扫描分区"}
          </button>
        )}
      </div>

      <div className="pane-body">
        {tab === "diff" && (
          <div>
            {props.inspectedNode?.codeState?.readonlyViolations.map((v, i) => (
              <div key={i} className="alert-banner alert-danger">
                <strong>只读保护已触发：</strong> {v.detail}
              </div>
            ))}

            {props.inspectedNode?.codeState?.hygieneWarnings.map((w) => (
              <div key={w.path} className="alert-banner alert-warning">
                <div>
                  <strong>洁净门禁：</strong> <code>{w.path}</code> — {w.reason}
                </div>
                <div className="node-actions">
                  <button
                    className="btn btn-xs btn-primary"
                    onClick={() =>
                      void props.onHygieneAction(props.inspectedNode!.id, w.path, "move_to_scratch")
                    }
                  >
                    移入 /scratch/artifacts
                  </button>
                  <button
                    className="btn btn-xs"
                    onClick={() =>
                      void props.onHygieneAction(props.inspectedNode!.id, w.path, "add_scratch_rule")
                    }
                  >
                    加入 scratch 规则
                  </button>
                  <button
                    className="btn btn-xs"
                    onClick={() =>
                      void props.onHygieneAction(props.inspectedNode!.id, w.path, "keep")
                    }
                  >
                    保留在工作区
                  </button>
                </div>
              </div>
            ))}

            {props.diffs.length === 0 ? (
              <div style={{ color: "var(--muted)" }}>当前选中节点无工作区代码变更。</div>
            ) : (
              props.diffs.map((d) => (
                <div key={d.path} className="msg-card">
                  <div className="node-row" style={{ marginBottom: 6 }}>
                    <strong>{d.path}</strong>
                    <span className="badge badge-workspace">
                      {d.status} (+{d.additions}/-{d.deletions})
                    </span>
                  </div>
                  <pre className="pre-wrap">
                    {(d.patch || "(binary or empty)").split("\n").map((line, idx) => {
                      const cls =
                        line.startsWith("+") && !line.startsWith("+++")
                          ? "diff-line-add"
                          : line.startsWith("-") && !line.startsWith("---")
                            ? "diff-line-del"
                            : line.startsWith("@@")
                              ? "diff-line-hunk"
                              : "";
                      return (
                        <div key={idx} className={cls}>
                          {line}
                        </div>
                      );
                    })}
                  </pre>
                </div>
              ))
            )}
          </div>
        )}

        {tab === "tree" && (
          <div>
            {props.tree.length === 0 ? (
              <div style={{ color: "var(--muted)" }}>请先导入项目。</div>
            ) : (
              renderTreeNodes(props.tree)
            )}
            {previewFile && (
              <div className="msg-card" style={{ marginTop: 12 }}>
                <div className="node-row" style={{ marginBottom: 6 }}>
                  <strong>
                    {previewFile.path}{" "}
                    <span className={`badge badge-${previewFile.zone}`}>
                      {ZONE_LABEL[previewFile.zone as ZoneKind] ?? previewFile.zone}
                    </span>
                  </strong>
                  <button className="btn btn-xs" onClick={() => setPreviewFile(null)}>
                    关闭
                  </button>
                </div>
                <pre className="pre-wrap">{previewFile.content}</pre>
              </div>
            )}
          </div>
        )}

        {tab === "scratch" && (
          <div>
            {props.artifacts.length === 0 ? (
              <div style={{ color: "var(--muted)" }}>
                暂无 Scratch 产物（AI 设计笔记与超长命令日志会自动保存在这里）。
              </div>
            ) : (
              props.artifacts.map((art) => (
                <div key={`${art.kind}-${art.name}`} className="node-card">
                  <div className="node-row">
                    <span>
                      <span className="badge badge-scratch" style={{ marginRight: 6 }}>
                        {art.kind}
                      </span>
                      <strong>{art.name}</strong>
                    </span>
                    <button
                      className="btn btn-xs"
                      onClick={async () => {
                        const loaded = await props.onReadArtifact(art.name);
                        setPreviewArtifact(loaded);
                        setPromoteTarget(`docs/${art.name.split("/").pop() ?? art.name}`);
                      }}
                    >
                      查看 / Promote
                    </button>
                  </div>
                </div>
              ))
            )}

            {previewArtifact && (
              <div className="msg-card" style={{ marginTop: 10 }}>
                <div className="node-row" style={{ marginBottom: 6 }}>
                  <strong>{previewArtifact.name}</strong>
                  <button className="btn btn-xs" onClick={() => setPreviewArtifact(null)}>
                    关闭
                  </button>
                </div>
                <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    value={promoteTarget}
                    onChange={(e) => setPromoteTarget(e.target.value)}
                    placeholder="目标工作区相对路径，如 docs/design.md"
                  />
                  <button
                    className="btn btn-xs btn-primary"
                    disabled={!promoteTarget.trim()}
                    onClick={async () => {
                      await props.onPromoteArtifact(previewArtifact.name, promoteTarget.trim());
                      setPreviewArtifact(null);
                    }}
                  >
                    Promote 到工作区
                  </button>
                </div>
                <pre className="pre-wrap">{previewArtifact.content}</pre>
              </div>
            )}
          </div>
        )}
      </div>

      {scanProposal && (
        <div className="modal-backdrop" onClick={() => setScanProposal(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <strong>
              {scanProposal.usedAi ? "AI 首次扫描分区提案" : "确定性预扫分区提案"}
            </strong>
            <div style={{ color: "var(--muted)", marginTop: 4 }}>{scanProposal.summary}</div>
            {scanProposal.warning && (
              <div className="alert-banner alert-warning" style={{ marginTop: 8 }}>
                {scanProposal.warning}
              </div>
            )}
            <div className="modal-body">
              {scanProposal.rules.map((r) => (
                <div key={r.id} className="tree-row" style={{ borderBottom: "1px solid var(--border)", padding: "5px 2px" }}>
                  <div>
                    <code>{r.pattern}</code>
                    <div style={{ color: "var(--muted)", fontSize: 11 }}>{r.reason}</div>
                  </div>
                  <span className={`badge badge-${r.zone}`}>{ZONE_LABEL[r.zone]}</span>
                </div>
              ))}
            </div>
            <div className="topbar-group" style={{ justifyContent: "flex-end" }}>
              <button className="btn" onClick={() => setScanProposal(null)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                onClick={async () => {
                  await props.onUpdatePolicy({
                    version: 1,
                    defaultZone: scanProposal.defaultZone,
                    rules: scanProposal.rules,
                    cmakePresets: scanProposal.cmakePresets,
                  });
                  setScanProposal(null);
                }}
              >
                应用并锁定分区规则
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
