import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { cpus, platform } from "node:os";
import jwt from "jsonwebtoken";
import { app } from "../src/app.js";
import { prisma } from "../src/db.js";

if (!process.env.ARCH_TEST_NAMESPACE?.startsWith("parikshahub_arch_")) throw new Error("Use npm run test:verification for isolated databases");
const server = createServer(app);
let base = "";
const report: any = { startedAt: new Date().toISOString(), namespace: process.env.ARCH_TEST_NAMESPACE, environment: { node: process.version, platform: platform(), cpu: cpus()[0]?.model, logicalCpus: cpus().length }, scope: "Real authenticated candidate-service HTTP and PostgreSQL on localhost; synthetic published fixtures; client and server share a process; no gateway, browser or WAN; closed-loop concurrency, not production capacity" };
before(async () => { server.listen(0, "127.0.0.1"); await once(server, "listening"); base = `http://127.0.0.1:${(server.address() as any).port}`; });
after(async () => {
  server.close(); server.closeAllConnections(); await prisma.$disconnect();
  report.completedAt = new Date().toISOString();
  const folder = resolve("docs/verification"); mkdirSync(folder, { recursive: true });
  writeFileSync(resolve(folder, "actions-and-load-latest.json"), JSON.stringify(report, null, 2) + "\n");
});
async function http(path: string, body?: unknown, token?: string) {
  const response = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", "x-exam-operator-key": process.env.EXAM_OPERATOR_KEY!, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  return { status: response.status, data: await response.json().catch(() => ({})) as any };
}
async function cohort(count: number) {
  const examId = `VERIFY-${randomUUID().slice(0, 8)}`;
  const people = Array.from({ length: count }, () => ({ id: randomUUID(), applicationId: randomUUID() })).sort((a,b) => a.applicationId.localeCompare(b.applicationId));
  await prisma.candidate.createMany({ data: people.map(p => ({ id: p.id, name: "Verification candidate", email: `${p.id}@example.test`, passwordHash: "unused", phone: "+919876543210" })) });
  await prisma.application.createMany({ data: people.map(p => ({ id: p.applicationId, candidateId: p.id, examId })) });
  return { examId, people: people.map(p => ({ ...p, token: jwt.sign({ sub: p.id }, process.env.JWT_SECRET!, { issuer: "parikshahub", expiresIn: "1h" }) })) };
}
function revision(c: Awaited<ReturnType<typeof cohort>>, number: number) {
  return {
    body: { eventId: randomUUID(), publicationId: randomUUID(), examId: c.examId, scoringRunId: randomUUID(), publishedAt: new Date(Date.now()-1000).toISOString(), totalCount: c.people.length, revision: number, revisionReason: `Verification revision ${number}` },
    entries: c.people.map((p,i) => ({ applicationId: p.applicationId, candidateId: p.id, rawMarks: 100+number, normalizedMarks: 100+number, meritRank: i+1, correctCount: 100, wrongCount: 0, blankCount: 50, droppedCount: 0, priorRawMarks: null, rawChange: null, normalizedChange: null, priorMeritRank: null, markChangeExplanation: null, answerKeyVersion: number })),
    staged: 0, completed: false,
  };
}
type Revision = ReturnType<typeof revision>;
const endpoint = (r: Revision, suffix: string) => `/internal/results/projections/${r.body.eventId}/${suffix}`;
const sendPage = (r: Revision, index: number) => http(endpoint(r,"page"), { cursorBefore: index ? r.entries[index-1]!.applicationId : null, entries: [r.entries[index]] });
function random(seed: number) { let state = seed >>> 0; return () => { state = (Math.imul(1664525,state)+1013904223) >>> 0; return state / 4294967296; }; }

test("seeded action sequences preserve atomic visibility, deduplication, ownership and monotonic revisions", { timeout: 180000 }, async () => {
  const seedStart = Number(process.env.VERIFY_SEED ?? 1);
  assert.ok(Number.isSafeInteger(seedStart) && seedStart >= 0 && seedStart <= 4294967285);
  report.actions = { status: "running", seedStart, seeds: 10, randomActionsPerSeed: 80, completedActions: 0, coverage: {} };
  for (let seed = seedStart; seed < seedStart+10; seed++) {
    const rand = random(seed), c = await cohort(3), revisions = [1,2,3].map(n => revision(c,n));
    let active = 0;
    const trace: string[] = [];
    for (const r of revisions) assert.equal((await http("/internal/results/projections/start",r.body)).status,200);
    async function invariant() {
      const release = await prisma.resultRelease.findUnique({ where: { examId: c.examId } });
      assert.equal(release?.revision ?? 0, active);
      for (const r of revisions) {
        const projection = await prisma.resultProjection.findUniqueOrThrow({ where: { eventId: r.body.eventId } });
        assert.equal(projection.processedCount,r.staged);
        assert.equal(await prisma.publishedResult.count({ where: { publicationId:r.body.publicationId } }),r.staged);
        assert.equal(await prisma.notificationDelivery.count({ where: { publicationId:r.body.publicationId } }),r.staged*2);
        assert.equal(await prisma.departmentDelivery.count({ where: { publicationId:r.body.publicationId } }),r.staged);
      }
      for (const p of c.people) {
        const result = await http(`/results/${p.applicationId}`,undefined,p.token);
        assert.equal(result.status,active ? 200 : 404);
        if (active) { assert.equal(result.data.result.revision,active); assert.equal(Number(result.data.result.normalizedMarks),100+active); }
      }
      assert.equal((await http(`/results/${c.people[0]!.applicationId}`,undefined,c.people[1]!.token)).status,404);
    }
    try {
      for (let action = 0; action < 80; action++) {
        const r = revisions[Math.floor(rand()*3)]!;
        let choice = Math.floor(rand()*6);
        // Every generated step performs an action; exhausted pages become replays.
        if ((choice === 1 || choice === 5) && r.staged === 3) choice = 4;
        if (choice === 4 && !r.staged) choice = 1;
        trace.push(`${action}:revision=${r.body.revision},action=${choice},staged=${r.staged}`);
        report.actions.coverage[choice] = (report.actions.coverage[choice] ?? 0)+1;
        if (choice === 0) assert.equal((await http("/internal/results/projections/start",r.body)).status,200);
        if (choice === 1 && r.staged < 3) {
          const response = await sendPage(r,r.staged); assert.equal(response.status,200); assert.equal(response.data.stale,false); r.staged++;
        }
        if (choice === 2) {
          const response = await http(endpoint(r,"complete"),{});
          assert.equal(response.status,r.staged === 3 ? 200 : 409);
          if (r.staged === 3) { r.completed = true; active = Math.max(active,r.body.revision); }
        }
        if (choice === 3) {
          assert.equal((await http("/internal/results/projections/start",{...r.body,totalCount:4})).status,409);
        }
        if (choice === 4 && r.staged) {
          const replay = await sendPage(r,Math.floor(rand()*r.staged)); assert.equal(replay.status,200); assert.equal(replay.data.stale,true);
        }
        if (choice === 5 && r.staged < 3) {
          const responses = await Promise.all([sendPage(r,r.staged),sendPage(r,r.staged)]);
          assert.ok(responses.every(x => x.status === 200)); assert.equal(responses.filter(x => !x.data.stale).length,1); r.staged++;
        }
        await invariant(); report.actions.completedActions++;
      }
      // Guarantee eventual completion, then replay older revisions after the newest one.
      for (const r of [...revisions].reverse()) {
        while(r.staged < 3) { assert.equal((await sendPage(r,r.staged)).status,200); r.staged++; }
        assert.equal((await http(endpoint(r,"complete"),{})).status,200); r.completed=true; active=Math.max(active,r.body.revision); await invariant();
      }
      const history = await http(`/results/${c.people[0]!.applicationId}/history`,undefined,c.people[0]!.token);
      assert.deepEqual(history.data.revisions.map((r:any) => r.revision),[3,2,1]);
      assert.deepEqual(history.data.revisions.map((r:any) => Number(r.normalizedMarks)),[103,102,101]);
    } catch(error) {
      report.actions.status="failed"; report.actions.failedSeed=seed; report.actions.trace=trace;
      throw new Error(`Replay with VERIFY_SEED=${seed}. Trace: ${trace.join("; ")}`,{cause:error});
    }
  }
  report.actions.status="passed";
  console.log(`Action invariants: 10 seeds, ${report.actions.completedActions} randomized actions passed`);
});

test("authenticated result lookup load reports latency, throughput and response correctness", { timeout: 180000 }, async () => {
  const c = await cohort(200), r = revision(c,1);
  assert.equal((await http("/internal/results/projections/start",r.body)).status,200);
  for (let offset=0; offset<200; offset+=50) assert.equal((await http(endpoint(r,"page"), { cursorBefore: offset ? r.entries[offset-1]!.applicationId : null, entries:r.entries.slice(offset,offset+50) })).status,200);
  assert.equal((await http(endpoint(r,"complete"),{})).status,200);
  assert.equal((await http(`/results/${c.people[0]!.applicationId}`)).status,401);
  report.load = { status:"running", fixtureCandidates:200, warmupRequests:100, requestsPerLevel:1000, levels:[] };
  async function lookup(index:number) {
    const p=c.people[index%c.people.length]!;
    const response=await http(index%2 ? `/results/${p.applicationId}` : "/results/me",undefined,p.token);
    assert.equal(response.status,200);
    const result=index%2 ? response.data.result : response.data.results[0];
    if (!(index%2)) assert.equal(response.data.results.length,1);
    assert.equal(result.applicationId,p.applicationId); assert.equal(result.candidateId,p.id); assert.equal(result.revision,1); assert.equal(Number(result.normalizedMarks),101);
  }
  for(let i=0;i<100;i++) await lookup(i);
  for(const concurrency of [1,10,25]) {
    let next=0,errors=0; const durations:number[]=[]; const samples:string[]=[];
    const start=performance.now();
    await Promise.all(Array.from({length:concurrency},async()=>{
      while(true) { const index=next++; if(index>=1000) return; const began=performance.now();
        try { await lookup(index); } catch(error) { errors++; if(samples.length<3) samples.push(String(error)); }
        finally { durations.push(performance.now()-began); }
      }
    }));
    const elapsedMs=performance.now()-start; durations.sort((a,b)=>a-b);
    const percentile=(p:number)=>Number(durations[Math.ceil(durations.length*p)-1]!.toFixed(2));
    const level={concurrency,requests:1000,errors,errorSamples:samples,elapsedMs:Math.round(elapsedMs),requestsPerSecond:Number((1000000/elapsedMs).toFixed(2)),p50Ms:percentile(.5),p95Ms:percentile(.95),p99Ms:percentile(.99),maxMs:percentile(1)};
    report.load.levels.push(level); console.log(JSON.stringify(level));
  }
  report.load.status=report.load.levels.every((x:any)=>x.errors===0) ? "passed" : "failed";
  assert.equal(report.load.status,"passed","Every measured lookup must succeed and return its owner's current result");
});
