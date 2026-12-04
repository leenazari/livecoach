import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";

const require = createRequire(import.meta.url);
const read = file => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
function load(file, dependency = require) {
  const module = { exports: {} };
  const source = ts.transpileModule(read(file), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  new Function("require", "module", "exports", source)(dependency, module, module.exports);
  return module.exports;
}
const { callProcessingStatus } = load("lib/call-processing-status.ts");
const freshness = load("lib/call-summary-freshness.ts");
const { crmBlockerPayload } = load("lib/crm-blocker.ts");
const now = Date.now();
const ago = minutes => new Date(now - minutes * 60000).toISOString();
assert.equal(callProcessingStatus({ hasTranscript: false }, now).phase, "awaiting_call");
assert.equal(callProcessingStatus({ hasTranscript: false, endedAt: ago(1) }, now).phase, "empty");
assert.equal(callProcessingStatus({ hasTranscript: true, lastTranscriptAt: ago(1) }, now).phase, "capturing");
assert.equal(callProcessingStatus({ hasTranscript: true, endedAt: ago(1) }, now).phase, "finalising");
assert.equal(callProcessingStatus({ hasTranscript: true, attempts: 1, lastTryAt: ago(1) }, now).phase, "summarising");
assert.equal(callProcessingStatus({ hasTranscript: true, attempts: 1, lastTryAt: ago(1), failed: true }, now).phase, "retrying");
assert.equal(callProcessingStatus({ hasTranscript: true, attempts: 3, lastTryAt: ago(1), failed: true }, now).phase, "attention");
assert.equal(callProcessingStatus({ hasTranscript: true, attempts: 1, lastTryAt: ago(11) }, now).phase, "attention");
assert.equal(callProcessingStatus({ hasTranscript: true, endedAt: ago(11) }, now).canRetry, true);
assert.equal(callProcessingStatus({ hasTranscript: true, lastTranscriptAt: ago(16) }, now).canRetry, false, "Quiet speech alone must not offer a retry of a potentially live call");
assert.equal(callProcessingStatus({ hasTranscript: false, endedAt: ago(11), failed: true }, now).canRetry, false);

let scope, denied, failTable, rows, queries;
function reset() {
  scope = { userId: "alice", workspaceId: "workspace-a" };
  denied = false; failTable = null; queries = [];
  rows = {
    interview_sessions: [
      { session_id: "lc-alpha", owner_id: "alice", workspace_id: "workspace-a", transcript: null, ended_at: null, summary_attempts: 0, summary_last_try: null },
      { session_id: "lc-beta", owner_id: "bob", workspace_id: "workspace-a", transcript: "Private investor conversation", ended_at: ago(1), summary_attempts: 0 },
      { session_id: "lc-alpha", owner_id: "alice", workspace_id: "workspace-b", transcript: "Another workspace private conversation", ended_at: ago(1), summary_attempts: 0 },
      { session_id: "lc-shared", owner_id: "bob", workspace_id: "workspace-a", transcript: null, ended_at: null, summary_attempts: 0 },
    ],
    interview_summaries: [
      { id: "bob-summary", session_id: "lc-beta", owner_id: "bob", workspace_id: "workspace-a", summary: { title: "Private investor outcome" }, created_at: ago(0) },
      { id: "other-workspace", session_id: "lc-alpha", owner_id: "alice", workspace_id: "workspace-b", summary: { title: "Other workspace outcome" }, created_at: ago(0) },
    ],
    meet_capture_subscribers: [
      { session_id: "lc-alpha", owner_id: "alice", workspace_id: "workspace-a", capture_id: "capture-a" },
      { session_id: "lc-shared", owner_id: "bob", workspace_id: "workspace-a", capture_id: "capture-a" },
    ],
    meet_bots: [{ id: "capture-a", workspace_id: "workspace-a", owner_id: "alice", bot_id: "bot-a", status: "active", ended_at: null }],
    meet_utterances: [
      { bot_id: "bot-a", workspace_id: "workspace-a", text: "Private raw transcript must not be returned in status", created_at: ago(2) },
      { bot_id: "bot-a", workspace_id: "workspace-a", text: "The latest spoken line", created_at: ago(1) },
      { bot_id: "bot-a", workspace_id: "workspace-b", text: "Other workspace speech", created_at: ago(0) },
    ],
  };
}
function database(privileged) {
  return { from(table) {
    const query = { table, privileged, filters: [], columns: "", orders: [], limit: Infinity };
    queries.push(query);
    return {
      select(value) { query.columns = value; return this; },
      eq(key, value) { query.filters.push([key, value]); return this; },
      order(key, value) { query.orders.push([key, value?.ascending !== false]); return this; },
      limit(value) { query.limit = value; return this; },
      maybeSingle() { return this; },
      then(resolve, reject) {
        if (failTable === table) return Promise.resolve({ data: null, error: { message: "SECRET database details" } }).then(resolve, reject);
        let found = rows[table].filter(row => query.filters.every(([key, value]) => row[key] === value));
        // Simulate user-RLS on the normal client. A shared capture must only be
        // elevated AFTER finding this user's private session and subscription.
        if (!privileged) found = found.filter(row => !row.owner_id || row.owner_id === scope.userId);
        for (const [key, ascending] of query.orders) found.sort((a, b) => String(a[key]).localeCompare(String(b[key])) * (ascending ? 1 : -1));
        found = found.slice(0, query.limit);
        const row = found[0];
        const data = row ? Object.fromEntries(query.columns.split(",").map(key => [key, row[key]])) : null;
        return Promise.resolve({ data, error: null }).then(resolve, reject);
      },
    };
  } };
}
const route = load("app/api/interview/summary-status/route.ts", name => {
  if (name === "next/server") return { NextResponse: { json: (body, options) => Response.json(body, options) } };
  if (name.endsWith("record-scope")) return { resolveRecordScope: async () => { if (denied) throw new Error("Inactive or unverified user"); return scope; } };
  if (name.endsWith("supabase")) return { supabaseAdmin: database(false), supabaseService: database(true) };
  if (name.endsWith("call-summary-freshness")) return freshness;
  if (name.endsWith("call-processing-status")) return { callProcessingStatus };
  if (name.endsWith("late-call-restart")) return load("lib/late-call-restart.ts", dependency => load(`lib/${dependency.replace(/^\.\//, "")}`));
  if (name.endsWith("crm-blocker")) return { crmBlockerPayload };
  throw new Error(`Unexpected status dependency ${name}`);
});
const request = (session = "lc-alpha") => ({ nextUrl: new URL(`https://crm.test/api/interview/summary-status?sessionId=${session}`) });
reset();
let response = await route.GET(request());
let data = await response.json();
assert.equal(response.status, 200);
assert.equal(response.headers.get("cache-control"), "private, no-store");
assert.equal(data.phase, "capturing");
assert.equal(data.hasTranscript, true, "Unattended speech is found in the canonical capture, with no session transcript snapshot");
assert.equal(data.lastTranscriptAt, ago(1));
assert.doesNotMatch(JSON.stringify(data), /Private|Other workspace|latest spoken line|bot-a/);
assert.equal(rows.interview_sessions[0].transcript, null, "Polling never copies the transcript or writes a session");
for (const query of queries) {
  assert.ok(query.filters.some(([k, v]) => k === "workspace_id" && v === scope.workspaceId));
  if (!query.privileged) assert.ok(query.filters.some(([k, v]) => k === "owner_id" && v === scope.userId));
  else assert.ok(["meet_bots", "meet_utterances"].includes(query.table));
}
assert.deepEqual(queries.find(q => q.table === "meet_utterances").columns, "created_at", "Status reads only canonical speech metadata, never raw text");
assert.equal(queries.find(q => q.table === "meet_utterances").limit, 1);
rows.meet_bots[0].status = "left"; rows.meet_bots[0].ended_at = ago(1);
assert.equal((await (await route.GET(request())).json()).phase, "finalising", "Provider ended is sufficient even when the session completion marker is late");
rows.interview_sessions[0].summary_attempts = 1;
rows.interview_sessions[0].summary_last_try = ago(0);
assert.equal((await (await route.GET(request())).json()).phase, "summarising");
rows.interview_sessions[0].summary_error = "SECRET SQL failure";
data = await (await route.GET(request())).json();
assert.equal(data.phase, "retrying"); assert.equal(data.canRetry, true);
assert.doesNotMatch(JSON.stringify(data), /SECRET|SQL/);
rows.interview_sessions[0].summary_attempts = 3;
assert.equal((await (await route.GET(request())).json()).phase, "attention");
rows.interview_summaries.push({ id: "alice-summary", session_id: "lc-alpha", owner_id: "alice", workspace_id: "workspace-a", created_at: ago(0), summary: { title: "The saved recap" } });
queries = [];
data = await (await route.GET(request())).json();
assert.equal(data.state, "ready"); assert.equal(data.summaryId, "alice-summary");
assert.equal(queries.some(q => q.privileged), false, "A current recap avoids any further capture reads");

reset();
queries = [];
assert.equal((await route.GET(request("lc-beta"))).status, 404, "A colleague's private session is not accessible");
assert.equal(queries.some(q => q.privileged), false);
scope = { userId: "alice", workspaceId: "workspace-c" }; queries = [];
assert.equal((await route.GET(request())).status, 404, "Cross-workspace lookup fails closed");
assert.equal(queries.some(q => q.privileged), false);
reset(); denied = true; queries = [];
assert.equal((await route.GET(request())).status, 503);
assert.equal(queries.length, 0, "Inactive/unverified users never reach the database");
reset(); scope.userId = "bob";
data = await (await route.GET(request("lc-shared"))).json();
assert.equal(data.hasTranscript, true, "A teammate can see the status of their own explicitly subscribed shared capture");
assert.equal(data.phase, "capturing");
assert.equal((await route.GET(request("lc-alpha"))).status, 404, "Shared capture does not expose the other attendee's private session or recap");
reset(); rows.meet_capture_subscribers = []; rows.meet_utterances[0].created_at = ago(0);
data = await (await route.GET(request())).json();
assert.equal(data.phase, "awaiting_call"); assert.equal(data.hasTranscript, false, "No meeting or person-name matching may substitute for the exact subscription");
assert.equal(queries.some(q => q.privileged), false);
reset(); rows.meet_bots[0].workspace_id = "workspace-b";
assert.equal((await route.GET(request())).status, 503, "A broken cross-workspace capture reference never reads speech");
assert.equal(queries.some(q => q.table === "meet_utterances"), false);
for (const table of ["interview_sessions", "interview_summaries", "meet_capture_subscribers", "meet_bots", "meet_utterances"]) {
  reset(); failTable = table;
  response = await route.GET(request()); data = await response.json();
  assert.equal(response.status, 503); assert.equal(data.blocker.code, "call_status_unavailable");
  assert.doesNotMatch(JSON.stringify(data), /SECRET|database details/);
}
reset(); rows.meet_utterances = []; rows.meet_bots[0].status = "left"; rows.meet_bots[0].ended_at = ago(0);
assert.equal((await (await route.GET(request())).json()).phase, "empty");
assert.equal((await route.GET(request(""))).status, 400);
const bookingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const { scheduledCallSessionId } = load("lib/scheduled-call-session.ts");
const booking = { id: bookingId, scheduled_at: ago(14), completed_at: null, meeting_url: "https://meet.google.com/abc-defg-hij", owner_id: scope.userId, workspace_id: scope.workspaceId };
const lateRoom = scheduledCallSessionId(bookingId, booking.scheduled_at);
rows.upcoming_calls = [booking];
Object.assign(rows.interview_sessions[0], { upcoming_id: bookingId, session_id: lateRoom });
Object.assign(rows.meet_capture_subscribers[0], { upcoming_id: bookingId, session_id: lateRoom, status: "ended" });
data = await (await route.GET(request(lateRoom))).json();
assert.equal(data.restartUpcomingId, bookingId, "Verified empty late booking can reopen its exact room");
assert.doesNotMatch(JSON.stringify(data), /meet.google.com|bot-a/, "The read-only restart link leaks neither meeting URL nor provider ID");
rows.meet_utterances.push({ bot_id: "bot-a", workspace_id: scope.workspaceId, created_at: ago(0) });
assert.equal((await (await route.GET(request(lateRoom))).json()).restartUpcomingId, null, "Saved speech always wins");
rows.meet_utterances = [];
booking.scheduled_at = ago(9);
assert.equal((await (await route.GET(request(lateRoom))).json()).restartUpcomingId, null, "Rescheduled meeting cannot reopen the earlier attempt");
booking.scheduled_at = ago(14);
booking.completed_at = ago(0);
assert.equal((await (await route.GET(request(lateRoom))).json()).restartUpcomingId, null, "A meeting explicitly marked done stays closed");

// Execute the actual scheduled-call preflight, including a missing completion
// marker, rather than testing only a parallel implementation of navigation.
const callPage = read("app/call/page.tsx");
const preflight = callPage.slice(callPage.indexOf("// Completion can lag"), callPage.indexOf("          setRoom(occurrenceRoom);"));
const preflightRun = new Function("call", "occurrenceRoom", "fetch", "router", "upcoming", "setRestartNotetaker", `return (async () => { const captureRestart = setRestartNotetaker || (() => {}); setRestartNotetaker = captureRestart; ${preflight}\nreturn 'continue'; })();`);
const past = { scheduled_at: ago(20), completed_at: null };
for (const phase of ["finalising", "summarising", "retrying", "attention", "empty"]) {
  const destinations = [];
  await preflightRun(past, "lc-alpha", async () => Response.json({ state: "processing", phase, endedAt: ago(1) }), { replace: url => destinations.push(url) });
  assert.deepEqual(destinations, ["/crm/calls/processing?sessionId=lc-alpha"]);
}
let restartAvailable;
assert.equal(await preflightRun(past, lateRoom, async () => Response.json({ state: "processing", phase: "empty", restartUpcomingId: bookingId }),
  { replace: () => assert.fail("A no-show should reopen its live workspace") }, bookingId, value => { restartAvailable = value; }), "continue");
assert.equal(restartAvailable, true);
let destinations = [];
await preflightRun(past, "lc-alpha", async () => Response.json({ state: "ready", summaryId: "saved-recap" }), { replace: url => destinations.push(url) });
assert.deepEqual(destinations, ["/crm/calls/saved-recap"]);
assert.equal(await preflightRun(past, "lc-alpha", async () => Response.json({ state: "processing", phase: "capturing" }), { replace: () => assert.fail("Live calls must remain resumable") }), "continue");
assert.equal(await preflightRun(past, "lc-alpha", async () => Response.json({ state: "processing", phase: "attention", endedAt: null, attempts: 0 }), { replace: () => assert.fail("Quiet does not mean ended") }), "continue", "A potentially live quiet call must still check the provider and remain resumable");
assert.equal(await preflightRun(past, "lc-alpha", async () => { throw new Error("Temporary status timeout"); }, {}), "continue", "Status failure must not block joining a scheduled call");
assert.equal(await preflightRun({ scheduled_at: ago(-60) }, "lc-alpha", () => assert.fail("Future prep must not poll an unstarted call in preflight"), {}), "continue");
assert.match(callPage, /loading: \(\) => <p role="status"[^\n]*Opening the call report/);
for (const file of ["components/crm/RecentCalls.tsx", "app/crm/calls/page.tsx"]) {
  assert.match(read(file), /!c.sharedCall[\s\S]{0,180}\/crm\/calls\/processing\?sessionId=/, "Pending call rows open a private status view, not a dead end");
}

// Exercise the rendered React UI with sequential reads, safe failures, explicit
// retry, focus refresh, and old-session responses arriving after navigation.
const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "https://crm.test", pretendToBeVisual: true });
globalThis.window = dom.window; globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let api = async () => ({ state: "processing", phase: "capturing", hasTranscript: true });
const calls = [], ready = [];
const Component = load("components/CallProcessingStatus.tsx", name => {
  if (name === "next/link") return { default: props => React.createElement("a", props) };
  if (name.endsWith("crm")) return { crmFetch: async (url, options) => { calls.push({ url, options }); return api(url, options); } };
  return require(name);
}).default;
const root = createRoot(document.getElementById("root"));
const render = (sessionId = "lc-alpha", extra = {}) => act(async () => root.render(React.createElement(Component, { key: sessionId, sessionId, onReady: id => ready.push(id), ...extra })));
const focus = () => act(async () => window.dispatchEvent(new window.Event("focus")));
const button = label => [...document.querySelectorAll("button")].find(node => node.textContent === label);
let release;
api = () => new Promise(resolve => { release = resolve; });
await render();
assert.match(document.body.textContent, /Checking your saved call/);
await act(async () => release({ state: "processing", phase: "finalising", hasTranscript: true }));
assert.match(document.body.textContent, /Call finished · preparing your recap/);
assert.match(document.body.textContent, /continue working/);
assert.equal(document.querySelector("a[download]").getAttribute("href"), "/api/crm/calls/session%3Alc-alpha/transcript");
api = async () => ({ state: "processing", phase: "summarising", hasTranscript: true });
await focus(); assert.match(document.body.textContent, /Preparing your summary and actions/);
api = async () => { throw new Error("Status could not be loaded. Check again."); };
await focus(); assert.match(document.body.textContent, /Call status could not be checked/);
assert.equal(document.querySelector(".animate-spin"), null, "Failed reads must not show an endless spinner");
api = async () => ({ state: "processing", phase: "unexpected" });
await focus(); assert.match(document.body.textContent, /did not return a clear call status/);
api = async () => ({ state: "ready" });
await focus(); assert.match(document.body.textContent, /recap link could not be confirmed/);
assert.equal(calls.some(call => call.options?.method), false, "Initial load, polling and Check again never create AI work or a new recording");
api = async () => ({ state: "retrying", phase: "attention", hasTranscript: true, canRetry: true });
await act(async () => button("Check again").click());
let retryRelease;
api = async (_url, options) => options?.method === "POST"
  ? new Promise(resolve => { retryRelease = resolve; })
  : { state: "processing", phase: "summarising", hasTranscript: true };
await act(async () => { const retry = button("Retry summary"); retry.click(); retry.click(); });
assert.equal(calls.filter(call => call.options?.method === "POST").length, 1, "Double-clicking Retry queues only one request");
assert.equal(calls.find(call => call.options?.method === "POST").options.body, JSON.stringify({ sessionId: "lc-alpha" }));
await act(async () => retryRelease({ ok: true, queued: true }));
assert.match(document.body.textContent, /Preparing your summary and actions/);
api = async () => ({ state: "retrying", phase: "attention", hasTranscript: true, canRetry: true });
await focus();
api = async () => { throw new Error("Interrupted request"); };
await act(async () => button("Retry summary").click());
assert.match(document.body.textContent, /retry could not be confirmed/);
assert.match(document.body.textContent, /Check the latest status before trying again/);
assert.equal(button("Retry summary"), undefined, "An uncertain retry requires a status read before another write");
api = async () => ({ state: "ready", summaryId: "alice-summary" });
await focus(); assert.deepEqual(ready, ["alice-summary"]);
const completedReads = calls.length;
await focus(); assert.equal(calls.length, completedReads, "Stop polling once the recap is ready");
api = () => new Promise(resolve => { release = resolve; });
await render("lc-old");
const oldRelease = release;
api = async () => ({ state: "processing", phase: "capturing", hasTranscript: true });
await render("lc-new");
await act(async () => oldRelease({ state: "ready", summaryId: "old-private-recap" }));
assert.deepEqual(ready, ["alice-summary"], "A response from a previously opened call cannot navigate the new call");
assert.match(document.querySelector("a[download]").getAttribute("href"), /lc-new/);
api = async () => ({ state: "processing", phase: "empty", hasTranscript: false });
await focus(); assert.match(document.body.textContent, /without a saved transcript/); assert.equal(document.querySelector("a[download]"), null);
api = async () => ({ state: "processing", phase: "empty", hasTranscript: false, restartUpcomingId: bookingId });
await focus();
const reopen = [...document.querySelectorAll("a")].find(a => a.textContent === "Reopen call to restart notetaker");
assert.equal(reopen?.getAttribute("href"), `/call?upcoming=${bookingId}`);
assert.equal(calls.filter(call => call.options?.method === "POST").length, 2, "Showing the late call link sends no bot");
api = async () => { const error = new Error("Not created yet"); error.status = 404; throw error; };
await render("lc-future", { hideAwaiting: true }); assert.equal(document.getElementById("root").textContent, "", "An unstarted future call does not display a false recording warning");
await act(async () => root.unmount());
dom.window.close();
console.log("Call processing states, canonical capture reads, private-session isolation, failure UX, resume/recap navigation and non-mutating polling passed");
