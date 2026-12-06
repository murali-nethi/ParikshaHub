import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
process.chdir(root);
const command = process.argv[2];
const children = [];
function launch(bin, args) {
  if (bin === "npm" && process.env.npm_execpath) { args = [process.env.npm_execpath, ...args]; bin = process.execPath; }
  const child = spawn(bin, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" && bin === "npm", env: process.env });
  children.push(child); return child;
}
function run(bin, args) { return new Promise((done, fail) => { const child = launch(bin,args); child.once("error",fail); child.once("exit",code => code === 0 ? done() : fail(new Error(`${bin} ${args.join(" ")} exited ${code}`))); }); }
if (command === "setup") {
  const template = readFileSync(existsSync(".env") ? ".env" : ".env.example","utf8");
  let shared = template;
  for (const key of ["JWT_SECRET","GATEWAY_WEBHOOK_SECRET","EXAM_OPERATOR_KEY","ADMIT_CARD_QR_SECRET"]) {
    const pattern = new RegExp(`^${key}=.*$`,"m");
    const old = shared.match(pattern)?.[0];
    if (!old || old.includes("replace-with")) {
      const line = `${key}=${randomBytes(32).toString("hex")}`;
      shared = old ? shared.replace(pattern,line) : shared+"\n"+line+"\n";
    }
  }
  for (const [folder,port] of [[".",4000],["services/api-gateway",4000],["services/candidate-service",4101],["services/exam-service",4102],["services/eligibility-service",4103],["workers/documents",4000],["workers/scoring",4000],["workers/notifications",4000],["apps/web",5173]]) {
    const path = resolve(folder,".env");
    if (!existsSync(path)) writeFileSync(path,shared.replace(/^PORT=.*$/m,`PORT=${port}`),{flag:"wx"});
    else console.log(`Preserving ${folder}/.env`);
  }
  await run("docker",["compose","up","-d","--build","--wait"]);
  await run("npm",["ci"]);
  await run("npm",["run","db:generate","--workspaces","--if-present"]);
  await run("npm",["run","setup:events"]);
  await run("npm",["--workspace","@parikshahub/candidate-service","run","db:seed"]);
  await run("npm",["--workspace","@parikshahub/exam-service","run","db:seed"]);
  console.log("Local setup complete. Run npm run dev:local. Existing seed inventory is updated by the exam seed; existing environment files are preserved.");
} else if (command === "start") {
  let stopping = false;
  const stop = () => {
    if (stopping) return; stopping = true;
    for (const child of children) if (child.exitCode === null && child.pid) {
      if (process.platform === "win32") spawn("taskkill",["/PID",String(child.pid),"/T","/F"],{stdio:"ignore"});
      else child.kill("SIGTERM");
    }
  };
  process.once("SIGINT",stop); process.once("SIGTERM",stop);
  for (const name of ["candidate","eligibility","exam","documents","scoring","notifications","web"]) {
    const child = launch("npm",["run",`dev:${name}`]);
    child.once("error",error=>{ console.error(error); stop(); process.exitCode=1; });
    child.once("exit",code=>{ if(code) { console.error(`${name} exited ${code}; stopping the local group.`); stop(); process.exitCode=code; } });
  }
} else throw new Error("Use setup or start");
