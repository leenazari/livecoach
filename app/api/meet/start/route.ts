// FIRST LINE MARKER (route): app/api/meet/start/route.ts  — exports POST, no JSX
import { createHash, randomBytes } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { privateRecordFields, resolveRecordScope } from "@/lib/record-scope";
import { PRECALL_LEAD_MS, precallJoinAt, precallScheduleAction } from "@/lib/precall-schedule";
import { getPrecallLeadMs } from "@/lib/precall-preferences";
import { currentRecallBotState } from "@/lib/recall-bot-status";
import { captureAdmissionTimeouts } from "@/lib/call-capture-lifecycle";
import { isCurrentRestartBooking } from "@/lib/late-call-restart";
import { clearOldEmptyCallEnd, loadEmptyRestartCapture } from "@/lib/meet-empty-restart";
import {
  alignSharedNotetakerTime,
  claimManualNotetakerDispatch,
  cancelRecallBotRequest,
  cancelScheduledNotetakers,
  deleteScheduledRecallBotForImmediateLaunch,
  releaseManualNotetakerDispatch,
} from "@/lib/recall-scheduled-bot";
import {
  meetingInstanceKey,
  meetingUrlsMatch,
  shareableCalendarSource,
  validUuid,
} from "@/lib/shared-meet-capture";
import {
  grantSharedCaptureAccess,
  resolveSharedCalendarOccurrence,
  type SharedCalendarOccurrence,
  type SharedUpcomingCall,
} from "@/lib/shared-call-access";
import { supabaseAdmin, supabaseService } from "@/lib/supabase";
import {
  getTranscriberIdentity,
  validMeetingUrl,
  validMeetSessionId,
} from "@/lib/transcriber";
import {
  calculateTranscriberUsage,
  londonDayBounds,
  normaliseDailyTranscriberLimit,
  TRANSCRIBER_DAILY_LIMIT_DEFAULT,
  TRANSCRIBER_HARD_LIMIT_SECONDS,
} from "@/lib/transcriber-usage";

// Public Railway worker that receives Recall's transcript webhooks.
// Override in Vercel env with MEET_WORKER_URL if the domain ever changes.
const WORKER_URL =
  (process.env.MEET_WORKER_URL ||
    "https://livecoach-meet-worker-production.up.railway.app").replace(
    /\/+$/,
    ""
  );

async function recallRequest(
  endpoint: string,
  key: string,
  init: Omit<RequestInit, "headers"> = {}
) {
  const call = (authorization: string) =>
    fetch(endpoint, {
      ...init,
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
    });
  let response = await call(key);
  if (response.status === 401 || response.status === 403) {
    response = await call(`Token ${key}`);
  }
  return response;
}

async function leaveUntrackedBot(
  region: string,
  key: string,
  botId: string
) {
  try {
    await cancelRecallBotRequest({ region, key, botId });
  } catch (error) {
    console.error("Failed to remove untracked Recall bot", error);
  }
}

type ActiveBotRow = {
  id: string;
  bot_id: string;
  bot_name: string | null;
  session_id: string;
  owner_id: string;
  meeting_instance_key: string | null;
  scheduled_join_at?: string | null;
};

type ActiveSubscriptionRow = {
  id: string;
  capture_id: string;
  session_id: string;
  upcoming_id: string | null;
};

type ManualReplacementReservation = ActiveBotRow & {
  scheduled_join_at: string;
  scheduled_meeting_url: string | null;
};

async function finishCapture(
  bot: ActiveBotRow,
  workspaceId: string,
  endedAt: string
) {
  const { data: subscribers, error: subscribersError } = await supabaseService
    .from("meet_capture_subscribers")
    .select("owner_id,session_id")
    .eq("workspace_id", workspaceId)
    .eq("capture_id", bot.id);
  if (subscribersError) throw subscribersError;

  const { error: botError } = await supabaseService
    .from("meet_bots")
    .update({ status: "left", ended_at: endedAt })
    .eq("workspace_id", workspaceId)
    .eq("id", bot.id)
    .eq("status", "active");
  if (botError) throw botError;

  const { error: subscriberError } = await supabaseService
    .from("meet_capture_subscribers")
    .update({ status: "ended", ended_at: endedAt, updated_at: endedAt })
    .eq("workspace_id", workspaceId)
    .eq("capture_id", bot.id)
    .in("status", ["scheduled", "active"]);
  if (subscriberError) throw subscriberError;

  for (const subscriber of subscribers || []) {
    const { error: tokenError } = await supabaseService
      .from("meet_stream_tokens")
      .update({ revoked_at: endedAt, updated_at: endedAt })
      .eq("workspace_id", workspaceId)
      .eq("owner_id", subscriber.owner_id)
      .eq("session_id", subscriber.session_id)
      .is("revoked_at", null);
    if (tokenError) throw tokenError;
  }
}

async function reconcileRecallBotState(
  bots: ActiveBotRow[],
  workspaceId: string,
  region: string,
  key: string
) {
  const active: ActiveBotRow[] = [];
  for (const bot of bots) {
    try {
      // This is one on-demand reconciliation when a person starts another
      // call, not background polling. It prevents a provider auto-leave from
      // leaving a stale database row that blocks the next meeting.
      const response = await recallRequest(
        `https://${region}.recall.ai/api/v1/bot/${encodeURIComponent(
          bot.bot_id
        )}/`,
        key,
        { signal: AbortSignal.timeout(5000) }
      );
      if (response.status === 404) {
        const endedAt = new Date().toISOString();
        await finishCapture(bot, workspaceId, endedAt);
        continue;
      }
      if (!response.ok) {
        active.push(bot);
        continue;
      }
      const providerState = currentRecallBotState(await response.json());
      if (!providerState.terminal) {
        active.push(bot);
        continue;
      }
      const endedAt = providerState.endedAt || new Date().toISOString();
      await finishCapture(bot, workspaceId, endedAt);
    } catch (error) {
      console.error("Could not reconcile Recall bot state", error);
      active.push(bot);
    }
  }
  return active;
}

async function attachSubscriber(input: {
  captureId: string;
  workspaceId: string;
  ownerId: string;
  sessionId: string;
  upcomingId: string | null;
  status?: "scheduled" | "active";
}) {
  return supabaseService.from("meet_capture_subscribers").upsert(
    {
      capture_id: input.captureId,
      workspace_id: input.workspaceId,
      owner_id: input.ownerId,
      session_id: input.sessionId,
      upcoming_id: input.upcomingId,
      status: input.status || "active",
      visibility: "private",
      ended_at: null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "owner_id,session_id" }
  );
}

export async function POST(req: NextRequest) {
  let emptyRestartClaim: Parameters<typeof releaseManualNotetakerDispatch>[0] | null = null;
  let providerOutcomeUncertain = false;
  let pendingManualReplacement: {
    workspaceId: string;
    reservation: ManualReplacementReservation;
    claimedAt: string;
  } | null = null;
  const releasePendingManualReplacement = async () => {
    if (!pendingManualReplacement) return;
    const pending = pendingManualReplacement;
    await releaseManualNotetakerDispatch({
      workspaceId: pending.workspaceId,
      captureId: pending.reservation.id,
      botId: pending.reservation.bot_id,
      claimedAt: pending.claimedAt,
    });
    pendingManualReplacement = null;
  };
  try {
    const accountScope = await resolveRecordScope();
    const { meetingUrl, sessionId, upcomingId, autoStart, restartEmpty } = await req.json();
    const automaticDispatch = autoStart === true;
    const requestedRestart = restartEmpty === true;
    if (!validMeetingUrl(meetingUrl) || !validMeetSessionId(sessionId)) {
      return NextResponse.json(
        { error: "A supported meeting link and LiveCoach session are required" },
        { status: 400 }
      );
    }
    if (upcomingId != null && !validUuid(upcomingId)) {
      return NextResponse.json(
        { error: "The scheduled call reference is invalid" },
        { status: 400 }
      );
    }
    if (automaticDispatch && !upcomingId) {
      return NextResponse.json(
        { error: "Automatic dispatch requires an owned calendar call" },
        { status: 400 }
      );
    }
    if (requestedRestart && (automaticDispatch || !upcomingId)) {
      return NextResponse.json({ error: "Restart the notetaker from the open call." }, { status: 400 });
    }

    // Membership is not a CRM record table. The scoped CRM client intentionally
    // refuses it during service jobs, which previously broke every unattended
    // reservation while browser starts worked. Read only this verified account
    // through the explicit service client, before reusing or creating any bot.
    const { data: membership, error: membershipError } = await supabaseService
      .from("workspace_members")
      .select("transcriber_daily_minutes_limit")
      .eq("workspace_id", accountScope.workspaceId)
      .eq("user_id", accountScope.userId)
      .eq("status", "active")
      .maybeSingle();
    if (membershipError) throw membershipError;
    if (!membership) {
      return NextResponse.json(
        { error: "This account does not have active workspace access. Ask the workspace owner to restore access before starting the notetaker.", code: "notetaker_account_inactive" },
        { status: 403, headers: { "Cache-Control": "private, no-store" } }
      );
    }

    const key = process.env.RECALL_API_KEY;
    const region = process.env.RECALL_REGION;
    if (!key) {
      return NextResponse.json(
        { error: "RECALL_API_KEY is not set in Vercel env" },
        { status: 500 }
      );
    }
    if (!region) {
      return NextResponse.json(
        { error: "RECALL_REGION is not set in Vercel env (e.g. us-west-2)" },
        { status: 500 }
      );
    }

    const identity = await getTranscriberIdentity(accountScope.userId);
    const now = new Date();
    const staleBefore = new Date(
      now.getTime() - TRANSCRIBER_HARD_LIMIT_SECONDS * 1000
    );

    let verifiedUpcomingId: string | null = null;
    let verifiedScheduledAt: string | null = null;
    let sharedInstanceKey: string | null = null;
    let sharedOccurrence: SharedCalendarOccurrence | null = null;
    let emptyRestart: Awaited<ReturnType<typeof loadEmptyRestartCapture>> = null;
    if (upcomingId) {
      // A meeting URL alone never grants another person's transcript. RLS must
      // first prove that this exact synced occurrence belongs to this account.
      const { data: call, error: callError } = await supabaseAdmin
        .from("upcoming_calls")
        .select(
          "id,workspace_id,owner_id,company_id,workstream_id,title,scheduled_at,meeting_url,source,external_id,completed_at,attendees,intent,prepped,prep"
        )
        .eq("workspace_id", accountScope.workspaceId)
        .eq("owner_id", accountScope.userId)
        .eq("id", upcomingId)
        .maybeSingle();
      if (callError) throw callError;
      if (!call) {
        return NextResponse.json(
          { error: "This scheduled call is not available to this account" },
          { status: 403 }
        );
      }
      verifiedUpcomingId = call.id;
      verifiedScheduledAt = call.scheduled_at;
      if (requestedRestart) {
        if (!isCurrentRestartBooking(call, sessionId, now.getTime()) || !meetingUrlsMatch(call.meeting_url, meetingUrl)) {
          return NextResponse.json({ error: "This booking or its meeting link changed. Open the current meeting from Calls before restarting.", code: "late_booking_changed" }, { status: 409 });
        }
        emptyRestart = await loadEmptyRestartCapture(accountScope, call.id, sessionId);
        if (!emptyRestart) {
          return NextResponse.json({ error: "The saved call status changed. Reopen the call to check for a live notetaker or a recording before trying again.", code: "late_capture_changed" }, { status: 409 });
        }
      }
      if (automaticDispatch && (
        !meetingUrlsMatch(call.meeting_url, meetingUrl) ||
        precallScheduleAction({
          scheduledAt: call.scheduled_at,
          completed: Boolean(call.completed_at),
          supportedLink: validMeetingUrl(call.meeting_url),
          nowMs: now.getTime(),
        }) !== "schedule"
      )) {
        return NextResponse.json(
          { error: "The calendar call changed. Sync it before scheduling the notetaker.", code: "calendar_call_changed" },
          { status: 409 }
        );
      }
      if (
        !call.completed_at &&
        shareableCalendarSource(call.source, call.external_id) &&
        meetingUrlsMatch(call.meeting_url, meetingUrl)
      ) {
        sharedOccurrence = await resolveSharedCalendarOccurrence(
          call as SharedUpcomingCall
        );
        sharedInstanceKey =
          sharedOccurrence?.instanceKey ||
          meetingInstanceKey(call.meeting_url, call.scheduled_at);
      }
    }

    // Calendar sync reserves one provider bot as soon as the event is known.
    // The account's lead time is applied to the exact owned calendar row,
    // never from an arbitrary timestamp supplied by a browser.
    const precallLeadMs = verifiedScheduledAt
      ? await getPrecallLeadMs(accountScope, sharedOccurrence)
      : PRECALL_LEAD_MS;
    const scheduledJoinAt = automaticDispatch
      ? precallJoinAt(verifiedScheduledAt, now.getTime(), precallLeadMs)
      : null;
    const scheduledDispatch = scheduledJoinAt !== null;
    const scheduledJoinAtMs = scheduledJoinAt ? Date.parse(scheduledJoinAt) : NaN;
    let manualReplacement: ManualReplacementReservation | null = null;

    // Repeated calendar syncs are idempotent. A changed time or meeting link
    // cancels the old provider reservation before creating its replacement.
    if (verifiedUpcomingId && verifiedScheduledAt) {
      const expectedJoinAtMs = Date.parse(verifiedScheduledAt) - precallLeadMs;
      const { data: reservedSubscriptions, error: reservedSubscriptionError } =
        await supabaseService
          .from("meet_capture_subscribers")
          .select("capture_id,status")
          .eq("workspace_id", accountScope.workspaceId)
          .eq("owner_id", accountScope.userId)
          .eq("upcoming_id", verifiedUpcomingId)
          .in("status", ["scheduled", "active"])
          .limit(2);
      if (reservedSubscriptionError) throw reservedSubscriptionError;
      const subscribedCaptureIds = Array.from(
        new Set(
          (reservedSubscriptions || []).map((row: any) =>
            String(row.capture_id)
          )
        )
      );
      const { data: subscribedReservations, error: subscribedReservationError } =
        subscribedCaptureIds.length
          ? await supabaseService
              .from("meet_bots")
              .select(
                "id,bot_id,bot_name,session_id,owner_id,meeting_instance_key,scheduled_join_at,scheduled_meeting_url"
              )
              .eq("workspace_id", accountScope.workspaceId)
              .eq("status", "active")
              .in("id", subscribedCaptureIds)
          : { data: [], error: null };
      if (subscribedReservationError) throw subscribedReservationError;

      // Owner/source lookup repairs old reservations whose trigger-created
      // subscription is missing. Shared reservations are found above through
      // the current user's private subscription.
      const { data: ownedReservations, error: ownedReservationError } =
        await supabaseService
          .from("meet_bots")
          .select(
            "id,bot_id,bot_name,session_id,owner_id,meeting_instance_key,scheduled_join_at,scheduled_meeting_url"
          )
          .eq("workspace_id", accountScope.workspaceId)
          .eq("owner_id", accountScope.userId)
          .eq("source_upcoming_id", verifiedUpcomingId)
          .eq("status", "active")
          .limit(2);
      if (ownedReservationError) throw ownedReservationError;
      const reservationById = new Map<string, any>();
      for (const reservation of [
        ...(subscribedReservations || []),
        ...(ownedReservations || []),
      ]) {
        reservationById.set(String(reservation.id), reservation);
      }
      const reservations = Array.from(reservationById.values());
      const immediateCapture = reservations.find(
        (capture: any) =>
          !capture.scheduled_join_at &&
          capture.meeting_instance_key === sharedInstanceKey &&
          meetingUrlsMatch(capture.scheduled_meeting_url, meetingUrl)
      );
      if (automaticDispatch && immediateCapture) {
        const existingSubscription = (reservedSubscriptions || []).find(
          (row: any) =>
            String(row.capture_id) === String(immediateCapture.id)
        );
        const { error: attachError } = await attachSubscriber({
          captureId: immediateCapture.id,
          workspaceId: accountScope.workspaceId,
          ownerId: accountScope.userId,
          sessionId,
          upcomingId: verifiedUpcomingId,
          status:
            existingSubscription?.status === "active" ? "active" : "scheduled",
        });
        if (attachError) throw attachError;
        if (sharedOccurrence) {
          await grantSharedCaptureAccess({
            captureId: immediateCapture.id,
            occurrence: sharedOccurrence,
            captureOwnerId: immediateCapture.owner_id,
          });
        }
        return NextResponse.json(
          {
            botId: immediateCapture.bot_id,
            botName: immediateCapture.bot_name || "LiveCoach Notetaker",
            status: "joining",
            sharedCapture: Boolean(sharedInstanceKey),
            scheduledJoinAt: null,
          },
          { headers: { "Cache-Control": "private, no-store" } }
        );
      }
      const sharedReservation = sharedInstanceKey && reservations.find(
        (capture: any) => capture.meeting_instance_key === sharedInstanceKey
          && meetingUrlsMatch(capture.scheduled_meeting_url, meetingUrl)
          && Date.parse(capture.scheduled_join_at) > now.getTime()
          && expectedJoinAtMs > now.getTime()
      );
      if (sharedReservation && automaticDispatch) {
        await alignSharedNotetakerTime({
          workspaceId: accountScope.workspaceId, instanceKey: sharedInstanceKey!,
          capture: sharedReservation, joinAt: new Date(expectedJoinAtMs).toISOString(), region, key,
        });
      }
      const exactReservation = sharedReservation || reservations.find(
        (capture: any) =>
          capture.meeting_instance_key === sharedInstanceKey &&
          meetingUrlsMatch(capture.scheduled_meeting_url, meetingUrl) &&
          Math.abs(
            Date.parse(capture.scheduled_join_at) - expectedJoinAtMs
          ) < 1000
      );
      if (exactReservation) {
        if (!automaticDispatch) {
          const claimedAt = await claimManualNotetakerDispatch({
            workspaceId: accountScope.workspaceId,
            capture: exactReservation,
            now,
          });
          if (!claimedAt) {
            return NextResponse.json(
              {
                error:
                  "This notetaker is already being launched for the call. Wait a few seconds before trying again.",
                code: "notetaker_launch_in_progress",
              },
              {
                status: 409,
                headers: { "Cache-Control": "private, no-store" },
              }
            );
          }
          pendingManualReplacement = {
            workspaceId: accountScope.workspaceId,
            reservation: exactReservation,
            claimedAt,
          };
          manualReplacement = exactReservation;
        }

        if (manualReplacement) {
          // Continue to the normal create-bot path without `join_at`.
        } else {
          const existingSubscription = (reservedSubscriptions || []).find(
            (row: any) =>
              String(row.capture_id) === String(exactReservation.id)
          );
          const subscriptionStatus =
            !automaticDispatch || existingSubscription?.status === "active"
              ? "active"
              : "scheduled";
          const { error: attachError } = await attachSubscriber({
            captureId: exactReservation.id,
            workspaceId: accountScope.workspaceId,
            ownerId: accountScope.userId,
            sessionId,
            upcomingId: verifiedUpcomingId,
            status: subscriptionStatus,
          });
          if (attachError?.code === "23505") {
            return NextResponse.json(
              {
                error:
                  "End your other LiveCoach session before opening this call.",
                code: "transcriber_already_active",
              },
              { status: 409 }
            );
          }
          if (attachError) throw attachError;
          if (sharedOccurrence) {
            await grantSharedCaptureAccess({
              captureId: exactReservation.id,
              occurrence: sharedOccurrence,
              captureOwnerId: exactReservation.owner_id,
            });
          }
          return NextResponse.json(
            {
              botId: exactReservation.bot_id,
              botName: exactReservation.bot_name || "LiveCoach Notetaker",
              status: automaticDispatch ? "scheduled" : "joining",
              sharedCapture: Boolean(sharedInstanceKey),
              scheduledJoinAt: exactReservation.scheduled_join_at,
            },
            { headers: { "Cache-Control": "private, no-store" } }
          );
        }
      }
      if (reservations.length && !manualReplacement) {
        await cancelScheduledNotetakers({
          workspaceId: accountScope.workspaceId,
          ownerId: accountScope.userId,
          upcomingIds: [verifiedUpcomingId],
        });
      }
    }

    // Provider-side automatic leave already enforces this ceiling. Reconcile
    // any old capture left active by a lost browser or historic webhook so it
    // cannot block a teammate's private session forever.
    const { data: staleCaptureRows, error: staleBotError } = await supabaseService
      .from("meet_bots")
      .select(
        "id,bot_id,bot_name,session_id,owner_id,meeting_instance_key,scheduled_join_at"
      )
      .eq("workspace_id", accountScope.workspaceId)
      .eq("status", "active")
      .lt("created_at", staleBefore.toISOString());
    if (staleBotError) throw staleBotError;
    const staleCaptures = ((staleCaptureRows || []) as ActiveBotRow[]).filter(
      (capture) =>
        capture.id !== manualReplacement?.id &&
        (!capture.scheduled_join_at ||
          Date.parse(capture.scheduled_join_at) < staleBefore.getTime())
    );
    for (const staleCapture of staleCaptures) {
      await finishCapture(
        staleCapture,
        accountScope.workspaceId,
        now.toISOString()
      );
    }

    // Concurrency belongs to the user's private subscription, not the capture
    // owner. The first teammate may end while another remains on the same bot.
    const { data: subscriptionRows, error: subscriptionError } =
      scheduledDispatch
        ? { data: [], error: null }
        : await supabaseService
            .from("meet_capture_subscribers")
            .select("id,capture_id,session_id,upcoming_id")
            .eq("workspace_id", accountScope.workspaceId)
            .eq("owner_id", accountScope.userId)
            .eq("status", "active")
            .limit(2);
    if (subscriptionError) throw subscriptionError;
    const subscriptions = (subscriptionRows || []) as ActiveSubscriptionRow[];
    const captureIds = subscriptions.map((row) => row.capture_id);
    const { data: subscribedCaptureRows, error: subscribedCaptureError } =
      captureIds.length
        ? await supabaseService
            .from("meet_bots")
            .select(
              "id,bot_id,bot_name,session_id,owner_id,meeting_instance_key,scheduled_join_at"
            )
            .eq("workspace_id", accountScope.workspaceId)
            .eq("status", "active")
            .in("id", captureIds)
        : { data: [], error: null };
    if (subscribedCaptureError) throw subscribedCaptureError;
    const activeSubscribedCaptures = await reconcileRecallBotState(
      (subscribedCaptureRows || []) as ActiveBotRow[],
      accountScope.workspaceId,
      region,
      key
    );
    const activeCaptureById = new Map(
      activeSubscribedCaptures.map((capture) => [capture.id, capture])
    );
    const activeSubscriptions = subscriptions.filter((subscription) =>
      activeCaptureById.has(subscription.capture_id)
    );
    const existingSubscription = activeSubscriptions.find(
      (subscription) => subscription.session_id === sessionId
    );
    if (existingSubscription) {
      const capture = activeCaptureById.get(existingSubscription.capture_id)!;
      await releasePendingManualReplacement();
      return NextResponse.json(
        {
          botId: capture.bot_id,
          botName: capture.bot_name || identity.botName,
          status: "already_active",
          sharedCapture: Boolean(capture.meeting_instance_key),
        },
        { headers: { "Cache-Control": "private, no-store" } }
      );
    }
    if (activeSubscriptions.length) {
      await releasePendingManualReplacement();
      return NextResponse.json(
        {
          error:
            "Your LiveCoach session is already active on another call. End that session before starting a new one.",
          code: "transcriber_already_active",
        },
        { status: 409, headers: { "Cache-Control": "private, no-store" } }
      );
    }

    // Only an exact Google or Microsoft calendar occurrence can share an
    // existing capture. Ad hoc URLs remain private and create their own bot.
    if (!manualReplacement && sharedInstanceKey && verifiedUpcomingId) {
      const { data: matchingCaptureRows, error: matchingCaptureError } =
        await supabaseService
          .from("meet_bots")
          .select(
            "id,bot_id,bot_name,session_id,owner_id,meeting_instance_key,scheduled_join_at"
          )
          .eq("workspace_id", accountScope.workspaceId)
          .eq("meeting_instance_key", sharedInstanceKey)
          .eq("status", "active")
          .limit(2);
      if (matchingCaptureError) throw matchingCaptureError;
      const matchingCaptures = await reconcileRecallBotState(
        (matchingCaptureRows || []) as ActiveBotRow[],
        accountScope.workspaceId,
        region,
        key
      );
      const sharedCapture = matchingCaptures[0];
      if (sharedCapture) {
        if (verifiedScheduledAt) {
          await alignSharedNotetakerTime({
            workspaceId: accountScope.workspaceId, instanceKey: sharedInstanceKey,
            capture: sharedCapture,
            joinAt: new Date(Date.parse(verifiedScheduledAt) - precallLeadMs).toISOString(), region, key,
          });
        }
        if (sharedOccurrence) {
          const { error: hostError } = await supabaseService
            .from("meet_bots")
            .update({
              host_owner_id: sharedOccurrence.hostOwnerId,
              canonical_upcoming_id: sharedOccurrence.canonical.id,
            })
            .eq("workspace_id", accountScope.workspaceId)
            .eq("id", sharedCapture.id);
          if (hostError) throw hostError;
          await grantSharedCaptureAccess({
            captureId: sharedCapture.id,
            occurrence: sharedOccurrence,
            captureOwnerId: sharedCapture.owner_id,
          });
        }
        const { error: attachError } = await attachSubscriber({
          captureId: sharedCapture.id,
          workspaceId: accountScope.workspaceId,
          ownerId: accountScope.userId,
          sessionId,
          upcomingId: verifiedUpcomingId,
          status: scheduledDispatch ? "scheduled" : "active",
        });
        if (attachError) {
          if (attachError.code === "23505") {
            return NextResponse.json(
              {
                error:
                  "Your LiveCoach session is already active on another call. End that session before starting a new one.",
                code: "transcriber_already_active",
              },
              { status: 409, headers: { "Cache-Control": "private, no-store" } }
            );
          }
          throw attachError;
        }
        return NextResponse.json(
          {
            botId: sharedCapture.bot_id,
            botName: sharedCapture.bot_name || "LiveCoach Notetaker",
            status: scheduledDispatch || Date.parse(sharedCapture.scheduled_join_at || "") > now.getTime()
              ? "scheduled" : "shared_active",
            sharedCapture: true,
            scheduledJoinAt:
              sharedCapture.scheduled_join_at || scheduledJoinAt,
          },
          { headers: { "Cache-Control": "private, no-store" } }
        );
      }
    }

    const dailyLimitMinutes = normaliseDailyTranscriberLimit(
      membership?.transcriber_daily_minutes_limit ??
        TRANSCRIBER_DAILY_LIMIT_DEFAULT
    );
    const { start: dayStart, end: dayEnd } = londonDayBounds(now);
    const usageWindowStart = new Date(
      dayStart.getTime() - 35 * 24 * 60 * 60 * 1000
    );
    const { data: usageRows, error: usageError } = await supabaseAdmin
      .from("meet_bots")
      .select("owner_id,created_at,scheduled_join_at,ended_at,status")
      .eq("workspace_id", accountScope.workspaceId)
      .eq("owner_id", accountScope.userId)
      .gte("created_at", usageWindowStart.toISOString())
      .lt("created_at", dayEnd.toISOString());
    if (usageError) throw usageError;
    const usage = calculateTranscriberUsage(
      usageRows || [],
      accountScope.userId,
      dailyLimitMinutes,
      now
    );
    if (!scheduledDispatch && !manualReplacement && usage.remainingSeconds < 60) {
      return NextResponse.json(
        {
          error: `Today's ${dailyLimitMinutes} minute notetaker allowance has been used. The workspace owner can raise it in Team access.`,
          code: "transcriber_daily_limit_reached",
          usage,
        },
        { status: 429, headers: { "Cache-Control": "private, no-store" } }
      );
    }
    const botHardLimitSeconds = Math.min(
      TRANSCRIBER_HARD_LIMIT_SECONDS,
      scheduledDispatch || manualReplacement
        ? dailyLimitMinutes * 60
        : usage.remainingSeconds
    );

    if (manualReplacement) {
      const handover = await deleteScheduledRecallBotForImmediateLaunch({
        region,
        key,
        botId: manualReplacement.bot_id,
      });
      if (handover === "already_started") {
        // Recall has already dispatched the reservation. Activating this exact
        // private subscriber is enough. Stopping it would create a duplicate.
        await releasePendingManualReplacement();
        const { error: attachError } = await attachSubscriber({
          captureId: manualReplacement.id,
          workspaceId: accountScope.workspaceId,
          ownerId: accountScope.userId,
          sessionId,
          upcomingId: verifiedUpcomingId,
          status: "active",
        });
        if (attachError?.code === "23505") {
          return NextResponse.json(
            {
              error:
                "End your other LiveCoach session before opening this call.",
              code: "transcriber_already_active",
            },
            { status: 409 }
          );
        }
        if (attachError) throw attachError;
        if (sharedOccurrence) {
          await grantSharedCaptureAccess({
            captureId: manualReplacement.id,
            occurrence: sharedOccurrence,
            captureOwnerId: manualReplacement.owner_id,
          });
        }
        return NextResponse.json(
          {
            botId: manualReplacement.bot_id,
            botName:
              manualReplacement.bot_name || "LiveCoach Notetaker",
            status: "joining",
            sharedCapture: Boolean(sharedInstanceKey),
            scheduledJoinAt: manualReplacement.scheduled_join_at,
          },
          { headers: { "Cache-Control": "private, no-store" } }
        );
      }
    }
    // Both entry points can arrive early. Do not time out a manual Start before
    // the booked meeting begins. Preserve the provider's platform-specific cap.
    const { preActivity: preActivityTimeoutSeconds, waitingRoom: waitingRoomTimeoutSeconds } =
      captureAdmissionTimeouts(meetingUrl, botHardLimitSeconds);

    const endpoint = `https://${region}.recall.ai/api/v1/bot/`;
    const captureBotName = sharedInstanceKey
      ? "LiveCoach Notetaker"
      : identity.botName;
    const webhookToken = randomBytes(32).toString("base64url");
    const webhookTokenHash = createHash("sha256")
      .update(webhookToken)
      .digest("hex");
    const webhookTokenExpiresAt = new Date(
      Math.max(
        Date.now(),
        scheduledDispatch ? scheduledJoinAtMs : Date.now()
      ) +
        4 * 60 * 60 * 1000
    );
    const realtimeEndpoint = new URL(`${WORKER_URL}/webhook/recall`);
    realtimeEndpoint.searchParams.set("token", webhookToken);
    const body = {
      meeting_url: meetingUrl,
      bot_name: captureBotName,
      ...(scheduledJoinAt ? { join_at: scheduledJoinAt } : {}),
      // Provider-side protection against abandoned bots. This runs inside
      // Recall, so it still works if the LiveCoach tab is closed, asleep or
      // offline. `everyone_left_timeout` handles the normal case. The two bot
      // heuristics cover calls where another notetaker remains behind, and the
      // five-minute silence timer is the final fallback. A three-hour hard
      // ceiling prevents an exceptional provider/platform state running on
      // indefinitely without cutting off ordinary calls or workshops.
      automatic_leave: {
        everyone_left_timeout: {
          timeout: 30,
          activate_after: 60,
        },
        bot_detection: {
          using_participant_names: {
            matches: [
              "notetaker",
              "note taker",
              "transcriber",
              "meeting recorder",
              "meeting assistant",
              "ai assistant",
              "copilot",
              "grain",
              "fellow",
              "tl;dv",
              "read.ai",
              "fathom",
              "otter",
              "fireflies",
              "avoma",
            ],
            activate_after: 300,
            timeout: 30,
          },
          // Recall notes that Google Meet participant events can be noisy, so
          // this fallback deliberately waits longer than name matching.
          using_participant_events: {
            activate_after: 600,
            timeout: 180,
          },
        },
        silence_detection: {
          // Keep this inside Recall so cost protection survives a sleeping or
          // closed browser. The in-app clock starts only after real speech, and
          // Recall's other waiting-room/no-participant guards cover pre-call time.
          // Automatic dispatch can legitimately sit quietly before the booked
          // start. Activate after ten minutes, then retain the existing five
          // continuous quiet minutes before leaving. Manual starts keep their
          // current one-minute activation and five-minute fallback.
          activate_after: automaticDispatch ? 600 : 60,
          timeout: 300,
        },
        waiting_room_timeout: waitingRoomTimeoutSeconds,
        noone_joined_timeout: Math.min(
          preActivityTimeoutSeconds,
          botHardLimitSeconds
        ),
        in_call_not_recording_timeout: Math.min(
          preActivityTimeoutSeconds,
          botHardLimitSeconds
        ),
        in_call_recording_timeout: botHardLimitSeconds,
        recording_permission_denied_timeout: 30,
      },
      // Recall returns this signed metadata on every webhook. The worker still
      // checks it against the canonical meet_bots row before relaying anything.
      metadata: {
        session_id: manualReplacement?.session_id || sessionId,
        owner_id: manualReplacement?.owner_id || accountScope.userId,
        workspace_id: accountScope.workspaceId,
        dispatch_mode: automaticDispatch ? "automatic" : "manual",
      },
      recording_config: {
        transcript: {
          provider: {
            recallai_streaming: {
              mode: "prioritize_low_latency",
              language_code: identity.languageCode,
            },
          },
        },
        // Per-bot realtime webhook -> our Railway worker.
        realtime_endpoints: [
          {
            type: "webhook",
            url: realtimeEndpoint.toString(),
            events: ["transcript.data"],
          },
        ],
      },
    };

    if (emptyRestart && verifiedUpcomingId) {
      const claim = await claimManualNotetakerDispatch({
        workspaceId: accountScope.workspaceId, capture: emptyRestart.capture, captureStatus: "left",
      });
      if (!claim) {
        return NextResponse.json({ error: "A restart for this call is already in progress. Reopen the call to check the notetaker.", code: "late_restart_in_progress" }, { status: 409 });
      }
      emptyRestartClaim = {
        workspaceId: accountScope.workspaceId, captureId: emptyRestart.capture.id,
        botId: emptyRestart.capture.bot_id, claimedAt: claim, captureStatus: "left",
      };
      const [latest, currentBooking] = await Promise.all([
        loadEmptyRestartCapture(accountScope, verifiedUpcomingId, sessionId),
        supabaseAdmin.from("upcoming_calls").select("id,scheduled_at,completed_at,meeting_url")
          .eq("workspace_id", accountScope.workspaceId).eq("owner_id", accountScope.userId)
          .eq("id", verifiedUpcomingId).maybeSingle(),
      ]);
      if (currentBooking.error) throw currentBooking.error;
      if (!currentBooking.data || !isCurrentRestartBooking(currentBooking.data, sessionId) ||
          !meetingUrlsMatch(currentBooking.data.meeting_url, meetingUrl)) {
        return NextResponse.json({ error: "The calendar booking changed. Open the current meeting from Calls before restarting.", code: "late_booking_changed" }, { status: 409 });
      }
      if (latest?.capture.id !== emptyRestart.capture.id) {
        return NextResponse.json({ error: "The recording status changed before the notetaker could restart. Reopen this call to check it.", code: "late_capture_changed" }, { status: 409 });
      }
      emptyRestart = latest;
      providerOutcomeUncertain = true;
    }
    const res = await recallRequest(endpoint, key, {
      method: "POST",
      body: JSON.stringify(body),
      ...(requestedRestart ? { signal: AbortSignal.timeout(15000) } : {}),
    });

    const raw = await res.text();
    if (!res.ok) {
      if (res.status < 500) providerOutcomeUncertain = false;
      await releasePendingManualReplacement();
      return NextResponse.json(
        {
          error: `Recall create-bot failed (${res.status})`,
          detail: raw.slice(0, 600),
        },
        { status: 502 }
      );
    }

    const recallBot = JSON.parse(raw);
    if (!recallBot?.id || typeof recallBot.id !== "string") {
      await releasePendingManualReplacement();
      throw new Error("Recall returned a bot without an identifier");
    }
    providerOutcomeUncertain = false; // The tracked provider request can now be reconciled.

    // A bot without a scoped database record cannot be stopped safely and its
    // transcript cannot be assigned safely. Remove it immediately on failure.
    const captureRecord = {
        session_id: String(sessionId),
        bot_id: recallBot.id,
        bot_name: captureBotName,
        provider: "recall",
        webhook_token_hash: webhookTokenHash,
        webhook_token_expires_at: webhookTokenExpiresAt.toISOString(),
        meeting_instance_key: sharedInstanceKey,
        source_upcoming_id: verifiedUpcomingId,
        host_owner_id: sharedOccurrence?.hostOwnerId || accountScope.userId,
        canonical_upcoming_id:
          sharedOccurrence?.canonical.id || verifiedUpcomingId,
        scheduled_join_at: scheduledJoinAt,
        scheduled_meeting_url: verifiedUpcomingId ? meetingUrl : null,
        status: "active",
        ...privateRecordFields(accountScope),
      };
    const persistence = manualReplacement && pendingManualReplacement
      ? await supabaseService
          .from("meet_bots")
          .update({
            bot_id: captureRecord.bot_id,
            bot_name: captureRecord.bot_name,
            provider: captureRecord.provider,
            webhook_token_hash: captureRecord.webhook_token_hash,
            webhook_token_expires_at:
              captureRecord.webhook_token_expires_at,
            scheduled_join_at: null,
            scheduled_meeting_url: meetingUrl,
            manual_dispatch_claimed_at: null,
            created_at: now.toISOString(),
            ended_at: null,
          })
          .eq("workspace_id", accountScope.workspaceId)
          .eq("id", manualReplacement.id)
          .eq("bot_id", manualReplacement.bot_id)
          .eq("status", "active")
          .eq(
            "manual_dispatch_claimed_at",
            pendingManualReplacement.claimedAt
          )
          .select("id")
          .maybeSingle()
      : await supabaseAdmin
          .from("meet_bots")
          .insert(captureRecord)
          .select("id")
          .single();
    const { data: insertedCapture, error: botInsertError } = persistence;
    if (manualReplacement && !insertedCapture && !botInsertError) {
      await leaveUntrackedBot(region, key, recallBot.id);
      await releasePendingManualReplacement();
      throw new Error(
        "The notetaker launch changed before its immediate provider bot could be confirmed"
      );
    }
    if (botInsertError) {
      await leaveUntrackedBot(region, key, recallBot.id);
      await releasePendingManualReplacement();
      if (botInsertError.code === "23505") {
        // Two teammates can press Start at almost the same instant. The unique
        // instance index chooses one capture. Remove this losing provider bot,
        // then attach this private session to the winner.
        if (sharedInstanceKey && verifiedUpcomingId) {
          const { data: winner } = await supabaseService
            .from("meet_bots")
            .select("id,bot_id,bot_name")
            .eq("workspace_id", accountScope.workspaceId)
            .eq("meeting_instance_key", sharedInstanceKey)
            .eq("status", "active")
            .maybeSingle();
          if (winner) {
            if (sharedOccurrence) {
              const { error: winnerHostError } = await supabaseService
                .from("meet_bots")
                .update({
                  host_owner_id: sharedOccurrence.hostOwnerId,
                  canonical_upcoming_id: sharedOccurrence.canonical.id,
                })
                .eq("workspace_id", accountScope.workspaceId)
                .eq("id", winner.id);
              if (winnerHostError) throw winnerHostError;
              await grantSharedCaptureAccess({
                captureId: winner.id,
                occurrence: sharedOccurrence,
                captureOwnerId: accountScope.userId,
              });
            }
            const { error: attachError } = await attachSubscriber({
              captureId: winner.id,
              workspaceId: accountScope.workspaceId,
              ownerId: accountScope.userId,
              sessionId,
              upcomingId: verifiedUpcomingId,
              status: scheduledDispatch ? "scheduled" : "active",
            });
            if (!attachError) {
              return NextResponse.json(
                {
                  botId: winner.bot_id,
                  botName: winner.bot_name || "LiveCoach Notetaker",
                  status: scheduledDispatch ? "scheduled" : "shared_active",
                  sharedCapture: true,
                  scheduledJoinAt,
                },
                { headers: { "Cache-Control": "private, no-store" } }
              );
            }
          }
        }
        return NextResponse.json(
          {
            error:
              "Your LiveCoach session is already active on another call. End that session before starting a new one.",
            code: "transcriber_already_active",
          },
          { status: 409, headers: { "Cache-Control": "private, no-store" } }
        );
      }
      throw botInsertError;
    }
    pendingManualReplacement = null;

    // The database trigger seeds first-time sessions. This explicit upsert also
    // reattaches a scheduled room whose earlier bot ended, so a manual retry
    // cannot leave a fresh provider bot pointing at an old ended subscription.
    if (insertedCapture?.id) {
      const { error: ownerAttachError } = await attachSubscriber({
        captureId: insertedCapture.id,
        workspaceId: accountScope.workspaceId,
        ownerId: accountScope.userId,
        sessionId,
        upcomingId: verifiedUpcomingId,
        status: scheduledDispatch ? "scheduled" : "active",
      });
      if (ownerAttachError) {
        await leaveUntrackedBot(region, key, recallBot.id);
        await finishCapture(
          {
            id: insertedCapture.id,
            bot_id: recallBot.id,
            bot_name: captureBotName,
            session_id: sessionId,
            owner_id: accountScope.userId,
            meeting_instance_key: sharedInstanceKey,
            scheduled_join_at: scheduledJoinAt,
          },
          accountScope.workspaceId,
          new Date().toISOString()
        );
        if (ownerAttachError.code === "23505") {
          return NextResponse.json(
            {
              error:
                "Your LiveCoach session is already active on another call. End that session before starting a new one.",
              code: "transcriber_already_active",
            },
            { status: 409, headers: { "Cache-Control": "private, no-store" } }
          );
        }
        throw ownerAttachError;
      }
    }

    if (insertedCapture?.id && sharedOccurrence) {
      await grantSharedCaptureAccess({
        captureId: insertedCapture.id,
        occurrence: sharedOccurrence,
        captureOwnerId:
          manualReplacement?.owner_id || accountScope.userId,
      });
    }
    if (emptyRestart && verifiedUpcomingId && insertedCapture?.id) {
      // The same calendar occurrence stays open. Clear only the old empty
      // attempt's end marker, never any transcript or saved prep.
      await clearOldEmptyCallEnd(accountScope, sessionId, verifiedUpcomingId, emptyRestart.session)
        .catch(() => console.error("Restarted notetaker saved; resetting the older call end was not confirmed"));
    }

    return NextResponse.json(
      {
        botId: recallBot.id,
        botName: captureBotName,
        status: scheduledDispatch ? "scheduled" : "joining",
        sharedCapture: Boolean(sharedInstanceKey),
        scheduledJoinAt,
        autoStop: {
          everyoneLeftSeconds: 30,
          silentFallbackMinutes: 5,
          preActivityMinutes: Math.floor(preActivityTimeoutSeconds / 60),
          waitingRoomMinutes: Math.floor(waitingRoomTimeoutSeconds / 60),
          hardLimitMinutes: Math.floor(botHardLimitSeconds / 60),
          dailyRemainingMinutes: usage.remainingMinutes,
        },
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (e: any) {
    try {
      await releasePendingManualReplacement();
    } catch (releaseError) {
      console.error("Could not release manual notetaker launch claim", releaseError);
    }
    console.error("Notetaker start failed", { code: e?.code || "notetaker_start_failed", message: e?.message || "unknown error" });
    return NextResponse.json(
      { error: "The notetaker could not be scheduled or connected. Your calendar event is still saved. Open the call to check its notetaker status before retrying.", code: "notetaker_start_failed" },
      { status: 500 }
    );
  } finally {
    if (emptyRestartClaim && !providerOutcomeUncertain) {
      await releaseManualNotetakerDispatch(emptyRestartClaim)
        .catch(() => console.error("Could not release the late notetaker restart claim"));
    }
  }
}
