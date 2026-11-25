#!/usr/bin/env node
import {createInterface} from "node:readline/promises";
import {execute,help} from "../src/commands.mjs";
import {connect,parse,show,Failure,get,project} from "../src/client.mjs";
async function terminal(flags){
  if(!process.stdin.isTTY||flags["no-input"])throw new Failure(3,"需要命令或交互式终端。使用 qh help 查看命令。");
  const prompt=createInterface({input:process.stdin,output:process.stdout});
  const proj=await project(flags.project), task=flags.task??proj.activeSessionId;
  if(!task)throw new Failure(3,"请先运行 qh task new 创建任务");
  let dual=false,models=flags.models, selected=task;
  console.log(proj.name+" · "+task+"  /help  /exit");
  try{for(;;){
    const line=(await prompt.question(dual?"A+B › ":"qh › ")).trim();if(!line)continue;
    if(line==="/quit"||line==="/exit")break;
    try{
      const [verb,...tail]=line.split(/\s+/),local={...flags,task:selected};
      if(verb==="/discuss"&&tail.length===0){dual=!dual;console.log(dual?"本轮将并行讨论":"已恢复单模型");continue;}
      if(verb==="/discuss"||dual&&line[0]!=="/"){
        if(!models){const {agents}=await get("agents");console.log(agents.filter(a=>a.enabled).map(a=>a.id+"  "+a.name).join("\n"));models=(await prompt.question("选择两位模型（ID,ID） › ")).trim();}
        const out=await execute(["discuss","run",selected],{...local,models,text:verb==="/discuss"?tail.join(" "):line,detach:true});dual=false;
        let d;do{d=await execute(["discuss","show",selected,out.nodeId],local);if(["draft","cross"].includes(d.phase))await new Promise(r=>setTimeout(r,300));}while(["draft","cross"].includes(d.phase));
        show(d,false);if(d.phase==="ready"){const choice=(await prompt.question("采纳 A / B / A+B，回车直接继续 › ")).trim().toUpperCase();if(choice)show(await execute(["discuss","choose",selected,out.nodeId,choice],local),false);}continue;
      }
      if(line[0]!=="/"){show(await execute(["task","continue",selected],{...local,text:line}),false);continue;}
      const command=parse([verb.slice(1),...tail]);
      const out=await execute(command.args,{...local,...command.flags});show(out,false);
      if(out?.session?.id)selected=out.session.id;
      if(out?.operationId&&out.status!=="applied"&&(!out.conflicts||!out.conflicts.length)){
        if((await prompt.question("应用此预览？[y/N] ")).trim().toLowerCase()==="y")show(await execute(["apply",out.operationId],local),false);
      }
    }catch(e){console.error(e.message);}
  }}finally{prompt.close();}
}
try{
  if(Number(process.versions.node.split(".")[0])<24)throw new Failure(1,"QHarness 需要 Node.js 24 或更新版本");
  const {args,flags}=parse(process.argv.slice(2));
  if(args[0]==="help"||flags.help){console.log(help);}else{
    await connect();
    if(!args.length)await terminal(flags);else{
      const value=await execute(args,flags);
      if(!flags.json&&args[0]==="tree")console.log(value.nodes.map((n,i)=>String(i+1).padStart(3)+" "+(n.id===value.session.activeNodeId?"*":" ")+n.branchName+"  "+(n.userPrompt.split("\n")[0]||n.kind)+"  "+n.id).join("\n"));
      else show(value,flags.json);
    }
  }
}catch(e){
  const code=e instanceof Failure?e.code:1;
  if (process.argv.includes("--json")) console.error(JSON.stringify({error:e.message,code,details:e.details}));
  else console.error(e.message);
  process.exitCode=code;
}
