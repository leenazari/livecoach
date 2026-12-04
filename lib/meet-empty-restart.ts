import "server-only";

import type { RecordScope } from "@/lib/record-scope";
import { supabaseService } from "@/lib/supabase";

// The launch boundary rechecks the exact account, occurrence and old capture.
// Never replace a capture that may still be live or that has any saved speech.
export async function loadEmptyRestartCapture(scope: RecordScope, upcomingId: string, sessionId: string) {
  const [session, subscription, priorSummary] = await Promise.all([
    supabaseService.from("interview_sessions").select("upcoming_id,transcript,ended_at")
      .eq("workspace_id", scope.workspaceId).eq("owner_id", scope.userId).eq("session_id", sessionId).maybeSingle(),
    supabaseService.from("meet_capture_subscribers").select("capture_id,status")
      .eq("workspace_id", scope.workspaceId).eq("owner_id", scope.userId)
      .eq("upcoming_id", upcomingId).eq("session_id", sessionId).maybeSingle(),
    supabaseService.from("interview_summaries").select("id")
      .eq("workspace_id", scope.workspaceId).eq("owner_id", scope.userId).eq("session_id", sessionId).limit(1).maybeSingle(),
  ]);
  if (session.error || subscription.error || priorSummary.error) throw new Error("EMPTY_CAPTURE_CHECK_FAILED");
  if (session.data?.upcoming_id !== upcomingId || String(session.data.transcript || "").trim() ||
      subscription.data?.status !== "ended" || !subscription.data.capture_id || priorSummary.data) return null;
  const { data: capture, error: captureError } = await supabaseService.from("meet_bots")
    .select("id,bot_id,status,ended_at").eq("workspace_id", scope.workspaceId)
    .eq("id", subscription.data.capture_id).maybeSingle();
  if (captureError) throw new Error("EMPTY_CAPTURE_CHECK_FAILED");
  if (capture?.status !== "left" || !capture.ended_at) return null;
  const { data: speech, error: speechError } = await supabaseService.from("meet_utterances").select("id")
    .eq("workspace_id", scope.workspaceId).eq("bot_id", capture.bot_id).limit(1).maybeSingle();
  if (speechError) throw new Error("EMPTY_CAPTURE_CHECK_FAILED");
  return speech ? null : { capture, session: session.data };
}

export async function clearOldEmptyCallEnd(
  scope: RecordScope, sessionId: string, upcomingId: string,
  session: { ended_at?: string | null; transcript?: string | null },
) {
  if (!session.ended_at) return;
  let query = supabaseService.from("interview_sessions").update({
    ended_at: null, summary_attempts: 0, summary_error: null, summary_last_try: null,
  }).eq("workspace_id", scope.workspaceId).eq("owner_id", scope.userId)
    .eq("upcoming_id", upcomingId).eq("session_id", sessionId).eq("ended_at", session.ended_at);
  query = session.transcript == null ? query.is("transcript", null) : query.eq("transcript", session.transcript);
  const { error } = await query;
  if (error) throw new Error("EMPTY_CAPTURE_RESET_FAILED");
}
