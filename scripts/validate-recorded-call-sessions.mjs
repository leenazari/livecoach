import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [workspace, otherWorkspace, owner, viewer, bot] = [1, 2, 3, 4, 5].map(id);
await db.exec(`
  create role anon; create role authenticated; create role service_role;
  create table meet_bots(id uuid, workspace_id uuid, session_id text, bot_id text, ended_at timestamptz);
  create table meet_capture_subscribers(capture_id uuid, workspace_id uuid, owner_id uuid, session_id text);
  create table meet_capture_access(capture_id uuid, workspace_id uuid, user_id uuid, revoked_at timestamptz);
  create table meet_utterances(workspace_id uuid, session_id text, bot_id text, text text, created_at timestamptz);
`);
await db.exec(readFileSync(new URL("../supabase/migrations/20261130111530_recorded_call_sessions.sql", import.meta.url), "utf8"));
await db.query("insert into meet_bots values ($1,$2,'physical','provider',now())", [bot, workspace]);
await db.query("insert into meet_capture_subscribers values ($1,$2,$3,'private-room')", [bot, workspace, owner]);
await db.query("insert into meet_capture_access values ($1,$2,$3,null)", [bot, workspace, viewer]);
const recorded = async (ws, user) => (await db.query(
  "select session_id from recorded_call_sessions($1,$2,array['private-room','physical'])", [ws, user]
)).rows.map(row => row.session_id);
assert.deepEqual(await recorded(workspace, owner), []);
await db.query("insert into meet_utterances values ($1,'physical','provider','',now()),($2,'physical','provider','other account',now()),($1,'physical','other-bot','other recording',now())", [workspace, otherWorkspace]);
assert.deepEqual(await recorded(workspace, owner), [], "A silent reservation has no transcript");
await db.query("insert into meet_utterances values ($1,'physical','provider','first saved words',now())", [workspace]);
assert.deepEqual(await recorded(workspace, owner), ["private-room"], "Saved speech is visible before the browser writes a snapshot");
assert.deepEqual(await recorded(workspace, viewer), ["physical"], "A shared attendee sees the granted physical capture");
assert.deepEqual(await recorded(otherWorkspace, owner), []);
await db.exec("update meet_capture_access set revoked_at=now()");
assert.deepEqual(await recorded(workspace, viewer), []);
for (const role of ["anon", "authenticated", "service_role"]) {
  const { rows } = await db.query("select has_function_privilege($1,'recorded_call_sessions(uuid,uuid,text[])','execute') as ok", [role]);
  assert.equal(rows[0].ok, role === "service_role");
}
await db.close();
console.log("Recorded call metadata, silent meetings, private rooms and revoked grants passed");

// Exercise the actual reader against PostgREST's 1,000-row page limit.
const { default: ts } = await import("typescript");
const source = readFileSync(new URL("../lib/meet-transcript.ts", import.meta.url), "utf8");
const module = { exports: {} };
let failSecondPage = false;
const stored = Array.from({ length: 2011 }, (_, i) => ({ text: "line " + i }));
const client = { from(table) {
  assert.equal(table, "meet_utterances");
  const filters = [], order = [];
  return {
    select() { return this; },
    eq(key, value) { filters.push([key, value]); return this; },
    order(key) { order.push(key); return this; },
    range(start, end) {
      assert.deepEqual(filters, [["workspace_id", workspace], ["bot_id", "physical"]]);
      assert.deepEqual(order, ["created_at", "id"]);
      if (failSecondPage && start === 1000) return { error: new Error("interrupted") };
      return { data: stored.slice(start, end + 1) };
    },
  };
} };
new Function("require", "module", "exports", ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText)(name => name === "server-only" ? {} : { supabaseService: client }, module, module.exports);
const readRows = () => module.exports.readMeetUtterances(workspace, "physical");
assert.deepEqual(await readRows(), stored);
failSecondPage = true;
await assert.rejects(readRows, /interrupted/);
console.log("Complete paginated transcripts and interrupted reads passed");
