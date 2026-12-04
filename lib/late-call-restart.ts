import { validMeetingUrl } from "./meeting-url.ts";
import { scheduledCallSessionId } from "./scheduled-call-session.ts";

const MINUTE = 60_000;

// Keep this action within the range in which Calls still treats the booking
// as current. A recurring meeting's URL can also belong to tomorrow's call.
export function isCurrentRestartBooking(
  call: { id: string; scheduled_at?: string | null; completed_at?: string | null; meeting_url?: string | null },
  sessionId: string,
  now = Date.now(),
): boolean {
  const start = Date.parse(call.scheduled_at || "");
  return !call.completed_at && validMeetingUrl(call.meeting_url) &&
    Number.isFinite(start) && now >= start - 15 * MINUTE && now <= start + 3 * 60 * MINUTE &&
    scheduledCallSessionId(call.id, call.scheduled_at) === sessionId;
}
