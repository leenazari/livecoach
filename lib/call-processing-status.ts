export type CallProcessingPhase = "awaiting_call" | "capturing" | "finalising" | "summarising" | "retrying" | "attention" | "empty";

// Read-only presentation of existing evidence. Never end a call, create a job
// or infer a completed recording merely because the calendar time has passed.
export function callProcessingStatus(input: {
  hasTranscript: boolean;
  endedAt?: string | null;
  lastTranscriptAt?: string | null;
  attempts?: number | null;
  lastTryAt?: string | null;
  failed?: boolean;
}, now = Date.now()) {
  const attempts = Number(input.attempts || 0);
  const ended = Date.parse(input.endedAt || "");
  const lastSpeech = Date.parse(input.lastTranscriptAt || "");
  const lastTry = Date.parse(input.lastTryAt || "");
  const stopped = Number.isFinite(ended);
  const quiet = Number.isFinite(lastSpeech) && now - lastSpeech >= 15 * 60000;
  const stale = Number.isFinite(lastTry) && now - lastTry >= 10 * 60000;
  let phase: CallProcessingPhase;
  if (!input.hasTranscript) phase = stopped ? "empty" : "awaiting_call";
  else if (input.failed) phase = attempts >= 3 || stale ? "attention" : "retrying";
  else if (attempts > 0) phase = stale ? "attention" : "summarising";
  else if (stopped) phase = now - ended >= 10 * 60000 ? "attention" : "finalising";
  else phase = quiet ? "attention" : "capturing";
  return { phase, hasTranscript: input.hasTranscript,
    // This is only a UI affordance. The retry endpoint still verifies scope and
    // reuses the canonical summary job and its lease instead of duplicating it.
    canRetry: input.hasTranscript && stopped && ["attention", "retrying"].includes(phase),
    endedAt: stopped ? input.endedAt : null, lastTranscriptAt: input.lastTranscriptAt || null };
}
