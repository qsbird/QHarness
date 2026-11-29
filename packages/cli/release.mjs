import {build} from "esbuild";
import {cp,mkdir,mkdtemp,rm,writeFile,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
const root=fileURLToPath(new URL("../../",import.meta.url));
const staging=await mkdtemp(path.join(tmpdir(),"qh-release-"));
const out=path.join(root,"dist");
try {
  await mkdir(out,{recursive:true});
  await cp(path.join(root,"packages/cli/bin"),path.join(staging,"bin"),{recursive:true});
  await cp(path.join(root,"packages/cli/src"),path.join(staging,"src"),{recursive:true});
  await cp(path.join(root,"apps/web/dist"),path.join(staging,"web"),{recursive:true});
  await mkdir(path.join(staging,"scripts"),{recursive:true});
  await cp(path.join(root,"packages/server/scripts/document-parser.mjs"),path.join(staging,"scripts/document-parser.mjs"));
  const external=["ws","@earendil-works/pi-ai","htmlparser2","postal-mime","saxes","word-extractor","yauzl"];
  await build({entryPoints:[path.join(root,"packages/server/src/index.ts")],outfile:path.join(staging,"server/index.mjs"),platform:"node",target:"node24",bundle:true,format:"esm",external});
  const lock=JSON.parse(await readFile(path.join(root,"package-lock.json"),"utf8"));
  const dependencies=Object.fromEntries(external.map(name=>[name,lock.packages["node_modules/"+name].version]));
  await writeFile(path.join(staging,"package.json"),JSON.stringify({name:"qharness",version:lock.version,type:"module",engines:{node:">=24"},bin:{qh:"bin/qh.mjs"},dependencies},null,2));
  execFileSync(process.execPath,[process.env.npm_execpath,"pack","--pack-destination",out],{cwd:staging,stdio:"inherit"});
}finally{
  if(path.dirname(staging)===tmpdir()&&path.basename(staging).startsWith("qh-release-"))await rm(staging,{recursive:true,force:true});
}
