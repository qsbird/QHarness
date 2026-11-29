/** Browser acceptance against a disposable project and a deterministic tool-calling model. */
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createQHarnessServer } from "../dist/index.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const modulePath = process.env.QHARNESS_PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(path.resolve(modulePath)).href : "playwright");
const temporary = await realpath(os.tmpdir());
const dir = await mkdtemp(path.join(temporary, "qh-dev-flow-"));
const project = path.join(dir, "calculator");
const filename = "src/calculator.cpp";
const firstLine = "  return a + b; // summed inputs";
const acceptedLine = "  return a + b; // sum of both operands";
let initial, browser, app, page;
const documentCalls = [];

function runtime(modelId) {
  const cost = {input:0,output:0,cacheRead:0,cacheWrite:0};
  const model = {id:modelId,name:modelId,api:"openai-completions",provider:"openai-compatible",
    input:["text"],reasoning:false,contextWindow:32000,maxTokens:2048,cost};
  return {model, completeText:async () => "ok", streamFn:(_model,context) => {
    const last=context.messages.at(-1);
    if (typeof last?.content === "string" && last.content.includes("document-import-fixture")) {
      documentCalls.push({modelId, prompt:last.content});
    }
    const stream = new AssistantMessageEventStream();
    const hasTools = context.tools?.some(t=>t.name==="write_file");
    let part;
    if(hasTools && last?.role==="user") {
      part={type:"toolCall",id:"fixture-write",name:"write_file",arguments:{
        path:filename,content:initial.replace("  return a + b;",firstLine),
      }};
    } else if(last?.role==="toolResult") {
      assert.equal(last.isError,false);
      part={type:"text",text:"Updated the addition comment."};
    } else if (String(last?.content).includes("仅替换选中行")) {
      part={type:"text",text:JSON.stringify({replacement:acceptedLine,reason:"Clarified the explanation."})};
    } else {
      part={type:"text",text:"Both input operands contribute to the sum."};
    }
    const reason = part.type==="toolCall" ? "toolUse" : "stop";
    const message = {role:"assistant", api:model.api,provider:model.provider,model:model.id,
      timestamp:Date.now(),stopReason:reason,content:[part],
      usage:{input:2,output:2,totalTokens:4,cacheRead:0,cacheWrite:0,cost:{...cost,total:0}}};
    queueMicrotask(()=>{
      stream.push({type:"start",partial:message});
      stream.push({type:"done",reason,message});
      stream.end();
    });
    return stream;
  }};
}

try {
  await cp(path.join(root,"fixtures/sample-cpp-cmake"),project,{recursive:true});
  const source=path.join(project,filename);
  initial=await readFile(source,"utf8");
  app=createQHarnessServer({dataDir:path.join(dir,"data"),webDistDir:path.join(root,"apps/web/dist"),
    modelFactory:{createRuntime:()=>runtime("default-fixture"),createAgentRuntime:p=>runtime(p.modelId)},
    oauthFetch:async()=>Response.json({models:[]})});
  app.service.createAgent({name:"fixture-one",modelId:"fixture-one",provider:"openai-compatible",
    baseUrl:"http://localhost",enabled:true,thinkingEnabled:false});
  const {url}=await app.listen(0);
  browser=await chromium.launch({headless:true,executablePath:process.env.QHARNESS_BROWSER_EXECUTABLE || undefined});
  page=await browser.newPage({viewport:{width:1400,height:900}});
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.setDefaultTimeout(12000);
  await page.goto(url);
  await page.getByLabel("工程目录").fill(project);
  await page.getByRole("button",{name:"确认导入"}).click();
  await page.waitForURL("**/?session=*");
  const sessionId=new URL(page.url()).searchParams.get("session");
  await page.getByRole("button",{name:"工程与模型"}).click();
  const settings=page.getByRole("dialog",{name:"工程与模型"});
  await settings.getByRole("tab",{name:"模型"}).click();
  await settings.getByRole("button",{name:"新建连接"}).click();
  await settings.getByLabel("Provider 类型").selectOption("openai-compatible");
  await settings.getByLabel("Model ID",{exact:true}).fill("fixture-two");
  await settings.getByLabel("Base URL",{exact:true}).fill("http://localhost");
  await settings.getByRole("button",{name:"保存连接"}).click();
  await settings.getByRole("checkbox",{name:"fixture-two"}).waitFor();
  await settings.getByRole("button",{name:"关闭弹窗"}).click();
  const picker=page.getByRole("combobox",{name:"回复模型"});
  await picker.selectOption({label:"fixture-two"});
  const input=page.getByRole("textbox",{name:"对话输入框"});
  const send=async text=>{
    await input.fill(text);
    await page.getByRole("button",{name:"发送消息",exact:true}).click();
  };
  await page.getByLabel("本轮工作模式").selectOption("write");
  await send("Add an explanatory comment to Calculator::add.");
  const row=page.getByRole("button",{name:/新行 .*summed inputs/});
  await row.click();
  assert.equal(await readFile(source,"utf8"),initial);
  await send("Explain the selected line.");
  await page.getByText("Both input operands contribute to the sum.",{exact:true}).first().waitFor();
  await page.getByRole("button",{name:"小改",exact:true}).click();
  await send("Clarify this comment.");
  await page.getByRole("button",{name:"接受小改"}).click();
  await page.getByText("已接受小改",{exact:true}).waitFor();
  assert.equal(await readFile(source,"utf8"),initial);
  await page.getByRole("button",{name:/^本轮变更/}).click();
  await page.getByRole("button",{name:"预览写回工程"}).click();
  const writeback=page.getByRole("dialog",{name:"应用到工程"});
  await writeback.getByText(project,{exact:true}).waitFor();
  await writeback.locator('[data-diff-path="src/calculator.cpp"]').waitFor();
  assert.ok((await writeback.innerText()).includes("sum of both operands"));
  assert.equal(await readFile(source,"utf8"),initial);
  await writeback.getByRole("button",{name:"确认应用"}).click();
  await writeback.waitFor({state:"hidden"});
  assert.equal((await readFile(source,"utf8")).replaceAll("\r\n","\n"),
    initial.replace("  return a + b;",acceptedLine).replaceAll("\r\n","\n"));
  await page.reload();
  const snapshot=app.service.getSessionTree(sessionId);
  for(const node of snapshot.nodes.filter(n=>n.kind==="agent_turn")){
    await page.locator('[data-node="'+node.id+'"]').waitFor();
  }
  const turns=snapshot.nodes.filter(n=>n.kind==="agent_turn");
  assert.equal(turns.length,3);
  assert.ok(turns.every(n=>n.status==="completed" && n.agentName==="fixture-two"));
  assert.equal(turns[1].contextManifest.turn.anchor.originNodeId,turns[0].id);
  assert.equal(turns[2].contextManifest.turn.mode,"edit_proposal");
  assert.equal(await picker.locator("option:checked").textContent(),"fixture-two");
  if (process.platform === "win32") {
    const {session} = await app.service.createSession(snapshot.session.projectId, "Document discussion");
    await page.goto(new URL("/?session=" + session.id, url).href);
    const first = path.join(dir, "甲 requirement.doc"), second = path.join(dir, "乙 requirement.doc");
    const a = "Document requirement alpha 071", b = "Document requirement beta 092";
    const html = text => "<html><body><p>" + text + "</p></body></html>";
    await writeFile(first, html(a));
    const prompt = 'document-import-fixture 请比较 "' + first + '" 和 “' + second + '”';
    const sendButton = page.getByRole("button",{name:"发送消息",exact:true});
    const confirm = page.getByRole("region",{name:"本轮文档确认"});
    const onlyText = page.getByRole("button",{name:"仅发送路径文字",exact:true});
    await input.fill(prompt);
    assert.equal(await confirm.getByRole("listitem").count(),2);
    assert.equal(await sendButton.isDisabled(),true);
    await input.press("Control+Enter");
    assert.equal(app.service.getSessionTree(session.id).nodes.length,1);
    await onlyText.click();
    assert.equal(await sendButton.isEnabled(),true);
    await page.getByRole("button",{name:"重新选择",exact:true}).click();
    await input.fill("/discuss " + prompt);
    assert.equal(await confirm.getByRole("listitem").count(),2);
    assert.equal(await sendButton.isDisabled(),true);
    await input.press("Control+Enter");
    assert.equal(app.service.getSessionTree(session.id).nodes.length,1);
    await onlyText.click();
    assert.equal(await sendButton.isEnabled(),true);
    await page.getByRole("button",{name:"重新选择",exact:true}).click();
    const load = page.getByRole("button",{name:"读取文件并加入本轮"});
    await load.click();
    await page.getByRole("alert").filter({hasText:"找不到该文件"}).waitFor();
    assert.equal(await confirm.getByRole("listitem").count(),1);
    assert.equal(await page.getByRole("button",{name:first,exact:true}).count(),1);
    assert.equal(await sendButton.isDisabled(),true);
    assert.equal(await input.inputValue(),"/discuss " + prompt);
    await writeFile(second,html(b));
    await load.click();
    await confirm.waitFor({state:"hidden"});
    const uploaded = {name:"supplement.txt", mimeType:"text/plain", buffer:Buffer.from("Manual selection 124")};
    const fileInput = page.getByLabel("选择本机文档");
    await fileInput.setInputFiles(uploaded);
    const chip = page.getByRole("button",{name:uploaded.name,exact:true});
    await chip.waitFor();
    await fileInput.setInputFiles(uploaded);
    await page.waitForFunction(() => !document.querySelector('[aria-label="发送消息"]').disabled);
    assert.equal(await chip.count(),1);
    await chip.click();
    assert.equal(await page.getByRole("textbox",{name:"资料文本"}).inputValue(),"Manual selection 124");
    await page.getByRole("button",{name:"关闭引用面板"}).click();
    await input.press("Control+Enter");
    const reopen = page.getByRole("button",{name:"用原问题新开讨论",exact:true});
    await reopen.waitFor();
    assert.equal(documentCalls.length,4);
    const drafts = documentCalls.filter(call => !call.prompt.includes("=== 两份独立初答"));
    assert.deepEqual(drafts.map(call=>call.modelId).sort(), ["fixture-one","fixture-two"]);
    assert.equal(drafts[0].prompt,drafts[1].prompt);
    for (const body of [a,b,"Manual selection 124"]) assert.ok(drafts[0].prompt.includes(body));
    const completed = app.service.getSessionTree(session.id).nodes.find(n => n.userPrompt === prompt);
    assert.equal(completed.status,"completed");
    assert.deepEqual(completed.contextManifest.turn.referenceLabels,[first,second,uploaded.name]);
    await input.fill("Preserve my unsent question");
    await reopen.click();
    assert.equal(await input.inputValue(),"Preserve my unsent question\n\n" + prompt);
    assert.equal(await page.getByRole("switch",{name:"本轮双模型讨论"}).getAttribute("aria-checked"),"true");
    assert.equal(await confirm.getByRole("listitem").count(),2);
    assert.equal(app.service.getSessionTree(session.id).nodes.length,2);
    await onlyText.click();
    await sendButton.click();
    await page.waitForFunction(() => !document.querySelector('[aria-label="对话输入框"]')?.value);
    assert.equal(app.service.getSessionTree(session.id).nodes.length,3);
    console.log("Verified two explicit path imports, partial failure recovery, native file selection, frozen model inputs, and discussion reopening.");
  }
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({import:true,configuredModel:"fixture-two",turns:turns.length,lineReview:true,proposal:true,writeback:true,reopenedTree:true}));
} catch (error) {
  if(page) console.error("Browser state:",(await page.locator("body").innerText().catch(()=>"")).slice(-2400));
  throw error;
} finally {
  await browser?.close();
  await app?.close();
  if(path.dirname(await realpath(dir))===temporary && path.basename(dir).startsWith("qh-dev-flow-"))
    await rm(dir,{recursive:true,force:true});
}
