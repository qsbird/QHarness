import { useCallback, useEffect, useMemo, useState } from "react";
import "./styles.css";
import type {
  AgentProfile,
  ContextManifest,
  ContextPreview,
  DeepSeekSettings,
  FileDiffEntry,
  FileTreeEntry,
  ProjectRecord,
  ScratchArtifact,
  SessionRecord,
  TurnMessageRecord,
  TurnNode,
  WsServerEvent,
} from "@qharness/shared";
import { api, connectWs } from "./api.js";
import { ContextComposerPane, type LiveToolItem } from "./components/ContextComposerPane.js";
import type { ActiveMultiRunState } from "./components/MultiAgentPanel.js";
import { SessionTreePane } from "./components/SessionTreePane.js";
import { TopBar } from "./components/TopBar.js";
import { ZoneAndDiffPane } from "./components/ZoneAndDiffPane.js";

function getAncestorChain(nodes: TurnNode[], leafId: string | null): TurnNode[] {
  if (!leafId) return [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: TurnNode[] = [];
  const seen = new Set<string>();
  let cur: string | null = leafId;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const n = byId.get(cur);
    if (!n) break;
    out.push(n);
    cur = n.parentId;
  }
  return out.reverse();
}

function defaultManifestFor(ancestors: TurnNode[]): ContextManifest {
  const realTurns = ancestors.filter((n) => n.kind !== "checkpoint");
  const cutoff = Math.max(0, realTurns.length - 4);
  return {
    inheritedNodes: realTurns.map((n, idx) => ({
      nodeId: n.id,
      mode: idx >= cutoff ? "full" : "compact",
    })),
    pinnedArtifacts: [],
    injectedFiles: [],
  };
}

export function App() {
  const [settings, setSettings] = useState<DeepSeekSettings | null>(null);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [activeProject, setActiveProject] = useState<ProjectRecord | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [activeSession, setActiveSession] = useState<SessionRecord | null>(null);
  const [nodes, setNodes] = useState<TurnNode[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [inspectedMessages, setInspectedMessages] = useState<TurnMessageRecord[]>([]);
  const [diffs, setDiffs] = useState<FileDiffEntry[]>([]);
  const [tree, setTree] = useState<FileTreeEntry[]>([]);
  const [artifacts, setArtifacts] = useState<ScratchArtifact[]>([]);

  const [manifest, setManifest] = useState<ContextManifest>({
    inheritedNodes: [],
    pinnedArtifacts: [],
    injectedFiles: [],
  });
  const [preview, setPreview] = useState<ContextPreview | null>(null);
  const [promptText, setPromptText] = useState("");
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [activeRunningNodeId, setActiveRunningNodeId] = useState<string | null>(null);
  const [activeMultiRun, setActiveMultiRun] = useState<ActiveMultiRunState | null>(null);
  const [liveStep, setLiveStep] = useState<{ step: number; maxSteps: number } | null>(null);
  const [liveThinking, setLiveThinking] = useState("");
  const [liveText, setLiveText] = useState("");
  const [liveTools, setLiveTools] = useState<LiveToolItem[]>([]);
  const [liveEvents, setLiveEvents] = useState<WsServerEvent[]>([]);

  const ancestors = useMemo(
    () => getAncestorChain(nodes, activeSession?.activeNodeId ?? null),
    [nodes, activeSession?.activeNodeId],
  );

  const inspectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedNodeId) ?? null,
    [nodes, selectedNodeId],
  );

  const loadWorkspaceSide = useCallback(async (projectId: string, sessionId?: string) => {
    const [treeRes, artRes] = await Promise.all([
      api.getProjectTree(projectId, sessionId),
      api.listArtifacts(projectId),
    ]);
    setTree(treeRes.tree);
    setArtifacts(artRes.artifacts);
  }, []);

  const loadSession = useCallback(
    async (sessionId: string) => {
      const data = await api.getSessionTree(sessionId);
      setActiveProject(data.project);
      setActiveSession(data.session);
      setNodes(data.nodes);
      const targetSelect = data.session.activeNodeId ?? data.nodes[data.nodes.length - 1]?.id ?? null;
      setSelectedNodeId(targetSelect);
      const chain = getAncestorChain(data.nodes, data.session.activeNodeId);
      setManifest(defaultManifestFor(chain));
      await loadWorkspaceSide(data.project.id, sessionId);
    },
    [loadWorkspaceSide],
  );

  const selectProject = useCallback(
    async (projectId: string) => {
      const sessRes = await api.listSessions(projectId);
      setSessions(sessRes.sessions);
      const targetSess = sessRes.sessions[0];
      if (targetSess) {
        await loadSession(targetSess.id);
      }
    },
    [loadSession],
  );

  useEffect(() => {
    void (async () => {
      try {
        const [setRes, agentRes, projRes] = await Promise.all([
          api.getSettings(),
          api.listAgents(),
          api.listProjects(),
        ]);
        setSettings(setRes);
        setAgents(agentRes.agents);
        setProjects(projRes.projects);
        if (projRes.projects[0]) {
          await selectProject(projRes.projects[0].id);
        }
      } catch (err) {
        setErrorBanner((err as Error).message);
      }
    })();
  }, [selectProject]);

  // Refresh selected node diff & messages
  useEffect(() => {
    if (!activeSession || !selectedNodeId) {
      setDiffs([]);
      setInspectedMessages([]);
      return;
    }
    void (async () => {
      try {
        const [dRes, mRes] = await Promise.all([
          api.getNodeDiff(activeSession.id, selectedNodeId),
          api.getNodeMessages(activeSession.id, selectedNodeId),
        ]);
        setDiffs(dRes.diffs);
        setInspectedMessages(mRes.messages);
      } catch {
        // ignore transient fetch errors
      }
    })();
  }, [activeSession, selectedNodeId, nodes]);

  // Live context preview
  useEffect(() => {
    if (!activeSession) {
      setPreview(null);
      return;
    }
    const timer = setTimeout(() => {
      void api
        .previewContext(activeSession.id, activeSession.activeNodeId, promptText, manifest)
        .then(setPreview)
        .catch(() => undefined);
    }, 180);
    return () => clearTimeout(timer);
  }, [activeSession, manifest, promptText]);

  // WebSocket live updates
  useEffect(() => {
    return connectWs((ev) => {
      if (!activeSession || ev.sessionId !== activeSession.id) return;
      setLiveEvents((prev) => [...prev.slice(-30), ev]);

      if (ev.type === "turn_started") {
        setActiveRunningNodeId(ev.node.id);
        setSelectedNodeId(ev.node.id);
        setLiveStep(null);
        setLiveThinking("");
        setLiveText("");
        setLiveTools([]);
      } else if (ev.type === "step_started") {
        setLiveStep({ step: ev.step, maxSteps: ev.maxSteps });
      } else if (ev.type === "thinking_delta") {
        setLiveThinking((t) => t + ev.delta);
      } else if (ev.type === "assistant_delta") {
        setLiveText((t) => t + ev.delta);
      } else if (ev.type === "tool_start") {
        setLiveTools((prev) => [
          ...prev,
          { toolCallId: ev.toolCallId, toolName: ev.toolName, args: ev.args, done: false },
        ]);
      } else if (ev.type === "tool_end") {
        setLiveTools((prev) =>
          prev.map((t) =>
            t.toolCallId === ev.toolCallId
              ? { ...t, done: true, isError: ev.isError, resultPreview: ev.resultPreview }
              : t,
          ),
        );
      } else if (ev.type === "tree_updated") {
        setNodes(ev.nodes);
        setActiveSession((s) => (s ? { ...s, activeNodeId: ev.activeNodeId } : s));
        const chain = getAncestorChain(ev.nodes, ev.activeNodeId);
        setManifest(defaultManifestFor(chain));
        if (activeProject) {
          void loadWorkspaceSide(activeProject.id, activeSession.id);
        }
      } else if (ev.type === "turn_completed") {
        setActiveRunningNodeId(null);
        setLiveStep(null);
        setSelectedNodeId(ev.node.id);
      } else if (ev.type === "multi_agent_progress") {
        if (ev.phaseStatus === "run_completed") {
          setActiveMultiRun(null);
          if (ev.nodeId) setSelectedNodeId(ev.nodeId);
        } else {
          setActiveMultiRun((prev) => {
            const base: ActiveMultiRunState =
              prev && prev.runId === ev.runId
                ? prev
                : {
                    runId: ev.runId,
                    currentStage: ev.stage,
                    stageStatuses: {
                      requirements: "pending",
                      development: "pending",
                      review: "pending",
                      decision: "pending",
                    },
                    agents: [],
                  };

            const nextStatuses = { ...base.stageStatuses };
            if (ev.phaseStatus === "started") {
              nextStatuses[ev.stage] = "running";
            } else if (ev.phaseStatus === "stage_completed") {
              nextStatuses[ev.stage] = "completed";
            }

            let nextAgents = base.agents;
            if (ev.agentId) {
              const key = `${ev.stage}:${ev.agentId}:${ev.nodeId ?? ""}`;
              const idx = base.agents.findIndex((a) => a.key === key);
              if (ev.phaseStatus === "agent_started" && idx === -1) {
                nextAgents = [
                  ...base.agents,
                  {
                    key,
                    stage: ev.stage,
                    agentId: ev.agentId,
                    agentName: ev.agentName ?? ev.agentId,
                    nodeId: ev.nodeId,
                    status: "running",
                    text: "",
                    message: ev.message,
                  },
                ];
              } else if (idx !== -1) {
                nextAgents = base.agents.map((item, i) => {
                  if (i !== idx) return item;
                  if (ev.phaseStatus === "agent_delta" && ev.delta) {
                    return { ...item, text: (item.text + ev.delta).slice(-4000) };
                  }
                  if (ev.phaseStatus === "agent_completed" || ev.phaseStatus === "agent_failed") {
                    return {
                      ...item,
                      status: ev.phaseStatus === "agent_completed" ? "completed" : "failed",
                      message: ev.message ?? item.message,
                    };
                  }
                  return item;
                });
              }
            }

            return {
              ...base,
              currentStage: ev.stage,
              stageStatuses: nextStatuses,
              agents: nextAgents,
              statusMessage: ev.phaseStatus === "started" ? ev.message : base.statusMessage,
            };
          });
        }
      }
    });
  }, [activeProject, activeSession, loadWorkspaceSide]);

  const handleErrorWrap = async (fn: () => Promise<void>) => {
    setErrorBanner(null);
    try {
      await fn();
    } catch (err) {
      setErrorBanner((err as Error).message);
    }
  };

  return (
    <div className="app-shell">
      <TopBar
        projects={projects}
        activeProject={activeProject}
        sessions={sessions}
        activeSession={activeSession}
        settings={settings}
        agents={agents}
        onSelectProject={(id) => void handleErrorWrap(() => selectProject(id))}
        onImportProject={(rootPath, name) =>
          handleErrorWrap(async () => {
            const res = await api.createProject(rootPath, name);
            const list = await api.listProjects();
            setProjects(list.projects);
            setActiveProject(res.project);
            const sessRes = await api.listSessions(res.project.id);
            setSessions(sessRes.sessions);
            await loadSession(res.session.id);
          })
        }
        onSelectSession={(id) => void handleErrorWrap(() => loadSession(id))}
        onCreateSession={() =>
          handleErrorWrap(async () => {
            if (!activeProject) return;
            const res = await api.createSession(activeProject.id);
            const sessRes = await api.listSessions(activeProject.id);
            setSessions(sessRes.sessions);
            await loadSession(res.session.id);
          })
        }
        onSaveSettings={(next) =>
          handleErrorWrap(async () => {
            const updated = await api.saveSettings(next);
            setSettings(updated);
            const refreshed = await api.listAgents();
            setAgents(refreshed.agents);
          })
        }
        onCreateAgent={(input) =>
          handleErrorWrap(async () => {
            await api.createAgent(input);
            const refreshed = await api.listAgents();
            setAgents(refreshed.agents);
          })
        }
        onUpdateAgent={(id, input) =>
          handleErrorWrap(async () => {
            await api.updateAgent(id, input);
            const refreshed = await api.listAgents();
            setAgents(refreshed.agents);
          })
        }
        onDeleteAgent={(id) =>
          handleErrorWrap(async () => {
            await api.deleteAgent(id);
            const refreshed = await api.listAgents();
            setAgents(refreshed.agents);
          })
        }
        onRefreshAgents={async () => {
          const refreshed = await api.listAgents();
          setAgents(refreshed.agents);
        }}
      />

      {errorBanner && (
        <div
          className="alert-banner alert-danger"
          style={{ margin: "6px 12px 0", display: "flex", justifyContent: "space-between" }}
        >
          <span>{errorBanner}</span>
          <button className="btn btn-xs" onClick={() => setErrorBanner(null)}>
            关闭
          </button>
        </div>
      )}

      <main className="main-grid">
        <SessionTreePane
          nodes={nodes}
          activeNodeId={activeSession?.activeNodeId ?? null}
          selectedNodeId={selectedNodeId}
          onSelectNode={(id) => setSelectedNodeId(id)}
          onCheckout={(targetId) =>
            handleErrorWrap(async () => {
              if (!activeSession) return;
              const res = await api.checkoutNode(activeSession.id, targetId);
              setActiveSession(res.session);
              setNodes(res.nodes);
              setSelectedNodeId(targetId);
              const chain = getAncestorChain(res.nodes, res.session.activeNodeId);
              setManifest(defaultManifestFor(chain));
              if (activeProject) await loadWorkspaceSide(activeProject.id, activeSession.id);
            })
          }
          onFork={(sourceId, branchName) =>
            handleErrorWrap(async () => {
              if (!activeSession) return;
              const res = await api.forkNode(activeSession.id, sourceId, branchName);
              setActiveSession(res.session);
              setNodes(res.nodes);
              setSelectedNodeId(sourceId);
              const chain = getAncestorChain(res.nodes, res.session.activeNodeId);
              setManifest(defaultManifestFor(chain));
            })
          }
          onPromoteCommit={(nodeId, commitMessage) =>
            handleErrorWrap(async () => {
              if (!activeSession) return;
              const res = await api.promoteCommit(activeSession.id, nodeId, commitMessage);
              setErrorBanner(`提交成功 (${res.commitHash.slice(0, 7)})：${res.committedPaths.join(", ")}`);
            })
          }
        />

        <ContextComposerPane
          ancestors={ancestors}
          manifest={manifest}
          onChangeManifest={setManifest}
          preview={preview}
          artifacts={artifacts}
          agents={agents}
          inspectedNode={inspectedNode}
          inspectedMessages={inspectedMessages}
          activeRunningNodeId={activeRunningNodeId}
          activeMultiRun={activeMultiRun}
          liveStep={liveStep}
          liveThinking={liveThinking}
          liveText={liveText}
          liveTools={liveTools}
          liveEvents={liveEvents}
          promptText={promptText}
          onChangePromptText={setPromptText}
          onSendTurn={(agentId) =>
            handleErrorWrap(async () => {
              if (!activeSession || !promptText.trim()) return;
              const text = promptText.trim();
              setPromptText("");
              await api.startTurn(activeSession.id, {
                parentId: activeSession.activeNodeId,
                prompt: text,
                contextManifest: manifest,
                branchName: activeSession.activeBranchName,
                ...(agentId ? { agentId } : {}),
              });
            })
          }
          onStartMultiAgent={(opts) =>
            handleErrorWrap(async () => {
              if (!activeSession || !promptText.trim()) return;
              const text = promptText.trim();
              setPromptText("");
              await api.startMultiAgent(activeSession.id, {
                parentId: activeSession.activeNodeId,
                prompt: text,
                contextManifest: manifest,
                branchName: activeSession.activeBranchName,
                ...opts,
              });
            })
          }
          onAbortMultiAgent={(runId) =>
            handleErrorWrap(async () => {
              if (!activeSession) return;
              await api.abortMultiAgent(activeSession.id, runId);
            })
          }
          onResolveDecision={(input) =>
            handleErrorWrap(async () => {
              if (!activeSession || !activeProject) return;
              const res = await api.resolveDecision(activeSession.id, input);
              setActiveSession(res.session);
              setNodes(res.nodes);
              setSelectedNodeId(res.node.id);
              await loadWorkspaceSide(activeProject.id, activeSession.id);
            })
          }
          onSteerTurn={(msg) =>
            handleErrorWrap(async () => {
              if (!activeSession || !activeRunningNodeId) return;
              await api.steerTurn(activeSession.id, activeRunningNodeId, msg);
            })
          }
          onAbortTurn={() =>
            handleErrorWrap(async () => {
              if (!activeSession || !activeRunningNodeId) return;
              await api.abortTurn(activeSession.id, activeRunningNodeId);
            })
          }
        />

        <ZoneAndDiffPane
          projectId={activeProject?.id ?? null}
          policy={activeProject?.zonePolicy ?? null}
          inspectedNode={inspectedNode}
          diffs={diffs}
          tree={tree}
          artifacts={artifacts}
          onTriggerAiScan={() => {
            if (!activeProject) throw new Error("No active project");
            return api.scanZones(activeProject.id);
          }}
          onUpdatePolicy={(nextPolicy) =>
            handleErrorWrap(async () => {
              if (!activeProject) return;
              const res = await api.updateZones(activeProject.id, nextPolicy);
              setActiveProject(res.project);
              await loadWorkspaceSide(res.project.id, activeSession?.id);
            })
          }
          onHygieneAction={(nodeId, filePath, action) =>
            handleErrorWrap(async () => {
              if (!activeSession || !activeProject) return;
              await api.applyHygiene(activeSession.id, { nodeId, path: filePath, action });
              await loadSession(activeSession.id);
            })
          }
          onReadFile={(relPath) => {
            if (!activeProject) throw new Error("No active project");
            return api.readProjectFile(activeProject.id, relPath);
          }}
          onReadArtifact={(name) => {
            if (!activeProject) throw new Error("No active project");
            return api.readArtifact(activeProject.id, name);
          }}
          onPromoteArtifact={(name, targetRelPath) =>
            handleErrorWrap(async () => {
              if (!activeProject) return;
              await api.promoteArtifact(activeProject.id, name, targetRelPath);
              await loadWorkspaceSide(activeProject.id, activeSession?.id);
            })
          }
        />
      </main>
    </div>
  );
}
