import fs from "node:fs/promises";
import {normalizedStrippedMacFileCode} from "./macos-file-code.js";
import {requireMacFileBuild,requireMacFileEvidence} from "./macos-file-evidence.js";
import {constants} from "node:fs";
import path from "node:path";
import os from "node:os";
import {isDeepStrictEqual} from "node:util";
import {spawn} from "node:child_process";
import {createHash,createHmac,timingSafeEqual} from "node:crypto";
import type {NativeScopedFiles,ScopedFileRef} from "../core/native-io.js";
import type {WorkspaceRegistry} from "../core/workspace.js";
import type {WorkspaceGrant,WorkspacePermission} from "../core/contracts.js";
import {validateWorkspaceRelative} from "../core/workspace-path.js";
import {identityDirectory} from "../local/identity.js";
import {verifyMacOwner} from "../local/mac-owner.js";
import {runtimeGrantDirectory} from "./macos-runtime-grant.js";
import {MAC_FILE_RECOVERY_ACTIVATION_BLOCKED} from "./macos-file-recovery.js";
import {requireMacRecoveryQualification} from "./macos-recovery-evidence.js";
import {loadCheckedMacRecoveryInstallation} from "./macos-recovery-installation.js";
import type {NativeRecoverableFileMutations,NativeFileOperation} from "../core/native-io.js";

const MAX=8*1024*1024;
const MAX_DIFF_BYTES=1_048_576;
export interface MacNonGitTextDiff {
 readonly before_sha256:string;readonly after_sha256:string;
 readonly changed:boolean;readonly patch:string;
}
/** Pure bounded comparator; caller must supply a previously captured baseline.
 * Non-Git files have no implicit historical snapshot. Never fake a baseline. */
export function diffCapturedMacText(before:Uint8Array,after:Uint8Array):MacNonGitTextDiff {
 if(!(before instanceof Uint8Array)||!(after instanceof Uint8Array)||before.byteLength>MAX_DIFF_BYTES||after.byteLength>MAX_DIFF_BYTES)throw Error("DIFF_LIMIT_EXCEEDED");
 const decoder=new TextDecoder("utf-8",{fatal:true});
 let oldText:string,newText:string;
 try{oldText=decoder.decode(before);newText=decoder.decode(after);}catch{throw Error("NON_TEXT_DIFF_UNSUPPORTED");}
 if(oldText.includes("\0")||newText.includes("\0"))throw Error("NON_TEXT_DIFF_UNSUPPORTED");
 const oldHash=sha(before),newHash=sha(after);
 if(oldHash===newHash)return Object.freeze({before_sha256:oldHash,after_sha256:newHash,changed:false,patch:""});
 const previous=oldText.split("\n"),next=newText.split("\n");
 let prefix=0;
 while(prefix<previous.length&&prefix<next.length&&previous[prefix]===next[prefix])prefix++;
 let oldEnd=previous.length,newEnd=next.length;
 while(oldEnd>prefix&&newEnd>prefix&&previous[oldEnd-1]===next[newEnd-1]){oldEnd--;newEnd--;}
 const removed=previous.slice(prefix,oldEnd),added=next.slice(prefix,newEnd);
 const patch=`@@ -${prefix+1},${removed.length} +${prefix+1},${added.length} @@\n`+removed.map(line=>"-"+line+"\n").join("")+added.map(line=>"+"+line+"\n").join("");
 return Object.freeze({before_sha256:oldHash,after_sha256:newHash,changed:true,patch});
}
const sha=(data:Uint8Array|string)=>createHash("sha256").update(data).digest("hex");
function blocked(message:string):never {throw Object.assign(Error(message),{code:"SECURITY_BLOCKED"});}
async function protectedRead(file:string,max:number):Promise<Buffer>{
 const before=await fs.lstat(file);
 if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||![0,process.getuid?.()].includes(before.uid)||(before.mode&0o077)!==0||before.size>max)blocked("Unsafe scoped file installation");
 const fd=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{const opened=await fd.stat();if(opened.dev!==before.dev||opened.ino!==before.ino)blocked("Installation changed");const bytes=Buffer.alloc(before.size+1);let pos=0;while(pos<bytes.length){const r=await fd.read(bytes,pos,bytes.length-pos,pos);if(!r.bytesRead)break;pos+=r.bytesRead;}const after=await fd.stat();if(pos!==before.size||after.ctimeMs!==before.ctimeMs||after.mtimeMs!==before.mtimeMs)blocked("Installation changed");return bytes.subarray(0,pos);}finally{await fd.close();}
}
/** One loader-owned normalization path for BASE and recovery binaries. */
async function normalizedCodeSha256(binary:string):Promise<string>{
 const bytes=await protectedRead(binary,16*1024*1024);
 const scratch=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"gsa-file-code-"))),copy=path.join(scratch,"broker");await fs.chmod(scratch,0o700);
 try{
  await fs.writeFile(copy,bytes,{flag:"wx",mode:0o700});
  await command("/usr/bin/codesign",["--remove-signature",copy],"",65536);
  return sha(normalizedStrippedMacFileCode(await protectedRead(copy,16*1024*1024)));
 }finally{await fs.unlink(copy).catch(()=>{});await fs.rmdir(scratch);}
}
async function protectedDirectory(dir:string){const st=await fs.lstat(dir);if(!st.isDirectory()||st.isSymbolicLink()||![0,process.getuid?.()].includes(st.uid)||(st.mode&0o777)!==0o700||await fs.realpath(dir)!==dir)blocked("Unsafe scoped files directory");}
/** Physical two-way separation from every currently selected project root. */
export async function assertMacFileInstallationSeparated(registry:WorkspaceRegistry,installationRoot:string):Promise<readonly WorkspaceGrant[]>{
 const selected=registry.list();
 async function ancestry(root:string,privateRoot=false){
  if(!path.isAbsolute(root)||path.normalize(root)!==root||root==="/"||root.includes("\0")||root.length>4096||await fs.realpath(root)!==root)blocked("Unsafe scoped file installation ancestry");
  const uid=process.getuid?.();if(uid===undefined)blocked("Unsafe scoped file installation owner");
  const dirs:string[]=[];for(let p=root;;p=path.dirname(p)){dirs.unshift(p);if(p===path.dirname(p))break;}
  const chain:Array<{device:string;inode:string}>=[];
  for(const dir of dirs){const st=await fs.lstat(dir,{bigint:true});if(!st.isDirectory()||st.isSymbolicLink())blocked("Unsafe scoped file installation ancestry");
   if(privateRoot&&(![0n,BigInt(uid)].includes(st.uid)||((st.mode&0o022n)!==0n&&!(st.uid===0n&&(st.mode&0o1000n)!==0n))))blocked("Unsafe scoped file installation ancestry");
   if(privateRoot&&dir===root&&(st.uid!==BigInt(uid)||(st.mode&0o777n)!==0o700n))blocked("Unsafe scoped file installation directory");
   chain.push({device:String(st.dev),inode:String(st.ino)});
  }
  return chain;
 }
 const installation=await ancestry(installationRoot,true),protectedRoot=installation.at(-1)!;
 for(const grant of selected){const chain=await ancestry(grant.canonicalRoot),root=chain.at(-1)!;
  if(!isDeepStrictEqual(root,grant.rootIdentity))blocked("Scoped file root changed");
  if(chain.some(value=>isDeepStrictEqual(value,protectedRoot))||installation.some(value=>isDeepStrictEqual(value,root)))blocked("Scoped file installation overlaps a selected project root");
 }
 if(!isDeepStrictEqual(registry.list(),selected))blocked("Scoped file roots changed during installation check");
 return selected;
}
async function command(executable:string,args:string[],input:string,max:number,ownerLockFD?:3):Promise<Buffer>{
 return new Promise((resolve,reject)=>{
  const child=spawn(executable,args,{shell:false,env:{PATH:"/usr/bin:/bin",HOME:"/var/empty",LANG:"C",TMPDIR:"/private/tmp"},stdio:ownerLockFD===undefined?["pipe","pipe","pipe"]:["pipe","pipe","pipe",ownerLockFD]});
  const {stdin,stdout,stderr}=child;
  if(!stdin||!stdout||!stderr){child.kill("SIGKILL");reject(Error("MUTATION_OUTCOME_UNKNOWN: helper pipes unavailable"));return;}
  let output=Buffer.alloc(0),diagnostics=0,error:Error|undefined;const abort=(reason:string)=>{error=Error(reason);child.kill("SIGKILL");};const timer=setTimeout(()=>abort("MUTATION_OUTCOME_UNKNOWN: helper timeout"),15000);
  stdout.on("data",(b:Buffer)=>{if(output.length+b.length>max)abort("MUTATION_OUTCOME_UNKNOWN: output limit");else output=Buffer.concat([output,b]);});stderr.on("data",(b:Buffer)=>{diagnostics+=b.length;if(diagnostics>65536)abort("Helper diagnostics limit");});child.on("error",e=>{error=e;});stdin.on("error",()=>{});child.on("close",code=>{clearTimeout(timer);if(error||code!==0)reject(error??Error("MUTATION_OUTCOME_UNKNOWN: helper failed"));else resolve(output);});stdin.end(input);
 });
}
type RecoveryBinding={root:string;rootIdentity:{device:string;inode:string};artifacts:Record<string,string>;code_sha256:string};
type Bound={id:string;root:string;rootIdentity:{device:string;inode:string};revision:number;role:"workspace"|"reference";artifacts:Record<string,string>;presign_sha256:string;code_sha256:string;recovery?:RecoveryBinding};
export interface MacScopedFilesOptions {
 ownerLockFD?:3;
 authorize?:(workspaceId:string,permission:WorkspacePermission)=>Promise<void>;
 /** IDs explicitly selected by a successful controller bind or the durable
  * registry of a verified owner during startup. */
 provisionRuntimeGrants?:readonly string[];
 /** Startup performs private provisioning, not workspace I/O. */
 authorizeStartupProvision?:(workspaceId:string,permission:WorkspacePermission)=>Promise<void>;
}
/** Host-only proposed extension; not in shared MCP catalog and not automatically active. */
export interface MacScopedNativeFiles extends NativeScopedFiles {
 renameDirectoryExclusive(source:ScopedFileRef,destination:ScopedFileRef):Promise<void>;
 diffNonGitText(ref:ScopedFileRef,capturedBaseline:Uint8Array):Promise<MacNonGitTextDiff>;
}
/** This is only the outer ELIGIBILITY check, never the native authority.
 * The exact independently pinned native report must match this Darwin kernel.
 * Actual activation still requires the signed per-root RecoveryBroker apps,
 * current workspace identities/revisions, owner FD3, private journal and
 * successful loadCheckedMacRecoveryInstallation. BASE-only remains disabled.
 */
export function macFileRecoveryActivation(report?:Uint8Array,build?:unknown):Readonly<{available:boolean;reason:string}>{
 if(!report||process.platform!=="darwin"||process.arch!=="arm64")
  return Object.freeze({available:false,reason:MAC_FILE_RECOVERY_ACTIVATION_BLOCKED});
 try{
  const proof=requireMacRecoveryQualification(report,build);
  if(proof.host_release!==os.release()||proof.arch!==process.arch)throw Error("HOST_MISMATCH");
  return Object.freeze({available:true,reason:"Eligible for checked signed recovery installation"});
 }catch{return Object.freeze({available:false,reason:MAC_FILE_RECOVERY_ACTIVATION_BLOCKED});}
}
/** Fixed-operation host I/O only. App Sandbox never authorizes a host shell.
 * Compare-and-mutate operations fail closed: APFS provides no content CAS primitive.
 */
export async function loadMacScopedFiles(registry:WorkspaceRegistry,installationRoot=path.join(identityDirectory(),"scoped-files"),options:MacScopedFilesOptions={}):Promise<NativeScopedFiles>{
 return constructMacScopedFiles(registry,installationRoot,options);
}
// Candidate construction is unexported. Native fixtures expose only a temporary
// module copy; runtime callers always require completed evidence.
async function constructMacScopedFiles(registry:WorkspaceRegistry,installationRoot:string,options:MacScopedFilesOptions={},candidate=false):Promise<MacScopedNativeFiles>{
 if(process.platform!=="darwin")blocked("macOS scoped files unavailable on this platform");
 await assertMacFileInstallationSeparated(registry,installationRoot);
 await protectedDirectory(installationRoot);
 const key=await protectedRead(path.join(installationRoot,"proof-key"),32);if(key.length!==32)blocked("Invalid scoped file proof key");
 const envelope=JSON.parse((await protectedRead(path.join(installationRoot,"install.json"),1024*1024)).toString());
 if(typeof envelope.body!=="string"||typeof envelope.hmac!=="string"||!/^[a-f0-9]{64}$/.test(envelope.hmac)||!timingSafeEqual(createHmac("sha256",key).update(envelope.body).digest(),Buffer.from(envelope.hmac,"hex")))blocked("Invalid scoped file proof");
 const proof=JSON.parse(envelope.body);
 if(proof.format!=="gsa-scoped-files-v2"||proof.hostRelease!==os.release()||proof.arch!==process.arch||!Array.isArray(proof.grants))blocked("Invalid scoped file binding");
 requireMacFileBuild(proof.build);
 if(proof.build.hostRelease!==proof.hostRelease||proof.build.arch!==proof.arch)blocked("Invalid release host binding");
 if(!candidate)requireMacFileEvidence(proof.evidence,proof.build);
 const runtimeEnabled=proof.runtimeGrants===1;
 if(!runtimeEnabled&&proof.grants.length!==registry.list().length)blocked("Scoped file grant set changed");
 // Authenticate the original installation and immutable release, but authorize
 // each root independently. Descendants are resolved by the native broker.
 const roleOf=(grant:WorkspaceGrant)=>grant.role??(grant.permissions.includes("write")?"workspace":"reference");
 const matches=(bound:Bound|undefined,grant:WorkspaceGrant):boolean=>!!bound&&bound.id===grant.id&&bound.root===grant.canonicalRoot&&bound.revision===grant.revision&&bound.role===roleOf(grant)&&bound.rootIdentity.device===grant.rootIdentity.device&&bound.rootIdentity.inode===grant.rootIdentity.inode;
 const validateBound=(b:Bound)=>{
  if(!b||typeof b.id!=="string"||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(b.id)||!b.artifacts||typeof b.root!=="string"||!b.rootIdentity||b.presign_sha256!==proof.build.release_sha256||b.code_sha256!==proof.build.code_sha256||!Number.isSafeInteger(b.revision)||b.revision<1||!["workspace","reference"].includes(b.role))blocked("Invalid grant binding");
 };
 const originalBindings=new Map<string,Bound>(),bindings=new Map<string,Bound>(),bindingDirectories=new Map<string,string>();
 for(const b of proof.grants as Bound[]){validateBound(b);if(originalBindings.has(b.id))blocked("Invalid duplicate grant binding");originalBindings.set(b.id,b);}
 // Historical recovery storage is private even when its workspace is revoked.
 // Enrolling a new root must not expose retained recovery captures.
 const protectRecoveryRoots=async()=>{
  for(const b of proof.grants){
   if(!b.recovery)continue;
   if(typeof b.recovery.root!=="string"||!b.recovery.rootIdentity)blocked("Invalid protected recovery root");
   await assertMacFileInstallationSeparated(registry,b.recovery.root);
   const st=await fs.lstat(b.recovery.root,{bigint:true});
   if(String(st.dev)!==b.recovery.rootIdentity.device||String(st.ino)!==b.recovery.rootIdentity.inode)blocked("Protected recovery root changed");
  }
 };
 if(runtimeEnabled)await protectRecoveryRoots();
 const runtimeRoot=path.join(installationRoot,".runtime-grants-v1");
 const selectedForProvision=new Set(runtimeEnabled?options.provisionRuntimeGrants??[]:[]);
 const runtimeDirectory=(grant:WorkspaceGrant)=>runtimeGrantDirectory(installationRoot,grant);
 const exists=async(p:string)=>{try{await fs.lstat(p);return true;}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return false;throw error;}};
 const grantSyncRequired=():never=>{throw Object.assign(Error("Signed runtime workspace grant is not ready; inspect or explicitly rebind the workspace"),{code:"FILE_GRANT_SYNC_REQUIRED"});};
 const bindingState=(id:string):"CURRENT"|"PENDING_RUNTIME_GRANT"=>{
  const grant=registry.get(id);return grant&&matches(bindings.get(id),grant)?"CURRENT":"PENDING_RUNTIME_GRANT";
 };
 async function readRuntimeBinding(grant:WorkspaceGrant,dir:string):Promise<Bound>{
  await protectedDirectory(runtimeRoot);await protectedDirectory(dir);
  const record=JSON.parse((await protectedRead(path.join(dir,"binding.json"),65536)).toString());
  if(typeof record.body!=="string"||typeof record.hmac!=="string"||!/^[a-f0-9]{64}$/.test(record.hmac)||!timingSafeEqual(createHmac("sha256",key).update(record.body).digest(),Buffer.from(record.hmac,"hex")))blocked("Invalid runtime grant proof");
  const value=JSON.parse(record.body);
  if(value.format!=="gsa-runtime-root-v1"||value.release_sha256!==proof.build.release_sha256||value.code_sha256!==proof.build.code_sha256)blocked("Runtime grant release differs");
  const bound=value.binding as Bound;validateBound(bound);if(!matches(bound,grant))blocked("Runtime grant differs from current workspace");
  return bound;
 }
 async function provisionRuntimeBinding(grant:WorkspaceGrant,final:string):Promise<void>{
  if(!runtimeEnabled||options.ownerLockFD!==3||!options.authorize||!selectedForProvision.has(grant.id))grantSyncRequired();
  const authorize=options.authorizeStartupProvision??options.authorize!;
  const permission=grant.permissions.includes("write")?"write":"read";
  const selected=await assertMacFileInstallationSeparated(registry,installationRoot);
  await verifyMacOwner(path.dirname(installationRoot));
  await assertMacFileInstallationSeparated(registry,path.dirname(installationRoot));
  await protectRecoveryRoots();
  await authorize(grant.id,permission);
  if(!isDeepStrictEqual(registry.get(grant.id),grant)||!isDeepStrictEqual(registry.list(),selected))grantSyncRequired();
  const release=await protectedRead(path.join(installationRoot,"release-broker"),16*1024*1024);
  if(sha(release)!==proof.build.release_sha256)blocked("Qualified release bytes changed");
  try{await fs.mkdir(runtimeRoot,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}
  await protectedDirectory(runtimeRoot);
  const stage=await fs.mkdtemp(path.join(runtimeRoot,".stage-"));
  let published=false;
  try{
   await protectedDirectory(stage);
   const app=path.join(stage,"Broker.app"),contents=path.join(app,"Contents"),macos=path.join(contents,"MacOS"),binary=path.join(macos,"broker");
   for(const dir of [app,contents,macos])await fs.mkdir(dir,{mode:0o700});
   await fs.writeFile(binary,release,{mode:0o500,flag:"wx"});
   const role=roleOf(grant);
   const info={CFBundleExecutable:"broker",CFBundleIdentifier:"local.gsa.scoped."+grant.id,CFBundleName:"Broker",CFBundlePackageType:"APPL",CFBundleVersion:"1",GSAWorkspaceID:grant.id,GSAWorkspaceRole:role,GSAWorkspaceRoot:grant.canonicalRoot,GSARevision:grant.revision,GSADevice:grant.rootIdentity.device,GSAInode:grant.rootIdentity.inode};
   const plist=async(value:unknown)=>command("/usr/bin/plutil",["-convert","xml1","-o","-","-"],JSON.stringify(value),65536);
   const infoFile=path.join(contents,"Info.plist"),entitlementFile=path.join(stage,"entitlements.plist");
   await fs.writeFile(infoFile,await plist(info),{mode:0o600,flag:"wx"});
   const right="com.apple.security.temporary-exception.files.absolute-path."+(role==="reference"?"read-only":"read-write");
   await fs.writeFile(entitlementFile,await plist({"com.apple.security.app-sandbox":true,[right]:[grant.canonicalRoot+"/"]}),{mode:0o600,flag:"wx"});
   // Sign only the existing qualified release, with exactly one authorized root.
   await command("/usr/bin/codesign",["--force","--sign","-","--entitlements",entitlementFile,app],"",65536,3);
   const signature=path.join(contents,"_CodeSignature");
   await fs.chmod(signature,0o700);await fs.chmod(path.join(signature,"CodeResources"),0o600);
   const artifacts:Record<string,string>={};
   for(const name of ["Contents/MacOS/broker","Contents/Info.plist","Contents/_CodeSignature/CodeResources"])artifacts[name]=sha(await protectedRead(path.join(app,name),16*1024*1024));
   const bound:Bound={id:grant.id,root:grant.canonicalRoot,rootIdentity:grant.rootIdentity,revision:grant.revision,role,artifacts,presign_sha256:proof.build.release_sha256,code_sha256:proof.build.code_sha256};
   await validateBundle(app,bound,await protectedRead(infoFile,65536));
   if(await normalizedCodeSha256(binary)!==proof.build.code_sha256)blocked("Runtime broker release code changed");
   // Recovery uses separately qualified code and a private same-volume capture
   // root. Never substitute the BASE broker for compare-and-mutate operations.
   if(role==="workspace"&&typeof proof.recoveryQualification==="string"){
    const qualified=requireMacRecoveryQualification(Buffer.from(proof.recoveryQualification,"utf8"),proof.recoveryBuild);
    if(qualified.host_release!==os.release()||qualified.arch!==process.arch)blocked("Recovery qualification differs");
    const recoveryRelease=await protectedRead(path.join(installationRoot,"release-recovery-broker"),16*1024*1024);
    if(sha(recoveryRelease)!==qualified.release_sha256)blocked("Qualified recovery release changed");
    const recoveryParent=path.join(path.dirname(installationRoot),"file-recovery");
    try{await fs.mkdir(recoveryParent,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}
    await protectedDirectory(recoveryParent);
    // A different-volume workspace can still receive the BASE grant. Recovery
    // requires a separately approved private same-volume capture location.
    const parentStat=await fs.lstat(recoveryParent,{bigint:true});
    if(String(parentStat.dev)===grant.rootIdentity.device){
     const recoveryRoot=path.join(recoveryParent,grant.id+"-r"+grant.revision);
     try{await fs.mkdir(recoveryRoot,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;}
     await protectedDirectory(recoveryRoot);
     await assertMacFileInstallationSeparated(registry,recoveryRoot);
     const rs=await fs.lstat(recoveryRoot,{bigint:true}),rootIdentity={device:String(rs.dev),inode:String(rs.ino)};
     if(rootIdentity.device!==grant.rootIdentity.device)blocked("Recovery volume changed");
     // Never adopt an occupied root without an authenticated binding.
     const entries=await fs.opendir(recoveryRoot);try{if(await entries.read())blocked("Unbound recovery root is occupied");}finally{await entries.close();}
     const recApp=path.join(stage,"RecoveryBroker.app"),recContents=path.join(recApp,"Contents"),recMacos=path.join(recContents,"MacOS"),recBinary=path.join(recMacos,"recovery-broker");
     for(const dir of [recApp,recContents,recMacos])await fs.mkdir(dir,{mode:0o700});
     await fs.writeFile(recBinary,recoveryRelease,{mode:0o500,flag:"wx"});
     const recInfo={CFBundleExecutable:"recovery-broker",CFBundleIdentifier:"local.gsa.recovery."+grant.id,CFBundleName:"RecoveryBroker",CFBundlePackageType:"APPL",CFBundleVersion:"1",GSARecoveryProtocol:"gsa-file-recovery-v1",GSAWorkspaceRoot:grant.canonicalRoot,GSARecoveryRoot:recoveryRoot,GSAWorkspaceID:grant.id,GSARevision:grant.revision,GSADevice:grant.rootIdentity.device,GSAInode:grant.rootIdentity.inode,GSARecoveryDevice:rootIdentity.device,GSARecoveryInode:rootIdentity.inode};
     const recInfoFile=path.join(recContents,"Info.plist"),recEntitlementFile=path.join(stage,"recovery-entitlements.plist");
     const recProfile={"com.apple.security.app-sandbox":true,"com.apple.security.temporary-exception.files.absolute-path.read-write":[grant.canonicalRoot+"/",recoveryRoot+"/"]};
     await fs.writeFile(recInfoFile,await plist(recInfo),{mode:0o600,flag:"wx"});
     await fs.writeFile(recEntitlementFile,await plist(recProfile),{mode:0o600,flag:"wx"});
     await command("/usr/bin/codesign",["--force","--sign","-","--entitlements",recEntitlementFile,recApp],"",65536,3);
     const recSignature=path.join(recContents,"_CodeSignature");await fs.chmod(recSignature,0o700);await fs.chmod(path.join(recSignature,"CodeResources"),0o600);
     await command("/usr/bin/codesign",["--verify","--strict",recApp],"",65536);
     const signed=await command("/usr/bin/codesign",["--display","--entitlements",":-",recApp],"",65536);
     const observed=JSON.parse((await command("/usr/bin/plutil",["-convert","json","-o","-","-"],signed.toString("utf8"),65536)).toString());
     if(!isDeepStrictEqual(observed,recProfile)||await normalizedCodeSha256(recBinary)!==qualified.code_sha256)blocked("Runtime recovery code or profile changed");
     const recArtifacts:Record<string,string>={};
     for(const name of ["Contents/MacOS/recovery-broker","Contents/Info.plist","Contents/_CodeSignature/CodeResources"])recArtifacts[name]=sha(await protectedRead(path.join(recApp,name),16*1024*1024));
     const after=await fs.lstat(recoveryRoot,{bigint:true});if(String(after.dev)!==rootIdentity.device||String(after.ino)!==rootIdentity.inode)blocked("Runtime recovery root changed");
     await assertMacFileInstallationSeparated(registry,recoveryRoot);
     bound.recovery={root:recoveryRoot,rootIdentity,artifacts:recArtifacts,code_sha256:qualified.code_sha256};
    }
   }
   const body=JSON.stringify({format:"gsa-runtime-root-v1",release_sha256:proof.build.release_sha256,code_sha256:proof.build.code_sha256,binding:bound});
   const record=path.join(stage,"binding.json");
   await fs.writeFile(record,JSON.stringify({body,hmac:createHmac("sha256",key).update(body).digest("hex")}),{mode:0o600,flag:"wx"});
   const sync=async(file:string)=>{const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);try{await handle.sync();}finally{await handle.close();}};
   // Every private staged file and directory must be durable before publication.
   const syncTree=async(dir:string):Promise<void>=>{
    await protectedDirectory(dir);
    for(const entry of await fs.readdir(dir,{withFileTypes:true})){
     const file=path.join(dir,entry.name);
     if(entry.isDirectory())await syncTree(file);
     else{await protectedRead(file,16*1024*1024);await sync(file);}
    }
    await sync(dir);
   };
   await syncTree(stage);
   if(bound.recovery){await sync(bound.recovery.root);await sync(path.dirname(bound.recovery.root));}
   await verifyMacOwner(path.dirname(installationRoot));
   const checked=await assertMacFileInstallationSeparated(registry,installationRoot);
   await assertMacFileInstallationSeparated(registry,path.dirname(installationRoot));
   await protectRecoveryRoots();
   await authorize(grant.id,permission);
   if(!isDeepStrictEqual(checked,selected)||!isDeepStrictEqual(registry.list(),selected)||!isDeepStrictEqual(registry.get(grant.id),grant)||await exists(final))grantSyncRequired();
   // Only complete, verified stages can become an independently loadable grant.
   await fs.rename(stage,final);published=true;
   await sync(runtimeRoot);await sync(installationRoot);
   await authorize(grant.id,permission);
   if(!isDeepStrictEqual(registry.list(),selected))grantSyncRequired();
  }finally{if(!published)await fs.rm(stage,{recursive:true,force:true});}
 }
 async function invoke(ref:ScopedFileRef,operation:string,extra:Record<string,unknown>={},destination?:ScopedFileRef,beforeExecute?:()=>Promise<void>){
  validateWorkspaceRelative(ref.path);const grant=registry.requireGrant(ref.workspace_id,operation==="read"?"read":"write");registry.requireGrant(ref.workspace_id,"read");
  if(destination&&(destination.workspace_id!==ref.workspace_id))blocked("Cross-root operation denied");if(destination)validateWorkspaceRelative(destination.path);
  await options.authorize?.(ref.workspace_id,operation==="read"?"read":"write");
  requirePinned(grant,operation==="read"?"read":"write");
  const bound=bindings.get(grant.id)!;
  const dir=bindingDirectories.get(grant.id)!;await protectedDirectory(dir);
  const app=path.join(dir,"Broker.app"),binary=path.join(app,"Contents/MacOS/broker");
  for(const directory of [app,path.join(app,"Contents"),path.join(app,"Contents/MacOS"),path.join(app,"Contents/_CodeSignature")])await protectedDirectory(directory);
  const expected=["Contents/MacOS/broker","Contents/Info.plist","Contents/_CodeSignature/CodeResources"];
  if(Object.keys(bound.artifacts).length!==expected.length)blocked("Invalid broker manifest");
  let infoBytes:Buffer|undefined;
  for(const relative of expected){const digest=bound.artifacts[relative];const bytes=await protectedRead(path.join(app,relative),16*1024*1024);if(typeof digest!=="string"||!/^[a-f0-9]{64}$/.test(digest)||sha(bytes)!==digest)blocked("Broker changed");if(relative==="Contents/Info.plist")infoBytes=bytes;}
  await validateBundle(app,bound,infoBytes!);
  await beforeExecute?.();
  const selected=await assertMacFileInstallationSeparated(registry,installationRoot);
  if(runtimeEnabled)await protectRecoveryRoots();
  await options.authorize?.(ref.workspace_id,operation==="read"?"read":"write");
  requirePinned(grant,operation==="read"?"read":"write");
  if(!isDeepStrictEqual(registry.list(),selected))blocked("Scoped file roots changed before dispatch");
  const result=JSON.parse((await command(binary,[],JSON.stringify({operation,workspace_id:grant.id,role:bound.role,root:grant.canonicalRoot,device:grant.rootIdentity.device,inode:grant.rootIdentity.inode,revision:grant.revision,path:ref.path,...extra,...(destination?{destination:destination.path}:{})}),12*1024*1024,options.ownerLockFD)).toString());
  if(result.ok!==true){const code=typeof result.error==="string"?result.error:"MUTATION_OUTCOME_UNKNOWN";throw Object.assign(Error(code),{code:code.startsWith("SECURITY_BLOCKED")?"SECURITY_BLOCKED":code});}
  return result;
 }
 const bytes=(data:Uint8Array)=>{if(data.byteLength>MAX)throw Error("WRITE_LIMIT_EXCEEDED");return Buffer.from(data).toString("base64");};
 const expected=(hash:string)=>{if(!/^[a-f0-9]{64}$/.test(hash))throw Error("INVALID_SHA256");return hash;};
 const pin=(id:string,permission:WorkspacePermission):WorkspaceGrant=>{
  const grant=registry.requireGrant(id,permission);
  return Object.freeze({...grant,rootIdentity:Object.freeze({...grant.rootIdentity}),permissions:Object.freeze([...grant.permissions])});
 };
 const requirePinned=(captured:WorkspaceGrant,permission:WorkspacePermission)=>{
  const current=registry.requireGrant(captured.id,permission),bound=bindings.get(captured.id);
  if(current.canonicalRoot!==captured.canonicalRoot||current.revision!==captured.revision||current.role!==captured.role||current.rootIdentity.device!==captured.rootIdentity.device||current.rootIdentity.inode!==captured.rootIdentity.inode||current.permissions.length!==captured.permissions.length||!current.permissions.every(p=>captured.permissions.includes(p)))blocked("Scoped file grant changed during copy");
  if(!matches(bound,captured))grantSyncRequired();
 };
 const readSnapshot=async(ref:ScopedFileRef,maxBytes:number,beforeExecute?:()=>Promise<void>)=>{
  if(!Number.isSafeInteger(maxBytes)||maxBytes<0||maxBytes>MAX)throw Error("READ_LIMIT_EXCEEDED");
  const r=await invoke(ref,"read",{maxBytes},undefined,beforeExecute),data=Buffer.from(r.base64,"base64");
  if(data.length>maxBytes||sha(data)!==r.sha256)blocked("Invalid broker read receipt");
  return {bytes:data,sha256:r.sha256,kind:"file" as const};
 };
 async function validateBundle(app:string,bound:Bound,infoBytes:Buffer):Promise<void>{
  await command("/usr/bin/codesign",["--verify","--strict",app],"",65536);
  const info=JSON.parse((await command("/usr/bin/plutil",["-convert","json","-o","-","-"],infoBytes.toString("utf8"),65536)).toString());
  const expected={CFBundleExecutable:"broker",GSAWorkspaceID:bound.id,GSAWorkspaceRole:bound.role,GSAWorkspaceRoot:bound.root,GSARevision:bound.revision,GSADevice:bound.rootIdentity.device,GSAInode:bound.rootIdentity.inode};
  if(!info||Object.entries(expected).some(([key,value])=>info[key]!==value))blocked("Invalid signed broker binding");
  const signed=await command("/usr/bin/codesign",["--display","--entitlements",":-",app],"",65536);
  const entitlements=JSON.parse((await command("/usr/bin/plutil",["-convert","json","-o","-","-"],signed.toString("utf8"),65536)).toString());
  const sandbox="com.apple.security.app-sandbox",rights="com.apple.security.temporary-exception.files.absolute-path."+(bound.role==="reference"?"read-only":"read-write");
  if(!entitlements||Object.keys(entitlements).length!==2||entitlements[sandbox]!==true||!Array.isArray(entitlements[rights])||entitlements[rights].length!==1||entitlements[rights][0]!==bound.root+"/")blocked("Invalid signed broker entitlements");
 }
 async function validateInstalled(grant:WorkspaceGrant,bound:Bound,dir:string):Promise<void>{
  if(!matches(bound,grant)||!isDeepStrictEqual(registry.get(grant.id),grant))grantSyncRequired();
  const app=path.join(dir,"Broker.app");
  for(const directory of [dir,app,path.join(app,"Contents"),path.join(app,"Contents/MacOS"),path.join(app,"Contents/_CodeSignature")])await protectedDirectory(directory);
  const expected=["Contents/MacOS/broker","Contents/Info.plist","Contents/_CodeSignature/CodeResources"];
  if(Object.keys(bound.artifacts).length!==expected.length)blocked("Invalid broker manifest");
  let info:Buffer|undefined;
  for(const relative of expected){const bytes=await protectedRead(path.join(app,relative),16*1024*1024),digest=bound.artifacts[relative];if(typeof digest!=="string"||!/^[a-f0-9]{64}$/.test(digest)||sha(bytes)!==digest)blocked("Broker changed");if(relative==="Contents/Info.plist")info=bytes;}
  await validateBundle(app,bound,info!);
  if(await normalizedCodeSha256(path.join(app,"Contents/MacOS/broker"))!==proof.build.code_sha256)blocked("Broker release code changed");
  if(!isDeepStrictEqual(registry.get(grant.id),grant))grantSyncRequired();
 }
 const selected=registry.list();
 for(const grant of selected){
  const original=originalBindings.get(grant.id);
  if(original&&matches(original,grant)){
   const dir=path.join(installationRoot,grant.id);
   await validateInstalled(grant,original,dir);
   bindings.set(grant.id,original);bindingDirectories.set(grant.id,dir);
   continue;
  }
  // Same revision with conflicting identity/role is corruption, not a new grant.
  if(!runtimeEnabled||original?.revision===grant.revision)blocked("Scoped file grant changed; reinstall required");
  try{
   const dir=runtimeDirectory(grant);
   if(await exists(runtimeRoot))await protectedDirectory(runtimeRoot);
   if(!await exists(dir)){
    if(!selectedForProvision.has(grant.id))continue;
    await provisionRuntimeBinding(grant,dir);
   }
   const bound=await readRuntimeBinding(grant,dir);
   await validateInstalled(grant,bound,dir);
   bindings.set(grant.id,bound);bindingDirectories.set(grant.id,dir);
  }catch{/* Invalid or unready runtime grant cannot dispatch. Other roots remain usable. */}
 }
 if(!isDeepStrictEqual(registry.list(),selected))blocked("Scoped file roots changed while loading");
 await assertMacFileInstallationSeparated(registry,installationRoot);
 // The checked constructor is concretely wired, but production activation is a
 // source-controlled decision requiring native evidence and reviewed installation.
 // Proof bytes are HMAC-pinned above. Eligibility never alone enables a write;
 // the checked recovery constructor revalidates the full signed installation.
 const recovery=macFileRecoveryActivation(
  typeof proof.recoveryQualification==="string"?Buffer.from(proof.recoveryQualification,"utf8"):undefined,
  proof.recoveryBuild
 );
 let recoverableMutations:NativeRecoverableFileMutations|undefined;
 if(recovery.available&&options.ownerLockFD===3&&options.authorize){
  try{recoverableMutations=await loadCheckedMacRecoveryInstallation(registry,installationRoot,{ownerLockFD:3,authorize:id=>options.authorize!(id,"write"),protectedRead,protectedDirectory,command,normalizedCodeSha256});}
  catch{/* Missing/stale recovery installation must preserve the legacy subset. */}
 }
 const supportedOperations:readonly NativeFileOperation[]=Object.freeze(["create_file","create_directory","copy_file",...(recoverableMutations?["update_file","edit_file","apply_patch","delete_file","move_file"] as const:[])]);
 return {
  supportedOperations,workspaceBindingState:bindingState,...(recoverableMutations?{recoverableMutations}:{}),
  read:readSnapshot,
  async createExclusive(ref,data){await invoke(ref,"create",{base64:bytes(data)});},
  async replaceIfHash(ref,data,hash){await invoke(ref,"replace",{base64:bytes(data),expectedSha256:expected(hash)});},
  async makeDirectory(ref){await invoke(ref,"mkdir");},
  async copyExclusive(source,dest,hash){
   // Capture caller-owned arguments before any await; each broker keeps only its own root.
   const from=Object.freeze({...source}),to=Object.freeze({...dest}),wanted=expected(hash);
   validateWorkspaceRelative(from.path);validateWorkspaceRelative(to.path);
   const sourceGrant=pin(from.workspace_id,"read"),destGrant=pin(to.workspace_id,"write");
   const check=()=>{requirePinned(sourceGrant,"read");requirePinned(destGrant,"write");registry.requireGrant(destGrant.id,"read");};
   check();
   const snapshot=await readSnapshot(from,MAX,async()=>{check();});
   if(snapshot.sha256!==wanted)throw Object.assign(Error("HASH_CONFLICT"),{code:"HASH_CONFLICT"});
   await invoke(to,"create",{base64:bytes(snapshot.bytes)},undefined,async()=>{
    check();
    // Recheck observed root identities and durable/controller authorization after capture.
    // This is a final observed check, not an atomic transaction across two grants.
    for(const [grant,permission] of [[sourceGrant,"read"],[destGrant,"write"]] as const){
     const currentRoot=await fs.stat(grant.canonicalRoot,{bigint:true});
     if(String(currentRoot.dev)!==grant.rootIdentity.device||String(currentRoot.ino)!==grant.rootIdentity.inode)blocked("Scoped file root changed during copy");
     await options.authorize?.(grant.id,permission);
    }
    check();
   });
  },
  async diffNonGitText(ref,capturedBaseline){
   const captured=new Uint8Array(capturedBaseline);
   if(captured.byteLength>MAX_DIFF_BYTES)throw Error("DIFF_LIMIT_EXCEEDED");
   const current=await readSnapshot(Object.freeze({...ref}),MAX_DIFF_BYTES);
   return diffCapturedMacText(captured,current.bytes);
  },
  async renameDirectoryExclusive(source,destination){
   const from=Object.freeze({...source}),to=Object.freeze({...destination});
   validateWorkspaceRelative(from.path);validateWorkspaceRelative(to.path);
   if(from.workspace_id!==to.workspace_id)blocked("Cross-root atomic directory rename denied");
   if(from.path===to.path||from.path.startsWith(to.path+"/")||to.path.startsWith(from.path+"/"))blocked("Overlapping directory rename denied");
   // The native broker performs exclusive descriptor-relative rename and checks
   // held source identity. No copy/delete fallback or silent overwrite.
   await invoke(from,"rename_directory",{},to);
  },
  async moveExclusive(source,dest,hash){await invoke(source,"move",{expectedSha256:expected(hash)},dest);},
  async trashIfHash(ref,hash){await invoke(ref,"trash",{expectedSha256:expected(hash)});}
 };
}
