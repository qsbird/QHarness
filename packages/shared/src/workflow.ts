export interface WorkflowPreset {
  id: string;
  version: number;
  name: string;
  stages: { id: string; name: string }[];
  guide: string;
  checks?: {name:string;command:string}[];
}
export interface TaskWorkflow {
  preset: WorkflowPreset;
  stageIndex: number;
  statuses: ("pending"|"current"|"completed"|"skipped")[];
  history: {at:number; stageId:string|null; action:string}[];
}
function preset(id:string,name:string,stages:string[],guide:string):WorkflowPreset {
  return {id,version:1,name,stages:stages.map((name,i)=>({id:id+"-"+(i+1),name})),guide};
}
export const builtinPresets:WorkflowPreset[]=[
  preset("feature","指定需求开发",["明确需求","实现","评审","验证"],"确认接口约束和验收条件，再实现、评审并验证改动。"),
  preset("explore","开放性讨论",["梳理问题","探索方案","收敛结论"],"记录假设与分歧，比较备选方案，并保留各方的依据。"),
  preset("bug","Bug 调试修复",["复现","定位","修复","回归"],"保留复现输入，定位原因后做最小修复，再核对原始场景。"),
  preset("cpp-compare","C++ 候选比较",["确认规格","独立实现","盲评","选择候选","验证"],"从同一基线按相同契约实现，运行相同检查后比较候选。"),
];
export function startWorkflow(preset:WorkflowPreset):TaskWorkflow {
  return {preset:structuredClone(preset),stageIndex:0,statuses:preset.stages.map((_,i)=>i===0?"current":"pending"),history:[]};
}
