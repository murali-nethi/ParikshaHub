import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import SwaggerParser from "@apidevtools/swagger-parser";

const root=resolve(import.meta.dirname,"..");process.chdir(root);
const generated=spawnSync(process.execPath,["scripts/generate-openapi.mjs","--check"],{stdio:"inherit"});
if(generated.status!==0)process.exit(generated.status??1);
const api=await SwaggerParser.validate("docs/openapi.yaml");
for(const file of ["README.md","docs/solution.md","docs/events.md","docs/operations.md","docs/step9-verification.md"]){
  const content=readFileSync(file,"utf8");
  for(const link of content.matchAll(/\]\(([^)]+)\)/g)){
    if(/^(https?:|#|mailto:)/.test(link[1]))continue;
    const destination=resolve(dirname(file),link[1].split("#")[0]);
    if(!existsSync(destination))throw new Error(`${file}: broken local link ${link[1]}`);
  }
}
const ids=new Set();let operations=0;
for(const [path,methods] of Object.entries(api.paths))for(const [method,operation] of Object.entries(methods)){
  if(!["get","post","put","patch","delete"].includes(method))continue;
  if(ids.has(operation.operationId))throw new Error(`Duplicate operationId ${operation.operationId}`);
  ids.add(operation.operationId);operations++;
  for(const match of path.matchAll(/\{([^}]+)\}/g))if(!operation.parameters?.some(p=>p.in==="path"&&p.name===match[1]&&p.required))throw new Error(`Missing path parameter ${path}`);
  if(!operation.servers?.length)throw new Error(`Missing service address for ${path}`);
}
console.log(`Documentation passed: valid OpenAPI, ${operations} operations, source/schema drift check, local links and unique operation IDs.`);
