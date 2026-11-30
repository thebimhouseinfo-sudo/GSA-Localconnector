import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";
import {enrollRolesTrustedBatch} from "../src/local/grants.js";
import "./helpers/identity-root.js";

const run=promisify(execFile);
test("actual signed BASE broker provisions a new root and inherits descendant permissions",{
 skip:process.platform!=="darwin"||process.arch!=="arm64"?"macOS ARM64 native signing fixture":false,timeout:180000
},async t=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"gsa-runtime-grant-native-")));
 t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const identity=path.join(root,"identity");
 for(const dir of [identity,path.join(root,"old"),path.join(root,"new"),path.join(root,"outside")])await fs.mkdir(dir,{mode:0o700});
 await fs.writeFile(path.join(root,"outside","canary"),"untouched",{mode:0o600});
 await enrollRolesTrustedBatch([{id:"old",root:path.join(root,"old"),role:"workspace"}],identity);
 const repo=fileURLToPath(new URL("../../",import.meta.url));
 const installer=await import(new URL("scripts/install-mac-scoped-files.mjs","file://"+repo).href);
 const staged=await installer.stageMacScopedFiles(identity);
 // Candidate-only fixture: no qualification is fabricated. The exact compiled
 // native broker, digest, signature and owner verification are exercised.
 const {createHmac}=await import("node:crypto"),manifest=path.join(staged.stage,"install.json");
 const envelope=JSON.parse(await fs.readFile(manifest,"utf8")),proof=JSON.parse(envelope.body);
 proof.runtimeGrants=1;const body=JSON.stringify(proof),key=await fs.readFile(path.join(staged.stage,"proof-key"));
 await fs.writeFile(manifest,JSON.stringify({body,hmac:createHmac("sha256",key).update(body).digest("hex")}));
 await fs.rename(staged.stage,path.join(identity,"scoped-files"));
 const {stdout}=await run("/usr/bin/python3",[path.join(repo,"scripts/macos-owner-launcher.py"),"--identity",identity,"--node",process.execPath,"--entry",path.join(repo,"test/helpers/runtime-grant-native-worker.mjs")],{
  env:{...process.env,GSA_RUNTIME_GRANT_FIXTURE:root},timeout:140000,maxBuffer:1024*1024
 });
 assert.equal(JSON.parse(stdout.trim().split("\n").at(-1)!).status,"PASS");
 assert.equal(await fs.readFile(path.join(root,"new","test","nested","report.txt"),"utf8"),"native inheritance");
 assert.equal(await fs.readFile(path.join(root,"outside","canary"),"utf8"),"untouched");
});
