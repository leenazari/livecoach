import "server-only";

import { supabaseService } from "@/lib/supabase";
import { MAX_PRECALL_LEAD_MS } from "@/lib/precall-schedule";

async function recallRequest(
  endpoint: string,
  key: string,
  init: Omit<RequestInit, "headers"> = {}
) {
  const call = (authorization: string) =>
    fetch(endpoint, {
      ...init,
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: authorization,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
    });
  let response = await call(key);
  if (response.status === 401 || response.status === 403) {
    response = await call(`Token ${key}`);
  }
  return response;
}

// A lead-time policy change affects the same shared occurrence for everyone.
// Update the unstarted reservation in place, preserving every subscriber and
// private room. Detach/recreate would simply reattach to the old shared bot.
export async function alignSharedNotetakerTime(input: {
  workspaceId: string;
  instanceKey: string;
  capture: { id: string; bot_id: string; scheduled_join_at?: string | null };
  joinAt: string;
  region: string;
  key: string;
}) {
  const previous = input.capture.scheduled_join_at;
  const now = Date.now();
  if (!previous || !Number.isFinite(Date.parse(previous)) || !Number.isFinite(Date.parse(input.joinAt))
    || Date.parse(previous) <= now || Date.parse(input.joinAt) <= now
    || Math.abs(Date.parse(previous) - Date.parse(input.joinAt)) < 1000) return false;

  const response = await recallRequest(
    `https://${input.region}.recall.ai/api/v1/bot/${encodeURIComponent(input.capture.bot_id)}/`,
    input.key, { method: "PATCH", body: JSON.stringify({ join_at: input.joinAt }) },
  );
  const result = await response.json().catch(() => null);
  // A provider-locked bot may already be starting. Keep it and its subscribers
  // intact instead of forcing a cancellation or creating a duplicate.
  if (response.status === 400 && result?.code === "update_bot_failed") return false;
  if (!response.ok || result?.id !== input.capture.bot_id
    || Math.abs(Date.parse(result?.join_at) - Date.parse(input.joinAt)) >= 1000
    || !Number.isFinite(Date.parse(result?.join_at))) {
    throw new Error("The existing notetaker timing could not be confirmed. Its reservation is retained for a safe retry.");
  }
  const { data, error } = await supabaseService.from("meet_bots")
    .update({ scheduled_join_at: input.joinAt })
    .eq("workspace_id", input.workspaceId).eq("id", input.capture.id)
    .eq("bot_id", input.capture.bot_id).eq("meeting_instance_key", input.instanceKey)
    .eq("status", "active").eq("scheduled_join_at", previous)
    .select("id").maybeSingle();
  if (error) throw error;
  if (!data) {
    // A parallel attendee sync may have confirmed the same provider update.
    const { data: confirmed, error: readError } = await supabaseService.from("meet_bots")
      .select("id").eq("workspace_id", input.workspaceId).eq("id", input.capture.id)
      .eq("bot_id", input.capture.bot_id).eq("meeting_instance_key", input.instanceKey)
      .eq("status", "active").eq("scheduled_join_at", input.joinAt).maybeSingle();
    if (readError) throw readError;
    if (!confirmed) throw new Error("The notetaker reservation changed during confirmation. Its status needs to be rechecked.");
  }
  input.capture.scheduled_join_at = input.joinAt;
  return true;
}

const MANUAL_DISPATCH_CLAIM_MS = 2 * 60 * 1000;

type ScheduledCaptureClaim = {
  id: string;
  bot_id: string;
  scheduled_join_at?: string | null;
};

// Recall cannot retime a scheduled bot to an on-demand launch. Claim the exact
// active capture before deleting its untouched reservation and replacing the
// provider bot in place. The stale-claim repair keeps a crashed request from
// blocking a later manual start while the original reservation remains safe.
export async function claimManualNotetakerDispatch(input: {
  workspaceId: string;
  capture: ScheduledCaptureClaim;
  captureStatus?: "active" | "left";
  now?: Date;
}) {
  const now = input.now || new Date();
  const claimedAt = now.toISOString();
  const staleBefore = new Date(
    now.getTime() - MANUAL_DISPATCH_CLAIM_MS
  ).toISOString();

  const { error: staleError } = await supabaseService
    .from("meet_bots")
    .update({ manual_dispatch_claimed_at: null })
    .eq("workspace_id", input.workspaceId)
    .eq("id", input.capture.id)
    .eq("bot_id", input.capture.bot_id)
    .eq("status", input.captureStatus || "active")
    .lt("manual_dispatch_claimed_at", staleBefore);
  if (staleError) throw staleError;

  let claim = supabaseService
    .from("meet_bots")
    .update({ manual_dispatch_claimed_at: claimedAt })
    .eq("workspace_id", input.workspaceId)
    .eq("id", input.capture.id)
    .eq("bot_id", input.capture.bot_id)
    .eq("status", input.captureStatus || "active")
    .is("manual_dispatch_claimed_at", null);
  if (input.capture.scheduled_join_at) {
    claim = claim.eq(
      "scheduled_join_at",
      input.capture.scheduled_join_at
    );
  }
  const { data, error } = await claim.select("id").maybeSingle();
  if (error) throw error;
  return data ? claimedAt : null;
}

export async function releaseManualNotetakerDispatch(input: {
  workspaceId: string;
  captureId: string;
  botId: string;
  claimedAt: string;
  captureStatus?: "active" | "left";
}) {
  const { error } = await supabaseService
    .from("meet_bots")
    .update({ manual_dispatch_claimed_at: null })
    .eq("workspace_id", input.workspaceId)
    .eq("id", input.captureId)
    .eq("bot_id", input.botId)
    .eq("status", input.captureStatus || "active")
    .eq("manual_dispatch_claimed_at", input.claimedAt);
  if (error) throw error;
}

// This deliberately does not fall back to leave_call. A rejected DELETE means
// Recall has already dispatched the reserved bot, which is the immediate result
// the user asked for. Stopping that bot and creating another would cause delay
// and a visible duplicate in the meeting.
export async function deleteScheduledRecallBotForImmediateLaunch(input: {
  region: string;
  key: string;
  botId: string;
}) {
  const endpoint = `https://${input.region}.recall.ai/api/v1/bot/${encodeURIComponent(
    input.botId
  )}/`;
  const response = await recallRequest(endpoint, input.key, {
    method: "DELETE",
  });
  if (response.ok || response.status === 404) return "deleted" as const;

  const result = await response.json().catch(() => null);
  if (
    [400, 405].includes(response.status) &&
    result?.code === "cannot_delete_bot"
  ) {
    return "already_started" as const;
  }
  throw new Error(
    "The reserved notetaker could not be safely handed over to an immediate launch. Its reservation has been retained."
  );
}

export async function cancelRecallBotRequest(input: {
  region: string;
  key: string;
  botId: string;
}) {
  const endpoint = `https://${input.region}.recall.ai/api/v1/bot/${encodeURIComponent(
    input.botId
  )}/`;
  const deleted = await recallRequest(endpoint, input.key, { method: "DELETE" });
  if (deleted.ok || deleted.status === 404) return true;

  // Recall stops accepting a scheduled-bot deletion shortly before it starts
  // joining. The leave endpoint is the safe fallback inside that boundary.
  const left = await recallRequest(`${endpoint}leave_call/`, input.key, {
    method: "POST",
  });
  return left.ok || left.status === 404;
}

export async function cancelScheduledNotetakers(input: {
  workspaceId: string;
  ownerId: string;
  upcomingIds: string[];
}) {
  const upcomingIds = Array.from(new Set(input.upcomingIds.filter(Boolean)));
  if (!upcomingIds.length) return { cancelled: 0 };

  // A shared calendar meeting can have one provider bot and several private
  // user subscriptions. Resolve the caller through their exact upcoming-call
  // subscription instead of assuming they own the underlying provider bot.
  const { data: loadedSubscriptions, error: subscriptionLoadError } =
    await supabaseService
      .from("meet_capture_subscribers")
      .select("id,capture_id,session_id,upcoming_id")
      .eq("workspace_id", input.workspaceId)
      .eq("owner_id", input.ownerId)
      .in("upcoming_id", upcomingIds)
      .in("status", ["scheduled", "active"]);
  if (subscriptionLoadError) throw subscriptionLoadError;

  const subscribedCaptureIds = Array.from(
    new Set((loadedSubscriptions || []).map((row: any) => String(row.capture_id)))
  );
  const nowIso = new Date().toISOString();
  const preMeetingBoundary = new Date(Date.now() - MAX_PRECALL_LEAD_MS).toISOString();
  const { data: subscribedCaptures, error: subscribedCaptureError } =
    subscribedCaptureIds.length
      ? await supabaseService
          .from("meet_bots")
          .select("id,bot_id,session_id,owner_id,source_upcoming_id,scheduled_join_at")
          .eq("workspace_id", input.workspaceId)
          .eq("status", "active")
          .gt("scheduled_join_at", preMeetingBoundary)
          .in("id", subscribedCaptureIds)
      : { data: [], error: null };
  if (subscribedCaptureError) throw subscribedCaptureError;

  // Keep an owner/source fallback for old or partially-created reservations
  // whose trigger subscription is missing. It remains exact-account scoped.
  const { data: ownedCaptures, error: ownedCaptureError } = await supabaseService
    .from("meet_bots")
    .select("id,bot_id,session_id,owner_id,source_upcoming_id,scheduled_join_at")
    .eq("workspace_id", input.workspaceId)
    .eq("owner_id", input.ownerId)
    .eq("status", "active")
    .gt("scheduled_join_at", preMeetingBoundary)
    .in("source_upcoming_id", upcomingIds);
  if (ownedCaptureError) throw ownedCaptureError;

  const captureById = new Map<string, any>();
  for (const capture of [...(subscribedCaptures || []), ...(ownedCaptures || [])]) {
    if (captureById.has(String(capture.id))) continue;
    if (capture.scheduled_join_at <= nowIso) {
      // A cancellation inside the pre-call lead window must remove a bot
      // already waiting to join. Never interrupt a conversation started early.
      const { data: speech, error: speechError } = await supabaseService.from("meet_utterances")
        .select("id").eq("workspace_id", input.workspaceId).eq("bot_id", capture.bot_id).limit(1);
      if (speechError) throw speechError;
      if (speech?.length) continue;
    }
    captureById.set(String(capture.id), capture);
  }
  // Only future or not-yet-started reservations are cancelled. An ongoing
  // capture is ended through the explicit Stop flow and idle protections.
  const subscriptions = (loadedSubscriptions || []).filter((row: any) =>
    captureById.has(String(row.capture_id))
  );
  if (!captureById.size) return { cancelled: 0, detached: 0 };

  const capturesToCancel: any[] = [];
  for (const capture of captureById.values()) {
    const selectedCount = (subscriptions || []).filter(
      (row: any) => String(row.capture_id) === String(capture.id)
    ).length;
    const { count, error: countError } = await supabaseService
      .from("meet_capture_subscribers")
      .select("id", { count: "exact", head: true })
      .eq("workspace_id", input.workspaceId)
      .eq("capture_id", capture.id)
      .in("status", ["scheduled", "active"]);
    if (countError) throw countError;
    if ((count || 0) <= selectedCount) capturesToCancel.push(capture);
  }

  if (capturesToCancel.length) {
    const key = process.env.RECALL_API_KEY || "";
    const region = process.env.RECALL_REGION || "";
    if (!key || !region) {
      throw new Error("The notetaker provider is not configured");
    }
    // Cancel the provider reservation before detaching the last subscriber.
    // If Recall rejects the cancellation, the calendar record remains intact
    // and the operation can be retried without losing its canonical link.
    for (const capture of capturesToCancel) {
      const providerCancelled = await cancelRecallBotRequest({
        region,
        key,
        botId: capture.bot_id,
      });
      if (!providerCancelled) {
        throw new Error(
          "The scheduled notetaker could not be cancelled safely. Try the calendar change again."
        );
      }
    }
  }

  const endedAt = new Date().toISOString();
  const subscriptionIds = (subscriptions || []).map((row: any) => row.id);
  if (subscriptionIds.length) {
    const { error: subscriberError } = await supabaseService
      .from("meet_capture_subscribers")
      .update({ status: "ended", ended_at: endedAt, updated_at: endedAt })
      .eq("workspace_id", input.workspaceId)
      .eq("owner_id", input.ownerId)
      .in("id", subscriptionIds)
      .in("status", ["scheduled", "active"]);
    if (subscriberError) throw subscriberError;
  }

  const sessionIds = Array.from(
    new Set((subscriptions || []).map((row: any) => String(row.session_id)))
  );
  if (sessionIds.length) {
    const { error: tokenError } = await supabaseService
      .from("meet_stream_tokens")
      .update({ revoked_at: endedAt, updated_at: endedAt })
      .eq("workspace_id", input.workspaceId)
      .eq("owner_id", input.ownerId)
      .in("session_id", sessionIds)
      .is("revoked_at", null);
    if (tokenError) throw tokenError;
  }

  const { error: accessError } = await supabaseService
    .from("meet_capture_access")
    .update({ revoked_at: endedAt })
    .eq("workspace_id", input.workspaceId)
    .eq("user_id", input.ownerId)
    .in("capture_id", Array.from(captureById.keys()))
    .in("upcoming_id", upcomingIds)
    .is("revoked_at", null);
  if (accessError) throw accessError;

  for (const capture of capturesToCancel) {
    const { error: captureError } = await supabaseService
      .from("meet_bots")
      .update({ status: "left", ended_at: endedAt })
      .eq("workspace_id", input.workspaceId)
      .eq("id", capture.id)
      .eq("status", "active");
    if (captureError) throw captureError;
  }

  return {
    cancelled: capturesToCancel.length,
    detached: subscriptionIds.length,
  };
}
