import {hasReservedWorkspaceSegment} from "../core/workspace-path.js";
import {assertDirectoryCopyId,validateDirectoryCopyOutcome,directoryManifestDigest,type DirectoryManifest,type DirectoryEntry} from "../core/directory-copy.js";
import {assertFileTransactionId,fileTransactionOutcome} from "../core/file-transactions.js";
import {protectedStateCapability,requireProtectedState} from "../local/protected-state.js";
import { createRequire } from "node:module";
import { connectorStatus } from "../index.js";
import { WorkspaceRegistry } from "../core/workspace.js";
import {WorkspaceReadSession} from "../core/workspace-read.js";
import fs from "node:fs/promises";
import path from "node:path";
import {createHash} from "node:crypto";
import {enrollReadOnlyBatch,enrollRolesTrustedBatch,revokeTrusted,readTrustedRootBindings,loadTrustedRegistry,inspectTrustedWorkspaceRecovery,inspectGrantLock} from "../local/grants.js";
import {identityDirectory} from "../local/identity.js";
import {isDesktopPaused,DesktopPauseUntrusted} from "../local/desktop-pause.js";
import {ConnectorError,type WorkspaceGrant,type WorkspaceRole} from "../core/contracts.js";
import {plannedTools,plannedToolNames,controlledToolNames} from "./catalog.js";
import {validateWorkflow} from "../core/ci-dag.js";
import {parseCiManifest} from "../core/ci-manifest.js";
import {dispatchFileMutation,directoryPath} from "./write-dispatch.js";
import {batchFileOperations} from "./batch-dispatch.js";
import {downloadChatGptImage,type DownloadedImage} from "./image-file-transfer.js";
import {CiJournalStore} from "../local/ci-store.js";
import {CiArtifactStore} from "../local/ci-artifacts.js";
import {CiLogStore} from "../local/ci-log-store.js";
import {CiSnapshotStore} from "../local/ci-snapshot-store.js";
import {CiSourceCaptureService,type VerifiedWorkspaceSourceCapture} from "../core/ci-source-capture.js";
import {CiRunService,type VerifiedCiExecutor} from "../core/ci-run-service.js";
import {requireNativeBackend,type NativeScopedFiles,type NativeFileOperation,type VerifiedNativeSandbox,type VerifiedNativeProcessController} from "../core/native-io.js";
import {executeGit} from "../core/git-engine.js";
import {ProcessManager,type WorkspaceProcessStop} from "../core/process-manager.js";
import {ControlLeaseError,type ControlLeaseStore} from "../local/control-lease.js";
import {withControlToken,requireCurrentControl} from "./control-context.js";
import {DurableProcessManager,type ProcessPersistence} from "../core/durable-process.js";

/** Scoped capability surface; role intent never enables an unavailable native backend. */
export interface ToolCall { name: string; arguments?: Record<string, unknown> }
export interface ToolResult { content: Array<{type:"text";text:string}>; isError?: boolean }
const definitions = [
  {name:"connector_status",description:"Return host capabilities; shell and CI remain blocked",inputSchema:{type:"object",properties:{},additionalProperties:false}},
  {name:"list_workspaces",description:"List explicitly trusted workspaces; does not enroll new ones",inputSchema:{type:"object",properties:{},additionalProperties:false}},
  {name:"get_workspace",description:"Inspect trusted workspace metadata",inputSchema:{type:"object",properties:{workspace_id:{type:"string"}},required:["workspace_id"],additionalProperties:false}},
  {name:"inspect_workspace_recovery",description:"Diagnose ACTIVE, STALE, REAUTH_REQUIRED and REVOKED persisted grants without granting filesystem access",inputSchema:{type:"object",properties:{},additionalProperties:false}},
  {name:"list_directory",description:"Read immediate directory entries in an enrolled workspace or reference",inputSchema:{type:"object",properties:{workspace_id:{type:"string"},path:{type:"string"}},required:["workspace_id","path"],additionalProperties:false}},
  {name:"bind_workspaces",description:"Select explicit workspace/reference roots or inspect retained grant recovery read-only with inspect_recovery:true under current controller. Never discover extra roots.",inputSchema:{type:"object",properties:{paths:{type:"array",items:{type:"string"},minItems:1,maxItems:16},roots:{type:"array",minItems:1,maxItems:16,items:{type:"object",properties:{path:{type:"string"},role:{type:"string",enum:["workspace","reference"]}},required:["path","role"],additionalProperties:false}},revoke_stale_ids:{type:"array",items:{type:"string"},maxItems:16,uniqueItems:true},inspect_recovery:{type:"boolean",const:true}},oneOf:[{required:["paths"],not:{anyOf:[{required:["roots"]},{required:["revoke_stale_ids"]},{required:["inspect_recovery"]}]}},{required:["roots"],not:{anyOf:[{required:["paths"]},{required:["inspect_recovery"]}]}},{required:["inspect_recovery"],not:{anyOf:[{required:["paths"]},{required:["roots"]},{required:["revoke_stale_ids"]}]}}],additionalProperties:false}},
  {name:"unbind_workspace",description:"Revoke a previously bound workspace on the selected host; subsequent calls lose the grant",inputSchema:{type:"object",properties:{workspace_id:{type:"string"}},required:["workspace_id"],additionalProperties:false}},
  {name:"get_file_info",description:"Metadata and SHA256 of a file within a bound workspace; max 8 MiB hash",inputSchema:{type:"object",properties:{workspace_id:{type:"string"},path:{type:"string"}},required:["workspace_id","path"],additionalProperties:false}},
  {name:"search",description:"Search UTF-8 text across bounded files under a workspace-relative directory; no external grep subprocess",inputSchema:{type:"object",properties:{workspace_id:{type:"string"},path:{type:"string"},query:{type:"string"}},required:["workspace_id","path","query"],additionalProperties:false}},
  {name:"fetch_file_bytes",description:"Read up to 8 MiB as canonical base64 bytes",inputSchema:{type:"object",properties:{workspace_id:{type:"string"},path:{type:"string"}},required:["workspace_id","path"],additionalProperties:false}},
  {name:"fetch_file",description:"Read UTF-8 text from an enrolled workspace or reference (maximum 8 MiB; returns up to 500 lines per page)",inputSchema:{type:"object",properties:{workspace_id:{type:"string"},path:{type:"string"},start_line:{type:"integer",minimum:1},max_lines:{type:"integer",minimum:1,maximum:500}},required:["workspace_id","path"],additionalProperties:false}}
] as const;
function validPage(args:Record<string,unknown>,maxLimit:number):boolean{
  return (args.cursor===undefined||(Number.isSafeInteger(args.cursor)&&Number(args.cursor)>=0))&&
    (args.limit===undefined||(Number.isSafeInteger(args.limit)&&Number(args.limit)>=1&&Number(args.limit)<=maxLimit));
}
/** Treat even an extension response as untrusted public metadata. */
function publicDirectoryManifest(value:unknown):DirectoryManifest {
 const fail=():never=>{throw Error("INVALID_DIRECTORY_MANIFEST");};
 const exact=(value:unknown,keys:readonly string[]):Record<string,unknown>=>{
  if(!value||typeof value!=="object"||Array.isArray(value))return fail();
  const obj=value as Record<string,unknown>,actual=Reflect.ownKeys(obj);
  if(![Object.prototype,null].includes(Object.getPrototypeOf(obj))||actual.length!==keys.length||actual.some(k=>typeof k!=="string"||!keys.includes(k))||keys.some(k=>{const d=Object.getOwnPropertyDescriptor(obj,k);return !d||!("value" in d);}))return fail();
  return obj;
 };
 const m=exact(value,["format","entries","total_bytes","sha256"]);
 if(m.format!=="gsa-directory-manifest-v1"||!Array.isArray(m.entries)||m.entries.length<1||m.entries.length>1024)fail();
 const entries:DirectoryEntry[]=[],seen=new Map<string,DirectoryEntry>();let total=0;
 for(const raw of m.entries as unknown[]){
  if(!raw||typeof raw!=="object")fail();
  const descriptor=Object.getOwnPropertyDescriptor(raw,"kind"),kind=descriptor&&"value" in descriptor?descriptor.value:undefined;
  if(kind!=="file"&&kind!=="directory")fail();
  const e=exact(raw,kind==="file"?["path","kind","size","sha256"]:["path","kind"]),name=e.path;
  if(typeof name!=="string"||Buffer.byteLength(name)>4096||Buffer.from(name).toString("utf8")!==name||seen.has(name)||name!==""&&(name.split("/").length>16||(hasReservedWorkspaceSegment(name)||name.split("/").some(p=>!p||p==="."||p===".."||p.includes("\\")||p.includes("\0")))))fail();
  const nameString=name as string;
  if(!entries.length){if(nameString!==""||kind!=="directory")fail();}
  else if(!nameString||Buffer.compare(Buffer.from(entries.at(-1)!.path),Buffer.from(nameString))>=0||seen.get(nameString.includes("/")?nameString.slice(0,nameString.lastIndexOf("/")):"")?.kind!=="directory")fail();
  let entry:DirectoryEntry;
  if(kind==="file"){
   if(typeof e.size!=="number"||!Number.isSafeInteger(e.size)||e.size<0||e.size>8_388_608||typeof e.sha256!=="string"||!/^[a-f0-9]{64}$/.test(e.sha256))fail();
   total+=e.size as number;entry={path:nameString,kind,size:e.size as number,sha256:e.sha256 as string};
  }else entry={path:nameString,kind};
  entries.push(Object.freeze(entry));seen.set(nameString,entry);
 }
 if(total>8_388_608||m.total_bytes!==total||m.sha256!==directoryManifestDigest(entries)||Buffer.byteLength(JSON.stringify([m.format,entries.map(e=>e.kind==="directory"?[e.path,e.kind]:[e.path,e.kind,e.size,e.sha256])]))>524_288)fail();
 return Object.freeze({format:"gsa-directory-manifest-v1",entries:Object.freeze(entries),total_bytes:total,sha256:m.sha256 as string});
}
export function toolDefinitions() {return [...definitions,...plannedTools].map(definition=>({
 ...definition,
 ...(definition.name==="import_image_file"?{
  _meta:{"openai/fileParams":["file"]},
  annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false,idempotentHint:false}
 }:{}),
 inputSchema:{...definition.inputSchema,
  properties:{...definition.inputSchema.properties,...(controlledToolNames.has(definition.name)?{control_token:{type:"string"}}:{})},
  required:[...("required" in definition.inputSchema?definition.inputSchema.required:[]),...(controlledToolNames.has(definition.name)?["control_token"]:[])]}
 }));}
export function createReadOnlyTools(registry: WorkspaceRegistry, nativeFiles:NativeScopedFiles|null=null, sandbox:VerifiedNativeSandbox|null=null, ciStore:CiJournalStore|null=null, artifacts:CiArtifactStore|null=null, logs:CiLogStore|null=null, nativeProcesses:VerifiedNativeProcessController|null=null, snapshots:CiSnapshotStore|null=null, sourceCapture:VerifiedWorkspaceSourceCapture|null=null, ciExecutor:VerifiedCiExecutor|null=null, controlStore:ControlLeaseStore|null=null,options:{identityRoot?:string;grantDirectory?:string;fileBlockedReason?:string;directoryCopyBlockedReason?:string;fileBackendState?:()=>{files:NativeScopedFiles|null;fileBlockedReason?:string;directoryCopyBlockedReason?:string};onScopeChanged?:(kind:"bind"|"unbind",boundIds?:readonly string[])=>Promise<void>;processPersistence?:ProcessPersistence;
 downloadImageFile?:(file:unknown,targetRelativePath:string)=>Promise<DownloadedImage>}={}) {
  const allFileOperations:readonly NativeFileOperation[]=["create_file","update_file","edit_file","apply_patch","create_directory","delete_file","copy_file","move_file","copy_directory"];
  const fileBackendState=options.fileBackendState??(()=>({files:nativeFiles,fileBlockedReason:options.fileBlockedReason,directoryCopyBlockedReason:options.directoryCopyBlockedReason}));
  let resolvedGrantDirectory=options.grantDirectory;
  const grantDirectory=()=>resolvedGrantDirectory??(resolvedGrantDirectory=identityDirectory());
  let scopeDesynchronized=false,scopeQueue:Promise<void>=Promise.resolve();
  // The role permissions describe a durable grant, not native write readiness.
  // Read the current backend, especially AFTER onScopeChanged reloads it.
  // These fields are advisory; every operation still performs its own checks.
  const workspaceFileState=(grant:WorkspaceGrant)=>{
    if(!grant.permissions.includes("write"))return {file_write_state:"NOT_GRANTED",file_write_backend_available:false};
    if(scopeDesynchronized)return {file_write_state:"SCOPE_UNKNOWN",file_write_backend_available:false};
    const backend=fileBackendState();
    if(backend.fileBlockedReason==="Scoped file grant set changed")return {
      file_write_state:"REQUIRES_SIGNED_REINSTALL",file_write_backend_available:false,
      file_write_blocked_reason:backend.fileBlockedReason
    };
    if(backend.files?.workspaceBindingState?.(grant.id)==="PENDING_RUNTIME_GRANT")return {
      file_write_state:"PENDING_RUNTIME_GRANT",file_write_backend_available:false,
      file_write_blocked_reason:"Signed runtime grant is not ready; inspect or explicitly rebind this workspace"
    };
    const available=protectedStateCapability().available&&controlStore!==null&&!!backend.files&&
      allFileOperations.some(name=>name!=="copy_directory"&&(backend.files!.supportedOperations===undefined||backend.files!.supportedOperations.includes(name)));
    return {
      file_write_state:available?"BACKEND_AVAILABLE":"UNAVAILABLE",
      file_write_backend_available:available,
      file_recovery_backend_available:available&&!!backend.files?.recoverableMutations&&(backend.files.recoverableMutations.supportsWorkspace?.(grant.id)??true),
      ...(available?{}:{file_write_blocked_reason:backend.fileBlockedReason??"Verified native write backend and controller required"})
    };
  };
  const assertSynchronized=()=>{if(scopeDesynchronized)throw new ConnectorError("RESULT_UNKNOWN","Scope state is uncertain; reload the protected registry in a fresh dispatcher");};
  const authorizeScope=async()=>{assertSynchronized();if(controlStore)await requireCurrentControl();};
  const serializeScope=<T>(operation:()=>Promise<T>):Promise<T>=>{
    const queued=scopeQueue.then(async()=>{await authorizeScope();return operation();});
    scopeQueue=queued.then(()=>undefined,()=>undefined);return queued;
  };
  const grantKey=(grant:WorkspaceGrant)=>JSON.stringify([grant.id,grant.canonicalRoot,grant.rootIdentity.device,grant.rootIdentity.inode,grant.role??null,[...new Set(grant.permissions)].sort(),grant.revision]);
  const setKey=(grants:readonly WorkspaceGrant[])=>JSON.stringify(grants.map(grantKey).sort());
  const publishScope=async<T>(operation:(beforePublish:(grants:readonly WorkspaceGrant[])=>Promise<void>)=>Promise<T>,verify:(registry:WorkspaceRegistry,result:T)=>void):Promise<T>=>{
    let published=false;
    let expected:string|undefined;
    try{
      const result=await operation(async grants=>{await authorizeScope();expected=setKey(grants);});published=true;
      const durable=await loadTrustedRegistry(grantDirectory());
      if(expected===undefined||setKey(durable.list())!==expected)throw Error("Durable scope differs from the complete intended publication");
      verify(durable,result);
      const applied=await registry.replaceTrustedSnapshot(durable.list());
      const readback=await loadTrustedRegistry(grantDirectory());
      if(setKey(readback.list())!==setKey(applied)||setKey(registry.list())!==setKey(applied))throw Error("Durable scope changed during reconciliation");
      return result;
    }catch(error){
      if(published||error&&typeof error==="object"&&"code" in error&&error.code==="RESULT_UNKNOWN"){
        scopeDesynchronized=true;
        throw new ConnectorError("RESULT_UNKNOWN","Scope publication may have completed; reload the protected registry in a fresh dispatcher. "+String(error));
      }
      throw error;
    }
  };
  const bindSelections=(args:Record<string,unknown>):{path:string;role?:WorkspaceRole}[]=>{
    if(!args||typeof args!=="object"||Array.isArray(args))throw Error("INVALID_ARGUMENTS");
    const explicit=Object.hasOwn(args,"roots"),keys=Object.keys(args);
    // This is the existing client-visible tool: read-only recovery discovery
    // is handled separately before bindSelections and never publishes authority.
    if(!((keys.length===1&&(explicit||Object.hasOwn(args,"paths")))||
         (keys.length===2&&explicit&&Object.hasOwn(args,"revoke_stale_ids"))))throw Error("INVALID_ARGUMENTS");
    const retired=args.revoke_stale_ids;
    if(retired!==undefined&&(!Array.isArray(retired)||retired.length>16||new Set(retired).size!==retired.length||
       retired.some(id=>typeof id!=="string"||!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id))))throw Error("INVALID_ARGUMENTS");
    const values=explicit?args.roots:args.paths;
    if(!Array.isArray(values)||values.length<1||values.length>16)throw Error("INVALID_ARGUMENTS");
    return Array.from(values,value=>{
      const root=explicit?value?.path:value,role=explicit?value?.role:undefined;
      if(explicit&&(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).length!==2||!Object.hasOwn(value,"path")||!Object.hasOwn(value,"role")||(role!=="workspace"&&role!=="reference")))throw Error("INVALID_ARGUMENTS");
      if(typeof root!=="string"||!path.isAbsolute(root)||root.includes("\0"))throw Error("INVALID_ARGUMENTS");
      return {path:root,...(explicit?{role:role as WorkspaceRole}:{})};
    });
  };
  const processes=new ProcessManager(sandbox);
  const durable=new DurableProcessManager(nativeProcesses,16,options.processPersistence);
  const durableHistory=!!nativeProcesses||!!options.processPersistence;
  // Keep revoked root pins after custom IDs disappear from the protected active registry.
  // Neither rebinding nor these pins confer authority to query an old owner's native IDs.
  const processRevocations=new Map<string,{grant:WorkspaceGrant;confirmed:boolean;continuation:boolean}>();
  const sameProcessRoot=(a:WorkspaceGrant,b:WorkspaceGrant)=>a.canonicalRoot===b.canonicalRoot||
    a.rootIdentity.device===b.rootIdentity.device&&a.rootIdentity.inode===b.rootIdentity.inode;
  const stopManaged=async(workspaceId:string):Promise<WorkspaceProcessStop>=>{
    const observations=await Promise.all([processes.stopWorkspace(workspaceId),durable.stopWorkspace(workspaceId)]);
    const outcomes=[...new Map(observations.flatMap(value=>value.outcomes).map(outcome=>[outcome.process_id,outcome])).values()];
    return {state:observations.every(value=>value.state==="STOPPED")?"STOPPED":"UNKNOWN",pending_starts:observations.reduce((sum,value)=>sum+value.pending_starts,0),outcomes};
  };
  const processHistory=()=>options.processPersistence?{
    processHistory:"persisted-start_process-and-run_command",processHistoryState:durable.ready?"READY":"DEGRADED",processHistoryLimit:1000,processJournalLimit:null,
    processRecovery:options.processPersistence.store.health?.()??{unreadable_records:0,admission_blocked:false},
    ...(options.processPersistence.store.health?.().admission_blocked?{restartRecovery:"degraded-process-journal"}:{})
  }:{processHistory:"current-server-only; newest 128 terminal native receipts"};
  const sourceService=()=>new CiSourceCaptureService(sourceCapture,snapshots??new CiSnapshotStore(),ciStore??new CiJournalStore());
  let coordinator:CiRunService|null=null;
  const ciService=()=>coordinator??(coordinator=new CiRunService(ciStore??new CiJournalStore(),snapshots??new CiSnapshotStore(),ciExecutor));
  const invoke=async (call:ToolCall):Promise<ToolResult> => {
    let readSession:WorkspaceReadSession|null=null;
    try {
      // Hold one backend snapshot throughout this invocation, including awaits.
      const backend=fileBackendState(),nativeFiles=backend.files;
      const activeWriteBackend=!!nativeFiles&&(!nativeFiles.workspaceBindingState||registry.list().some(g=>g.permissions.includes("write")&&nativeFiles.workspaceBindingState!(g.id)==="CURRENT"));
      const fileOperations:readonly NativeFileOperation[]=Object.freeze(nativeFiles&&activeWriteBackend?allFileOperations.filter(name=>name==="copy_directory"?!!nativeFiles.directoryCopies&&nativeFiles.supportedOperations?.includes(name)===true&&protectedStateCapability().available&&controlStore!==null:nativeFiles.supportedOperations===undefined||nativeFiles.supportedOperations.includes(name)):[]);
      const fullFileWrites=allFileOperations.every(name=>fileOperations.includes(name));
      // The batch protocol accepts the original eight operations only.
      const batchFileWrites=allFileOperations.filter(name=>name!=="copy_directory").every(name=>fileOperations.includes(name));
      const fileTransactionReadbackAvailable=()=>typeof nativeFiles?.recoverableMutations?.readTransaction==="function"&&protectedStateCapability().available&&controlStore!==null;
      const directoryAvailable=()=>!!nativeFiles?.directoryCopies&&nativeFiles.supportedOperations?.includes("copy_directory")===true&&protectedStateCapability().available&&controlStore!==null;
      const directoryResult=(value:unknown,copyId:string):ToolResult=>{
       const outcome=validateDirectoryCopyOutcome(value);
       if(outcome.copy_id!==copyId)throw Error("INVALID_DIRECTORY_COPY");
       return { ...(outcome.status!=="APPLIED"?{isError:true}:{}),content:[{type:"text",text:JSON.stringify(outcome.status==="APPLIED"?{ok:true,result:outcome}:{ok:false,code:outcome.status==="UNKNOWN"?"RESULT_UNKNOWN":"DIRECTORY_COPY_CONFLICT",result:outcome})}]};
      };
      const fileCapabilities=()=>{
        const grantSetChanged=backend.fileBlockedReason==="Scoped file grant set changed";
        const runtimePending=!!nativeFiles?.workspaceBindingState&&registry.list().some(g=>nativeFiles.workspaceBindingState!(g.id)==="PENDING_RUNTIME_GRANT");
        // Preserve legacy fileBackendAvailable as the signed native mutation backend,
        // while read APIs use their separate, grant-scoped WorkspaceReadSession.
        const fileReadOperations=["list_directory","get_file_info","fetch_file","fetch_file_bytes","search","glob"];
        return {
          directoryCopyAvailable:directoryAvailable(),directoryInspectAvailable:directoryAvailable(),directoryCopyReadbackAvailable:directoryAvailable(),
          directoryCopyBlockedReason:directoryAvailable()?null:backend.directoryCopyBlockedReason??"Verified directory copy installation and controller required",
          fileTransactionReadbackAvailable:fileTransactionReadbackAvailable(),fileBackendAvailable:activeWriteBackend,fileOperations,
          fileReadAvailable:!scopeDesynchronized&&registry.list().some(grant=>grant.permissions.includes("read")),
          fileReadOperations,
          fileWriteBackendAvailable:protectedStateCapability().available&&controlStore!==null&&fileOperations.some(name=>name!=="copy_directory"),
          fileGrantSyncRequired:grantSetChanged||runtimePending,
          fileGrantSyncState:grantSetChanged?"REQUIRES_SIGNED_REINSTALL":runtimePending?"PENDING_RUNTIME_GRANT":nativeFiles?"CURRENT":"UNAVAILABLE",
          fileGrantSyncAction:grantSetChanged?"STOP_OWNER_AND_APPLY_QUALIFIED_RECOVERY":runtimePending?"INSPECT_OR_REBIND_WORKSPACE":null,
          fileGrantRecovery:grantSetChanged?{
            code:"FILE_GRANT_RECOVERY_REQUIRED",
            state:"REQUIRES_SIGNED_REINSTALL",
            required_action:"STOP_OWNER_AND_APPLY_QUALIFIED_RECOVERY",
            requires_qualified_archive:true,
            qualified_archive_status:"UNVERIFIED",
            automatically_restored:false
          }:null,
          hostFileWrites:fullFileWrites,
          fileBlockedReason:backend.fileBlockedReason??(nativeFiles&&!fullFileWrites?"Partial native backend; compare-and-mutate operations remain blocked":nativeFiles?null:"Verified native file installation unavailable")
        };
      };
      const args=call.arguments??{};
      // A changed signed grant set cannot be repaired by a registry bind.
      // Only describe recovery to an already-authorized writable workspace;
      // missing or read-only grants retain the original opaque denial.
      const fileMutationDenied=():never=>{
        if(backend.fileBlockedReason==="Scoped file grant set changed"||nativeFiles?.workspaceBindingState){
          let authorized=false,ids:string[]=[];
          try{
            if(["copy_file","move_file","edit_file_as_new_version"].includes(call.name)){
              if(typeof args.source_workspace_id==="string"&&typeof args.destination_workspace_id==="string"){
                registry.requireGrant(args.source_workspace_id,call.name==="move_file"?"write":"read");
                registry.requireGrant(args.destination_workspace_id,"write");
                ids=[args.source_workspace_id,args.destination_workspace_id];authorized=true;
              }
            }else if(typeof args.workspace_id==="string"){
              registry.requireGrant(args.workspace_id,"write");
              ids=[args.workspace_id];authorized=true;
            }
          }catch{authorized=false;}
          if(authorized&&ids.some(id=>nativeFiles?.workspaceBindingState?.(id)==="PENDING_RUNTIME_GRANT"))
            throw Object.assign(Error("Signed runtime workspace grant is not ready"),{code:"FILE_GRANT_SYNC_REQUIRED"});
          if(authorized&&backend.fileBlockedReason==="Scoped file grant set changed")throw Object.assign(Error("Scoped file grant set changed; qualified signed recovery is required"),{code:"FILE_GRANT_RECOVERY_REQUIRED"});
        }
        throw Error("SECURITY_BLOCKED");
      };
      // Pause rejects NEW effects. Readback/diagnostics/stopping owned work stay
      // available, and already-running operations are not interrupted.
      const whilePaused=new Set([
       "connector_status","list_capabilities","list_workspaces","get_workspace","inspect_workspace_recovery",
       "list_directory","get_file_info","fetch_file","fetch_file_bytes",
       "search","glob","inspect_directory","get_directory_copy",
       "get_file_transaction","git_status","git_diff","git_log","git_show",
       "compare_commits","ci_list_workflows","ci_validate_workflow",
       "ci_list_runs","ci_status","ci_logs","ci_artifacts","ci_read_artifact",
       "list_processes","process_status","process_output","stop_process",
       "acquire_control","renew_control","release_control","ci_cancel"
      ]);
      const recoveryInspect=call.name==="bind_workspaces"&&args.inspect_recovery===true&&Object.keys(args).length===1;
      const pauseExempt=whilePaused.has(call.name)||recoveryInspect;
      let desktopPaused:boolean|null,desktopPauseReason:string|null=null;
      try{desktopPaused=await isDesktopPaused(options.identityRoot);}
      catch(error){desktopPaused=null;desktopPauseReason=error instanceof DesktopPauseUntrusted?error.reason:"UNKNOWN";}
      if(desktopPaused!==false&&!pauseExempt)throw new ConnectorError("SECURITY_BLOCKED",desktopPaused===null
       ?"DESKTOP_PAUSE_STATE_UNTRUSTED: new effects are blocked until the pause state can be verified"
       :"CONNECTOR_PAUSED: new effects are suspended by the desktop app");
      const scopedRead=()=>readSession??(readSession=new WorkspaceReadSession(registry,args.workspace_id as string));
      const diagnostic=["connector_status","inspect_workspace_recovery","acquire_control","renew_control","release_control","stop_process","ci_cancel"].includes(call.name)||call.name==="list_capabilities"&&args.workspace_id===undefined||recoveryInspect;
      if(!diagnostic)assertSynchronized();
      let result:unknown;
      switch(call.name) {
        case "acquire_control":
          if(Object.keys(args).length)throw Error("INVALID_ARGUMENTS");
          if(!controlStore)throw Error("SECURITY_BLOCKED");
          result=await controlStore.acquire();break;
        case "renew_control":case "release_control":
          if(typeof args.control_token!=="string"||Object.keys(args).length!==1)throw Error("INVALID_ARGUMENTS");
          if(!controlStore)throw Error("SECURITY_BLOCKED");
          if(call.name==="renew_control")result=await controlStore.renew(args.control_token);
          else{await controlStore.release(args.control_token);result={released:true};}
          break;
        case "connector_status":
          if(Object.keys(args).length) throw Error("INVALID_ARGUMENTS");
          {const base=connectorStatus(),protectedStorage=protectedStateCapability();result={...base,
           protected_state_available:protectedStorage.available,protected_state_reason:protectedStorage.reason??null,
           capabilities:{...base.capabilities,shellIsolation:sandbox?.verified?"none (user account)":"blocked",localCi:ciExecutor?.verified?"available":"blocked"},
           desktopPaused,desktopPauseReason,readyForShell:!!sandbox?.verified,executionEnvironment:sandbox?.verified?"macos-native":null,
           workspaceMode:sandbox?.verified?"host-workspace":null,...fileCapabilities(),git:sandbox?.verified?"local-only; network-blocked":"blocked",command_confinement:sandbox?.verified?"none (user account)":null,state_integrity_vs_commands:sandbox?.verified?"not_protected":null,
           workspace_roles:["workspace","reference"],workspace_role_semantics:"grant-intent; backend-availability-reported-separately",
           ...processHistory(),restartRecovery:options.processPersistence?.store.health?.().admission_blocked?"degraded-process-journal":"blocked"};}break;
        case "list_workspaces":
          if(Object.keys(args).length) throw Error("INVALID_ARGUMENTS");
          result=registry.list().map(g=>({workspace_id:g.id,role:g.role??null,permissions:g.permissions,revision:g.revision,...workspaceFileState(g)}));break;
        case "inspect_workspace_recovery":
          requireProtectedState();
          if(Object.keys(args).length)throw Error("INVALID_ARGUMENTS");
          {const grants=await inspectTrustedWorkspaceRecovery(grantDirectory());
           // Appended only when a lock file exists, so the grant list keeps its shape otherwise.
           const lock=await inspectGrantLock(grantDirectory()).catch(()=>({holder:"unparseable" as const,relation:"unparseable" as const,action:"The grant lock is unsafe or unreadable; it is never removed automatically. Stop every GSA connector process, then inspect and remove it by hand."}));
           result=lock?[...grants,{stale_grant_lock:lock}]:grants;}break;
        case "get_workspace":
          if(typeof args.workspace_id!=="string"||Object.keys(args).length!==1) throw Error("INVALID_ARGUMENTS");
          {const g=registry.get(args.workspace_id);if(!g) throw Error("WORKSPACE_NOT_FOUND");
          result={workspace_id:g.id,role:g.role??null,permissions:g.permissions,revision:g.revision,...workspaceFileState(g)};}break;
        case "bind_workspaces":
          requireProtectedState();
          if(args.inspect_recovery===true&&Object.keys(args).length===1){
            // Compatibility path for ChatGPT clients whose static installed app
            // tool catalog has not refreshed to expose inspect_workspace_recovery.
            // The existing controller wrapper authenticates this call.
            const grants=await inspectTrustedWorkspaceRecovery(grantDirectory());
            result={mode:"RECOVERY_INSPECTION",mutation_performed:false,
              grants:grants.map(g=>({...g,
                can_rebind:g.state==="STALE"&&["ROOT_INODE_CHANGED","ROOT_DEVICE_CHANGED","ROOT_CANONICAL_CHANGED"].includes(g.reason),
                can_retire:g.state==="STALE",
                requires_explicit_authorization:g.state==="STALE"||g.state==="REAUTH_REQUIRED"
              }))};
            break;
          }
          {const selections=bindSelections(args);
           result=await serializeScope(async()=>{
             const directory=grantDirectory();
             const recorded=await readTrustedRootBindings(directory),requests:Array<{id:string;root:string;role?:WorkspaceRole}>=[];
             for(const [index,selection] of selections.entries()){
               let canonical:string;
               try{
                 canonical=await fs.realpath(selection.path);
                 if(!(await fs.stat(canonical)).isDirectory())throw Error("Not a directory");
               }catch(error){throw new ConnectorError("PATH_OUTSIDE_SCOPE",`Root at index ${index} (${selection.path}) is unavailable or not a directory; select an existing accessible directory. ${String(error)}`);}
               const existing=recorded.find(entry=>entry.root===canonical);
               const id=existing?.id??"ws-"+createHash("sha256").update(canonical).digest("hex").slice(0,16);
               requests.push({id,root:canonical,...(selection.role===undefined?{}:{role:selection.role})});
             }
             const retiring=(args.revoke_stale_ids as string[]|undefined)??[];
             if(retiring.length){
               const inventory=await inspectTrustedWorkspaceRecovery(directory);
               if(retiring.some(id=>!inventory.some(item=>item.workspace_id===id&&item.state==="STALE")))
                 throw new ConnectorError("PERMISSION_DENIED","Only currently verified stale IDs can be retired");
               // Fence old process admission BEFORE the durable revocation publication.
               for(const id of retiring){processes.fenceWorkspace(id);durable.fenceWorkspace(id);}
             }
             const bound=await publishScope(beforePublish=>selections[0]!.role===undefined?
               enrollReadOnlyBatch(requests,directory,beforePublish):
               enrollRolesTrustedBatch(requests.map(request=>({...request,role:request.role!})),directory,beforePublish,(args.revoke_stale_ids as string[]|undefined)??[]),
               (durable,items)=>{for(const item of items){const active=durable.get(item.id);if(!active||grantKey(active)!==grantKey(item.grant))throw Error("Bound grant changed after publication");}});
             await durable.initialize();
             const retiredProcesses:Array<{workspace_id:string;state:string}>=[];
             for(const id of retiring){
               const stopped=await stopManaged(id);
               retiredProcesses.push({workspace_id:id,state:stopped.state});
             }
             const admission=new Map<string,boolean>();
             for(const item of bound){
               const prior=[...processRevocations.entries()].filter(([id,value])=>id===item.id||sameProcessRoot(value.grant,item.grant));
               let resumed=true;
               for(const [id,value] of prior){
                 value.continuation=false;
                 const a=processes.resumeWorkspace(id),b=durable.resumeWorkspace(id);
                 if(!a||!b){processes.fenceWorkspace(id);durable.fenceWorkspace(id);resumed=false;}
               }
               if(prior.length){
                 if(resumed){const a=processes.resumeWorkspace(item.id),b=durable.resumeWorkspace(item.id);resumed=a&&b;}
                 if(!resumed){processes.fenceWorkspace(item.id);durable.fenceWorkspace(item.id);}
               }
               admission.set(item.id,resumed);
             }
             await options.onScopeChanged?.("bind",bound.map(item=>item.id));
             return bound.map(item=>({workspace_id:item.id,root:item.root,role:item.grant.role??null,permissions:item.grant.permissions,revision:item.grant.revision,...workspaceFileState(item.grant),
               ...(retiredProcesses.length?{retired_stale_processes:retiredProcesses}:{ }),
               ...(admission.get(item.id)===false?{managed_processes:{state:"UNKNOWN",reason:"Process admission remains fenced: previous managed work is not confirmed stopped"}}:{})}));
           });
          }break;
        case "unbind_workspace":
          requireProtectedState();
          if(typeof args.workspace_id!=="string"||Object.keys(args).length!==1)throw Error("INVALID_ARGUMENTS");
          {const workspaceId=args.workspace_id;
           result=await serializeScope(async()=>{
             const active=registry.get(workspaceId),previous=processRevocations.get(workspaceId);
             if(!active){
               if(!previous?.confirmed||!previous.continuation)throw new ConnectorError("WORKSPACE_NOT_FOUND","Unknown workspace");
               const readback=await loadTrustedRegistry(grantDirectory());
               if(readback.get(workspaceId))throw new ConnectorError("RESULT_UNKNOWN","Revoked grant is active again; reload scope");
               await authorizeScope();
             }else{
               // This is synchronous and precedes every revocation-publication await.
               processes.fenceWorkspace(workspaceId);durable.fenceWorkspace(workspaceId);
               const revocation={grant:active,confirmed:false,continuation:false};
               processRevocations.set(workspaceId,revocation);
               await publishScope(beforePublish=>revokeTrusted(workspaceId,grantDirectory(),beforePublish),(durable)=>{if(durable.get(workspaceId))throw Error("Revoked grant remains active after publication");});
               revocation.confirmed=true;revocation.continuation=true;
             }
             const managed_processes=await stopManaged(workspaceId);
             await options.onScopeChanged?.("unbind");
             return {workspace_id:workspaceId,revoked:true,managed_processes};
           });
          }break;
        case "list_directory":
          if(typeof args.workspace_id!=="string"||typeof args.path!=="string"||Object.keys(args).length!==2)throw Error("INVALID_ARGUMENTS");
          {const listing=await scopedRead().list(args.path);
           if(listing.truncated)throw Error("READ_LIMIT_EXCEEDED");
           result=listing.entries.map(({name,kind})=>({name,kind}));
          }break;
        case "ci_list_runs":
          if(typeof args.workspace_id!=="string"||Object.keys(args).length!==1)throw Error("INVALID_ARGUMENTS");
          registry.requireGrant(args.workspace_id,"read");
          result=(await (ciStore??new CiJournalStore()).list()).filter(r=>r.workspace_id===args.workspace_id);break;
        case "ci_prepare_source":
          if(typeof args.workspace_id!=="string"||Object.keys(args).length!==1)throw Error("INVALID_ARGUMENTS");
          requireNativeBackend(sourceCapture);
          registry.requireGrant(args.workspace_id,"read");
          result=await sourceService().prepare(args.workspace_id);break;
        case "ci_run":
          if(typeof args.workspace_id!=="string"||typeof args.workflow!=="string"||typeof args.source_run_id!=="string"||Object.keys(args).length!==3)throw Error("INVALID_ARGUMENTS");
          requireNativeBackend(ciExecutor);
          registry.requireGrant(args.workspace_id,"execute");
          await sourceService().requireOwned(args.workspace_id,args.source_run_id);
          result=await ciService().submit(args.workspace_id,args.workflow,args.source_run_id);break;
        case "ci_rerun_failed":
          if(typeof args.workspace_id!=="string"||typeof args.run_id!=="string"||Object.keys(args).length!==2)throw Error("INVALID_ARGUMENTS");
          registry.requireGrant(args.workspace_id,"execute");
          requireNativeBackend(ciExecutor);
          result=await ciService().rerunFailed(args.workspace_id,args.run_id);break;
        case "ci_cancel":
          if(typeof args.workspace_id!=="string"||typeof args.run_id!=="string"||Object.keys(args).length!==2)throw Error("INVALID_ARGUMENTS");
          registry.requireGrant(args.workspace_id,"execute");
          result=await ciService().cancel(args.workspace_id,args.run_id);break;
        case "ci_status":
          if(typeof args.workspace_id!=="string"||typeof args.run_id!=="string"||Object.keys(args).length!==2)throw Error("INVALID_ARGUMENTS");
          registry.requireGrant(args.workspace_id,"read");
          {const record=await (ciStore??new CiJournalStore()).load(args.run_id);
           if(record.workspace_id!==args.workspace_id)throw Error("RUN_NOT_FOUND");
           result=record;
          }break;
        case "ci_logs":
          if(typeof args.workspace_id!=="string"||typeof args.run_id!=="string"||Object.keys(args).some(k=>!["workspace_id","run_id","cursor","limit"].includes(k))||!validPage(args,100))throw Error("INVALID_ARGUMENTS");
          registry.requireGrant(args.workspace_id,"read");
          {const run=await (ciStore??new CiJournalStore()).load(args.run_id);
           if(run.workspace_id!==args.workspace_id)throw Error("RUN_NOT_FOUND");
           result=await (logs??new CiLogStore()).page(args.run_id,Number(args.cursor??0),Number(args.limit??50));
          }break;
        case "ci_artifacts":case "ci_read_artifact":
          if(typeof args.workspace_id!=="string"||typeof args.run_id!=="string"||Object.keys(args).some(k=>!["workspace_id","run_id","artifact"].includes(k)))throw Error("INVALID_ARGUMENTS");
          registry.requireGrant(args.workspace_id,"read");
          {const run=await (ciStore??new CiJournalStore()).load(args.run_id);
           if(run.workspace_id!==args.workspace_id)throw Error("RUN_NOT_FOUND");
           if(call.name==="ci_artifacts"){
            if(args.artifact!==undefined)throw Error("INVALID_ARGUMENTS");
            result=await (artifacts??new CiArtifactStore()).list(args.run_id);
           }else{
            if(typeof args.artifact!=="string")throw Error("INVALID_ARGUMENTS");
            const expected=run.evidence?.artifact_hashes?.[args.artifact];
            if(typeof expected!=="string"||!/^[a-f0-9]{64}$/.test(expected))throw Object.assign(Error("Artifact has no verified hash"),{code:"ARTIFACT_HASH_MISMATCH"});
            const data=await (artifacts??new CiArtifactStore()).read(args.run_id,args.artifact);
            if(data.metadata.sha256!==expected)throw Object.assign(Error("Artifact hash does not match recorded evidence"),{code:"ARTIFACT_HASH_MISMATCH"});
            result={...data.metadata,base64:Buffer.from(data.bytes).toString("base64")};
           }
          }break;
        case "ci_list_workflows":
          if(typeof args.workspace_id!=="string"||Object.keys(args).length!==1)throw Error("INVALID_ARGUMENTS");
          {registry.requireGrant(args.workspace_id,"read");
           const candidates=[".gsa/ci.json",".gsa/ci.yaml"];
           const workflows=[];
           for(const relative of candidates){
             let data:Buffer;
             try{data=await scopedRead().read(relative,65536);}
             catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")continue;if((e as NodeJS.ErrnoException).code==="READ_LIMIT_EXCEEDED")throw Error("CI_MANIFEST_TOO_LARGE");throw e;}
             try{
               const parsed=parseCiManifest(new TextDecoder("utf-8",{fatal:true}).decode(data));
               workflows.push({path:relative,format:relative.endsWith(".yaml")?"yaml":"json",...validateWorkflow(parsed)});
             }catch(e){workflows.push({path:relative,format:relative.endsWith(".yaml")?"yaml":"json",validation:"INVALID",reason:e instanceof Error?e.message:"UNKNOWN_ERROR"});}
           }
           result={workflows,execution_allowed:false};
          }break;
        case "ci_validate_workflow":
          if(typeof args.workspace_id!=="string"||typeof args.workflow!=="string"||Object.keys(args).length!==2)throw Error("INVALID_ARGUMENTS");
          {let data:Buffer;
           try{data=await scopedRead().read(args.workflow,65536);}catch(e){if((e as NodeJS.ErrnoException).code==="READ_LIMIT_EXCEEDED")throw Error("CI_MANIFEST_TOO_LARGE");throw e;}
           const text=new TextDecoder("utf-8",{fatal:true}).decode(data);
           let parsed:unknown;
           try{parsed=parseCiManifest(text);}catch{throw Error("CI_MANIFEST_INVALID");}
           result={...validateWorkflow(parsed),execution_allowed:false,format:"Strict YAML subset or JSON"};
          }break;
        case "list_capabilities":
          if(Object.keys(args).some(k=>k!=="workspace_id")||(args.workspace_id!==undefined&&typeof args.workspace_id!=="string"))throw Error("INVALID_ARGUMENTS");
          {if(typeof args.workspace_id==="string"&&!registry.get(args.workspace_id))throw Error("WORKSPACE_NOT_FOUND");
           const protectedStorage=protectedStateCapability();
           const read=["connector_status","list_workspaces","get_workspace","inspect_workspace_recovery","bind_workspaces","unbind_workspace","list_directory","fetch_file","fetch_file_bytes","get_file_info","search","glob","list_capabilities","ci_validate_workflow","ci_list_workflows","ci_list_runs","ci_status","ci_artifacts","ci_read_artifact","ci_logs"].filter(name=>protectedStorage.available||!controlledToolNames.has(name));
           const execution=sandbox?.verified?["run_command","start_process","stop_process","list_processes","process_status","process_output","git_status","git_diff","git_log","git_show","compare_commits","git_add","git_commit","create_branch","git_checkout"]:[];
           if(options.processPersistence&&protectedStorage.available)read.push("list_processes","process_status","process_output");
           const ci=ciExecutor?.verified?["ci_run","ci_rerun_failed","ci_cancel"]:[];
           if(sourceCapture?.verified)ci.push("ci_prepare_source");
           if(fileTransactionReadbackAvailable())read.push("get_file_transaction");
           if(directoryAvailable())read.push("inspect_directory","get_directory_copy");
           const files=protectedStorage.available?[...fileOperations,...(fileOperations.includes("create_file")&&controlStore?["create_file_bytes","import_image_file","edit_file_as_new_version"]:fileOperations.includes("create_file")?["create_file_bytes"]:[]),...(fileOperations.includes("update_file")?["update_file_bytes"]:[]),...(batchFileWrites?["batch_file_operations"]:[])]:[];
           const enabled=new Set([...read,...files,...execution,...ci,...(controlStore&&protectedStorage.available?["acquire_control","renew_control","release_control"]:[])]);
           result={desktopPaused,desktopPauseReason,workspace_roles:["workspace","reference"],workspace_role_semantics:"grant-intent; backend-availability-reported-separately",protected_state_available:protectedStorage.available,protected_state_reason:protectedStorage.reason??null,read,files,execution,ci,blocked:plannedTools.map(t=>t.name).filter(n=>!enabled.has(n)),shellIsolation:sandbox?.verified?"none (user account)":"blocked",...fileCapabilities(),...processHistory(),git:sandbox?.verified?"local-only; network-blocked":"blocked",command_confinement:sandbox?.verified?"none (user account)":null,state_integrity_vs_commands:sandbox?.verified?"not_protected":null,executionEnvironment:sandbox?.verified?"macos-native":null,workspaceMode:sandbox?.verified?"host-workspace":null,restartRecovery:options.processPersistence?.store.health?.().admission_blocked?"degraded-process-journal":"blocked"};
          }break;
        case "glob":
          if(typeof args.workspace_id!=="string"||typeof args.path!=="string"||typeof args.pattern!=="string"||Object.keys(args).length!==3||args.pattern.length>160||!args.pattern)throw Error("INVALID_ARGUMENTS");
          {
           const pattern=args.pattern as string;
           if(pattern.includes("/")||pattern.includes(String.fromCharCode(92))||pattern.includes("**"))throw Error("INVALID_GLOB");
           // Dynamic programming bounds work by pattern length × filename length.
           // A regex made from repeated .* can backtrack exponentially.
           const matches=(name:string)=>{
            let previous=Array<boolean>(pattern.length+1).fill(false);previous[0]=true;
            for(let j=1;j<=pattern.length;j++)previous[j]=previous[j-1]&&pattern[j-1]==="*";
            for(let i=0;i<name.length;i++){
             const ch=name[i]; // Match UTF-16 units consistently, as the previous regex did.
             const next=Array<boolean>(pattern.length+1).fill(false);
             for(let j=1;j<=pattern.length;j++)next[j]=pattern[j-1]==="*"?next[j-1]||previous[j]:previous[j-1]&&(pattern[j-1]==="?"||pattern[j-1]===ch);
             previous=next;
            }
            return previous[pattern.length];
           };
           const found=[];
           const listing=await scopedRead().list(args.path);
           for(const e of listing.entries)
             if(!e.symlink&&matches(e.name))found.push({name:e.name,kind:e.kind});
           result={entries:found,truncated:listing.truncated};
          }break;
        case "get_file_info":
          if(typeof args.workspace_id!=="string"||typeof args.path!=="string"||Object.keys(args).length!==2)throw Error("INVALID_ARGUMENTS");
          {const stat=await scopedRead().info(args.path);
           const sha256=stat.base64===undefined?null:createHash("sha256").update(Buffer.from(stat.base64,"base64")).digest("hex");
           result={path:args.path,kind:stat.kind,size:stat.size,mtime:new Date(stat.mtimeMs).toISOString(),sha256};
          }break;
        case "search":
          if(typeof args.workspace_id!=="string"||typeof args.path!=="string"||typeof args.query!=="string"||Object.keys(args).length!==3||!args.query||args.query.length>200)throw Error("INVALID_ARGUMENTS");
          {
           const matches:Array<{path:string;line:number;snippet:string}>=[];
           let examined=0,truncated=false,directories=0,skippedHidden=0;
           const pending=[args.path as string];
           while(pending.length&&examined<200&&directories<200){
             const rel=pending.shift()!;
             const listing=await scopedRead().list(rel);directories++;
             truncated||=listing.truncated;
             for(const e of listing.entries){
               if(e.name.startsWith(".")){skippedHidden++;truncated=true;continue;}
               if(e.symlink)continue;
               if(e.kind!=="directory"&&e.kind!=="file")continue;
               if(examined>=200){truncated=true;break;}
               const child=rel==="."?e.name:rel+"/"+e.name;
               if(e.kind==="directory"){if(pending.length<100)pending.push(child);else truncated=true;continue;}
               if(e.kind!=="file")continue;
               examined++;
               let data:Buffer;
               try{data=await scopedRead().read(child,65536);}catch(e){if((e as NodeJS.ErrnoException).code==="READ_LIMIT_EXCEEDED"){truncated=true;continue;}throw e;}
               let lines:string[];
               try{lines=new TextDecoder("utf-8",{fatal:true}).decode(data).split(/\r?\n/);}catch{continue;}
               for(let i=0;i<lines.length;i++)if(lines[i].includes(args.query as string)){
                 if(matches.length>=100){truncated=true;break;}
                 matches.push({path:child,line:i+1,snippet:lines[i].slice(0,240)});
               }
             }
           }
           result={matches,files_examined:examined,skipped_hidden:skippedHidden,truncated:truncated||pending.length>0};
          }break;
        case "fetch_file_bytes":
          if(typeof args.workspace_id!=="string"||typeof args.path!=="string"||Object.keys(args).length!==2)throw Error("INVALID_ARGUMENTS");
          {const data=await scopedRead().read(args.path,8*1024*1024);
           result={path:args.path,base64:Buffer.from(data).toString("base64"),bytes:data.byteLength,sha256:createHash("sha256").update(data).digest("hex")};
          }break;
        case "fetch_file":
          if(typeof args.workspace_id!=="string"||typeof args.path!=="string"||Object.keys(args).some(k=>!["workspace_id","path","start_line","max_lines"].includes(k))||(args.start_line!==undefined&&(!Number.isInteger(args.start_line)||Number(args.start_line)<1))||(args.max_lines!==undefined&&(!Number.isInteger(args.max_lines)||Number(args.max_lines)<1||Number(args.max_lines)>500)))throw Error("INVALID_ARGUMENTS");
          {const data=await scopedRead().read(args.path,8*1024*1024);
           const value=new TextDecoder("utf-8",{fatal:true}).decode(data);
           const lines=value.split(/\r?\n/);
           const start=Number(args.start_line??1),count=Number(args.max_lines??500);
           result={path:args.path,text:lines.slice(start-1,start-1+count).join("\n"),start_line:start,end_line:Math.min(lines.length,start-1+count),total_lines:lines.length,truncated:start-1+count<lines.length};
          }break;
        case "inspect_directory": {
          requireProtectedState();
          if(!directoryAvailable())throw Error("SECURITY_BLOCKED");
          if(Object.keys(args).length!==2||typeof args.workspace_id!=="string"||!args.workspace_id||Object.keys(args).some(k=>!["workspace_id","path"].includes(k)))throw Error("INVALID_ARGUMENTS");
          const source={workspace_id:args.workspace_id,path:directoryPath(args.path,true)};
          registry.requireGrant(source.workspace_id,"read");
          result=publicDirectoryManifest(await nativeFiles!.directoryCopies!.inspect(source));break;
        }
        case "get_directory_copy": {
          requireProtectedState();
          if(!directoryAvailable())throw Error("SECURITY_BLOCKED");
          if(Object.keys(args).length!==1||typeof args.copy_id!=="string")throw Error("INVALID_ARGUMENTS");
          try{assertDirectoryCopyId(args.copy_id);}catch{throw Error("INVALID_ARGUMENTS");}
          return directoryResult(await nativeFiles!.directoryCopies!.readCopy(args.copy_id),args.copy_id);
        }
        case "copy_directory": {
          requireProtectedState();
          if(!directoryAvailable())throw Error("SECURITY_BLOCKED");
          const observed=await dispatchFileMutation(call.name,args,registry,nativeFiles);
          return directoryResult(observed,args.copy_id as string);
        }
        case "get_file_transaction": {
          if(Object.keys(args).length!==1||typeof args.transaction_id!=="string")throw Error("INVALID_ARGUMENTS");
          try{assertFileTransactionId(args.transaction_id);}catch{throw Error("INVALID_ARGUMENTS");}
          requireProtectedState();
          const recovery=nativeFiles?.recoverableMutations;
          if(!fileTransactionReadbackAvailable()||!recovery?.readTransaction)throw Error("SECURITY_BLOCKED");
          const observed=await recovery.readTransaction(args.transaction_id);
          const outcomeKeys=["transaction_id","status","intent","observations","retained_handles","reason"];
          if(!observed||typeof observed!=="object"||Array.isArray(observed)||Object.keys(observed).length!==outcomeKeys.length||Object.keys(observed).some(key=>!outcomeKeys.includes(key)))throw Error("INVALID_FILE_TRANSACTION");
          // Validate the outcome boundary without inventing observations or journal scope.
          const outcome=fileTransactionOutcome({...observed,revision:1});
          if(outcome.transaction_id!==args.transaction_id)throw Error("INVALID_FILE_TRANSACTION");
          if(outcome.status!=="APPLIED")return {isError:true,content:[{type:"text",text:JSON.stringify({ok:false,code:outcome.status==="UNKNOWN"?"RESULT_UNKNOWN":"FILE_TRANSACTION_CONFLICT",result:outcome})}]};
          result=outcome;break;
        }
        case "edit_file_as_new_version":
          if(!fileOperations.includes("create_file"))fileMutationDenied();
          if(!protectedStateCapability().available||!controlStore)throw Error("SECURITY_BLOCKED");
          result=await dispatchFileMutation(call.name,args,registry,nativeFiles);break;
        case "import_image_file": {
          if(!fileOperations.includes("create_file"))fileMutationDenied();
          if(!protectedStateCapability().available||!controlStore)throw Error("SECURITY_BLOCKED");
          if(typeof args.workspace_id!=="string"||typeof args.path!=="string")throw Error("INVALID_ARGUMENTS");
          if(!Object.hasOwn(args,"file"))throw Error("FILEPARAM_MISSING");
          if(Object.keys(args).length!==3)throw Error("INVALID_ARGUMENTS");
          registry.requireGrant(args.workspace_id,"write");
          const relative=directoryPath(args.path,false);
          const downloaded=await (options.downloadImageFile??downloadChatGptImage)(args.file,relative);
          const saved=await dispatchFileMutation("create_file_bytes",{
            workspace_id:args.workspace_id,path:relative,base64:downloaded.bytes.toString("base64")
          },registry,nativeFiles);
          // Native result is the write acknowledgement. The Skill performs an
          // independent get_file_info/fetch_file_bytes readback before PASS.
          result={...saved,mime_type:downloaded.mime_type,bytes:downloaded.size,source_sha256:downloaded.sha256};
          break;
        }
        case "create_file_bytes":case "update_file_bytes":case "create_file":case "update_file":case "edit_file":case "apply_patch":case "create_directory":case "delete_file":case "copy_file":case "move_file":
          if(!fileOperations.includes(call.name==="create_file_bytes"?"create_file":call.name==="update_file_bytes"?"update_file":call.name))fileMutationDenied();
          result=await dispatchFileMutation(call.name,args,registry,nativeFiles);
          if(result&&typeof result==="object"&&"transaction_id" in result&&"status" in result&&(result.status==="CONFLICT"||result.status==="UNKNOWN")){
            return {isError:true,content:[{type:"text",text:JSON.stringify({ok:false,code:result.status==="UNKNOWN"?"RESULT_UNKNOWN":"FILE_TRANSACTION_CONFLICT",result})}]};
          }
          break;
        case "git_status":case "git_diff":case "git_log":case "git_show":case "compare_commits":
        case "git_add":case "git_commit":case "create_branch":case "git_checkout":case "git_fetch":case "git_pull":case "git_push":
          if(typeof args.workspace_id!=="string")throw Error("INVALID_ARGUMENTS");
          requireNativeBackend(sandbox);
          registry.requireGrant(args.workspace_id,["git_status","git_diff","git_log","git_show","compare_commits"].includes(call.name)?"read":"execute");
          {const {workspace_id,...parameters}=args;
           result=await executeGit(sandbox,args.workspace_id,call.name,parameters);
          }break;
        case "run_command":
          if(typeof args.workspace_id!=="string"||typeof args.command!=="string"||!Array.isArray(args.args)||args.args.some(x=>typeof x!=="string")||(args.cwd_relative!==undefined&&typeof args.cwd_relative!=="string")||Object.keys(args).some(k=>!["workspace_id","command","args","cwd_relative"].includes(k)))throw Error("INVALID_ARGUMENTS");
          requireNativeBackend(sandbox);
          registry.requireGrant(args.workspace_id,"execute");
          {const request={workspace_id:args.workspace_id,executable:args.command,argv:args.args as string[],cwd_relative:typeof args.cwd_relative==="string"?args.cwd_relative:".",time_limit_ms:30000,max_output_bytes:65536,network_allowed:false};
           result=options.processPersistence?await durable.run(request,sandbox!):await processes.run(request);
          }break;
        case "start_process":
          if(typeof args.workspace_id!=="string"||typeof args.command!=="string"||!Array.isArray(args.args)||args.args.some(x=>typeof x!=="string")||(args.cwd_relative!==undefined&&typeof args.cwd_relative!=="string")||Object.keys(args).some(k=>!["workspace_id","command","args","cwd_relative"].includes(k)))throw Error("INVALID_ARGUMENTS");
          if(!nativeProcesses)requireNativeBackend(sandbox);
          registry.requireGrant(args.workspace_id,"execute");
          {const request={workspace_id:args.workspace_id,executable:args.command,argv:args.args as string[],cwd_relative:typeof args.cwd_relative==="string"?args.cwd_relative:".",time_limit_ms:30000,max_output_bytes:65536,network_allowed:false};
           result=nativeProcesses?await durable.start(request):options.processPersistence?await durable.startCommand(request,sandbox!):processes.start(request);
          }break;
        case "stop_process":
          if(typeof args.workspace_id!=="string"||typeof args.process_id!=="string"||Object.keys(args).length!==2)throw Error("INVALID_ARGUMENTS");
          if(!nativeProcesses)requireNativeBackend(sandbox);
          registry.requireGrant(args.workspace_id,"execute");
          result=durableHistory?await durable.stop(args.workspace_id,args.process_id):await processes.stop(args.workspace_id,args.process_id);break;
        case "list_processes":
          if(typeof args.workspace_id!=="string"||Object.keys(args).length!==1)throw Error("INVALID_ARGUMENTS");
          registry.requireGrant(args.workspace_id,"execute");
          result=durableHistory?await durable.list(args.workspace_id):processes.list(args.workspace_id);break;
        case "process_status":case "process_output":
          if(typeof args.workspace_id!=="string"||typeof args.process_id!=="string"||
            Object.keys(args).some(k=>!(call.name==="process_output"?["workspace_id","process_id","cursor","limit"]:["workspace_id","process_id"]).includes(k))||
            !validPage(args,65536))throw Error("INVALID_ARGUMENTS");
          registry.requireGrant(args.workspace_id,"execute");
          if(!durableHistory&&(args.cursor!==undefined||args.limit!==undefined))throw Error("SECURITY_BLOCKED");
          result=durableHistory?(call.name==="process_status"?await durable.status(args.workspace_id,args.process_id):await durable.output(args.workspace_id,args.process_id,Number(args.cursor??0),Number(args.limit??65536))):processes.get(args.workspace_id,args.process_id);break;
        case "batch_file_operations":
          if(!batchFileWrites)fileMutationDenied();
          if(typeof args.workspace_id!=="string"||Object.keys(args).some(k=>!["workspace_id","operations"].includes(k)))throw Error("INVALID_ARGUMENTS");
          result=await batchFileOperations(registry,nativeFiles,args.workspace_id,args.operations);break;
        default: if(plannedToolNames.has(call.name))throw Error("SECURITY_BLOCKED"); else throw Error("UNKNOWN_TOOL");
      }
      if(readSession)await (readSession as WorkspaceReadSession).finish();
      return {content:[{type:"text",text:JSON.stringify({ok:true,result})}]};
    } catch(e) {
      const code=e&&typeof e==="object"&&"code" in e&&typeof e.code==="string"?e.code:e instanceof Error?e.message:"UNKNOWN_ERROR";
      // A *public DNS suffix* can identify a missing allowlist entry without
      // ever reflecting a signed URL, token, path, or subdomain.
      const hostSuffix=code==="IMAGE_URL_HOST_REJECTED"&&e&&typeof e==="object"?
        (e as {host_suffix?:unknown}).host_suffix:undefined;
      return {isError:true,content:[{type:"text",text:JSON.stringify({ok:false,code,
        ...(typeof hostSuffix==="string"&&/^[a-z0-9-]{1,63}\.[a-z0-9-]{2,63}$/.test(hostSuffix)?{host_suffix:hostSuffix}:{}),
        ...(code==="FILE_GRANT_SYNC_REQUIRED"?{
          operation:call.name,backend_state:"PENDING_RUNTIME_GRANT",required_action:"INSPECT_OR_REBIND_WORKSPACE",retryable_before_recovery:false
        }:{}),
        ...(code==="FILE_GRANT_RECOVERY_REQUIRED"?{
          operation:call.name,
          backend_state:"REQUIRES_SIGNED_REINSTALL",
          required_action:"STOP_OWNER_AND_APPLY_QUALIFIED_RECOVERY",
          retryable_before_recovery:false
        }:{}),
        ...(code==="SESSION_BUSY"&&e instanceof ControlLeaseError&&e.expires_at!==undefined?{expires_at:e.expires_at}:{}),
        ...(e instanceof Error?{message:e.message}:{})
      })}]};
    } finally {
      if(readSession)try{await (readSession as WorkspaceReadSession).dispose();}
      catch(e){return {isError:true,content:[{type:"text",text:JSON.stringify({ok:false,code:"READ_CLEANUP_UNCONFIRMED",message:e instanceof Error?e.message:"READ_CLEANUP_UNCONFIRMED"})}]};}
    }
  };
  // Best effort only: a failing or slow journal load is reported as DEGRADED, never as a tool failure.
  const bestEffortJournalReady=async(load:Promise<void>)=>{
    let timer:NodeJS.Timeout|undefined;
    try{await Promise.race([load.catch(()=>{}),new Promise<void>(resolve=>{timer=setTimeout(resolve,2000);timer.unref();})]);}
    finally{if(timer)clearTimeout(timer);}
  };
  // Diagnostics and non-process tools must not fail on (or inherit failures from) the journal load.
  const needsProcessJournal=new Set(["run_command","start_process","stop_process","list_processes","process_status","process_output"]);
  return async(call:ToolCall):Promise<ToolResult>=>{
    try{
      if(options.processPersistence){
        if(needsProcessJournal.has(call.name))await durable.initialize();
        else await bestEffortJournalReady(durable.initialize());
      }
      if(!controlStore||!controlledToolNames.has(call.name))return await invoke(call);
      const {control_token,...args}=call.arguments??{};
      if(typeof control_token!=="string")throw new ControlLeaseError("SESSION_INVALID","Controller token is required");
      return await withControlToken(controlStore,control_token,()=>invoke({...call,arguments:args}));
    }catch(error){
      const code=error&&typeof error==="object"&&"code" in error&&typeof error.code==="string"?error.code:"INTERNAL_ERROR";
      return {isError:true,content:[{type:"text",text:JSON.stringify({ok:false,code,...(code==="INTERNAL_ERROR"&&error instanceof Error?{message:error.message}:{})})}]};
    }
  };
}

/** Per-transport admission, shared by stdio and HTTP. Controls retain capacity. */
export function limitToolCalls(invoke:(call:ToolCall)=>Promise<ToolResult>):(call:ToolCall)=>Promise<ToolResult>{
 const urgentControls=new Set(["release_control","renew_control","stop_process","ci_cancel"]);
 let activeCalls=0,activeControls=0;
 return async call=>{
  const urgent=urgentControls.has(call.name);
  if(urgent?activeControls>=4:activeCalls>=32)throw Error("SERVER_BUSY");
  if(urgent)activeControls++;else activeCalls++;
  try{return await invoke(call);}finally{if(urgent)activeControls--;else activeCalls--;}
 };
}

/** JSON-RPC MCP stdio adapter; no external dependencies and no privileges.
 * Framing is newline-delimited JSON per MCP stdio transport.
 */
export async function runStdio(registry=new WorkspaceRegistry(),invoke:(call:ToolCall)=>Promise<ToolResult>=createReadOnlyTools(registry),streams:{input:import("node:stream").Readable;output:import("node:stream").Writable}={input:process.stdin,output:process.stdout}):Promise<void> {
  const {createInterface}=await import("node:readline");
  const version="2025-03-26";
  const pending=new Set<Promise<void>>();
  const callTool=limitToolCalls(invoke);
  const handle=async(line:string):Promise<void>=>{
    let id: unknown,parsed=false;
    try {
      const req=JSON.parse(line) as {jsonrpc?:string;id?:unknown;method?:string;params?:Record<string,unknown>};
      parsed=true;id=req.id;
      if(req.jsonrpc!=="2.0") throw Error("INVALID_REQUEST");
      if(req.method==="notifications/initialized") return;
      let result:unknown;
      if(req.method==="initialize") result={protocolVersion:version,capabilities:{tools:{listChanged:false}},serverInfo:{name:"gsa-localconnector",version:"0.1.0"}};
      else if(req.method==="ping") result={};
      else if(req.method==="tools/list") result={tools:toolDefinitions()};
      else if(req.method==="tools/call") {
        if(!req.params||typeof req.params.name!=="string")throw Error("INVALID_PARAMS");
        result=await callTool({name:req.params.name,arguments:req.params.arguments as Record<string,unknown>});
      } else throw Error("METHOD_NOT_FOUND");
      if(id!==undefined)streams.output.write(JSON.stringify({jsonrpc:"2.0",id,result})+"\n");
    } catch(e) {
      if(!parsed){streams.output.write(JSON.stringify({jsonrpc:"2.0",id:null,error:{code:-32700,message:"Parse error"}})+"\n");return;}
      if(id!==undefined)streams.output.write(JSON.stringify({jsonrpc:"2.0",id,error:{code:e instanceof Error&&e.message==="INVALID_REQUEST"?-32600:e instanceof Error&&e.message==="METHOD_NOT_FOUND"?-32601:-32603,message:e instanceof Error?e.message:"Internal error"}})+"\n");
    }
  };
  for await(const line of createInterface({input:streams.input,crlfDelay:Infinity})) {
    if(!line.trim())continue;
    // JSON-RPC IDs correlate responses; held jobs must not serialize controls.
    const task=handle(line);pending.add(task);
    void task.then(()=>pending.delete(task),()=>pending.delete(task));
  }
  await Promise.allSettled(pending);
}
