import path from "node:path";
import {createHash} from "node:crypto";
import type {WorkspaceGrant} from "../core/contracts.js";

/** Private immutable generation key, independent of workspace descendants. */
export function runtimeGrantDirectory(installationRoot:string,grant:WorkspaceGrant):string{
 const role=grant.role??(grant.permissions.includes("write")?"workspace":"reference");
 const key=createHash("sha256").update(JSON.stringify([grant.id,grant.canonicalRoot,grant.rootIdentity.device,grant.rootIdentity.inode,grant.revision,role,[...grant.permissions].sort()])).digest("hex");
 return path.join(installationRoot,".runtime-grants-v1",key);
}
