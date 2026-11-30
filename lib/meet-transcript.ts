import "server-only";
import { supabaseService } from "@/lib/supabase";

type Utterance = { speaker: string | null; role: string | null; text: string; ts: string | null };

// Callers resolve the physical bot through a private subscription or a verified grant.
export async function readMeetUtterances(workspaceId: string, botId: string) {
  const result: Utterance[] = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabaseService.from("meet_utterances")
      .select("speaker,role,text,ts")
      .eq("workspace_id", workspaceId).eq("bot_id", botId)
      .order("created_at").order("id").range(offset, offset + pageSize - 1);
    if (error) throw error;
    result.push(...(data || []));
    if (!data || data.length < pageSize) return result;
  }
}

export async function readSavedMeetTranscript(
  workspaceId: string, userId: string, sessionId: string, grantedCaptureId?: string
) {
  let captureId = grantedCaptureId;
  if (!captureId) {
    const { data, error } = await supabaseService.from("meet_capture_subscribers")
      .select("capture_id").eq("workspace_id", workspaceId).eq("owner_id", userId)
      .eq("session_id", sessionId).maybeSingle();
    if (error) throw error;
    captureId = data?.capture_id;
  }
  if (!captureId) return "";
  const { data, error } = await supabaseService.from("meet_bots").select("bot_id")
    .eq("workspace_id", workspaceId).eq("id", captureId).maybeSingle();
  if (error) throw error;
  if (!data?.bot_id) return "";
  const rows = await readMeetUtterances(workspaceId, data.bot_id);
  return rows.filter(row => row.text?.trim())
    .map(row => `${row.speaker?.trim() || "Speaker"}: ${row.text.trim()}`).join("\n");
}
