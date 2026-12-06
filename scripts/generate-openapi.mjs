import fs from "node:fs";
import ts from "typescript-api";
import { z } from "zod";
import YAML from "yaml";

// Read only local route definitions. Evaluate only their declarative Zod schemas,
// never import a service or execute a request handler/database operation.
const files = [
  ["candidate-service","app.ts",4101], ["candidate-service","index.ts",4101],
  ["exam-service","app.ts",4102], ["exam-service","answerSheets.ts",4102],
  ["exam-service","scoringApi.ts",4102], ["exam-service","resultPublicationApi.ts",4102],
  ["eligibility-service","index.ts",4103], ["api-gateway","index.ts",4000],
];
const spec = { openapi:"3.1.0", info:{ title:"ParikshaHub local API",version:"1.0.0",description:"Implemented candidate, operator, worker and simulator interfaces. Deployment is excluded. Each operation specifies its owning server. Candidate bearer tokens and staff operator keys are separate. Department callbacks use the operator header, not cryptographic payload signatures. JSON records may contain additional fields; decimal database values are serialized as strings. Cross-field business validation is enforced by handlers, beyond the structural schemas below." }, servers:[{url:"http://localhost:4101",description:"Candidate service"}], tags:[], paths:{}, components:{securitySchemes:{bearerAuth:{type:"http",scheme:"bearer",bearerFormat:"JWT"},operatorKey:{type:"apiKey",in:"header",name:"x-exam-operator-key"},gatewaySignature:{type:"apiKey",in:"header",name:"x-gateway-signature",description:"Hex HMAC-SHA256 of JSON.stringify(parsed request body) using GATEWAY_WEBHOOK_SECRET. This is the simulator callback contract, not a signature over original HTTP bytes."}},schemas:{}} };
const walk=(node,visit)=>{ visit(node); ts.forEachChild(node,n=>walk(n,visit)); };
const errors=[];
for(const [service,name,port] of files) {
  const path=`services/${service}/src/${name}`, source=fs.readFileSync(path,"utf8");
  const tree=ts.createSourceFile(path,source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
  const env={z,maxFileBytes:50*1024*1024,allowedTypes:new Set(["application/pdf","image/jpeg","image/png"])};
  const evaluate=node=>new Function(...Object.keys(env),`return (${node.getText(tree)});`)(...Object.values(env));
  for(const statement of tree.statements) if(ts.isVariableStatement(statement)) for(const d of statement.declarationList.declarations) if(d.initializer && ts.isIdentifier(d.name) && /Schema$/.test(d.name.text)) env[d.name.text]=evaluate(d.initializer);
  function jsonSchema(node) { const schema=z.toJSONSchema(evaluate(node),{io:"input"}); delete schema.$schema; return schema; }
  walk(tree,node=>{
    if(!ts.isCallExpression(node)||!ts.isPropertyAccessExpression(node.expression)||!['app','router'].includes(node.expression.expression.getText(tree))||!['get','post','put','patch','delete'].includes(node.expression.name.text)||!node.arguments[0]||!ts.isStringLiteral(node.arguments[0])) return;
    const method=node.expression.name.text, route=node.arguments[0].text, apiPath=route.replace(/:([A-Za-z0-9_]+)/g,"{$1}"), text=node.getText(tree);
    const isOperator=text.includes("requireOperator") || source.includes("router.use(requireOperator)") || route.startsWith("/internal/eligibility/");
    const security=isOperator?[{operatorKey:[]}]:text.includes("requireAuth")?[{bearerAuth:[]}]:route==="/payments/callback"?[{gatewaySignature:[]}]:[];
    const op={ tags:[service],operationId:service.replaceAll("-","_")+"_"+method+"_"+apiPath.replace(/[^a-zA-Z0-9]+/g,"_").replace(/^_|_$/g,""), summary:`${method.toUpperCase()} ${route}`,description:`Implemented by ${path}.`,servers:[{url:`http://localhost:${port}`}], security,parameters:[],responses:{},"x-source":path };
    for(const match of apiPath.matchAll(/\{([^}]+)\}/g)) op.parameters.push({name:match[1],in:"path",required:true,schema:{type:"string"}});
    const statuses=new Set();
    walk(node,child=>{
      if(!ts.isCallExpression(child)||!ts.isPropertyAccessExpression(child.expression))return;
      const func=child.expression.name.text;
      if(func==="parse"&&child.arguments[0]){
        const arg=child.arguments[0].getText(tree);
        if(!/^req\.(body|query|params)/.test(arg))return;
        try {
          const schema=jsonSchema(child.expression.expression);
          if(arg.startsWith("req.body")) op.requestBody={required:!arg.includes("??"),content:{"application/json":{schema}}};
          if(arg==="req.query") for(const [name,value] of Object.entries(schema.properties??{})) op.parameters.push({name,in:"query",required:schema.required?.includes(name)??false,schema:value});
          const field=arg.match(/^req\.(query|params)\.([A-Za-z0-9_]+)$/);
          if(field){const location=field[1]==="query"?"query":"path", name=field[2];const existing=op.parameters.find(p=>p.name===name&&p.in===location);const parameter={name,in:location,required:location==="path"||(!("default" in schema)&&!text.includes(`req.query.${name} ?`)),schema};if(existing)Object.assign(existing,parameter);else op.parameters.push(parameter);}
        } catch(error){errors.push(`${path} ${route}: ${error.message}`);}
      }
      if(func==="status"&&child.expression.expression.getText(tree)==="res") {
        const value=child.arguments[0]?.getText(tree); if(/^\d+$/.test(value))statuses.add(Number(value));
        if(value?.includes("504")) {statuses.add(504);statuses.add(200);}
      }
      if(func==="json"&&child.expression.expression.getText(tree)==="res") statuses.add(200);
      if(func==="header"&&child.arguments[0]&&ts.isStringLiteral(child.arguments[0])) {
        const name=child.arguments[0].text;
        if(name.startsWith("x-")&&!['x-exam-operator-key','x-gateway-signature'].includes(name)) op.parameters.push({name,in:"header",required:false,schema:{type:"string"}});
      }
    });
    if(![...statuses].some(s=>s<300))statuses.add(200);
    for(const code of new Set([...statuses,400,401,404,409,500])) op.responses[code]={description:code<300?"Successful response; see response schema and workflow notes.":({400:"Malformed input or failed business validation",401:"Missing or invalid authentication",403:"Operation disabled",404:"Resource absent or not owned by caller",409:"Conflicting identity, state, cursor or lease",500:"Unexpected server/dependency failure",503:"Dependency unavailable or injected simulator failure",504:"Simulated checkout timed out after recording a charge"}[code]??"Operation failed"),content:{"application/json":{schema:{type:"object",additionalProperties:true}}}};
    if(route==="/profile/photo")op.requestBody={required:true,description:"JPEG or PNG bytes, maximum 5 MiB.",content:Object.fromEntries(["image/jpeg","image/png"].map(m=>[m,{schema:{type:"string",format:"binary"}}]))};
    if(route.endsWith("/chunks/:partNumber")){op.requestBody={required:true,description:"Non-empty raw chunk; maximum 10 MiB. Length must match the registered part manifest.",content:{"application/octet-stream":{schema:{type:"string",format:"binary"}}}};Object.assign(op.parameters.find(p=>p.name==="partNumber").schema,{type:"integer",minimum:1});}
    const seen=new Set();op.parameters=op.parameters.filter(p=>{const key=p.in+":"+p.name;if(seen.has(key))return false;seen.add(key);return true;});
    spec.paths[apiPath]??={};
    if(spec.paths[apiPath][method]) {
      const existing=spec.paths[apiPath][method];existing.servers.push(...op.servers);existing.tags=[...new Set([...existing.tags,...op.tags])];existing.description+=" Also implemented by "+path+".";
    } else spec.paths[apiPath][method]=op;
  });
}
if(errors.length)throw new Error(errors.join("\n"));
const schema=(properties,required=[])=>({type:"object",properties,...(required.length?{required}:{}),additionalProperties:true});
const str={type:"string"}, uuid={type:"string",format:"uuid"}, integer={type:"integer"}, decimal={type:"string",description:"Prisma Decimal serialized as a JSON string"};
spec.components.schemas.Candidate=schema({id:uuid,name:str,email:{type:"string",format:"email"},createdAt:{type:"string",format:"date-time"}},["id","name","email"]);
spec.components.schemas.Result=schema({id:uuid,applicationId:uuid,candidateId:uuid,examId:str,scoringRunId:uuid,publicationId:uuid,revision:integer,revisionReason:str,answerKeyVersion:integer,rawMarks:decimal,normalizedMarks:decimal,meritRank:integer,correctCount:integer,wrongCount:integer,blankCount:integer,droppedCount:integer,markChangeExplanation:{type:["string","null"]},publishedAt:{type:"string",format:"date-time"}},["applicationId","candidateId","examId","revision","revisionReason","rawMarks","normalizedMarks","meritRank"]);
const ref=name=>({$ref:`#/components/schemas/${name}`});
const array=items=>({type:"array",items});
const prismaText=fs.readFileSync("services/candidate-service/prisma/schema.prisma","utf8");
const enums=Object.fromEntries([...prismaText.matchAll(/enum (\w+)\s*\{([^}]+)\}/g)].map(m=>[m[1],m[2].trim().split(/\s+/)]));
for(const model of ["Payment","GatewayCharge","Application","DistrictPreference"]){
  const block=prismaText.match(new RegExp(`model ${model}\\s*\\{([^}]+)\\}`))?.[1];if(!block)continue;
  const properties={};
  for(const line of block.split("\n")){
    const field=line.trim().match(/^(\w+)\s+(\w+)(\?)?/);if(!field)continue;
    const [,name,type,nullable]=field;let value={String:{type:"string"},Int:{type:"integer"},Boolean:{type:"boolean"},DateTime:{type:"string",format:"date-time"},Decimal:decimal,Json:{}}[type];
    if(enums[type])value={type:"string",enum:enums[type]};if(!value)continue;
    if(nullable)value={anyOf:[value,{type:"null"}]};properties[name]=value;
  }
  spec.components.schemas[model]=schema(properties);
}
spec.components.schemas.Payment.properties.gatewayCharge={anyOf:[ref("GatewayCharge"),{type:"null"}]};
spec.components.schemas.Application.properties.payment=ref("Payment");
spec.components.schemas.Application.properties.preferences=array({type:"object",properties:{districtId:str,rank:integer,district:schema({id:str,name:str})},additionalProperties:true});
const response=(path,method,code,value)=>{spec.paths[path][method].responses[code]={description:"Successful response",content:{"application/json":{schema:value}}};};
for(const [p,c] of [["/auth/register",201],["/auth/login",200]]) response(p,"post",c,schema({candidate:ref("Candidate"),token:str},["candidate","token"]));
response("/auth/me","get",200,schema({candidate:ref("Candidate")},["candidate"]));
response("/districts","get",200,schema({districts:array(schema({id:str,name:str},["id","name"]))},["districts"]));
response("/applications/me","get",200,schema({applications:array(ref("Application"))},["applications"]));
response("/applications","post",201,schema({application:ref("Application")},["application"]));
response("/payments/{paymentId}","get",200,schema({payment:ref("Payment")},["payment"]));
response("/results/me","get",200,schema({results:array(ref("Result"))},["results"]));
response("/results/{applicationId}","get",200,schema({result:ref("Result")},["result"]));
response("/results/{applicationId}/history","get",200,schema({revisions:array(ref("Result"))},["revisions"]));
const card=schema({applicationId:uuid,examId:str,status:str,cardVersion:integer,sha256:{type:["string","null"]},downloadUrl:{type:"string",format:"uri",description:"Signed URL valid for 60 seconds; only present for a READY card"}},["applicationId","status"]);
response("/admit-cards/me","get",200,schema({admitCards:array(card)},["admitCards"]));response("/admit-cards/{applicationId}","get",200,card);
response("/admit-cards/verify/{token}","get",200,schema({valid:{type:"boolean"},examCode:str},["valid"]));
response("/admit-cards/verify/{token}","get",400,schema({valid:{type:"boolean",const:false}},["valid"]));
for(const path of ["/internal/simulators/department/results","/internal/simulators/{channel}/deliver"]) {
  spec.paths[path].post.description+=" Idempotent by dedupeKey plus content hash. Conflicting reuse returns 409. x-simulator-failure=true injects HTTP 503. Department requests authenticate the operator header only; no payload signature is implemented.";
  response(path,"post",200,schema({accepted:{type:"boolean"},duplicate:{type:"boolean"},receiptId:uuid,rowCount:integer,provider:str},["accepted","duplicate","receiptId"]));
}
spec.paths["/internal/results/publications"].post.description+=" Requires current final shift keys, complete scores/normalisation, no unresolved uploads/reviews and latest run. Revisions after the first require revisionReason. Metadata is immutable per run. Activation can be late but never early or partial.";
spec.paths["/internal/applicants/batch"].post.description+=" Fixture-only bypass: returns 403 unless ALLOW_MANUAL_APPLICANT_IMPORT=true. Normal admission arrives through events.";
spec.paths["/internal/answer-keys"].get.parameters.push({name:"includeQuestions",in:"query",required:false,schema:{type:"boolean",default:false}});
spec.paths["/internal/admit-card/jobs/pending"].get.parameters.push({name:"limit",in:"query",required:false,schema:{type:"integer",minimum:1,maximum:500,default:100}});
spec.paths["/payments/callback"].post.description+=" Verify the x-gateway-signature HMAC of JSON.stringify(body). Retry with the same providerEventId; PAID does not regress on later stale observations.";
spec.tags=[...new Set(files.map(f=>f[0]))].map(name=>({name}));
const rendered=YAML.stringify(spec,{lineWidth:110});
if(process.argv.includes("--check")) {
  if(fs.readFileSync("docs/openapi.yaml","utf8")!==rendered)throw new Error("OpenAPI is stale; run npm run docs:generate");
} else fs.writeFileSync("docs/openapi.yaml",rendered);
console.log(`Generated ${Object.values(spec.paths).reduce((n,p)=>n+Object.keys(p).length,0)} operations from ${files.length} source files.`);
