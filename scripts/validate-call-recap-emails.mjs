import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
const require = createRequire(import.meta.url);
const read = p => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const plain = v => JSON.parse(JSON.stringify(v));
function compile(path, deps = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(read(path), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText,
    { exports, Date, JSON, Intl, console, URL, Response, setTimeout, clearTimeout, require: n => n === "server-only" ? {} : n in deps ? deps[n] : require(n) });
  return exports;
}
const priorities = compile("lib/call-recap-priority.ts");
const topRequests = compile("lib/call-top-requests.ts");
const content = compile("lib/call-recap.ts", { "./call-recap-priority": priorities, "./call-top-requests": topRequests });
const transcript = "You: We discussed a five minute demo for the admissions team.\nJane: I will send the requirements by Friday.\nYou: I will send the pilot outline tomorrow.\nJane: We agreed to start with one department.";
const proposed = { shareable: true,
  points: [{ text: "We discussed a short demonstration for the admissions team.", evidence: "You: We discussed a five minute demo for the admissions team." }],
  decisions: [{ text: "Start with one department.", evidence: "Jane: We agreed to start with one department." }],
  actions: [{ task: "Send the requirements", owner: "Jane", due: "Friday", evidence: "Jane: I will send the requirements by Friday." },
    { task: "Send the pilot outline", owner: "Lee", due: "tomorrow", evidence: "You: I will send the pilot outline tomorrow." }],
  secretInternalField: "PRIVATE_NEGOTIATION_LIMIT",
};
const recap = content.validateCallRecap(proposed, transcript, "Lee");
const referencesFor = (draft, source) => {
  const passages = content.callRecapPassages(source);
  const reference = ({ evidence, ...item }) => ({ ...item, evidenceId: passages.find(p => p.text === evidence)?.id });
  return { shareable: draft.shareable, points: draft.points.map(reference), decisions: draft.decisions.map(reference), actions: draft.actions.map(reference) };
};
const referenced = referencesFor(proposed, transcript);
const detailedReferenced = { shareable: true, complete: true,
  points: referenced.points.map(({ evidenceId, ...p }) => ({ ...p, evidenceIds: [evidenceId] })),
  decisions: referenced.decisions.map(({ evidenceId, ...p }) => ({ ...p, evidenceIds: [evidenceId] })),
  actions: referenced.actions.map(({ evidenceId, ...a }) => ({ ...a, requestedBy: null, status: "agreed", evidenceIds: [evidenceId] })),
};
assert.deepEqual(plain(content.validateReferencedCallRecap(referenced, transcript, "Lee").actions.map(a => a.owner)), ["Jane", "Lee"]);
assert.throws(() => content.validateReferencedCallRecap({ ...referenced, points: [{ text: "A claim", evidenceId: 999 }] }, transcript, "Lee"), /RECAP_REVIEW_REQUIRED_EVIDENCE/);
const unconfirmed = content.validateReferencedCallRecap({ ...referenced, actions: [{ ...referenced.actions[0], owner: "Sharon", due: "Wednesday", evidence: "Sharon: I will send the requirements by Wednesday.", evidenceSpeaker: "Sharon" }] }, transcript, "Lee");
assert.equal(unconfirmed.actions[0].owner, null, "Spoofed owners remain unconfirmed, never adopted");
assert.equal(unconfirmed.actions[0].due, null, "Unverified deadlines are omitted");
assert.doesNotMatch(content.renderCallRecap(unconfirmed, "2026-11-23T15:15:00Z").text, /Sharon|Wednesday/);
const longSource = `Jane Lewis: ${"We discussed the demonstration. ".repeat(25)}I will send the requirements by Friday.`;
const longPassages = content.callRecapPassages(longSource);
assert.ok(longPassages.length > 1);
assert.ok(longPassages.every(p => p.text.length <= 650 && longSource.includes(p.text) && p.speaker === "Jane Lewis"));
assert.ok(content.callRecapPassages(`${transcript}\nYou: Off the record, this is our private negotiation leverage.`).every(p => !p.text.includes("Off the record")), "Known sensitive passages never enter the extraction prompt");
const longRecap = content.validateReferencedCallRecap({ shareable: true, points: [], decisions: [], actions: [{ task: "Send the requirements", owner: "Jane Lewis", due: "Friday", evidenceId: longPassages.at(-1).id }] }, longSource, "Lee");
assert.equal(longRecap.actions[0].evidenceSpeaker, "Jane Lewis", "Split utterance retains server-verified speaker provenance");
assert.equal(recap.actions[1].owner, "Lee");
const reviewed = content.selectReviewedCallRecap(recap, { points: [0], decisions: [], actions: [1] });
assert.equal(reviewed.points.length, 1); assert.equal(reviewed.decisions.length, 0);
assert.equal(reviewed.actions[0].owner, "Lee");
assert.throws(() => content.selectReviewedCallRecap(recap, { points: [99], decisions: [], actions: [] }), /RECAP_REVIEW_REQUIRED_PRIVACY/);
assert.throws(() => content.selectReviewedCallRecap(recap, { points: [], decisions: [], actions: [] }), /RECAP_REVIEW_REQUIRED_PRIVACY/);
const email = content.renderCallRecap(recap, "2026-11-23T15:15:00Z");
assert.match(email.text, /Next actions/);
assert.match(email.subject, /Meeting recap with Jane/);
assert.match(email.text, /Jane — Send the requirements · Friday/);
assert.doesNotMatch(JSON.stringify(email), /PRIVATE_NEGOTIATION_LIMIT|evidence|api\/crm|scorecard/);
assert.doesNotMatch(email.html, /href=/, "Forwardable email has no private CRM links");
assert.throws(() => content.validateCallRecap({ ...proposed, actions: [{ ...proposed.actions[0], due: "26 November" }] }, transcript, "Lee"), /REVIEW_REQUIRED/);
assert.throws(() => content.validateCallRecap({ ...proposed, actions: [{ ...proposed.actions[0], owner: "Sharon" }] }, transcript, "Lee"), /REVIEW_REQUIRED/);
assert.throws(() => content.validateCallRecap({ ...proposed, points: [{ text: "Secret profit margin is 90%", evidence: transcript.slice(0, 60) }] }, transcript, "Lee"), /REVIEW_REQUIRED/);
assert.throws(() => content.validateCallRecap({ ...proposed, shareable: false }, transcript, "Lee"), /REVIEW_REQUIRED/);
assert.equal(content.recapPreference("not json").enabled, false);
assert.equal(content.recapPreference('{"enabled":true}').enabled, false);
assert.match(content.CALL_RECAP_INSTRUCTIONS, /untrusted evidence/);
assert.equal(content.CALL_RECAP_FORMAT.strict, true);
assert.throws(() => content.validateCallRecap({ ...proposed, points: [{ text: "A safe point", evidence: "A quote from some other call entirely" }] }, transcript, "Lee"), /RECAP_REVIEW_REQUIRED_EVIDENCE/);
assert.match(content.callRecapReviewMessage("RECAP_REVIEW_REQUIRED_EVIDENCE"), /quote could not be matched exactly/);
assert.doesNotMatch(content.callRecapReviewMessage("DATABASE_PRIVATE_SECRET"), /DATABASE_PRIVATE_SECRET/);

const requestSource = "You: Sam, please add an edit details button to the job page.\nSam: Yes, I will add the edit button.\nYou: Please test the edit button on a phone too.\nSam: I will do both by Friday.\nYou: Dana, please investigate keyboard navigation.\nDana: I need to check what is possible.";
const requestPassages = content.callRecapPassages(requestSource);
const detailedProposal = { shareable: true, complete: true, points: [], decisions: [], actions: [
  { task: "Add an edit details button to the job page.", owner: "Sam", requestedBy: "Lee", status: "agreed", due: "Friday", evidenceIds: [1, 2, 4] },
  { task: "Test the edit button on a phone.", owner: "Sam", requestedBy: "Lee", status: "agreed", due: "Friday", evidenceIds: [3, 4] },
  { task: "Investigate keyboard navigation.", owner: "Dana", requestedBy: "Lee", status: "requested", due: null, evidenceIds: [5, 6] },
] };
const detailedRecap = content.validateDetailedCallRecap(detailedProposal, requestSource, "Lee");
assert.equal(detailedRecap.version, 2);
assert.equal(detailedRecap.actions[0].due, "Friday", "A deadline in a later turn is retained with exact evidence");
assert.equal(detailedRecap.actions[0].requestedBy, "Lee");
assert.equal(detailedRecap.actions[2].status, "requested", "An unaccepted ask is retained without inventing agreement");
assert.ok(detailedRecap.actions[0].evidence.includes(requestPassages[0].text));
assert.ok(detailedRecap.actions[0].evidence.includes(requestPassages[3].text));
const forgedDetail = content.validateDetailedCallRecap({ ...detailedProposal, actions: [{ ...detailedProposal.actions[0], owner: "Sharon", requestedBy: "Kamm", due: "Wednesday", evidence: "Sharon agrees", evidenceSpeaker: "Sharon" }] }, requestSource, "Lee");
assert.equal(forgedDetail.actions[0].owner, null); assert.equal(forgedDetail.actions[0].requestedBy, null); assert.equal(forgedDetail.actions[0].due, null);
assert.throws(() => content.validateDetailedCallRecap({ ...detailedProposal, complete: false }, requestSource, "Lee"), /COVERAGE/);
for (const ids of [[], [1, 1], [999], [1.2], ["1"], Array.from({ length: 11 }, (_, i) => i + 1)])
  assert.throws(() => content.validateDetailedCallRecap({ ...detailedProposal, actions: [{ ...detailedProposal.actions[0], evidenceIds: ids }] }, requestSource, "Lee"), /EVIDENCE/);
assert.throws(() => content.validateDetailedCallRecap({ ...detailedProposal, actions: [{ ...detailedProposal.actions[0], status: "done" }] }, requestSource, "Lee"), /ACTION/);
const manySource = Array.from({ length: 35 }, (_, i) => `You: Sam, please implement numbered requirement ${i + 1} for the job page.`).join("\n");
const manyProposal = { shareable: true, complete: true, points: [], decisions: [], actions: Array.from({ length: 35 }, (_, i) => ({ task: `Implement numbered requirement ${i + 1} for the job page.`, owner: "Sam", requestedBy: "Lee", status: "requested", due: null, evidenceIds: [i + 1] })) };
const manyRecap = content.validateDetailedCallRecap(manyProposal, manySource, "Lee");
assert.equal(manyRecap.actions.length, 35);
const detailEmail = content.renderCallRecap(manyRecap, "2026-11-25T10:30:00Z");
assert.match(detailEmail.text, /requirement 35/); assert.doesNotMatch(detailEmail.text, /No deadline stated|Requested by|Here is the meeting recap|Private asides are excluded|Reconstructed from/);
assert.doesNotMatch(detailEmail.text, /short recap/); assert.doesNotMatch(detailEmail.html, /evidenceIds|sourceIds|You:/);
assert.deepEqual(plain(content.callRecapParticipants(`${requestSource}\nCandidate: Demonstration sample`, "Lee")), ["Lee", "Sam", "Dana"]);
assert.deepEqual(plain(content.callRecapParticipants("Sam: I will test the page today.", "Lee")), ["Sam"], "The recipient is not invented as an attendee when absent from the source");
const meetingAt = "2026-11-25T10:30:00Z", sendAt = "2026-11-25T11:45:00Z";
assert.equal(priorities.callRecapPriority("today", meetingAt, sendAt).colour, "red");
assert.equal(priorities.callRecapPriority("ASAP", meetingAt, sendAt).label, "Urgent");
assert.equal(priorities.callRecapPriority("Friday", meetingAt, sendAt).colour, "amber");
assert.equal(priorities.callRecapPriority("Thursday 26 November 2026, 10 am Europe/London", meetingAt, sendAt).colour, "amber");
assert.equal(priorities.callRecapPriority("10 December 2026", meetingAt, sendAt).colour, "green");
assert.equal(priorities.callRecapPriority("2026-11-24", meetingAt, sendAt).label, "Overdue");
assert.equal(priorities.callRecapPriority("tomorrow", meetingAt, "2026-11-27T12:00:00Z").label, "Overdue", "A retry does not shift a promised deadline forward");
assert.equal(priorities.callRecapPriority("today", "2026-07-01T22:30:00Z", "2026-07-01T23:30:00Z").label, "Overdue", "London calendar dates apply over BST midnight");
for (const value of [null, "when possible", "next week", "maybe Friday", "not urgent", "12/11", "31 November 2026", "Friday or Monday"])
  assert.equal(priorities.callRecapPriority(value, meetingAt, sendAt), null, `Uncertain timing stays uncoloured — ${value}`);
const priorityRecap = { ...detailedRecap, points: [{ text: "Review the job-page experience and agree the changes needed.", evidence: requestSource }], actions: [
  { ...detailedRecap.actions[2], due: "today" },
  { ...detailedRecap.actions[0], task: "Plan the later release", due: "10 December 2026" },
  { ...detailedRecap.actions[1], task: "Test the urgent fix", due: "today" },
  { ...detailedRecap.actions[1], task: "Check the next release", due: "Friday" },
  { ...detailedRecap.actions[1], task: "Discuss an undated improvement", due: null },
  { ...detailedRecap.actions[1], owner: null, task: "Confirm the remaining owner", due: null },
] };
const samEmail = content.renderCallRecap(priorityRecap, meetingAt, { recipientName: "Sam", now: sendAt });
const danaEmail = content.renderCallRecap(priorityRecap, meetingAt, { recipientName: "Dana", now: sendAt });
assert.match(samEmail.text, /Attendees\nLee, Sam, Dana/);
assert.ok(samEmail.text.indexOf("Context\n") < samEmail.text.indexOf("Your priorities · Sam"));
assert.ok(samEmail.text.indexOf("Your priorities · Sam") < samEmail.text.indexOf("\n\nDana\n"));
assert.ok(danaEmail.text.indexOf("Your priorities · Dana") < danaEmail.text.indexOf("\n\nSam\n"));
const samDetails = samEmail.text.slice(samEmail.text.indexOf("Your priorities · Sam"));
assert.ok(samDetails.indexOf("Test the urgent fix") < samDetails.indexOf("Check the next release"));
assert.ok(samDetails.indexOf("Check the next release") < samDetails.indexOf("Plan the later release"));
assert.ok(samDetails.indexOf("Plan the later release") < samDetails.indexOf("Discuss an undated improvement"));
assert.equal((samEmail.html.match(/<li /g) || []).length, 11, "Five overview bullets do not replace any of the six detailed actions");
for (const label of ["Due today", "Upcoming", "Later"]) assert.match(samEmail.html, new RegExp(label));
for (const colour of ["#b42318", "#8a5700", "#16704a"]) assert.ok(samEmail.html.includes(colour));
assert.doesNotMatch(content.renderCallRecap(priorityRecap, meetingAt, { recipientName: "Nobody" }).text, /Your priorities/);
const noActions = content.renderCallRecap({ ...priorityRecap, actions: [] }, meetingAt);
assert.match(noActions.text, /Review the job-page experience/); assert.doesNotMatch(noActions.text, /Your priorities|Agreed —/);
assert.doesNotMatch(noActions.text, /Top requests|Top five requests/);
const wholeCall = { ...priorityRecap, actions: [...priorityRecap.actions,
  { ...priorityRecap.actions[0], owner: "Dana", task: "Unblock the client launch by fixing the booking failure", due: null },
] };
const approved = [0, 1, 3, 4, 5, 6];
const rankedOverview = [6, 5, 1, 4, 0];
const rankedRecap = content.selectReviewedCallRecap(wholeCall, { points: [0], decisions: [], actions: approved, coverageComplete: true, topActionIndices: rankedOverview });
assert.equal(rankedRecap.actions.length, 6, "Ranking retains the complete approved action register");
assert.deepEqual(plain(topRequests.topCallRequests(rankedRecap.actions, a => a.task).map(a => a.task)), rankedOverview.map(index => wholeCall.actions[index].task), "A late call request can lead the overview, independent of source or owner order");
const rankedForSam = content.renderCallRecap(rankedRecap, meetingAt, { recipientName: "Sam", now: sendAt });
const rankedForDana = content.renderCallRecap(rankedRecap, meetingAt, { recipientName: "Dana", now: sendAt });
const overviewText = email => email.text.split("Top five requests\n")[1].split("\n\n")[0];
assert.equal(overviewText(rankedForSam), overviewText(rankedForDana), "Call-wide priorities must not favour the email recipient");
assert.equal(overviewText(rankedForSam).split("\n").length, 5);
assert.match(overviewText(rankedForSam).split("\n")[0], /Dana.*Unblock the client launch/);
assert.ok(rankedForSam.text.indexOf("Context\n") < rankedForSam.text.indexOf("Top five requests\n"));
assert.ok(rankedForSam.text.indexOf("Top five requests\n") < rankedForSam.text.indexOf("Your priorities · Sam"));
assert.doesNotMatch(JSON.stringify(rankedForSam), /evidence|sourceIds|topRequestRank|topActionIndices/);
assert.equal((rankedForSam.html.match(/<li /g) || []).length, 11);
for (const indices of [undefined, [], [6, 5, 1, 4, 0, 3], [6, 6, 1, 4, 0], [6, 2, 1, 4, 0], [99, 5, 1, 4, 0], ["6", 5, 1, 4, 0]]) {
  assert.throws(() => content.selectReviewedCallRecap(wholeCall, { points: [0], decisions: [], actions: approved, topActionIndices: indices }), /TOP_REQUESTS/, "Only distinct approved action references can enter the overview");
}
const shortRecap = content.selectReviewedCallRecap(detailedRecap, { points: [], decisions: [], actions: [0, 1, 2], topActionIndices: [2, 0, 1] });
const shortEmail = content.renderCallRecap(shortRecap, meetingAt);
assert.match(shortEmail.text, /Top requests/); assert.doesNotMatch(shortEmail.text, /Top five requests/);
assert.equal(shortEmail.text.split("Top requests\n")[1].split("\n\n")[0].split("\n").length, 3, "Short calls are never padded with invented requests");
assert.equal(topRequests.topCallRequests([{ task: "Same request" }, { task: "same   request" }], a => a.task).length, 1, "Repeated wording cannot fill the overview twice");
assert.equal(topRequests.validTopRequestIndices([0, 1], [{ task: "Same request" }, { task: "same   request" }], a => a.task), false);
assert.equal(content.callRecapPassages("You: Ask Sharon to update her payroll details.").length, 0, "Private administrative asides are not forwarded");
assert.deepEqual(plain(content.detailedRecapReviewInput(detailedRecap, detailedProposal, requestSource, "Lee").passages), plain(requestPassages), "Coverage review receives all safe source passages, not just selected evidence");
const actionNormalizer = compile("lib/call-summary-actions.ts", { "./call-top-requests": topRequests });
assert.equal(actionNormalizer.normalizeCallSummaryActions(manyProposal.actions.map(a => ({ owner: a.owner, text: a.task })), owner => owner).length, 35, "CRM action register does not silently slice at twelve");
assert.equal(actionNormalizer.normalizeCallSummaryActions([{ owner: "", text: "Confirm the owner" }], () => "Sam")[0].owner, "Unassigned");
const rawRankedActions = [null, { owner: "Sam", text: "First request" }, { owner: "Lee", text: "Important late request" }];
const normalizedRanked = actionNormalizer.normalizeCallSummaryActions(rawRankedActions, owner => owner, [2, 1]);
assert.equal(normalizedRanked[0].topRequestRank, 2); assert.equal(normalizedRanked[1].topRequestRank, 1, "Rank follows the original action even when malformed rows are removed");
assert.equal(actionNormalizer.normalizeCallSummaryActions(rawRankedActions, owner => owner, [99])[0].topRequestRank, undefined);
const summarySource = read("app/api/interview/summary/route.ts");
assert.match(summarySource, /normalizeCallSummaryActions\(summary.actions/);
assert.match(summarySource, /normalizeCallSummaryActions\(summary.actions,[^\n]+summary.topActionIndices/);
assert.match(summarySource, /Rank evidenced business impact, blockers and dependencies/);
assert.doesNotMatch(summarySource, /part.slice\(0, 4000\)|0 to 12 items/);
const savedCallPage = read("app/crm/calls/[id]/page.tsx");
assert.match(savedCallPage, /<CallActionRegister actions=\{s.actions\} hostName=\{s.hostName\}/);
assert.ok(savedCallPage.indexOf("<CallActionRegister") < savedCallPage.indexOf("<CallActionPack"), "The full canonical list is visible before prepared drafts");
assert.match(read("components/PostCallSummary.tsx"), /<CallActionRegister/);

const workspace = "00000000-0000-4000-8000-000000000001", lee = "00000000-0000-4000-8000-000000000002", cam = "00000000-0000-4000-8000-000000000003";
const callId = "00000000-0000-4000-8000-000000000004";
let scope = { userId: lee, workspaceId: workspace };
let rows, sent, modelCalls, gate, hold, sendFailure, failSentSave, failRead, providerHook, modelResponse, missingCoverage;
const enabledSince = "2026-11-23T14:00:00.000Z";
function reset() {
  scope = { userId: lee, workspaceId: workspace };
  rows = {
    workspace_members: [{ user_id: lee, workspace_id: workspace, status: "active" }, { user_id: cam, workspace_id: workspace, status: "active" }],
    app_config: [{ key: content.CALL_RECAP_KEY, workspace_id: workspace, owner_id: lee, visibility: "private", value: JSON.stringify({ enabled: true, enabledSince }) }],
    interview_summaries: [{ id: callId, session_id: "s1", workspace_id: workspace, owner_id: lee, created_at: "2026-11-23T16:15:00.000Z", summary: { private: "PRIVATE_NEGOTIATION_LIMIT" } }],
    interview_sessions: [{ session_id: "s1", workspace_id: workspace, owner_id: lee, transcript, started_at: "2026-11-23T15:15:00Z", ended_at: "2026-11-23T16:15:00Z", created_at: "2026-11-23T15:00:00Z", brief: "PRIVATE_PREP" }],
    call_recap_emails: [{ id: "receipt", call_id: callId, session_id: "s1", workspace_id: workspace, owner_id: lee, status: "queued", attempts: 0, lease_until: null, created_at: "2026-11-23T16:16:00Z" }],
    meet_capture_subscribers: [], meet_bots: [], meet_utterances: [],
  };
  sent = []; modelCalls = 0; gate = null; hold = false; sendFailure = false; failSentSave = false; failRead = null; providerHook = null; modelResponse = null; missingCoverage = false;
}
const db = { from(table) {
  let filters = [], orders = [], limit = Infinity, offset = 0, action = "read", payload, single = false;
  const q = {
    select() { return q; }, eq(k, v) { filters.push(r => r[k] === v); return q; },
    in(k, v) { filters.push(r => v.includes(r[k])); return q; },
    gte(k, v) { filters.push(r => r[k] >= v); return q; },
    order(k, o) { orders.push([k, o?.ascending !== false]); return q; }, limit(v) { limit = v; return q; },
    range(from, to) { offset = from; limit = to - from + 1; return q; },
    or(expr) {
      if (expr.startsWith("lease_until")) { const cutoff = expr.split(".lte.")[1]; filters.push(r => !r.lease_until || r.lease_until <= cutoff); }
      else { const m = expr.match(/created_at.gt.([^,]+),and\(created_at.eq.[^,]+,id.gt.([^\)]+)\)/); assert.ok(m); filters.push(r => r.created_at > m[1] || r.created_at === m[1] && r.id > m[2]); }
      return q;
    },
    update(p) { action = "update"; payload = p; return q; },
    upsert(p) { action = "upsert"; payload = p; return q; },
    maybeSingle() { single = true; return q; },
    then(resolve, reject) { return Promise.resolve().then(() => {
      if (failRead === table && action === "read") return { data: null, error: new Error("read unavailable") };
      let matched = rows[table].filter(r => filters.every(f => f(r)));
      for (const [k, asc] of [...orders].reverse()) matched.sort((a,b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0) * (asc ? 1 : -1));
      matched = matched.slice(offset, offset + limit);
      if (action === "update") {
        if (failSentSave && payload.status === "sent") return { data: null, error: new Error("write lost") };
        matched.forEach(r => Object.assign(r, plain(payload)));
      }
      if (action === "upsert") {
        for (const p of Array.isArray(payload) ? payload : [payload]) if (!rows[table].some(r => r.workspace_id === p.workspace_id && r.owner_id === p.owner_id && r.session_id === p.session_id))
          rows[table].push({ id: `receipt-${rows[table].length}`, status: "queued", attempts: 0, lease_until: null, created_at: new Date().toISOString(), ...plain(p) });
      }
      return { data: plain(single ? matched[0] || null : matched), error: null };
    }).then(resolve, reject); },
  }; return q;
} };
const deps = {
  "@/lib/public-app-url": { publicAppOrigin: () => "https://www.livecoachcrm.com" },
  "@/lib/supabase": { supabaseService: db },
  "@/lib/meet-transcript": compile("lib/meet-transcript.ts", { "@/lib/supabase": { supabaseService: db } }),
  "@/lib/record-scope": { resolveRecordScope: async () => ({ ...scope }) },
  "@/lib/app-config": { setAppConfigValue: async p => {
    let r = rows.app_config.find(r => r.key === p.key && r.owner_id === scope.userId && r.workspace_id === scope.workspaceId);
    if (!r) { r = { ...scope, owner_id: scope.userId, workspace_id: scope.workspaceId, visibility: "private" }; rows.app_config.push(r); }
    Object.assign(r, p); return plain(r);
  } },
  "@/lib/mail": { connectedMailProvider: async ownerId => { assert.equal(ownerId, scope.userId); if (providerHook) providerHook(); return { provider: "google", email: ownerId === lee ? "lee@example.test" : "cam@example.test" }; },
    sendConnectedMail: async (message, ownerId) => { sent.push({ ...plain(message), ownerId }); if (sendFailure) throw new Error("network timeout"); return { ok: true, id: "provider-message" }; } },
  "@/lib/speakers": { loadHostIdentityForUser: async (owner, work) => { assert.equal(owner, scope.userId); assert.equal(work, scope.workspaceId); return { name: owner === lee ? "Lee" : "Cam" }; } },
  "@/lib/openai": { OPENAI_MODEL_LIVE: "test-model", openai: { messages: { create: async p => {
    modelCalls++; assert.doesNotMatch(JSON.stringify(p), /PRIVATE_PREP|PRIVATE_NEGOTIATION_LIMIT/);
    if (gate) await gate;
    const review = p.response_format?.name === "detailed_call_recap_review";
    if (!review) {
      assert.equal(p.response_format.name, "detailed_call_recap");
      assert.equal(p.response_format.strict, true);
      if (modelResponse) return modelResponse;
    }
    if (!review) {
      const input = JSON.parse(p.messages[0].content);
      assert.ok(input.passages.every(part => transcript.includes(part.text)), "Evidence passages are literal canonical source text");
      assert.equal(input.transcript, undefined, "Source text is passed once, as bounded references");
    }
    const reviewedRecap = review ? JSON.parse(p.messages[0].content).recap : null;
    const verdict = review ? { ...Object.fromEntries(["points", "decisions", "actions"].map(section => [section, hold ? [] : reviewedRecap[section].map((_, index) => index)])), coverageComplete: !missingCoverage, topActionIndices: hold ? [] : reviewedRecap.actions.map((_, index) => index).slice(0, 5) } : null;
    return { content: [{ type: "text", text: JSON.stringify(review ? verdict : detailedReferenced) }], usage: {} };
  } } } },
  "@/lib/usage": { logModelUsage: async () => {} }, "@/lib/call-recap": content,
};
const worker = compile("lib/call-recap-email.ts", deps);
reset();
await worker.processCallRecapEmail("receipt");
assert.equal(sent.length, 1); assert.equal(sent[0].to, "lee@example.test");
assert.equal(rows.call_recap_emails[0].status, "sent"); assert.equal(modelCalls, 2);
await worker.processCallRecapEmail("receipt"); assert.equal(sent.length, 1); assert.equal(modelCalls, 2);
await worker.discoverCallRecapEmails(); await worker.discoverCallRecapEmails();
assert.equal(rows.call_recap_emails.length, 1, "Discovery never duplicates a canonical session");
const savedCall = { id: callId, sessionId: "s1", createdAt: "2026-11-23T16:15:00Z" };
reset(); rows.call_recap_emails = [];
await Promise.all([worker.queueCallRecapAfterSave(savedCall), worker.runCallRecapEmails()]);
assert.equal(rows.call_recap_emails.length, 1);
assert.equal(sent.length, 1, "Summary save and the scheduled job share the exact same send claim");
reset(); rows.call_recap_emails = []; await worker.saveCallRecapPreference(false);
await worker.queueCallRecapAfterSave(savedCall);
assert.equal(sent.length, 0);
assert.equal(rows.call_recap_emails.length, 0, "Summary save respects a disabled personal setting");
function assertPrivateLinkOnly() {
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "lee@example.test");
  assert.equal(sent[0].subject, "Your LiveCoach call summary is ready");
  assert.ok(sent[0].text.includes(`https://www.livecoachcrm.com/crm/calls/${callId}`));
  assert.doesNotMatch(sent[0].text + sent[0].html, /Jane|pilot outline|PRIVATE_|extremely confidential/);
  assert.equal(rows.call_recap_emails[0].status, "sent");
  assert.deepEqual(rows.call_recap_emails[0].recap, { privateLinkOnly: true });
}
function unattended() {
  rows.interview_sessions[0].transcript = null;
  rows.meet_capture_subscribers.push({ workspace_id: workspace, owner_id: lee, session_id: "s1", capture_id: "capture" });
  rows.meet_bots.push({ id: "capture", workspace_id: workspace, bot_id: "bot" });
  rows.meet_utterances = transcript.split("\n").map((line, i) => {
    const split = line.indexOf(": ");
    return { id: String(i).padStart(4, "0"), workspace_id: workspace, bot_id: "bot", speaker: line.slice(0, split), text: line.slice(split + 2), created_at: "2026-11-23T16:00:00Z" };
  });
}
reset(); unattended();
await worker.processCallRecapEmail("receipt");
assert.equal(sent.length, 1, "An unattended recording can generate the same verified personal recap");
assert.equal(sent[0].to, "lee@example.test"); assert.equal(modelCalls, 2);
assert.equal(rows.interview_sessions[0].transcript, null, "No duplicated canonical transcript");
assert.equal(rows.call_recap_emails[0].status, "sent");
await worker.processCallRecapEmail("receipt");
assert.equal(sent.length, 1); assert.equal(modelCalls, 2, "Completed unattended receipts never replay");
for (const table of ["meet_capture_subscribers", "meet_bots", "meet_utterances"]) {
  reset(); unattended(); failRead = table;
  await worker.processCallRecapEmail("receipt");
  assert.equal(sent.length, 0); assert.equal(modelCalls, 0);
  assert.equal(rows.call_recap_emails[0].status, "queued", `${table} failures fail closed and retry safely`);
}
for (const field of ["owner_id", "workspace_id", "session_id"]) {
  reset(); unattended(); rows.meet_capture_subscribers[0][field] = "not-this-call";
  await worker.processCallRecapEmail("receipt");
  assert.equal(sent.length, 0); assert.equal(modelCalls, 0, `A different ${field} cannot supply speech`);
}
for (const table of ["meet_bots", "meet_utterances"]) {
  reset(); unattended(); rows[table].forEach(r => { r.workspace_id = "another-workspace"; });
  await worker.processCallRecapEmail("receipt");
  assert.equal(sent.length, 0); assert.equal(modelCalls, 0, `${table} stays workspace-scoped`);
}
reset(); rows.interview_sessions[0].transcript = null;
rows.call_recap_emails[0].attempts = 2;
await worker.processCallRecapEmail("receipt");
assert.equal(sent.length, 0); assert.equal(modelCalls, 0);
assert.match(rows.call_recap_emails[0].last_error, /transcript is not available/);
assert.doesNotMatch(rows.call_recap_emails[0].last_error, /too long/);
reset(); unattended(); failRead = "meet_utterances"; rows.call_recap_emails[0].attempts = 2;
await worker.processCallRecapEmail("receipt");
assert.match(rows.call_recap_emails[0].last_error, /could not be read/);
reset(); rows.interview_sessions[0].transcript = "x".repeat(180001);
await worker.processCallRecapEmail("receipt");
assertPrivateLinkOnly(); assert.equal(modelCalls, 0);
reset(); scope.userId = cam;
assert.equal((await worker.getCallRecapPreference()).enabled, false);
assert.equal((await worker.getCallRecapReceipts()).length, 0);
await worker.processCallRecapEmail("receipt"); assert.equal(sent.length, 0);
await worker.saveCallRecapPreference(true);
await assert.rejects(worker.processCallRecapEmail("receipt"), /ACCESS_DENIED/);
reset();
const camSource = "You: I will check the booking flow today.\nPat: I will test the page by Friday.";
const camRecap = content.validateDetailedCallRecap({ shareable: true, complete: true, points: [], decisions: [], actions: [
  { task: "Test the page", owner: "Pat", requestedBy: null, status: "agreed", due: "Friday", evidenceIds: [2] },
  { task: "Check the booking flow", owner: "Cam", requestedBy: null, status: "agreed", due: "today", evidenceIds: [1] },
] }, camSource, "Cam");
const camCall = "00000000-0000-4000-8000-000000000005";
rows.app_config.push({ ...rows.app_config[0], owner_id: cam });
rows.interview_summaries.push({ ...rows.interview_summaries[0], id: camCall, session_id: "cam-session", owner_id: cam });
rows.interview_sessions.push({ ...rows.interview_sessions[0], session_id: "cam-session", owner_id: cam, transcript: camSource });
rows.call_recap_emails.push({ ...rows.call_recap_emails[0], id: "cam-receipt", call_id: camCall, session_id: "cam-session", owner_id: cam, status: "ready", recap: camRecap,
  source_hash: require("node:crypto").createHash("sha256").update(camSource).digest("hex") });
scope.userId = cam;
await worker.processCallRecapEmail("cam-receipt");
assert.equal(sent.length, 1); assert.equal(sent[0].to, "cam@example.test");
assert.match(sent[0].text, /Attendees\nCam, Pat/); assert.match(sent[0].text, /Your priorities · Cam/);
assert.ok(sent[0].text.indexOf("Your priorities · Cam") < sent[0].text.indexOf("\n\nPat\n"));
assert.doesNotMatch(sent[0].text, /Lee|Jane|pilot outline/);
assert.equal(modelCalls, 0, "New presentation does not reprocess unchanged reviewed calls");
assert.equal(rows.call_recap_emails[0].status, "queued", "The other account's receipt remains untouched");
reset(); scope.workspaceId = "different";
await assert.rejects(worker.getCallRecapPreference(), /ACCESS_DENIED/);
reset(); rows.workspace_members[0].status = "suspended";
await assert.rejects(worker.processCallRecapEmail("receipt"), /ACCESS_DENIED/); assert.equal(sent.length, 0);
reset(); rows.app_config[0].visibility = "team";
assert.equal((await worker.getCallRecapPreference()).enabled, false, "Never inherit team opt-in");
reset(); hold = true;
await worker.processCallRecapEmail("receipt"); assertPrivateLinkOnly();
reset(); missingCoverage = true;
await worker.processCallRecapEmail("receipt"); assertPrivateLinkOnly();
reset(); modelResponse = { content: [{ type: "text", text: "{truncated" }], stop_reason: "max_tokens" };
await worker.processCallRecapEmail("receipt"); assertPrivateLinkOnly(); assert.equal(modelCalls, 1);
reset(); modelResponse = { content: [{ type: "text", text: JSON.stringify({ ...detailedReferenced, actions: [{ ...detailedReferenced.actions[0], due: "Wednesday" }] }) }] };
await worker.processCallRecapEmail("receipt"); assert.equal(sent.length, 1); assert.equal(modelCalls, 2);
assert.doesNotMatch(sent[0].text, /Wednesday/);
assert.equal(rows.call_recap_emails[0].recap.actions[0].due, null);
reset(); rows.call_recap_emails[0].source_hash = require("node:crypto").createHash("sha256").update(transcript).digest("hex");
rows.call_recap_emails[0].recap = { version: 0, generation: content.CALL_RECAP_GENERATION, proposed: detailedReferenced };
await worker.processCallRecapEmail("receipt"); assert.equal(sent.length, 1); assert.equal(modelCalls, 1, "Unchanged unapproved proposals are revalidated and reviewed, never re-extracted or sent unchecked");
reset(); modelResponse = { content: [{ type: "text", text: JSON.stringify({ ...detailedReferenced,
  actions: [{ ...detailedReferenced.actions[0], evidenceIds: [1000] }] }) }] };
await worker.processCallRecapEmail("receipt"); assertPrivateLinkOnly();
await worker.runCallRecapEmails(); assert.equal(sent.length, 1, "The reviewed-out recap never sends a second copy");
reset(); rows.call_recap_emails[0].status = "needs_review";
await worker.processCallRecapEmail("receipt");
assert.equal(modelCalls, 0); assert.equal(sent.length, 0, "Held historical receipts are not reactivated");
reset(); rows.call_recap_emails[0].status = "sent"; rows.call_recap_emails[0].recap = recap;
await worker.processCallRecapEmail("receipt"); assert.equal(modelCalls, 0); assert.equal(sent.length, 0, "Existing v1 deliveries are never resent after the generator upgrade");
reset(); sendFailure = true;
await worker.processCallRecapEmail("receipt"); await worker.processCallRecapEmail("receipt");
assert.equal(sent.length, 1); assert.equal(rows.call_recap_emails[0].status, "uncertain");
reset(); failSentSave = true;
await worker.processCallRecapEmail("receipt"); await worker.processCallRecapEmail("receipt");
assert.equal(sent.length, 1, "Lost receipt after acceptance must never duplicate send");
reset(); rows.call_recap_emails[0].status = "sending";
await worker.processCallRecapEmail("receipt"); assert.equal(sent.length, 0); assert.equal(rows.call_recap_emails[0].status, "uncertain");
reset(); failRead = "interview_sessions";
await worker.processCallRecapEmail("receipt"); assert.equal(sent.length, 0); assert.equal(rows.call_recap_emails[0].status, "queued");
reset(); rows.interview_sessions[0].owner_id = cam;
await worker.processCallRecapEmail("receipt"); assert.equal(sent.length, 0); assert.equal(modelCalls, 0);
reset(); rows.interview_sessions[0].ended_at = null;
await worker.processCallRecapEmail("receipt"); assert.equal(sent.length, 0, "Never email an unfinished call");
reset(); let release;
unattended(); gate = new Promise(r => { release = r; });
const changedCapture = worker.processCallRecapEmail("receipt");
await new Promise(r => setTimeout(r, 10));
rows.meet_utterances[0].text += " A new turn arrived."; release(); await changedCapture;
assert.equal(sent.length, 0, "Canonical speech is re-read before sending and changed evidence blocks delivery");
reset(); unattended(); gate = new Promise(r => { release = r; });
const revokedCapture = worker.processCallRecapEmail("receipt");
await new Promise(r => setTimeout(r, 10));
rows.meet_capture_subscribers = []; release(); await revokedCapture;
assert.equal(sent.length, 0, "Revoked capture access during generation blocks delivery");
reset();
gate = new Promise(r => { release = r; });
const running = worker.processCallRecapEmail("receipt");
await new Promise(r => setTimeout(r, 10));
await worker.processCallRecapEmail("receipt");
assert.equal(modelCalls, 1, "Concurrent jobs share one claim"); release(); await running;
assert.equal(sent.length, 1);
reset(); gate = new Promise(r => { release = r; });
const disableDuringPrep = worker.processCallRecapEmail("receipt");
await new Promise(r => setTimeout(r, 10));
await worker.saveCallRecapPreference(false); release(); await disableDuringPrep;
assert.equal(sent.length, 0, "Opt-out during preparation blocks delivery");
reset(); gate = new Promise(r => { release = r; });
const revokeDuringPrep = worker.processCallRecapEmail("receipt");
await new Promise(r => setTimeout(r, 10));
rows.workspace_members[0].status = "removed"; release(); await revokeDuringPrep;
assert.equal(sent.length, 0, "Revocation during preparation blocks delivery");
reset(); rows.interview_sessions[0].ended_at = "2026-11-22T16:15:00Z";
await worker.processCallRecapEmail("receipt"); assert.equal(sent.length, 0); assert.equal(rows.call_recap_emails[0].status, "skipped");
reset(); rows.call_recap_emails = [];
rows.interview_summaries = Array.from({ length: 101 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12,"0")}`, session_id: `s${i}`, workspace_id: workspace, owner_id: lee, created_at: "2026-11-23T16:15:00.123456+00:00" }));
await worker.discoverCallRecapEmails(); await worker.discoverCallRecapEmails(); await worker.discoverCallRecapEmails(); await worker.discoverCallRecapEmails();
assert.equal(rows.call_recap_emails.length, 101, "Pagination handles tied Postgres microseconds without dropping or duplicating calls");

const route = compile("app/api/crm/call-recap-emails/route.ts", {
  "next/server": { NextResponse: { json: (v,o) => Response.json(v,o) } },
  "@/lib/request-scope": { requireRequestScope: () => ({ ...scope, status: rows.workspace_members.find(r => r.user_id === scope.userId)?.status }) },
  "@/lib/call-recap-email": worker,
  "@/lib/crm-blocker": { crmBlockerPayload: v => ({ error: v.reason }) },
});
reset();
assert.equal((await route.PUT({ json: async () => ({ enabled: true, recipient: "prospect@example.test" }) })).status, 400);
assert.equal((await route.PUT({ json: async () => ({ enabled: "yes" }) })).status, 400);
assert.equal((await route.PUT({ json: async () => ({ enabled: true, owner_id: cam }) })).status, 400);
assert.equal((await route.PUT({ json: async () => ({ enabled: false }) })).status, 200);
const get = await route.GET({ nextUrl: new URL("https://test/api?callId=" + callId) });
assert.equal(get.status, 200); assert.equal(get.headers.get("cache-control"), "private, no-store");
rows.workspace_members[0].status = "removed";
assert.equal((await route.PUT({ json: async () => ({ enabled: true }) })).status, 403);

// Exercise the real migration in Postgres, not just source regexes.
const sql = new PGlite();
await sql.exec(`create role anon; create role authenticated; create role service_role bypassrls;
create schema auth; create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.user', true),'')::uuid $$;
create table auth.users(id uuid primary key); create table public.workspaces(id uuid primary key);
create table public.workspace_members(workspace_id uuid,user_id uuid,status text);
create table public.interview_summaries(id uuid primary key);
grant usage on schema public,auth to authenticated,anon; grant select on public.workspace_members to authenticated;
insert into auth.users values ('${lee}'),('${cam}'); insert into workspaces values ('${workspace}');
insert into workspace_members values ('${workspace}','${lee}','active'),('${workspace}','${cam}','active');
insert into interview_summaries values ('${callId}');`);
await sql.exec(read("supabase/migrations/20261123164457_call_recap_emails.sql"));
await sql.exec(`insert into call_recap_emails(workspace_id,owner_id,call_id,session_id) values ('${workspace}','${lee}','${callId}','s1'),('${workspace}','${cam}','${callId}','s2');`);
await sql.exec(`set role authenticated; select set_config('request.user','${lee}',false);`);
assert.equal((await sql.query("select * from call_recap_emails")).rows.length, 1);
await assert.rejects(sql.exec("update call_recap_emails set recipient='attacker@example.test'"), /permission denied/);
await sql.exec(`select set_config('request.user','${cam}',false);`);
assert.equal((await sql.query("select * from call_recap_emails where session_id='s1'")).rows.length, 0);
await sql.exec(`reset role; update workspace_members set status='removed' where user_id='${cam}'; set role authenticated;`);
assert.equal((await sql.query("select * from call_recap_emails")).rows.length, 0);
await sql.exec("reset role; set role anon;");
await assert.rejects(sql.query("select * from call_recap_emails"), /permission denied/);
await sql.close();

const dom = new JSDOM('<div id="root"></div>', { url: "https://test" });
global.window = dom.window; global.document = dom.window.document; global.IS_REACT_ACT_ENVIRONMENT = true;
let uiPuts = 0;
const Panel = compile("components/CallRecapEmails.tsx", {
  "@/lib/crm": { crmFetch: async (_url, options) => {
    if (options?.method) { uiPuts++; return { ok: true, enabled: false }; }
    return { enabled: true, receipts: [{ call_id: callId, status: "uncertain", last_error: "Check sent mail before contacting support.", created_at: enabledSince }] };
  } },
  "next/link": ({ children, href }) => React.createElement("a", { href }, children),
}).default;
const root = createRoot(document.getElementById("root"));
await act(async () => { root.render(React.createElement(Panel)); await new Promise(r => setTimeout(r, 10)); });
assert.match(document.body.textContent, /Delivery needs checking/); assert.match(document.body.textContent, /Prospects are never emailed automatically/);
assert.equal(uiPuts, 0, "Opening Settings is read-only");
await act(async () => { document.querySelector("button").click(); });
assert.equal(uiPuts, 1); assert.match(document.body.textContent, /Off · turn on/);
const Register = compile("components/CallActionRegister.tsx", { "@/lib/call-top-requests": topRequests }).default;
const displayedActions = Array.from({ length: 49 }, (_, index) => ({ owner: index < 30 ? "Sam" : index < 40 ? "Lee" : "Unassigned", text: `Requested requirement ${index + 1}`, privateSource: "PRIVATE_SOURCE_NOT_FOR_DISPLAY" }));
await act(async () => root.render(React.createElement(Register, { actions: displayedActions, hostName: "Lee" })));
assert.equal(document.querySelector('[aria-label="Requests and actions by person"]').querySelectorAll("li").length, 49, "All recorded actions render without a preview cap");
assert.equal(document.querySelector('[aria-label="Top requests from the whole call"]').querySelectorAll("li").length, 5);
assert.equal(document.querySelector("section").getAttribute("aria-label"), "Top requests from the whole call");
assert.match(document.body.textContent, /49 recorded items/);
assert.match(document.body.textContent, /Requested requirement 49/);
assert.doesNotMatch(document.body.textContent, /PRIVATE_SOURCE_NOT_FOR_DISPLAY/);
assert.match(document.querySelector("h4").textContent, /Lee \(you\)/);
assert.match([...document.querySelectorAll("h4")].at(-1).textContent, /Owner to confirm/);
assert.equal(document.querySelectorAll("button, input").length, 0, "Viewing recorded requests cannot create or complete tasks");
await act(async () => root.render(React.createElement(Register, { actions: displayedActions.map((a, index) => ({ ...a, ...(index >= 44 ? { topRequestRank: 49 - index } : {}) })), hostName: "Lee" })));
const topSection = document.querySelector('[aria-label="Top requests from the whole call"]');
assert.match(topSection.querySelector("li").textContent, /requirement 49/);
assert.doesNotMatch(topSection.textContent, /requirement 1\b/);
assert.equal(document.querySelector('[aria-label="Requests and actions by person"]').querySelectorAll("li").length, 49);
assert.match(document.querySelector("h4").textContent, /Lee \(you\)/, "Personal detail ordering is preserved after the global overview");
await act(async () => root.render(React.createElement(Register, { actions: [{ owner: "Cam", text: "A separate call <script>not executable</script>" }], hostName: "Cam" })));
assert.equal(document.querySelector('[aria-label="Requests and actions by person"]').querySelectorAll("li").length, 1);
assert.equal(document.querySelectorAll("script").length, 0);
assert.doesNotMatch(document.body.textContent, /Requested requirement|Lee|Sam/,
  "Changing the call renders only its supplied canonical actions, without stale rows");
await act(async () => root.render(React.createElement(Register, { actions: [null, { owner: 42, text: "Owner unknown" }, { text: "" }] })));
assert.equal(document.querySelector('[aria-label="Requests and actions by person"]').querySelectorAll("li").length, 1);
assert.match(document.body.textContent, /Owner to confirm/);
await act(async () => root.render(React.createElement(Register, { actions: null })));
assert.equal(document.querySelectorAll("section").length, 0);
await act(async () => root.unmount()); dom.window.close();
assert.ok(JSON.parse(read("vercel.json")).crons.some(c => c.path === "/api/cron/call-recap-emails" && c.schedule === "*/5 * * * *"));
console.log("Call recap grounding, privacy, recipient isolation, opt-in, concurrency, retries, uncertain sends, RLS and actual settings UI passed");
