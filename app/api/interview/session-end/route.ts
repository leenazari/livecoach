import { transcriptWordCount } from "@/lib/call-capture-lifecycle";
import { NextRequest, NextResponse } from "next/server";
import { waitUntil } from "@vercel/functions";
import { resolveRecordScope } from "@/lib/record-scope";
import { supabaseAdmin, supabaseService } from "@/lib/supabase";
import { completeUpcomingForCall } from "@/lib/calls";
import { validMeetSessionId } from "@/lib/transcriber";
import {
  canonicalizeCallSummaryPayload,
  runCallSummaryJob,
  type CallSummaryPayload,
} from "@/lib/call-summary-jobs";
import {
  completeSharedUpcomingCalls,
  loadSharedCallAccess,
} from "@/lib/shared-call-access";

export const runtime = "nodejs";
export const maxDuration = 120;

const forwardedHeaders = (req: NextRequest) => {
  const headers = new Headers({ "Content-Type": "application/json" });
  const cookie = req.headers.get("cookie");
  const authorization = req.headers.get("authorization");
  if (cookie) headers.set("cookie", cookie);
  if (authorization) headers.set("authorization", authorization);
  return headers;
};

async function postSummaryFollowups(
  req: NextRequest,
  payload: CallSummaryPayload,
  summary: any
) {
  const origin = new URL(req.url).origin;
  const post = (path: string, body: Record<string, unknown>) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: forwardedHeaders(req),
      body: JSON.stringify(body),
    }).then((response) => {
      if (!response.ok) throw new Error(`${path} returned ${response.status}`);
    });
  const work: Promise<unknown>[] = [];

  if (payload.companyId && summary) {
    work.push(
      post("/api/crm/update-profile", {
        companyId: payload.companyId,
        summary,
        sessionId: payload.sessionId,
        candidate: payload.candidate || null,
        role: payload.role || null,
      })
    );
  }
  // The shared summary job now prepares and saves one canonical action pack.
  // Do not race it with separate task/commitment extractors that discard drafts.
  if (!payload.manualRecap && payload.transcript.trim().length >= 200) {
    work.push(
      post("/api/interview/coaching-learn", {
        transcript: payload.transcript,
        candidate: payload.candidate || null,
        callType: payload.callType || null,
      })
    );
  }
  const results = await Promise.allSettled(work);
  for (const result of results) {
    if (result.status === "rejected")
      console.error("Post-summary follow-up failed", result.reason);
  }
}

// Enrich the call-event row at end of call: stamp ended_at, the full transcript
// and the total cost onto the interview_sessions row created when the call went
// live. Best-effort and idempotent - never blocks ending a call.
export async function POST(req: NextRequest) {
  try {
    const accountScope = await resolveRecordScope();
    const { sessionId, transcript: submittedTranscript, totalCost, upcomingId, summaryRequest } =
      await req.json();
    if (!validMeetSessionId(sessionId)) {
      return NextResponse.json({ ok: false, skipped: "no sessionId" });
    }

    const { data: previous, error: readError } = await supabaseAdmin
      .from("interview_sessions").select("transcript,updated_at,ended_at")
      .eq("workspace_id", accountScope.workspaceId).eq("owner_id", accountScope.userId)
      .eq("session_id", sessionId).maybeSingle();
    if (readError) throw readError;
    if (!previous) return NextResponse.json({ ok: false, error: "The call record could not be found. Check Recent Calls." }, { status: 404 });

    let transcript = typeof submittedTranscript === "string" ? submittedTranscript : "";
    // A stale browser tab must never shorten a transcript already on disk.
    if (!summaryRequest?.manualRecap && previous.transcript) {
      if (transcriptWordCount(previous.transcript) >= transcriptWordCount(transcript)) transcript = previous.transcript;
    }
    const patch: Record<string, any> = { ended_at: previous.ended_at || new Date().toISOString() };
    if (typeof transcript === "string" && transcript.trim()) {
      patch.transcript = transcript;
    }
    if (typeof totalCost === "number") {
      patch.total_cost = totalCost;
    }
    if (typeof upcomingId === "string" && upcomingId) {
      patch.upcoming_id = upcomingId;
    }

    let save = supabaseAdmin
      .from("interview_sessions")
      .update(patch)
      .eq("workspace_id", accountScope.workspaceId)
      .eq("owner_id", accountScope.userId)
      .eq("session_id", sessionId);
    save = previous.updated_at ? save.eq("updated_at", previous.updated_at) : save.is("updated_at", null);
    const { data: saved, error } = await save.select("session_id").maybeSingle();
    if (error) throw error;
    if (!saved) return NextResponse.json({ ok: false, error: "The call changed while saving. Check its latest transcript in Recent Calls." }, { status: 409 });

    await supabaseService
      .from("meet_stream_tokens")
      .update({
        revoked_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("workspace_id", accountScope.workspaceId)
      .eq("owner_id", accountScope.userId)
      .eq("session_id", sessionId)
      .is("revoked_at", null);

    // The Recall capture may be shared with another authorised teammate. End
    // only this user's private subscription here. /api/meet/stop removes the
    // physical bot once the final subscriber has finished.
    await supabaseService
      .from("meet_capture_subscribers")
      .update({
        status: "ended",
        ended_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("workspace_id", accountScope.workspaceId)
      .eq("owner_id", accountScope.userId)
      .eq("session_id", sessionId)
      .in("status", ["scheduled", "active"]);

    await supabaseService
      .from("livekit_join_invites")
      .update({
        revoked_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("workspace_id", accountScope.workspaceId)
      .eq("owner_id", accountScope.userId)
      .eq("room_id", sessionId)
      .is("revoked_at", null);

    await supabaseService
      .from("livekit_rooms")
      .update({
        revoked_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq("workspace_id", accountScope.workspaceId)
      .eq("owner_id", accountScope.userId)
      .eq("room_id", sessionId)
      .is("revoked_at", null);

    // Ending the call clears the scheduled call it came from, so a finished
    // meeting drops off the upcoming list and stops spawning a prep to-do.
    const clearedUpcoming = await completeUpcomingForCall({
      sessionId,
      upcomingId: typeof upcomingId === "string" ? upcomingId : null,
    });
    const sharedCallAccess = await loadSharedCallAccess({
      workspaceId: accountScope.workspaceId,
      userId: accountScope.userId,
      sessionId,
    });
    const clearedSharedUpcoming = await completeSharedUpcomingCalls({
      workspaceId: accountScope.workspaceId,
      userId: accountScope.userId,
      sessionId,
    });

    let summaryQueued = false;
    if (
      typeof transcript === "string" &&
      transcript.trim().length >= 30 &&
      summaryRequest &&
      typeof summaryRequest === "object"
    ) {
      const initialPayload: CallSummaryPayload = {
        ...summaryRequest,
        transcript,
        sessionId,
        upcomingId:
          typeof upcomingId === "string" && upcomingId
            ? upcomingId
            : summaryRequest.upcomingId || null,
        cost:
          typeof totalCost === "number" ? totalCost : summaryRequest.cost || null,
      };
      const payload = await canonicalizeCallSummaryPayload(initialPayload);
      const processing = runCallSummaryJob(req, payload)
        .then(async (result) => {
          const verifiedHostOwnerId = String(
            (sharedCallAccess?.capture as any)?.host_owner_id ||
              accountScope.userId
          );
          if (
            result.landed &&
            !result.alreadyDone &&
            result.summary &&
            verifiedHostOwnerId === accountScope.userId
          )
            await postSummaryFollowups(req, payload, result.summary);
        })
        .catch((error) => console.error("Background call summary failed", error));
      waitUntil(processing);
      summaryQueued = true;
    }

    return NextResponse.json({
      ok: true,
      clearedUpcoming,
      clearedSharedUpcoming,
      summaryQueued,
    });
  } catch (err: any) {
    // Non-fatal: the scorecard (interview_summaries) is the primary record.
    return NextResponse.json(
      { ok: false, error: "Could not confirm the call was saved. Check Recent Calls for the transcript and recap." },
      { status: 503 }
    );
  }
}
