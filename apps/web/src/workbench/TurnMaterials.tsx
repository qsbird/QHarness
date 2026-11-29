import type { WorkbenchTurnMetadata } from "@qharness/shared";
import { Paperclip } from "lucide-react";

export function TurnMaterials({meta}: {meta?: WorkbenchTurnMetadata}) {
  if (!meta) return null;
  const mode = meta.mode === "agent" && typeof meta.readOnly === "boolean"
    ? meta.readOnly ? "只读提问" : "允许修改"
    : undefined;
  if (!mode && !meta.referenceLabels?.length) return null;
  return <div className="turn-materials" aria-label="本轮模式和引用">
    {mode && <small>{mode}</small>}
    {meta.referenceLabels?.map((label, i) => <span key={i} title={label}>
      <Paperclip size={12}/>{label.replace(/ blob=[0-9a-f]{40,64}$/, "")}
    </span>)}
  </div>;
}
