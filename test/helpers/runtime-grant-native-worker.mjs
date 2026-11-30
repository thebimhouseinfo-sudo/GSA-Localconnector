import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {loadTrustedRegistry} from "../../dist/src/local/grants.js";
import {verifyMacOwner} from "../../dist/src/local/mac-owner.js";
import {bootstrapMcpTools} from "../../dist/src/mcp/runtime-bootstrap.js";

const fixture=process.env.GSA_RUNTIME_GRANT_FIXTURE;
if(!fixture||!path.basename(fixture).startsWith("gsa-runtime-grant-native-")||await fs.realpath(fixture)!==fixture)throw Error("isolated fixture required");
const identity=path.join(fixture,"identity"),owner=await verifyMacOwner(identity);
const url=new URL("../../dist/src/hosts/macos-scoped-files.js",import.meta.url);
const source=await fs.readFile(url,"utf8");
const candidate=await import("data:text/javascript;base64,"+Buffer.from(source.replace("async function constructMacScopedFiles(","export async function constructMacScopedFiles(").replace(/from (["'])(\.[^"']+)\1/g,(_m,q,rel)=>`from ${q}${new URL(rel,url).href}${q}`)).toString("base64"));
const registry=await loadTrustedRegistry(identity);
const loaders={base:(registry,installation,options)=>candidate.constructMacScopedFiles(registry,installation,options,true),directory:async()=>{throw Error("not part of BASE fixture");}};
const {invoke}=await bootstrapMcpTools(registry,identity,identity,owner,undefined,loaders);
const call=async(name,args={})=>JSON.parse((await invoke({name,arguments:args})).content[0].text);
const lease=await call("acquire_control");assert.equal(lease.ok,true);const token=lease.result.control_token;
const write=(name,args)=>call(name,{...args,control_token:token});
const ok=async(name,args)=>{const result=await write(name,args);assert.equal(result.ok,true,JSON.stringify(result));return result.result;};
try{
 const initial=await call("list_workspaces");assert.equal(initial.result[0].file_write_backend_available,true);
 const bound=await ok("bind_workspaces",{roots:[{path:path.join(fixture,"new"),role:"workspace"}]});
 const id=bound[0].workspace_id;assert.equal(bound[0].file_write_state,"BACKEND_AVAILABLE",JSON.stringify(bound));
 for(const p of ["test","test/nested"])await ok("create_directory",{workspace_id:id,path:p});
 await ok("create_file",{workspace_id:id,path:"test/nested/report.txt",content:"native inheritance"});
 await ok("create_file",{workspace_id:"old",path:"still-available.txt",content:"old remains available"});
 await fs.symlink(path.join(fixture,"outside"),path.join(fixture,"new","escape"));
 assert.equal((await write("create_file",{workspace_id:id,path:"escape/forbidden.txt",content:"denied"})).ok,false);
 await assert.rejects(fs.stat(path.join(fixture,"outside","forbidden.txt")),{code:"ENOENT"});
 // Reload the actual checked candidate loader from its authenticated on-disk
 // runtime grant record without signing again.
 const reloaded=await candidate.constructMacScopedFiles(registry,path.join(identity,"scoped-files"),{ownerLockFD:3},true);
 assert.equal(reloaded.workspaceBindingState(id),"CURRENT");
 await ok("unbind_workspace",{workspace_id:id});
 assert.equal((await write("create_directory",{workspace_id:id,path:"revoked"})).ok,false);
 await ok("create_directory",{workspace_id:"old",path:"after-revoke"});
 console.log(JSON.stringify({status:"PASS"}));
}finally{await write("release_control",{});}
