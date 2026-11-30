import { NextRequest, NextResponse } from "next/server";
import { resolveRecordScope } from "@/lib/record-scope";
import { supabaseAdmin } from "@/lib/supabase";
import { callSummaryIsCurrent } from "@/lib/call-summary-freshness";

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
          .select("session_id,transcript,ended_at,summary_attempts,summary_error,summary_last_try")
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
    return NextResponse.json(
      {
        state: session.summary_error ? "retrying" : "processing",
        hasTranscript: Boolean(session.transcript?.trim()),
        attempts: Number(session.summary_attempts || 0),
        error: session.summary_error || null,
        lastTryAt: session.summary_last_try || null,
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error: any) {
    return NextResponse.json(
      { error: error?.message || "could not read summary status" },
      { status: 500 }
    );
  }
}
