"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { crmFetch } from "@/lib/crm";
import type { CallProcessingPhase } from "@/lib/call-processing-status";

type Status = { state: string; phase?: CallProcessingPhase; summaryId?: string; hasTranscript?: boolean; canRetry?: boolean; restartUpcomingId?: string | null };
const copy: Record<CallProcessingPhase, [string, string]> = {
  awaiting_call: ["No captured speech yet", "LiveCoach has not received a transcript for this call. A calendar entry alone does not mean it was recorded."],
  capturing: ["Transcript is being captured", "Saved speech is available. The notetaker has not yet confirmed that recording has ended. The recap will follow once the call finishes."],
  finalising: ["Call finished · preparing your recap", "Saved speech is available. LiveCoach is waiting for the background summary job to prepare the recap and actions."],
  summarising: ["Preparing your summary and actions", "Saved speech is available. LiveCoach is processing the call. The recap will open here when it is ready."],
  retrying: ["Summary delayed · retry scheduled", "Saved speech is available, but the last summary attempt did not finish. LiveCoach will retry automatically."],
  attention: ["Summary is taking longer than expected", "Saved speech is available, but a completed recap has not been confirmed. You can check again or retry the summary when recording has finished."],
  empty: ["Call ended without a saved transcript", "LiveCoach could not find captured speech for this call. You can add your own recap from Calls. No summary has been invented."],
};

export default function CallProcessingStatus({ sessionId, onReady, hideAwaiting = false }: {
  sessionId: string;
  onReady: (summaryId: string) => void;
  hideAwaiting?: boolean;
}) {
  const [result, setResult] = useState<{ sessionId: string; data?: Status; error?: string }>({ sessionId });
  const [revision, setRevision] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const retryRef = useRef(false);
  const readyRef = useRef(onReady);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  readyRef.current = onReady;
  useEffect(() => {
    let cancelled = false, inFlight = false, complete = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      if (cancelled || inFlight || complete || document.visibilityState === "hidden") return;
      inFlight = true;
      clearTimeout(timer);
      try {
        const data = await crmFetch<Status>(`/api/interview/summary-status?sessionId=${encodeURIComponent(sessionId)}`, {
          cache: "no-store", signal: AbortSignal.timeout(10000),
        });
        if (cancelled) return;
        if (data.state !== "ready" && (!data.phase || !Object.hasOwn(copy, data.phase))) {
          throw new Error("LiveCoach did not return a clear call status. Use Check again. Your saved recording has not been changed.");
        }
        if (data.state === "ready" && !data.summaryId) {
          throw new Error("The recap link could not be confirmed. Use Check again to read the latest saved status.");
        }
        setResult({ sessionId, data });
        if (data.state === "ready" && data.summaryId) {
          complete = true;
          readyRef.current(data.summaryId);
        }
      } catch (error: any) {
        if (!cancelled) setResult(hideAwaiting && error?.status === 404
          ? { sessionId, data: { state: "processing", phase: "awaiting_call" } }
          : { sessionId, error: error?.message || "Could not check this call. Use Check again to read the latest saved status." });
      } finally {
        inFlight = false;
        if (!cancelled && !complete) timer = setTimeout(check, 10000);
      }
    };
    void check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => { cancelled = true; clearTimeout(timer); window.removeEventListener("focus", check); document.removeEventListener("visibilitychange", check); };
  }, [sessionId, revision, hideAwaiting]);
  const current = result.sessionId === sessionId ? result : { sessionId };
  const data = current.data;
  const phase = data?.phase;
  if (hideAwaiting && phase === "awaiting_call") return null;
  const [title, description] = current.error
    ? ["Call status could not be checked", current.error]
    : data?.state === "ready" ? ["Your recap is ready", "Opening the saved call summary…"]
    : phase === "empty" && data?.restartUpcomingId
      ? ["Notetaker left before capturing speech", "If the meeting started late, reopen the original call and restart the notetaker. The calendar booking is unchanged."]
    : phase ? copy[phase] : ["Checking your saved call", "Checking the transcript and summary status. You do not need to start another call."];
  const spinning = !current.error && (!data || ["finalising", "summarising"].includes(phase || ""));
  return <section role="status" aria-live="polite" aria-label="Call recording and summary status" className="my-5 rounded-2xl border border-amber/40 bg-panel p-5 sm:p-7">
    <div className="flex items-start gap-3">
      {spinning && <span aria-hidden="true" className="mt-1 h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-edge border-t-amber" />}
      <div><h2 className="font-display text-xl text-bone">{title}</h2><p className="mt-2 text-sm leading-relaxed text-muted">{description}</p></div>
    </div>
    <p className="mt-3 text-sm text-muted">You can leave this screen and continue working. Checking this status does not generate another summary.</p>
    <div className="mt-5 flex flex-wrap gap-3">
      <Link href="/crm/calls" className="rounded-xl border border-edge px-4 py-3 text-sm text-bone">Continue to Calls</Link>
      {!hideAwaiting && phase === "empty" && data?.restartUpcomingId && (
        <Link href={`/call?upcoming=${encodeURIComponent(data.restartUpcomingId)}`}
          className="rounded-xl border border-sage/60 px-4 py-3 text-sm text-sage">Reopen call to restart notetaker</Link>
      )}
      {data?.hasTranscript && <a download href={`/api/crm/calls/${encodeURIComponent(`session:${sessionId}`)}/transcript`} className="rounded-xl border border-sage/50 px-4 py-3 text-sm text-sage">Download transcript</a>}
      <button type="button" onClick={() => setRevision(value => value + 1)} className="rounded-xl border border-edge px-4 py-3 text-sm text-bone">Check again</button>
      {data?.canRetry && <button type="button" disabled={retrying} className="rounded-xl border border-amber/60 px-4 py-3 text-sm text-amber disabled:opacity-50" onClick={async () => {
        if (retryRef.current) return;
        retryRef.current = true;
        setRetrying(true);
        try {
          await crmFetch("/api/interview/retry-summary", { method: "POST", body: JSON.stringify({ sessionId }) });
          if (sessionRef.current === sessionId) setRevision(value => value + 1);
        } catch {
          if (sessionRef.current === sessionId) setResult({ sessionId, error: "The retry could not be confirmed. Check the latest status before trying again. Your saved transcript has not been changed." });
        } finally { retryRef.current = false; if (sessionRef.current === sessionId) setRetrying(false); }
      }}>{retrying ? "Checking summary job…" : "Retry summary"}</button>}
    </div>
  </section>;
}
