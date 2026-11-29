import { useId, useState, type KeyboardEvent } from "react";
import { Cpu, FolderGit2, Settings2 } from "lucide-react";
import type { ProjectRecord } from "@qharness/shared";
import { Dialog } from "./Dialogs";
import { ModelSettings } from "./ModelSettings";
import { ProjectSettings } from "./ProjectSettings";
import "./settings-dialog.css";

const sections = [
  {id: "project", title: "工程", icon: FolderGit2},
  {id: "models", title: "模型", icon: Cpu},
] as const;
type Section = typeof sections[number]["id"];

interface Props {
  project?: ProjectRecord;
  initialSection?: Section;
  onOpenTask: (id: string) => void;
  onModelsChanged: () => void;
  close: () => void;
}

export function SettingsDialog({initialSection = "project", project, onOpenTask, onModelsChanged, close}: Props) {
  const id = useId();
  const [section, setSection] = useState<Section>(initialSection);
  const [openedModels, setOpenedModels] = useState(initialSection === "models");
  function select(next: Section) {
    if (next === "models") setOpenedModels(true);
    setSection(next);
  }
  function moveFocus(event: KeyboardEvent<HTMLButtonElement>) {
    let next: Section;
    switch (event.key) {
      case "Home": next = "project"; break;
      case "End": next = "models"; break;
      case "ArrowLeft":
      case "ArrowRight": next = section === "project" ? "models" : "project"; break;
      default: return;
    }
    event.preventDefault();
    select(next);
    document.getElementById(id + "-tab-" + next)?.focus();
  }
  return (
    <Dialog title="工程与模型" icon={<Settings2 size={19}/>} close={close} className="settings-dialog">
      <div className="settings-tabs" role="tablist" aria-label="设置类别">
        {sections.map(({id: key, title, icon: Icon}) => (
          <button key={key} type="button" id={id + "-tab-" + key} role="tab"
            aria-selected={section === key} aria-controls={id + "-panel-" + key}
            tabIndex={section === key ? 0 : -1} onClick={() => select(key)} onKeyDown={moveFocus}>
            <Icon size={16}/>{title}
          </button>
        ))}
      </div>
      <div className="settings-pane" id={id + "-panel-project"} role="tabpanel"
        aria-labelledby={id + "-tab-project"} hidden={section !== "project"}>
        <ProjectSettings initialProject={project} onOpenTask={onOpenTask}/>
      </div>
      <div className="settings-pane" id={id + "-panel-models"} role="tabpanel"
        aria-labelledby={id + "-tab-models"} hidden={section !== "models"}>
        {openedModels && <ModelSettings onModelsChanged={onModelsChanged}/>}
      </div>
    </Dialog>
  );
}
