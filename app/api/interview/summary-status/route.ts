import { NextRequest, NextResponse } from "next/server";
import { resolveRecordScope } from "@/lib/record-scope";
import { supabaseAdmin, supabaseService } from "@/lib/supabase";
import { callSummaryIsCurrent } from "@/lib/call-summary-freshness";
import { callProcessingStatus } from "@/lib/call-processing-status";
import { crmBlockerPayload } from "@/lib/crm-blocker";
import { isCurrentRestartBooking } from "@/lib/late-call-restart";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const sessionId = String(req.nextUrl.searchParams.get("sessionId") || "").trim();
    if (!sessionId) {
      return NextResponse.json({ error: "sessionId required" }, { status: 400 });
    }
    const accountScope = await resolveRecordScope();

    const [{ data: summary, error: summaryError }, { data: session, error: sessionError }] =
      await Promise.all([
        supabaseAdmin
          .from("interview_summaries")
          .select("id,summary,created_at")
          .eq("workspace_id", accountScope.workspaceId)
          .eq("owner_id", accountScope.userId)
          .eq("session_id", sessionId)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
        supabaseAdmin
          .from("interview_sessions")
          .select("session_id,upcoming_id,transcript,ended_at,summary_attempts,summary_error,summary_last_try")
          .eq("workspace_id", accountScope.workspaceId)
          .eq("owner_id", accountScope.userId)
          .eq("session_id", sessionId)
          .maybeSingle(),
      ]);
    if (summaryError) throw summaryError;
    if (sessionError) throw sessionError;
    if (summary?.summary && callSummaryIsCurrent(summary, session)) {
      return NextResponse.json(
        { state: "ready", summaryId: summary.id, summary: summary.summary },
        { headers: { "Cache-Control": "private, no-store" } }
      );
    }
    if (!session) {
      return NextResponse.json({ error: "call not found" }, { status: 404 });
    }
    // An unattended call is stored in the canonical capture, not necessarily
    // in session.transcript. Read only metadata, through this user's exact
    // subscription. No provider request, transcript copy or AI work on a poll.
    const { data: subscription, error: subscriptionError } = await supabaseAdmin
      .from("meet_capture_subscribers").select("capture_id,upcoming_id,status")
      .eq("workspace_id", accountScope.workspaceId).eq("owner_id", accountScope.userId)
      .eq("session_id", sessionId).maybeSingle();
    if (subscriptionError) throw subscriptionError;
    let captureEndedAt: string | null = null;
    let lastTranscriptAt: string | null = null;
    if (subscription?.capture_id) {
      const { data: capture, error: captureError } = await supabaseService.from("meet_bots")
        .select("bot_id,status,ended_at").eq("workspace_id", accountScope.workspaceId)
        .eq("id", subscription.capture_id).maybeSingle();
      if (captureError) throw captureError;
      if (!capture) throw new Error("Capture missing for subscription");
      if (capture.status === "left") captureEndedAt = capture.ended_at;
      const { data: speech, error: speechError } = await supabaseService.from("meet_utterances")
        .select("created_at").eq("workspace_id", accountScope.workspaceId)
        .eq("bot_id", capture.bot_id).order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (speechError) throw speechError;
      lastTranscriptAt = speech?.created_at || null;
    }
    const progress = callProcessingStatus({
      hasTranscript: Boolean(session.transcript?.trim()) || !!lastTranscriptAt,
      endedAt: session.ended_at || captureEndedAt,
      lastTranscriptAt, attempts: session.summary_attempts,
      lastTryAt: session.summary_last_try, failed: !!session.summary_error,
    });
    let restartUpcomingId: string | null = null;
    if (progress.phase === "empty" && !summary && captureEndedAt &&
        subscription?.status === "ended" && session.upcoming_id && subscription.upcoming_id === session.upcoming_id) {
      const { data: booking, error: bookingError } = await supabaseAdmin.from("upcoming_calls")
        .select("id,scheduled_at,completed_at,meeting_url")
        .eq("workspace_id", accountScope.workspaceId).eq("owner_id", accountScope.userId)
        .eq("id", session.upcoming_id).maybeSingle();
      if (bookingError) throw bookingError;
      if (booking && isCurrentRestartBooking(booking, sessionId)) restartUpcomingId = booking.id;
    }
    return NextResponse.json(
      {
        state: session.summary_error ? "retrying" : "processing",
        ...progress,
        restartUpcomingId,
        attempts: Number(session.summary_attempts || 0),
        error: session.summary_error ? "The summary did not finish. Automatic recovery is scheduled." : null,
        lastTryAt: session.summary_last_try || null,
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch {
    return NextResponse.json(
      crmBlockerPayload({ code: "call_status_unavailable", title: "Call status could not be checked",
        reason: "LiveCoach could not read the saved recording and summary status", nextAction: "Use Check again to read the latest status. Do not start another call", responsible: "system" }),
      { status: 503, headers: { "Cache-Control": "private, no-store" } }
    );
  }
}
