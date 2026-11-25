import { useCallback, useEffect, useState } from "react";
import type {
  DiscussionChoice,
  DiscussionView,
  OperationPreview,
  TurnAnchor,
  TurnNode,
} from "@qharness/shared";
import { req } from "../api";
import type { Anchor } from "./model";

function endpoint(session: string, resource: string) {
  return "/api/sessions/" + encodeURIComponent(session) + "/" + resource;
}
const part = encodeURIComponent;
export function historicalFile(session: string, anchor: TurnAnchor | Anchor) {
  const nodeId = "originNodeId" in anchor ? anchor.originNodeId : anchor.nodeId;
  return req<{ path: string; blobHash: string; binary: boolean; content: string }>(
    endpoint(
      session,
      "nodes/" + part(nodeId) + "/file?side=" + anchor.side + "&path=" + part(anchor.path),
    ),
  );
}
export async function anchorForDraft(session: string, a: TurnAnchor): Promise<Anchor> {
  const file = await historicalFile(session, a);
  if (file.binary || file.blobHash !== a.blobHash) throw new Error("历史代码选区不可用。");
  return {
    nodeId: a.originNodeId,
    path: a.path,
    side: a.side,
    start: a.startLine,
    end: a.endLine,
    text: file.content
      .split(/\r\n|\n|\r/)
      .slice(a.startLine - 1, a.endLine)
      .join("\n"),
  };
}
export async function resolveAnchor(session: string, a: Anchor): Promise<TurnAnchor> {
  const file = await historicalFile(session, a);
  if (
    file.binary ||
    file.content
      .split(/\r\n|\n|\r/)
      .slice(a.start - 1, a.end)
      .join("\n") !== a.text
  )
    throw new Error("选区与历史文件不符，请重新选择。");
  return {
    originNodeId: a.nodeId,
    side: a.side,
    path: a.path,
    blobHash: file.blobHash,
    startLine: a.start,
    endLine: a.end,
  };
}
function post(data: object, method = "POST") {
  return { method, body: JSON.stringify({ ...data, requestId: crypto.randomUUID() }) };
}
export function useLiveTurn(
  session: string | null | undefined,
  node: TurnNode | undefined,
  cursor: number,
) {
  const id = node?.id,
    meta = node?.contextManifest.turn,
    mode = meta?.mode;
  const key = session && id ? endpoint(session, "turns/" + part(id)) : null;
  const [record, setRecord] = useState<{
    key: string;
    discussion?: DiscussionView;
    proposal?: OperationPreview;
  }>();
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [refresh, setRefresh] = useState(0);
  const reload = useCallback(() => setRefresh((n) => n + 1), []);
  useEffect(() => {
    setError("");
    if (!key || !id || !session || (mode !== "discuss" && mode !== "edit_proposal")) return;
    let active = true,
      timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const discussion =
          mode === "discuss" ? await req<DiscussionView>(key + "/discussion") : undefined;
        const proposal =
          mode === "edit_proposal"
            ? (
                await req<{ operations: OperationPreview[] }>(
                  endpoint(session!, "operations?nodeId=" + part(id!)),
                )
              ).operations.find((o) => o.kind === "edit_proposal")
            : undefined;
        if (active) {
          setRecord({ key: key!, discussion, proposal });
          setError("");
        }
      } catch (e) {
        if (active) setError((e as Error).message);
      }
      if (active && node?.status === "running") timer = setTimeout(read, 600);
    }
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [key, id, session, mode, cursor, refresh, node?.status]);
  const current = record?.key === key ? record : undefined;
  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      reload();
    } finally {
      setBusy(false);
    }
  }
  return {
    discussion: current?.discussion,
    proposal: current?.proposal,
    error,
    busy,
    reload,
    choose: (value: DiscussionChoice) =>
      act(async () => {
        if (!current?.discussion) throw new Error("请等待讨论结果。");
        const d = await req<DiscussionView>(
          key + "/discussion/choice",
          post({ value, expectedChoiceRevision: current.discussion.choiceRevision }, "PUT"),
        );
        setRecord({ key: key!, discussion: d });
      }),
    retry: () => act(() => req(key + "/retry", post({}))),
    proposalAction: (action: "apply" | "discard" | "refresh") =>
      act(async () => {
        if (!current?.proposal || !session) throw new Error("小改预览尚未就绪。");
        await req(
          endpoint(session, "operations/" + part(current.proposal.operationId) + "/" + action),
          post({}),
        );
      }),
    frozen: () =>
      req<{ canonicalPrompt: string; inputId: string; omittedMessages: number }>(key + "/input"),
  };
}
