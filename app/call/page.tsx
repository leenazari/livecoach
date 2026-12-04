"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import { refreshCallPrepContext } from "@/lib/call-prep-refresh";
import PreCallBrief from "@/components/PreCallBrief";
import CallProcessingStatus from "@/components/CallProcessingStatus";
import MeetingLeadPicker, { type MeetingLeadState } from "@/components/MeetingLeadPicker";
import MeetingLaunchLink from "@/components/MeetingLaunchLink";
import { foldDictationEvent } from "@/lib/dictation";
import CallCarryover from "@/components/crm/CallCarryover";
import KnowledgePanel from "@/components/KnowledgePanel";
import VoiceNoteButton from "@/components/VoiceNoteButton";
import CostMeter from "@/components/CostMeter";
import MatrixRain from "@/components/MatrixRain";
import CompanyLinkPicker from "@/components/crm/CompanyLinkPicker";
import GlobalAssistant from "@/components/crm/GlobalAssistant";
import NavMenu from "@/components/crm/NavMenu";
import CallActionDock from "@/components/crm/CallActionDock";
import LiveFocusPanel from "@/components/LiveFocusPanel";
import SalesScriptPanel from "@/components/SalesScriptPanel";
import { useSalesCallPlan } from "@/hooks/useSalesCallPlan";
import { isSpokenObjection, adamPitchContextKey, savedAdamPitch } from "@/lib/sales-call-script";
import { validateRequestedFocus } from "@/lib/live-focus-cue";
import { consumeArmedCallLaunch } from "@/lib/call-launch";
import { browserMeetingLaunchUrl } from "@/lib/meeting-account";
import { crmConfirmationError, crmFetch } from "@/lib/crm";
import { validMeetingUrl } from "@/lib/meeting-url";
import { cleanResearchBackground } from "@/lib/research-format";
import { pickPrimaryAttendee } from "@/lib/calendar-subject";
import { scheduledCallSessionId } from "@/lib/scheduled-call-session";
import { captureElapsedSeconds, transcriptWordCount, type CallCaptureState } from "@/lib/call-capture-lifecycle";
import {
  estimateCost,
  usageCostUSD,
  knowledgeTokensFromText,
  projectHourlyGBP,
  HOURLY_CEILING_GBP,
  type CostBreakdown,
} from "@/lib/costs";

const stageLoading = () => (
  <MatrixRain size="compact" messages={["loading live call controls"]} />
);

// Live audio, drag-and-drop focus editing and the post-call report are large,
// mutually exclusive parts of the workflow. Load each only when its stage is
// reached instead of making every Prep screen download all three upfront.
const CallStage = dynamic(() => import("@/components/CallStage"), {
  ssr: false,
  loading: stageLoading,
});
const MeetStage = dynamic(() => import("@/components/MeetStage"), {
  ssr: false,
  loading: stageLoading,
});
const SortableFocusList = dynamic(
  () => import("@/components/SortableFocusList"),
  { ssr: false }
);
const PostCallSummary = dynamic(
  () => import("@/components/PostCallSummary"),
  { ssr: false, loading: () => <p role="status" className="fixed inset-0 z-[70] flex items-center justify-center bg-ink p-8 text-bone">Your summary is ready. Opening the call report…</p> }
);

type Line = { role: string; text: string; speaker?: string };
const lineSpeakerLabel = (line: Line, fallback = "Them") => {
  if (line.role === "interviewer") return "You";
  if (line.role === "teammate")
    return `Team member ${line.speaker || "colleague"}`;
  if (line.role === "candidate") return line.speaker || fallback;
  return line.speaker || line.role;
};
type Suggestion = {
  id: number;
  text: string;
  why: string;
  followup: string;
  listenFor?: string;
  ifYes?: string;
  ifNo?: string;
  at: string;
  pending: boolean;
  kind: "opening" | "live" | "insight";
  pinned: boolean;
  liked?: boolean;
  requestedFocus?: string;
};

type SalesScript = {
  steps: {
    stage: string;
    line: string;
    listenFor?: string;
    nextMove?: string;
    questions?: string[];
  }[];
  coachingReminders?: string[];
  version?: string;
  contextKey?: string;
  personalised?: boolean;
};

// The pre-call battlecard built on the Prep tab: objections with the right
// response, flow, what not to say, questions, the next step. Loaded when a
// client is linked so the prepared responses can steer the live advisor and
// sit in a glanceable panel during the call.
type Battlecard = {
  oneLiner?: string;
  fit?: { strong?: string[]; weak?: string[] };
  pitch?: string;
  flow?: { minutes?: string; label?: string }[];
  objections?: { objection: string; response: string; haveReady?: string | null }[];
  doNotSay?: string[];
  questionsToAsk?: string[];
  nextStep?: string;
};

// Live-cue pacing presets (ms). Fast/medium/slow, set per lane by the user.
const SPEEDS = { fast: 9000, medium: 30000, slow: 60000 } as const;

// Personal/free email providers - their domain is a mail host, NOT a company
// website, so we never turn one into a research link. Mirrors the server list
// in lib/attendees.ts (can't import that here, it pulls in the DB client).
const PERSONAL_EMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.co.uk",
  "yahoo.com", "yahoo.co.uk", "ymail.com", "icloud.com", "me.com", "mac.com",
  "aol.com", "proton.me", "protonmail.com", "gmx.com", "gmx.co.uk", "live.com",
  "live.co.uk", "msn.com", "btinternet.com", "sky.com", "mail.com", "zoho.com",
  "fastmail.com", "yandex.com", "qq.com", "163.com",
]);
const emailDomain = (email: string): string => {
  const m = String(email || "").toLowerCase().match(/@([^@\s]+)$/);
  return m ? m[1] : "";
};
// A company website guessed from a WORK email's domain, or "" for a personal
// inbox (whose domain belongs to a mail provider, not the company).
const websiteFromEmail = (email: string): string => {
  const d = emailDomain(email);
  return d && !PERSONAL_EMAIL_DOMAINS.has(d) ? `https://${d}` : "";
};

// Fallback for invites with NO guest list (Google often returns none when you
// block the slot yourself): read the person and company straight off the title.
// Handles the app's own "Interviewa - Tim Luft (Woote)" format plus common intro
// titles. Best-effort: returns whatever it can confidently pull, or null.
function guestFromTitle(title: string): { name: string; company: string } | null {
  let t = String(title || "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  // Company in trailing parentheses: "... (Woote)".
  let company = "";
  const paren = t.match(/\(([^)]+)\)\s*$/);
  if (paren && typeof paren.index === "number") {
    company = paren[1].trim();
    t = t.slice(0, paren.index).trim();
  }
  // Drop a leading product / meeting-type prefix up to its separator.
  t = t
    .replace(
      /^(interviewa|interviewer|interview|intro(?:duction)?|demo|call|meeting|catch[\s-]?up|chat|sync|onboarding)\b[\s:–—/|-]*/i,
      ""
    )
    .replace(/^with\s+/i, "")
    .trim();
  // Pairing separators ("Lee / Tim", "Lee <> Tim", "Tim x Lee", "Lee & Tim"):
  // keep the side that is not me.
  const sep = t
    .split(/\s*(?:<->|<>|\/|&|\+|\||\bx\b|\bvs\b)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sep.length > 1) {
    const notMe = sep.find((s) => !/^(lee|me|lee nazari)$/i.test(s));
    if (notMe) t = notMe;
  }
  // "Tim Luft, Woote" -> name + company when no parenthetical company was found.
  if (!company && t.includes(",")) {
    const [first, ...rest] = t.split(",");
    const tail = rest.join(",").trim();
    if (first.trim() && tail && tail.split(" ").length <= 4) {
      company = tail;
      t = first.trim();
    }
  }
  const name = t.replace(/[-–—:|,]+$/, "").trim();
  if (!name && !company) return null;
  return { name, company };
}

// Live coverage comes back keyed by the model's wording of each focus, which is
// often a reworded or trimmed version of the exact label. Match it back to the
// EXACT focus labels so a covered focus is never shown as 0% over a spelling
// mismatch: exact -> normalised equality -> best token overlap.
const normFocusKey = (s: string): string =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const focusTokens = (s: string): Set<string> =>
  new Set(normFocusKey(s).split(" ").filter((w) => w.length > 2));
function mapCoverageToFocus(
  raw: Record<string, number>,
  labels: string[]
): Record<string, number> {
  const out: Record<string, number> = {};
  const entries = Object.entries(raw || {});
  if (!entries.length || !labels.length) return out;
  const normRaw = entries.map(([k, v]) => ({
    k,
    v,
    n: normFocusKey(k),
    t: focusTokens(k),
  }));
  for (const label of labels) {
    const ln = normFocusKey(label);
    let hit = normRaw.find((r) => r.k === label || r.n === ln);
    if (!hit) {
      const lt = focusTokens(label);
      let best: { r: (typeof normRaw)[number]; score: number } | null = null;
      for (const r of normRaw) {
        let shared = 0;
        for (const w of lt) if (r.t.has(w)) shared++;
        const denom = Math.min(lt.size, r.t.size) || 1;
        const score = shared / denom;
        if (score >= 0.5 && (!best || score > best.score)) best = { r, score };
      }
      if (best) hit = best.r;
    }
    if (hit) {
      const n = Math.round(Number(hit.v) || 0);
      out[label] = Math.max(0, Math.min(100, n));
    }
  }
  return out;
}

function timeNow() {
  return new Date().toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function normalise(s: string) {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

function addUsageToRef(ref: { current: number }, res: Response) {
  try {
    const direct = res.headers.get("x-cost-usd");
    if (direct) {
      ref.current += parseFloat(direct) || 0;
      return;
    }
    const u = res.headers.get("x-usage");
    const m = res.headers.get("x-model");
    if (u && (m === "live" || m === "pro")) {
      ref.current += usageCostUSD(m, JSON.parse(u));
    }
  } catch {
    /* ignore */
  }
}

function splitCue(raw: string): {
  ask: string;
  why: string;
  followup: string;
  listenFor: string;
  ifYes: string;
  ifNo: string;
} {
  // Parse every labelled section in one pass. This remains tolerant while the
  // response is streaming and guarantees a raw marker never reaches the UI.
  const marker = /\|\|\s*(WHY|FOLLOWUP|LISTENFOR|IFYES|IFNO)\s*\|\|/gi;
  const values: Record<string, string> = {};
  const matches = [...raw.matchAll(marker)];
  const ask = raw.slice(0, matches[0]?.index ?? raw.length);
  for (let i = 0; i < matches.length; i += 1) {
    const start = (matches[i].index || 0) + matches[i][0].length;
    const end = matches[i + 1]?.index ?? raw.length;
    values[matches[i][1].toUpperCase()] = raw.slice(start, end);
  }
  const strip = (t: string) =>
    String(t || "")
      .replace(/\|\|\s*(WHY|FOLLOWUP|LISTENFOR|IFYES|IFNO)\s*\|\|/gi, " ")
      .replace(/\|\|/g, " ")
      .trim();
  return {
    ask: strip(ask),
    why: strip(values.WHY),
    followup: strip(values.FOLLOWUP),
    listenFor: strip(values.LISTENFOR),
    ifYes: strip(values.IFYES),
    ifNo: strip(values.IFNO),
  };
}

export default function CallPage() {
  const router = useRouter();
  const [room, setRoom] = useState(() => `lc-${crypto.randomUUID()}`);
  const [origin, setOrigin] = useState("");
  const [joinLink, setJoinLink] = useState("");
  const [joinLinkLoading, setJoinLinkLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);

  const [candidate, setCandidate] = useState("");
  const [role, setRole] = useState("");
  const [brief, setBrief] = useState("");
  // Covers the whole scheduled-call hydration path, including cached history,
  // the latest email digest and any first-meeting intent generation. Keeping the
  // intent box blocked during this window prevents dictation from racing an
  // incoming saved/generated intent.
  const [intentLoading, setIntentLoading] = useState(true);
  const [prepContextChanged, setPrepContextChanged] = useState(false);
  const [character, setCharacter] = useState("");
  const [callType, setCallType] = useState("general");
  const [callLive, setCallLive] = useState(false);
  // Joining depends on loading the exact call, not on AI intent/focus finishing.
  // Keep scheduled-call access failures closed without trapping a live capture.
  const [callEntryState, setCallEntryState] = useState<
    "loading" | "ready" | "unavailable"
  >("loading");
  // True once the call has been ended + summarised: freezes the meter and
  // unmounts the transcription stage so nothing keeps running or billing.
  const [ended, setEnded] = useState(false);
  const [source, setSource] = useState<"inapp" | "meet">("inapp");
  const [meetingUrl, setMeetingUrl] = useState("");
  const [botStartRequest, setBotStartRequest] = useState(0);
  const [restartNotetaker, setRestartNotetaker] = useState(false);
  const [launchRequested, setLaunchRequested] = useState(false);
  const [upcomingId, setUpcomingId] = useState<string | null>(null);
  const [expandSetup, setExpandSetup] = useState(false);
  // When true, the full authoring setup is shown even at the brief stage (the
  // user clicked "edit setup" from the condensed strip).
  const [briefSetupOpen, setBriefSetupOpen] = useState(false);
  const [rightTab, setRightTab] = useState<"summary" | "transcript">("summary");
  const [rightMin, setRightMin] = useState(false);
  const [bullets, setBullets] = useState<{
    context: string[];
    signals: string[];
    concerns: string[];
  }>({ context: [], signals: [], concerns: [] });
  const [summaryUpdating, setSummaryUpdating] = useState(false);
  const [coverage, setCoverage] = useState<Record<string, number>>({});
  const [prepping, setPrepping] = useState(false);
  const [planStage, setPlanStage] = useState<"none" | "focus" | "full">("none");
  // No-transcriber recap: when the bot can't join the call, the user speaks or
  // types what happened and we summarise from that instead of a live transcript.
  const [manualRecap, setManualRecap] = useState(false);
  const [recapText, setRecapText] = useState("");
  const [recapListening, setRecapListening] = useState(false);
  const recapRecRef = useRef<any>(null);
  const recapBaseRef = useRef("");
  const recapTextRef = useRef("");
  // Keep finalised dictation segments so the box never shrinks or drops the last
  // words when Chrome revises its interim guess near the end.
  const recapCommittedRef = useRef("");
  useEffect(() => {
    recapTextRef.current = recapText;
  }, [recapText]);
  // Dictate the recap. Toggles the browser recogniser; appends onto whatever is
  // already in the box. Stable (reads the current text from a ref).
  const toggleRecapMic = useCallback(() => {
    const SR =
      typeof window !== "undefined"
        ? (window as any).webkitSpeechRecognition ||
          (window as any).SpeechRecognition
        : null;
    if (!SR) {
      alert("Voice input needs a Chromium browser (Chrome, Edge, Arc).");
      return;
    }
    if (recapRecRef.current) {
      try {
        recapRecRef.current.stop();
      } catch {
        /* ignore */
      }
      return;
    }
    const rec = new SR();
    rec.lang = "en-GB";
    rec.interimResults = true;
    rec.continuous = true;
    recapBaseRef.current = recapTextRef.current.trim()
      ? `${recapTextRef.current.trim()} `
      : "";
    recapCommittedRef.current = "";
    rec.onresult = (e: any) => {
      // Desktop returns fresh segments, Android restates the whole phrase in
      // each result. The shared helper merges both safely (no "sosososo" runaway)
      // and keeps the box from shrinking when Chrome revises its interim.
      const { committed, text } = foldDictationEvent(
        recapCommittedRef.current,
        e.results
      );
      recapCommittedRef.current = committed;
      setRecapText((recapBaseRef.current + text).trim());
    };
    rec.onend = () => {
      setRecapListening(false);
      recapRecRef.current = null;
    };
    rec.onerror = () => setRecapListening(false);
    recapRecRef.current = rec;
    setRecapListening(true);
    rec.start();
  }, []);
  // Opening the recap popup starts the mic straight away; closing stops it.
  useEffect(() => {
    if (manualRecap && !recapRecRef.current) {
      const t = setTimeout(() => toggleRecapMic(), 300);
      return () => clearTimeout(t);
    }
    if (!manualRecap && recapRecRef.current) {
      try {
        recapRecRef.current.stop();
      } catch {
        /* ignore */
      }
    }
  }, [manualRecap, toggleRecapMic]);
  const [docsReady, setDocsReady] = useState(false);
  const [cvReady, setCvReady] = useState(false);
  const [status, setStatus] = useState("");
  const [loadedDocs, setLoadedDocs] = useState<string[]>([]);
  // Raised when a document is uploaded AFTER the focus was built, so the user
  // can fold it in. Cleared whenever the focus is (re)built.
  const [newDocFlag, setNewDocFlag] = useState(false);
  const [activityContextId, setActivityContextId] = useState<string | null>(null);
  const [activityContextSeen, setActivityContextSeen] = useState<string | null>(null);
  const activityContextRef = useRef<string | null>(null);
  // CRM link: the company this call is attached to (its history feeds the plan
  // later, and its scorecard rolls up under the company).
  const [linkedCompany, setLinkedCompany] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [linkedWorkstream, setLinkedWorkstream] = useState<{
    id: string;
    name: string;
    departmentName: string | null;
    purpose: string;
  } | null>(null);
  const [workstreamChoices, setWorkstreamChoices] = useState<
    {
      id: string;
      name: string;
      departmentName: string | null;
      purpose: string;
    }[]
  >([]);
  // The linked client's email summary, shown on the prep screen so intent and
  // focus are built from the latest of the thread. Saved back to the client.
  const [clientEmailCtx, setClientEmailCtx] = useState("");
  const [emailCtxUpdatedAt, setEmailCtxUpdatedAt] = useState<string | null>(null);
  const [emailPullNote, setEmailPullNote] = useState("");
  const [prepIdentityNotice, setPrepIdentityNotice] = useState("");
  const [meetingLead, setMeetingLead] = useState<MeetingLeadState | null>(null);
  const [leadSaving, setLeadSaving] = useState(false);
  const [emailCtxSaving, setEmailCtxSaving] = useState(false);
  const [emailCtxSaved, setEmailCtxSaved] = useState(false);
  const [suggestedComps, setSuggestedComps] = useState<string[]>([]);
  const [selectedComps, setSelectedComps] = useState<string[]>([]);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [cueBusy, setCueBusy] = useState(false);
  const [requestingFocus, setRequestingFocus] = useState<string | null>(null);
  const [focusCue, setFocusCue] = useState<{
    id?: number;
    focus: string;
    message: string;
    error?: boolean;
  } | null>(null);
  const focusCueTargetRef = useRef<HTMLDivElement | null>(null);
  const [summary, setSummary] = useState<any>(null);
  const [summarising, setSummarising] = useState(false);
  const [summaryQueued, setSummaryQueued] = useState(false);
  // Kept for the summary component's existing progressive-loading contract.
  const [summaryLoadingMore, setSummaryLoadingMore] = useState(false);
  // Quick mid-call wrap-up card (confirm next steps out loud before ending).
  const [wrapping, setWrapping] = useState(false);
  const [wrapCard, setWrapCard] = useState<{
    actions: { who: string; what: string }[];
    promises: string[];
    keyPoints: string[];
    openQuestions: string[];
  } | null>(null);
  const [summaryTranscript, setSummaryTranscript] = useState("");
  const [playbook, setPlaybook] = useState<{ label: string; detail: string }[]>([]);
  // Buyer-tailored pitch kit (selling calls): benefits, proof points,
  // differentiators, must-mention points, objections. Built in the plan.
  const [pitchKit, setPitchKit] = useState<any>(null);
  // Ordered sales path produced from the current intent plus the compact
  // coaching profile learned from previous calls.
  const [salesScript, setSalesScript] = useState<SalesScript | null>(null);
  const [privateNotes, setPrivateNotes] = useState<string[]>([]);
  const [goals, setGoals] = useState<{ text: string; liked?: boolean }[]>([]);
  const [publicLink, setPublicLink] = useState("");
  // The linked client's primary contact email, surfaced on prep so the website
  // it implies can be dropped straight into the Public link for research.
  const [contactEmail, setContactEmail] = useState("");
  // The company read off the invite TITLE ("... (Woote)") when there is no guest
  // list to derive it from. Shown on prep and used as a research hint.
  const [titleCompany, setTitleCompany] = useState("");
  const titleCompanyRef = useRef("");
  const [background, setBackground] = useState("");
  // The linked client's battlecard, loaded when a client is attached.
  const [battlecard, setBattlecard] = useState<Battlecard | null>(null);
  const [battlePlanOpen, setBattlePlanOpen] = useState(false);
  const battlecardRef = useRef<Battlecard | null>(null);
  const [researching, setResearching] = useState(false);
  const [personStage, setPersonStage] = useState<
    "idle" | "identifying" | "confirm" | "briefing"
  >("idle");
  const personIdRef = useRef<any>(null);
  const [researchNote, setResearchNote] = useState("");
  const [cost, setCost] = useState<CostBreakdown>(() => estimateCost(0, 0));
  const [overBudget, setOverBudget] = useState(false);
  const [meterOn, setMeterOn] = useState(false);
  const [insightsOn, setInsightsOn] = useState(true);
  const [coachingPaused, setCoachingPaused] = useState(false);
  const coachingPausedRef = useRef(false);
  // Live-cue pacing the user can dial: fast 9s / medium 30s / slow 60s, per lane.
  const [cueSpeed, setCueSpeed] = useState<"fast" | "medium" | "slow">("medium");
  const [insightSpeed, setInsightSpeed] = useState<"fast" | "medium" | "slow">(
    "slow"
  );
  const cueGapMsRef = useRef<number>(SPEEDS.medium);
  const [cueFull, setCueFull] = useState(false);

  const knowledgeRef = useRef("");
  const aiCallsRef = useRef(0);
  const aiUsdRef = useRef(0);
  const likedRef = useRef<{ text: string; why: string; kind: string }[]>([]);
  const dislikedRef = useRef<{ text: string; why: string; kind: string }[]>([]);
  // Cues the host favourited (pinned). Kept in a ref so end-of-call can save them
  // even though endAndSummarise closes over stale state.
  const favouritesRef = useRef<{ text: string; why: string; kind: string }[]>([]);
  const callStartedAtRef = useRef(0);
  const costTickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const callEndedAtRef = useRef<number | null>(null);
  const endRequestedRef = useRef(false);
  const summaryPollCancelledRef = useRef(false);
  const sonnetCallsRef = useRef(0);
  const callLiveRef = useRef(false);
  const autoLaunchHandledRef = useRef(false);
  // Holds the latest goLive() so the transcript funnel (stable, no deps) can
  // auto-start the call on first real speech without a stale closure.
  const goLiveRef = useRef<(requestBot?: boolean) => void>(() => {});
  const sourceRef = useRef<"inapp" | "meet">("inapp");
  const backgroundRef = useRef("");
  // Guard so the first-meeting intent draft fires at most once. Research is a
  // deliberate user action because it has a cost and may need identity review.
  const autoHelpedRef = useRef(false);
  const intentEditedRef = useRef(false);
  const callTypeRef = useRef("general");
  const roleRef = useRef("");
  const personLabelRef = useRef("Them");

  // YOUR NOTES, typed while the call is running. The ref shadows the state so
  // the end-of-call request reads the latest text without waiting on a render.
  const [notes, setNotes] = useState("");
  const [notesOpen, setNotesOpen] = useState(false);
  const notesRef = useRef("");
  const candidateRef = useRef("");
  const selectedCompsRef = useRef<string[]>([]);
  const suggestedCompsRef = useRef<string[]>([]);
  // The intent that produced the current focus. If the intent changes, the
  // old focus belongs to a different conversation and must be replaced.
  const focusBasisBriefRef = useRef("");
  const focusBasisEmailRef = useRef("");
  const emailEditedRef = useRef(false);
  const emailRefreshVersionRef = useRef(0);
  // Document-count bookkeeping for the "new document" prompt: how many docs
  // were loaded when the focus was last built vs how many are loaded now.
  const docsAtFocusRef = useRef(0);
  const loadedDocsCountRef = useRef(0);
  // Mirrors of the plan's goals + private notes so the live cue lanes (stable
  // callbacks driven by refs) can feed them to the model without stale state.
  const goalsRef = useRef<{ text: string; liked?: boolean }[]>([]);
  const privateNotesRef = useRef<string[]>([]);
  const playbookRef = useRef<{ label: string; detail: string }[]>([]);
  // Compact plan brief for the live lanes: intent + the read + the email thread.
  // This is the "plan context" the cues run on, so we don't load the full brain.
  const planBriefRef = useRef<string>("");
  // Latest email-context box value, so go-live can save it without stale state.
  const clientEmailCtxRef = useRef<string>("");
  const adaptiveSalesScriptRef = useRef("");
  const adamSalesScriptRef = useRef("");
  const linkedCompanyRef = useRef<{ id: string; name: string } | null>(null);
  const linkedWorkstreamRef = useRef<{
    id: string;
    name: string;
    departmentName: string | null;
    purpose: string;
  } | null>(null);
  // Scheduled-call link. When the call screen is opened from an Upcoming call
  // (?upcoming=<id>), the prep plan built here is auto-saved against that row and
  // reloaded next time, so prepping in advance survives leaving the page.
  const upcomingIdRef = useRef<string | null>(null);
  const lastPrepSigRef = useRef("");
  // Guards the auto-save from firing (and clobbering a saved plan with empty
  // initial state) before any reload of an existing plan has finished.
  const prepHydratedRef = useRef(false);
  const cachedSummaryRef = useRef<any>(null);
  const cachedSigRef = useRef("");
  const linesRef = useRef<Line[]>([]);
  const suggestIdRef = useRef(0);
  const inFlightRef = useRef(false);
  const cueAbortRef = useRef<AbortController | null>(null);
  const lastShownRef = useRef("");
  const recentTextsRef = useRef<string[]>([]);
  const focusChangeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const turnsSinceSummaryRef = useRef(0);
  const summaryInFlightRef = useRef(false);
  const lastCueAtRef = useRef(0);
  const cueGapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const insightInFlightRef = useRef(false);
  const recentInsightsRef = useRef<string[]>([]);
  const insightCallsRef = useRef(0);
  const lastInsightLenRef = useRef(0);
  const bulletsRef = useRef<{
    context: string[];
    signals: string[];
    concerns: string[];
  }>({ context: [], signals: [], concerns: [] });

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  // Cost meter. Turns on the moment a plan is built OR a call goes live
  // (whichever first), so the cost is visible from the first billable action.
  // OpenAI cost (plan + cues + scorecard) accrues from call counts; Deepgram +
  // transport + infra only accrue while actually transcribing (call live), so
  // sitting on the plan screen doesn't run the meter up on transport you're not
  // using yet.
  useEffect(() => {
    if (!meterOn) return;
    const tick = () => {
      // While live, count transcription time up to now. Once the call has
      // ended, freeze at the end time so the meter stops climbing (it never
      // resets to zero - the accrued cost is preserved).
      const start = callStartedAtRef.current;
      const transcribing = callLiveRef.current || callEndedAtRef.current !== null
        ? captureElapsedSeconds(start, callEndedAtRef.current)
        : 0;
      const meet = sourceRef.current === "meet";
      const c = estimateCost(transcribing, 0, {
        deepgramStreams: meet ? 0 : 2,
        transport: meet ? "recall" : "livekit",
        aiUsd: aiUsdRef.current,
      });
      setCost(c);
      setOverBudget(
        projectHourlyGBP(c.totalGBP, transcribing) > HOURLY_CEILING_GBP
      );
    };
    tick();
    costTickRef.current = setInterval(tick, 1000);
    // Background tabs throttle setInterval - that is what made the meter (and
    // the interval-driven cues) appear to freeze mid-call while you were looking
    // at the Meet window. Re-tick the instant the app regains focus so it snaps
    // back to real wall-clock time instead of looking stuck.
    const onWake = () => tick();
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      if (costTickRef.current) clearInterval(costTickRef.current);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
  }, [meterOn]);
  useEffect(() => {
    roleRef.current = role;
    personLabelRef.current = candidate.trim() || "Them";
    candidateRef.current = candidate.trim();
  }, [role, candidate]);
  useEffect(() => {
    goalsRef.current = goals;
  }, [goals]);
  useEffect(() => {
    privateNotesRef.current = privateNotes;
  }, [privateNotes]);
  useEffect(() => {
    playbookRef.current = playbook;
  }, [playbook]);
  useEffect(() => {
    cueGapMsRef.current = SPEEDS[cueSpeed];
  }, [cueSpeed]);

  // Apply the CRM-wide live intelligence cadence. This deliberately changes
  // frequency, not model quality: a requested cue still uses Terra in every
  // mode. The user can still override each control during the call.
  useEffect(() => {
    crmFetch<{ mode?: string }>("/api/crm/ai-mode")
      .then((d) => {
        if (d?.mode === "economical") {
          setCueSpeed("slow");
          setInsightSpeed("slow");
          setInsightsOn(false);
        } else if (d?.mode === "high") {
          setCueSpeed("fast");
          setInsightSpeed("medium");
          setInsightsOn(true);
        } else {
          setCueSpeed("medium");
          setInsightSpeed("slow");
          setInsightsOn(true);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    coachingPausedRef.current = coachingPaused;
    if (coachingPaused && cueGapTimerRef.current) {
      clearTimeout(cueGapTimerRef.current);
      cueGapTimerRef.current = null;
    }
  }, [coachingPaused]);
  useEffect(() => {
    clientEmailCtxRef.current = clientEmailCtx;
    // A compact pitch-kit line so the LIVE cues can surface the right benefit /
    // proof / must-mention at the moment the buyer reveals a need.
    const pk =
      pitchKit &&
      (pitchKit.mustMention?.length ||
        pitchKit.benefits?.length ||
        pitchKit.proofPoints?.length)
        ? `PITCH KIT (land these when the moment fits - tie a benefit to the need they reveal, hit the must-mention points, back it with a proof): ${[
            ...(pitchKit.mustMention || []).map((m: string) => `must-mention: ${m}`),
            ...(pitchKit.benefits || []).map(
              (b: any) => `benefit: ${b.benefit}${b.need ? ` (for ${b.need})` : ""}`
            ),
            ...(pitchKit.proofPoints || []).map((p: string) => `proof: ${p}`),
          ].join("; ")}`
        : "";
    // Prepared objection responses from the battlecard. Folding them into the
    // plan the advisor already reads means that when the talk hits one of these
    // objections, the advisor surfaces the rehearsed response as the cue, with
    // no change to the latency-sensitive live route.
    const script =
      salesScript && Array.isArray(salesScript.steps) && salesScript.steps.length
        ? `ADAPTIVE SALES SCRIPT (follow this route, but skip any stage already covered and adapt the exact words to what they say):\n${salesScript.steps
            .map(
              (step, i) =>
                `${i + 1}. ${step.stage}: ${step.line}${
                  step.listenFor ? ` | listen for: ${step.listenFor}` : ""
                }${step.nextMove ? ` | next move: ${step.nextMove}` : ""}`
            )
            .join("\n")}${
            salesScript.coachingReminders?.length
              ? `\nPersonal coaching reminders: ${salesScript.coachingReminders.join("; ")}`
              : ""
          }`
        : "";
    // A product-specific pitch must not become the generic script after the
    // host switches away from that product.
    adaptiveSalesScriptRef.current = salesScript?.version ? "" : script;
    const adamPitch = savedAdamPitch(salesScript, adamPitchContextKey({ upcomingId, companyId: linkedCompany?.id, workstreamId: linkedWorkstream?.id }));
    adamSalesScriptRef.current = adamPitch
      ? `THIS CALL'S THREE-SECTION ADAM PROMPTS:\n${adamPitch.steps.map(step => `${step.stage}\n${step.questions.map((q, index) => `${index + 1}. ${q}`).join("\n")}`).join("\n")}`
      : "";
    const obj =
      battlecard && Array.isArray(battlecard.objections) && battlecard.objections.length
        ? "PREPARED OBJECTION RESPONSES (if the discussion raises one of these objections, offer the prepared response, adapted to exactly what they said, as the thing to say):\n" +
          battlecard.objections
            .filter((o) => o && o.objection && o.response)
            .map((o) => `- If they raise "${o.objection}" then say: ${o.response}`)
            .join("\n")
        : "";
    planBriefRef.current = [
      brief?.trim() ? `INTENT: ${brief.trim()}` : "",
      character?.trim() ? `YOUR READ: ${character.trim()}` : "",
      pk,
      obj,
      clientEmailCtx?.trim()
        ? `EMAIL THREAD SO FAR (where most of this relationship has happened):\n${clientEmailCtx.trim()}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }, [brief, character, clientEmailCtx, pitchKit, salesScript, battlecard, upcomingId, linkedCompany?.id, linkedWorkstream?.id]);
  useEffect(() => {
    linkedCompanyRef.current = linkedCompany;
  }, [linkedCompany]);
  useEffect(() => {
    linkedWorkstreamRef.current = linkedWorkstream;
  }, [linkedWorkstream]);
  useEffect(() => {
    battlecardRef.current = battlecard;
  }, [battlecard]);

  // Load the linked client's email summary onto the prep screen.
  useEffect(() => {
    const id = linkedCompany?.id;
    if (!id) {
      setWorkstreamChoices([]);
      setClientEmailCtx("");
      setContactEmail("");
      setBattlecard(null);
      return;
    }
    const emailVersion = emailRefreshVersionRef.current;
    crmFetch<any>(`/api/crm/companies/${id}`)
      .then(async (d) => {
        if (linkedCompanyRef.current?.id !== id) return;
        const departmentNames = new Map(
          (Array.isArray(d?.departments) ? d.departments : []).map(
            (department: any) => [department.id, department.name]
          )
        );
        const choices = (Array.isArray(d?.workstreams) ? d.workstreams : [])
          .filter((thread: any) => thread.status === "active")
          .map((thread: any) => ({
            id: String(thread.id),
            name: String(thread.name || "Workstream"),
            departmentName: thread.department_id
              ? String(departmentNames.get(thread.department_id) || "") || null
              : null,
            purpose: String(thread.purpose || ""),
          }));
        setWorkstreamChoices(choices);
        // One active relationship is unambiguous. Select it automatically.
        // With two or more, stop and ask rather than loading company-wide history.
        if (!linkedWorkstreamRef.current && choices.length === 1) {
          linkedWorkstreamRef.current = choices[0];
          setLinkedWorkstream(choices[0]);
          if (upcomingIdRef.current) {
            crmFetch(`/api/crm/upcoming/${upcomingIdRef.current}`, {
              method: "PATCH",
              body: JSON.stringify({ workstreamId: choices[0].id }),
            }).catch(() => {});
          }
        }
        if (!linkedWorkstreamRef.current && choices.length > 1) {
          setClientEmailCtx("");
          setEmailCtxUpdatedAt(null);
          setContactEmail("");
          setBattlecard(null);
          return;
        }
        // The internal team entity hosts MANY different meetings (standups,
        // board, reviews, go-live). A single per-company email thread would
        // bleed into EVERY one of their plans, so never load or feed email
        // context for the internal entity - it is not a client relationship.
        if (d?.company?.profile?.internal === true) {
          setClientEmailCtx("");
          setEmailCtxUpdatedAt(null);
          setContactEmail("");
          setBattlecard(null);
          return;
        }
        let thread: any = null;
        if (linkedWorkstream?.id) {
          try {
            thread = await crmFetch(
              `/api/crm/workstreams/${linkedWorkstream.id}`
            );
          } catch (error: any) {
            setStatus(
              error?.message ||
                "Relationship context could not be loaded. Refresh the prep screen and try once more."
            );
          }
        }
        const savedEmailContext = linkedWorkstream?.id
          ? thread?.workstream?.email_context || ""
          : d?.company?.email_context || "";
        if (linkedCompanyRef.current?.id !== id ||
            (linkedWorkstreamRef.current?.id || null) !== (linkedWorkstream?.id || null)) return;
        if (!emailEditedRef.current && emailRefreshVersionRef.current === emailVersion) {
          clientEmailCtxRef.current = savedEmailContext;
          setClientEmailCtx(savedEmailContext);
          setEmailCtxUpdatedAt(
            savedEmailContext.trim()
              ? linkedWorkstream?.id
                ? thread?.workstream?.email_context_updated_at || null
                : d?.company?.email_context_updated_at || null
              : null
          );
        }
        const bc = linkedWorkstream?.id ? null : d?.company?.profile?.battlecard;
        setBattlecard(bc && typeof bc === "object" ? (bc as Battlecard) : null);

        // Surface the contact's email, and use the company it implies to seed
        // the Public link so the person or their page can be researched in one
        // tap. Prefer a contact on a real work domain (its domain IS the
        // website); a personal inbox tells us who, but not a site to research.
        const contacts: any[] = linkedWorkstream?.id
          ? Array.isArray(thread?.contacts)
            ? thread.contacts
            : []
          : Array.isArray(d?.contacts)
            ? d.contacts
            : [];
        const emails = contacts
          .map((c) => String(c?.email || "").trim())
          .filter(Boolean);
        const workEmail = emails.find((e) => websiteFromEmail(e)) || "";
        const shown = workEmail || emails[0] || "";
        // Only set when the company actually has a contact - a company with no
        // contacts must not wipe an email already derived from the invite guest.
        if (shown) setContactEmail(shown);

        // Pick a website to drop in: a website already on the client, else its
        // stored domain, else the one implied by the work email. Only fill the
        // Public link when it is still empty, so a pasted link or a saved prep
        // value is never overwritten.
        const co = d?.company || {};
        const fromCompany =
          (typeof co.website === "string" && co.website.trim()) ||
          (typeof co.domain === "string" &&
          co.domain.trim() &&
          !PERSONAL_EMAIL_DOMAINS.has(co.domain.trim().toLowerCase())
            ? `https://${co.domain.trim()}`
            : "");
        const derived = fromCompany || websiteFromEmail(workEmail);
        if (derived) setPublicLink((prev) => (prev.trim() ? prev : derived));
      })
      .catch((error: any) =>
        setStatus(
          error?.message ||
            "Company context could not be loaded. Refresh the prep screen and try once more."
        )
      );
  }, [linkedCompany?.id, linkedWorkstream?.id]);

  // Save the email summary back to the client so the planner reads the latest.
  const saveClientEmailCtx = async () => {
    const id = linkedCompanyRef.current?.id;
    const workstreamId = linkedWorkstreamRef.current?.id;
    // Blurring an untouched empty box must not pretend that email context was
    // refreshed. It also avoids an unnecessary database write.
    if (!id || !emailEditedRef.current || !clientEmailCtx.trim()) return;
    setEmailCtxSaving(true);
    try {
      await crmFetch(
        workstreamId
          ? `/api/crm/workstreams/${workstreamId}`
          : `/api/crm/companies/${id}`,
        {
        method: "PATCH",
        body: JSON.stringify({ email_context: clientEmailCtx }),
        }
      );
      setEmailCtxUpdatedAt(new Date().toISOString());
      setEmailCtxSaved(true);
      setTimeout(() => setEmailCtxSaved(false), 2500);
    } catch {
      /* ignore */
    } finally {
      setEmailCtxSaving(false);
    }
  };

  // Best-effort: stamp the linked company onto this session's row. Idempotent -
  // safe to call when linking, at go-live, and at end (the session row exists by
  // then). Never blocks the call.
  const linkSession = useCallback(() => {
    crmFetch("/api/crm/link-session", {
      method: "POST",
      body: JSON.stringify({
        sessionId: room,
        companyId: linkedCompanyRef.current?.id || null,
        workstreamId: linkedWorkstreamRef.current?.id || null,
        contactId: null,
        // Tie the session to the scheduled call it was opened from, so ANY
        // later summarise (manual, bot, or the safety-net sweep) can clear the
        // right slot off the upcoming list even if the call is never ended.
        upcomingId: upcomingIdRef.current || null,
      }),
    }).catch(() => {});
  }, [room]);

  const handleLinkCompany = useCallback(
    (v: { id: string; name: string } | null) => {
      if (v?.id !== linkedCompanyRef.current?.id) {
        setSalesScript(null);
        emailEditedRef.current = false;
        emailRefreshVersionRef.current += 1;
        clientEmailCtxRef.current = "";
        setClientEmailCtx("");
        setLinkedWorkstream(null);
        linkedWorkstreamRef.current = null;
        setWorkstreamChoices([]);
      }
      setLinkedCompany(v);
      linkedCompanyRef.current = v;
      linkSession();
    },
    [linkSession]
  );

  const chooseWorkstream = useCallback(
    async (workstreamId: string) => {
      const chosen = workstreamChoices.find(
        (thread) => thread.id === workstreamId
      );
      if (!chosen) return;
      emailEditedRef.current = false;
      emailRefreshVersionRef.current += 1;
      clientEmailCtxRef.current = "";
      setClientEmailCtx("");
      setSalesScript(null);
      try {
        linkedWorkstreamRef.current = chosen;
        setLinkedWorkstream(chosen);
        if (upcomingIdRef.current) {
          await crmFetch(
            `/api/crm/upcoming/${upcomingIdRef.current}`,
            {
              method: "PATCH",
              body: JSON.stringify({ workstreamId: chosen.id }),
            }
          );
        }
        linkSession();
      } catch (error: any) {
        if (upcomingIdRef.current) {
          linkedWorkstreamRef.current = null;
          setLinkedWorkstream(null);
          setStatus(
            error?.message ||
              "Relationship selection was not confirmed. Refresh the call and choose it again."
          );
        }
      }
    },
    [linkSession, workstreamChoices]
  );

  const refreshPrepContext = useCallback(async (call: any) => {
    const result = await refreshCallPrepContext(crmFetch, call);
    if (!result) return null;
    if (upcomingIdRef.current !== call.id ||
        (linkedCompanyRef.current?.id || null) !== (call.company_id || null) ||
        (linkedWorkstreamRef.current?.id || null) !== (call.workstream_id || null)) {
      throw new Error("The call changed while checking email. Reopen its prep.");
    }
    let emailContext = clientEmailCtxRef.current;
    if (typeof result.mail?.emailContext === "string" && !emailEditedRef.current) {
      emailContext = result.mail.emailContext;
      emailRefreshVersionRef.current += 1;
      clientEmailCtxRef.current = emailContext;
      setClientEmailCtx(emailContext);
      setEmailCtxUpdatedAt(result.mail.emailContextUpdatedAt || null);
    }
    if (result.mail) setEmailPullNote(result.mail.pinned ? `Using selected email “${result.mail.subject}”` : "Latest matching email checked");
    setPrepIdentityNotice(result.notice || "");
    if (result.needsIdentityConfirmation && !intentEditedRef.current) setBrief("");
    if (result.intent && !intentEditedRef.current) setBrief(result.intent);
    if (suggestedCompsRef.current.length &&
        (emailContext !== focusBasisEmailRef.current ||
         (result.intent && result.intent !== focusBasisBriefRef.current))) {
      setPrepContextChanged(true);
    }
    return { ...result, emailContext };
  }, []);

  // Restore a prep plan that was built in advance for a scheduled call (the prep
  // snapshot stored on the upcoming_calls row), so reopening prep picks up where
  // you left off instead of from a blank slate.
  const hydrateFromPrep = useCallback((prep: any) => {
    if (!prep || typeof prep !== "object") return;
    try {
      const activityId = typeof prep.clientActivityContextId === "string" ? prep.clientActivityContextId : null;
      activityContextRef.current = activityId;
      setActivityContextId(activityId);
      setActivityContextSeen(typeof prep.clientActivityContextSeen === "string" ? prep.clientActivityContextSeen : null);
      if (typeof prep.brief === "string" && prep.brief) setBrief(prep.brief);
      if (typeof prep.role === "string") setRole(prep.role);
      if (typeof prep.callType === "string") setCallType(prep.callType);
      if (typeof prep.candidate === "string" && prep.candidate) {
        setCandidate(prep.candidate);
        candidateRef.current = prep.candidate;
      }
      if (typeof prep.character === "string") setCharacter(prep.character);
      if (Array.isArray(prep.suggestedComps)) {
        const list = prep.suggestedComps.filter(
          (x: any) => typeof x === "string"
        );
        setSuggestedComps(list);
        suggestedCompsRef.current = list;
      }
      focusBasisBriefRef.current =
        typeof prep.focusBasisBrief === "string" ? prep.focusBasisBrief : "";
      focusBasisEmailRef.current = typeof prep.focusBasisEmailContext === "string"
        ? prep.focusBasisEmailContext : "";
      if (Array.isArray(prep.selectedComps)) {
        const list = prep.selectedComps.filter(
          (x: any) => typeof x === "string"
        );
        setSelectedComps(list);
        selectedCompsRef.current = list;
      }
      if (Array.isArray(prep.goals)) {
        const g: { text: string; liked?: boolean }[] = [];
        for (const x of prep.goals) {
          if (typeof x === "string" && x.trim()) g.push({ text: x.trim() });
          else if (x && typeof x.text === "string" && x.text.trim())
            g.push({ text: x.text.trim(), liked: !!x.liked });
        }
        setGoals(g);
      }
      if (Array.isArray(prep.playbook)) {
        setPlaybook(
          prep.playbook.filter(
            (p: any) =>
              p && typeof p.label === "string" && typeof p.detail === "string"
          )
        );
      }
      if (prep.pitchKit && typeof prep.pitchKit === "object")
        setPitchKit(prep.pitchKit);
      if (prep.battlecard && typeof prep.battlecard === "object") setBattlecard(prep.battlecard);
      if (typeof prep.clientEmailCtx === "string") { setClientEmailCtx(prep.clientEmailCtx); clientEmailCtxRef.current = prep.clientEmailCtx; }
      if (prep.salesScript && typeof prep.salesScript === "object")
        setSalesScript(prep.salesScript);
      if (Array.isArray(prep.privateNotes)) {
        setPrivateNotes(
          prep.privateNotes.filter((x: any) => typeof x === "string" && x.trim())
        );
      }
      if (Array.isArray(prep.openingQuestions) && prep.openingQuestions.length) {
        const cards: Suggestion[] = prep.openingQuestions.map((item: any) => ({
          id: ++suggestIdRef.current,
          text: typeof item === "string" ? item : item.text || item.q || "",
          why: typeof item === "string" ? "" : item.why || "",
          followup: "",
          at: timeNow(),
          pending: false,
          kind: "opening" as const,
          pinned: false,
        }));
        setSuggestions((prev) => [
          ...prev.filter((s) => s.kind !== "opening"),
          ...cards.reverse(),
        ]);
      }
      if (prep.planStage === "full" || prep.planStage === "focus") {
        setPlanStage(prep.planStage);
      }
      setStatus("loaded your saved prep - pick up where you left off");
    } catch {
      /* ignore a malformed snapshot */
    }
  }, []);

  const salesPlan = useSalesCallPlan({
    room, companyId: linkedCompany?.id || null, upcomingId, live: callLive, ended,
    workstreamId: linkedWorkstream?.id || null,
    ready: !intentLoading,
    prep: { brief, role, callType, candidate, character, suggestedComps, selectedComps, goals, privateNotes, playbook, pitchKit, salesScript, battlecard, planStage, clientEmailCtx },
    transcript: lines.map(l => `${lineSpeakerLabel(l, "Candidate")}: ${l.text}`).join("\n"),
    hydrate: hydrateFromPrep,
  });
  const expandedSalesSessionRef = useRef("");
  useEffect(() => {
    if (callLive && lines.length > 0 && expandedSalesSessionRef.current !== room) {
      expandedSalesSessionRef.current = room;
      setCueFull(true);
    }
  }, [callLive, lines.length, room]);
  const productScriptPanel = (live = false) => <SalesScriptPanel
    scriptVersion={salesPlan.scriptVersion} products={salesPlan.products} onChange={salesPlan.choose} stage={salesPlan.stage}
    onStage={salesPlan.setStage} status={salesPlan.status} ready={salesPlan.ready}
    improvement={salesPlan.improvement} onRetry={salesPlan.retry} live={live}
    pitch={salesScript} contextKey={adamPitchContextKey({ upcomingId, companyId: linkedCompany?.id, workstreamId: linkedWorkstream?.id })}
    preparing={prepping || intentLoading || callEntryState !== "ready"}
    onPrepare={() => void prep(suggestedComps.length ? "refocus" : "focus")}
  />;

  const confirmMeetingLead = useCallback(async (email: string) => {
    const callId = upcomingIdRef.current;
    if (!callId || callLiveRef.current) return;
    setLeadSaving(true);
    prepHydratedRef.current = false;
    let confirmed = false;
    try {
      // Preserve words entered in this tab before changing the person.
      if (intentEditedRef.current) {
        await crmFetch(`/api/crm/upcoming/${callId}`, { method: "PATCH", body: JSON.stringify({ intent: brief, intentSource: "manual" }) });
      }
      const saved = await crmFetch<{ ok: boolean; notice: string }>(`/api/crm/upcoming/${callId}/lead`, {
        method: "POST", body: JSON.stringify({ leadEmail: email }),
      });
      if (!saved.ok) throw crmConfirmationError({
        url: `/api/crm/upcoming/${callId}/lead`,
        method: "POST",
        reason: "The meeting lead save could not be confirmed. Reopen prep to check the saved person before making another change",
      });
      confirmed = true;
      const { call } = await crmFetch<{ call: any }>(`/api/crm/upcoming/${callId}`);
      if (upcomingIdRef.current !== callId || !call) throw new Error("The call changed. Reopen its prep.");
      setMeetingLead(call);
      linkedWorkstreamRef.current = call.workstream || null;
      setLinkedWorkstream(call.workstream || null);
      setWorkstreamChoices(call.workstreamChoices || []);
      const person = call.primaryAttendee;
      candidateRef.current = person?.name || "";
      setCandidate(person?.name || "");
      setContactEmail(person?.email || "");
      if (person?.email !== meetingLead?.primaryAttendee?.email) {
        setBackground(""); backgroundRef.current = "";
        setClientEmailCtx(""); clientEmailCtxRef.current = "";
        emailEditedRef.current = false;
        setEmailCtxUpdatedAt(null);
        setPublicLink(websiteFromEmail(person?.email || "") || "");
        setSuggestions(previous => previous.filter(item => item.kind !== "opening"));
        setPlanStage("none");
        setPrepContextChanged(true);
        if (!intentEditedRef.current) setBrief(call.intent || "");
      }
      hydrateFromPrep({ ...call.prep, privateNotes });
      setPrepIdentityNotice(saved.notice);
      try {
        await refreshPrepContext(call);
        setPrepIdentityNotice(saved.notice);
      } catch {
        setPrepIdentityNotice(`${saved.notice} The matching email could not be refreshed. Your lead is saved. Check the email connection before rebuilding focus.`);
      }
    } catch (error: any) {
      setPrepIdentityNotice(confirmed
        ? "Your lead was saved, but the updated prep could not be loaded. Keep your notes and reopen this call."
        : error?.message || "The lead save could not be confirmed. Keep your notes and reopen prep to check it.");
    } finally {
      prepHydratedRef.current = true;
      setLeadSaving(false);
    }
  }, [brief, privateNotes, meetingLead, hydrateFromPrep, refreshPrepContext]);

  useEffect(() => {
    const updated = (event: Event) => {
      const receipt = (event as CustomEvent).detail;
      if (receipt?.callId !== upcomingIdRef.current || !receipt?.contextId) return;
      activityContextRef.current = receipt.contextId;
      setActivityContextId(receipt.contextId);
    };
    // Returning from Notifications in another tab must also notice the change.
    const refreshMarker = () => {
      if (!upcomingIdRef.current || callLiveRef.current) return;
      crmFetch<{ call?: { prep?: { clientActivityContextId?: string } } }>(`/api/crm/upcoming/${upcomingIdRef.current}`)
        .then(result => {
          const marker = result.call?.prep?.clientActivityContextId;
          if (marker) { activityContextRef.current = marker; setActivityContextId(marker); }
        }).catch(() => {});
    };
    window.addEventListener("lc:client-activity-updated", updated);
    window.addEventListener("focus", refreshMarker);
    return () => {
      window.removeEventListener("lc:client-activity-updated", updated);
      window.removeEventListener("focus", refreshMarker);
    };
  }, []);

  // A confirmed Brain action can change this call while its prep screen is
  // already open. Apply the canonical row returned by that action immediately
  // so the new focus appears without a reload and local autosave uses it.
  useEffect(() => {
    const receiveUpdatedCall = (event: Event) => {
      const call = (event as CustomEvent<{ call?: any }>).detail?.call;
      if (!call?.id || call.id !== upcomingIdRef.current) return;
      if (typeof call.intent === "string") setBrief(call.intent);
      hydrateFromPrep(call.prep);
    };
    window.addEventListener("lc:upcoming-call-updated", receiveUpdatedCall);
    return () =>
      window.removeEventListener("lc:upcoming-call-updated", receiveUpdatedCall);
  }, [hydrateFromPrep]);

  // Preload from a scheduled (upcoming) call:
  // /call?company=&companyName=&intent=&meetingUrl=&upcoming=  -> link the client,
  // fill the intent, set up the meeting link, and reload any saved prep plan so
  // the user lands ready.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const p = new URLSearchParams(window.location.search);
    const cid = p.get("company");
    const cname = p.get("companyName");
    const intent = p.get("intent");
    const url = p.get("meetingUrl");
    const upcoming = p.get("upcoming");
    const launch = p.get("launch") === "1";
    if (launch) {
      // A launch URL is never sufficient on its own. Only a fresh, exact
      // session marker written by the user's Start click may auto-start a bot.
      if (upcoming && url && consumeArmedCallLaunch(upcoming, url)) {
        setLaunchRequested(true);
      }
      // Consume the flag in the address bar too. A refresh must never start a
      // second transcriber or incur another call charge.
      p.delete("launch");
      const cleanQuery = p.toString();
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${cleanQuery ? `?${cleanQuery}` : ""}${window.location.hash}`
      );
    }
    // For a scheduled call the verified row is authoritative. Old bookmarks
    // may still carry the company/intent from before a corrected calendar link.
    if (cid && cname && !upcoming) handleLinkCompany({ id: cid, name: cname });
    if (intent && !upcoming) setBrief(intent);
    if (url) {
      setMeetingUrl(url);
      setSource("meet");
    }
    if (upcoming) {
      setIntentLoading(true);
      upcomingIdRef.current = upcoming;
      setUpcomingId(upcoming);
      (async () => {
        try {
          const { call } = await crmFetch<{ call: any }>(
            `/api/crm/upcoming/${upcoming}`
          );
          if (!call || call.id !== upcoming) {
            throw new Error("This scheduled call could not be verified. Reopen it from your calls list.");
          }
          const occurrenceRoom = scheduledCallSessionId(upcoming, call.scheduled_at);
          if (!occurrenceRoom) throw new Error("This meeting's scheduled time could not be verified. Reopen it from your calls list.");
          // Completion can lag behind a provider-ended unattended call. Check
          // its own saved status before doing any new email/AI preparation.
          if (Date.parse(call.scheduled_at) <= Date.now() || call.completed_at) {
            const result = await fetch(`/api/interview/summary-status?sessionId=${encodeURIComponent(occurrenceRoom)}`, {
              cache: "no-store", signal: AbortSignal.timeout(10000),
            }).then(response => response.ok ? response.json() : null).catch(() => null);
            if (result?.state === "ready" && result.summaryId) {
              router.replace(`/crm/calls/${encodeURIComponent(result.summaryId)}`);
              return;
            }
            const canRestart = result?.phase === "empty" && !!result.restartUpcomingId && result.restartUpcomingId === upcoming;
            setRestartNotetaker(canRestart);
            if (["finalising", "summarising", "retrying"].includes(result?.phase) ||
                (result?.phase === "empty" && !canRestart) ||
                (result?.phase === "attention" && (result?.endedAt || result?.attempts > 0)) ||
                (call.completed_at && (result?.hasTranscript || result?.attempts > 0))) {
              router.replace(`/crm/calls/processing?sessionId=${encodeURIComponent(occurrenceRoom)}`);
              return;
            }
          }
          setRoom(occurrenceRoom);
          if (call) {
            if (call?.company_id && call?.company && !linkedCompanyRef.current) {
              handleLinkCompany({ id: call.company_id, name: call.company });
            }
            if (call?.workstream?.id) {
              const thread = {
                id: String(call.workstream.id),
                name: String(call.workstream.name || "Workstream"),
                departmentName:
                  typeof call.workstream.departmentName === "string"
                    ? call.workstream.departmentName
                    : null,
                purpose:
                  typeof call.workstream.purpose === "string"
                    ? call.workstream.purpose
                    : "",
              };
              linkedWorkstreamRef.current = thread;
              setLinkedWorkstream(thread);
            }
            if (Array.isArray(call?.workstreamChoices)) {
              setWorkstreamChoices(
                call.workstreamChoices.map((thread: any) => ({
                  id: String(thread.id),
                  name: String(thread.name || "Workstream"),
                  departmentName:
                    typeof thread.departmentName === "string"
                      ? thread.departmentName
                      : null,
                  purpose:
                    typeof thread.purpose === "string" ? thread.purpose : "",
                }))
              );
            }
            hydrateFromPrep(call?.prep);
            setMeetingLead(call && Array.isArray(call.leadChoices) ? call : null);
            if (call?.needsLeadConfirmation) setPrepIdentityNotice("Choose the lead for this meeting or enter your own intent. Supporting invitees will not set the agenda.");
            // Reload any saved people-research so the brief and its focus
            // influence survive without spending on the search again.
            if (call?.research?.background) {
              const savedBackground = cleanResearchBackground(
                call.research.background
              );
              setBackground(savedBackground);
              backgroundRef.current = savedBackground;
            }
            // The API resolves the meeting's lead person without trusting
            // attendee order. The local fallback applies the same conservative
            // rule for an older response during a rolling deployment.
            const hasServerLeadDecision = Object.prototype.hasOwnProperty.call(
              call || {},
              "primaryAttendee"
            );
            const guest = hasServerLeadDecision
              ? (call as any).primaryAttendee
              : pickPrimaryAttendee((call as any)?.attendees, {
                  title: (call as any)?.title,
                  internalDomains: [
                    "ai13.com",
                    "interviewa.com",
                    "schoolofcoding.co.uk",
                  ],
                });
            if (guest) {
              if (!candidateRef.current) {
                candidateRef.current = guest.name;
                setCandidate(guest.name);
              }
              setContactEmail((prev) => prev || guest.email);
              const site = websiteFromEmail(guest.email);
              if (site) setPublicLink((prev) => (prev.trim() ? prev : site));
            } else {
              // No guest list at all: pull the name and company off the title so
              // the screen still isn't blank and Research person has something to
              // go on. No email here, so there is no domain to auto-research.
              const fromTitle = guestFromTitle((call as any)?.title);
              if (fromTitle?.name && !candidateRef.current) {
                candidateRef.current = fromTitle.name;
                setCandidate(fromTitle.name);
              }
              if (fromTitle?.company) {
                titleCompanyRef.current = fromTitle.company;
                setTitleCompany(fromTitle.company);
              }
            }
            if (typeof call?.intent === "string" && call.intent.trim()) {
              const it = call.intent.trim();
              if (!intentEditedRef.current) setBrief(it);
            }
            // Attach the actual meeting before any email/AI preparation work.
            // A running automatic capture must not wait for a new intent draft.
            const mUrl =
              typeof call?.meeting_url === "string" ? call.meeting_url.trim() : "";
            // The verified event, not an old link in the address bar, owns the
            // destination. A removed meeting link must not launch the old one.
            setMeetingUrl(mUrl);
            setSource(mUrl ? "meet" : "inapp");
            setCallEntryState("ready");
            // Saved focus does not freeze the relationship. Always check the
            // exact guest's latest mail before updating the generated intent.
            let refreshedIntent = "";
            if (call?.company_id || call?.needsLeadConfirmation || call?.source === "google") {
              try {
                refreshedIntent = (await refreshPrepContext({ ...call, id: upcoming, primaryAttendee: guest }))?.intent || "";
              } catch (error: any) {
                setEmailPullNote(error?.message || "Latest email could not be checked. Rebuild focus to retry.");
              }
            }
            // FIRST-MEETING INTENT HELP. Draft a useful starting intent from the
            // saved meeting identity and any already-cached background. Public
            // research stays manual so opening Prep never spends research tokens
            // or trusts an unconfirmed person match.
            const ft = guestFromTitle((call as any)?.title);
            const autoCompany = String(
              (call as any)?.company || titleCompanyRef.current || ft?.company || ""
            ).trim();
            const autoPerson = String(
              guest?.name || candidateRef.current || ft?.name || ""
            ).trim();
            const hasIntent =
              !!refreshedIntent || !!(intent && intent.trim()) ||
              !!(call?.intent && String(call.intent).trim());
            if (
              !autoHelpedRef.current &&
              !call?.company_id &&
              !call?.needsLeadConfirmation &&
              !hasIntent &&
              !call?.prep &&
              (autoCompany || autoPerson)
            ) {
              autoHelpedRef.current = true;
              await (async () => {
                try {
                  const r2 = await fetch("/api/interview/first-meeting-intent", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      company: autoCompany || undefined,
                      person: autoPerson || undefined,
                      title: (call as any)?.title || undefined,
                      background: backgroundRef.current || undefined,
                    }),
                  });
                  const d2 = await r2.json();
                  if (r2.ok && typeof d2.intent === "string" && d2.intent.trim()) {
                    const it2 = d2.intent.trim();
                    setBrief((prev) => (prev.trim() ? prev : it2));
                    if (upcomingIdRef.current) {
                      crmFetch<{ ok: boolean; call: { intent: string | null } }>(
                        `/api/crm/upcoming/${upcomingIdRef.current}`, {
                        method: "PATCH",
                        body: JSON.stringify({
                          intent: it2,
                          intentSource: "generated",
                        }),
                      })
                        .then((saved) => {
                          if (!saved.ok || saved.call?.intent !== it2)
                            throw crmConfirmationError({
                              url: `/api/crm/upcoming/${upcomingIdRef.current}`,
                              method: "PATCH",
                              reason: "LiveCoach returned different call intent from the text saved",
                            });
                        })
                        .catch(() =>
                          setStatus(
                            "intent created, but it did not save to the scheduled call"
                          )
                        );
                    }
                  }
                } catch {
                  /* best-effort intent draft */
                }
              })();
            }
          }
        } catch (error: any) {
          setCallEntryState("unavailable");
          setStatus(
            error?.message ||
              "Scheduled call context could not be loaded. Refresh the prep screen and try once more."
          );
        } finally {
          setIntentLoading(false);
          // Only allow auto-save once any existing plan has been reloaded.
          prepHydratedRef.current = true;
        }
      })();
    } else {
      setCallEntryState("ready");
      setIntentLoading(false);
      prepHydratedRef.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-save the prep plan against the scheduled call it was opened from, so
  // building it in advance survives leaving the page. Debounced, and only while
  // prepping (once the call is live the prep is finalised). Skips saving when
  // nothing has changed.
  useEffect(() => {
    if (!upcomingIdRef.current || !prepHydratedRef.current) return;
    if (callLiveRef.current || planStage === "none" || intentLoading || prepping || leadSaving) return;
    const openingQuestions = suggestions
      .filter((s) => s.kind === "opening")
      .map((s) => ({ text: s.text, why: s.why }));
    const snapshot = {
      version: 1,
      leadSelectionVersion: meetingLead?.leadSelectionVersion || null,
      brief,
      role,
      callType,
      candidate,
      character,
      suggestedComps,
      selectedComps,
      goals,
      playbook,
      pitchKit,
      salesScript,
      privateNotes,
      openingQuestions,
      planStage,
      focusBasisBrief: focusBasisBriefRef.current,
      focusBasisEmailContext: focusBasisEmailRef.current,
      clientActivityContextSeen: activityContextSeen,
    };
    const sig = JSON.stringify(snapshot);
    if (sig === lastPrepSigRef.current) return;
    const t = setTimeout(() => {
      crmFetch<{ ok: boolean; call: { prep: any; prepped: boolean; intent: string | null } }>(
        `/api/crm/upcoming/${upcomingIdRef.current}`, {
        method: "PATCH",
        // Saving a plan against the call also marks it prepped, so the Upcoming
        // list shows a solid "prepped" button. It STAYS on the list (prepped is
        // not a hide condition) until the call is completed or its time passes.
        body: JSON.stringify({
          prep: { ...snapshot, savedAt: new Date().toISOString() },
          prepped: true,
          intent: brief,
          intentSource: intentEditedRef.current ? "manual" : undefined,
        }),
      })
        .then((saved) => {
          if (!saved.ok || !saved.call?.prep)
            throw crmConfirmationError({
              url: `/api/crm/upcoming/${upcomingIdRef.current}`,
              method: "PATCH",
              reason: "LiveCoach did not confirm that the call preparation was saved",
            });
          lastPrepSigRef.current = sig;
        })
        .catch((error: any) =>
          setStatus(
            error?.message || "The preparation save could not be confirmed. Keep your notes and reopen this call to check the saved lead and intent."
          )
        );
    }, 1200);
    return () => clearTimeout(t);
  }, [
    intentLoading,
    leadSaving,
    meetingLead,
    prepping,
    brief,
    role,
    callType,
    candidate,
    character,
    suggestedComps,
    selectedComps,
    goals,
    playbook,
    pitchKit,
    salesScript,
    privateNotes,
    planStage,
    suggestions,
    activityContextSeen,
  ]);
  useEffect(() => {
    selectedCompsRef.current = selectedComps;
  }, [selectedComps]);
  useEffect(() => {
    suggestedCompsRef.current = suggestedComps;
  }, [suggestedComps]);
  useEffect(() => {
    callTypeRef.current = callType;
  }, [callType]);
  useEffect(() => {
    callLiveRef.current = callLive;
    if (callLive && !callStartedAtRef.current) callStartedAtRef.current = Date.now();
    if (callLive) setMeterOn(true);
  }, [callLive]);
  useEffect(() => {
    sourceRef.current = source;
  }, [source]);

  const botLink = origin ? `${origin}/candidate-bot/${room}` : "";

  const copy = async () => {
    if (joinLinkLoading) return;
    setJoinLinkLoading(true);
    try {
      let secureLink = joinLink;
      if (!secureLink) {
        const response = await fetch("/api/livekit/invite", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ room }),
        });
        const data = await response.json();
        if (!response.ok || !data?.joinUrl) {
          throw new Error(data?.error || "Could not create the secure call link");
        }
        secureLink = data.joinUrl;
        setJoinLink(secureLink);
      }
      await navigator.clipboard.writeText(secureLink);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (error: any) {
      setStatus(error?.message || "could not create the secure call link");
    } finally {
      setJoinLinkLoading(false);
    }
  };

  const onFinalTranscript = useCallback(
    (r: string, text: string, speaker?: string, historical = false) => {
      // Auto-start: the moment real speech is transcribed, the call has in
      // effect begun - so flip to the live cue view automatically (the manual
      // Go live button stays for when you want cues up before anyone speaks).
      // Guarded inside goLive so it only ever fires once.
      if (!historical && !callLiveRef.current && text && text.trim().length > 1) {
        goLiveRef.current(false);
      }
      // Keep the ref synchronous so terminal backfill can immediately queue the
      // complete transcript, without waiting for React's batched paint.
      {
        const prev = linesRef.current;
        const last = prev[prev.length - 1];
        let next: Line[];
        if (
          last &&
          last.role === r &&
          (last.speaker || "") === (speaker || "")
        ) {
          next = [...prev];
          next[next.length - 1] = {
            ...last,
            text: `${last.text} ${text}`.trim(),
          };
        } else {
          next = [...prev, { role: r, text, speaker }];
        }
        linesRef.current = next;
        setLines(next);
      }
    },
    []
  );

  const isDuplicate = (text: string) => {
    const n = normalise(text);
    if (!n) return true;
    const last = normalise(lastShownRef.current);
    if (last && (n === last || n.includes(last) || last.includes(n))) return true;
    return false;
  };

  // Never let an old request finish into a different call or an unmounted page.
  useEffect(() => () => {
    cueAbortRef.current?.abort();
  }, [room]);

  useEffect(() => {
    if (cueFull && focusCue?.id) {
      focusCueTargetRef.current?.scrollIntoView({
        block: "nearest", behavior: "smooth",
      });
    }
  }, [cueFull, focusCue?.id]);

  const requestLiveSuggestion = useCallback(async (force = false, requestedFocus?: string) => {
    if (inFlightRef.current || endRequestedRef.current) return;

    // Local to this invocation. Do not set selectedComps, reorder the focus,
    // rebuild the plan, or persist the one-off hint in call/prep state.
    let focus: string | null;
    try {
      focus = validateRequestedFocus(requestedFocus, suggestedCompsRef.current);
    } catch {
      setFocusCue({
        focus: requestedFocus || "",
        message: "That focus is no longer available. Choose a current focus and try again.",
        error: true,
      });
      return;
    }

    const labelled = linesRef.current
      .map((l) => `${lineSpeakerLabel(l, "Candidate")}: ${l.text}`)
      .join("\n");

    const interviewerTurns = linesRef.current.filter(
      (l) => l.role === "interviewer" || l.role === "teammate"
    );
    const askedQuestions = interviewerTurns.map((l) => l.text);
    const lastQuestion = interviewerTurns.length
      ? interviewerTurns[interviewerTurns.length - 1].text
      : "";

    const candidateTurns = linesRef.current.filter(
      (l) => l.role === "candidate"
    );
    const lastCandidate = candidateTurns.length
      ? candidateTurns[candidateTurns.length - 1]
      : null;
    // A deliberate focus tap can use the latest HOST/TEAM turn too, or the
    // saved plan before speech arrives. Automatic cues still wait for an answer.
    const latestTurn = focus ? linesRef.current.at(-1) : lastCandidate;
    const latest = latestTurn?.text.slice(-400) || (
      focus ? "No speech has been captured yet. Use the saved call plan." : ""
    );
    const latestSpeaker = latestTurn ? lineSpeakerLabel(latestTurn, "Candidate") : "";
    if (!focus && (!latest || latest.length < 8)) return;

    inFlightRef.current = true;
    setCueBusy(true);
    setRequestingFocus(focus);
    const id = ++suggestIdRef.current;
    if (focus) {
      setFocusCue({ id, focus, message: "Creating your focus question…" });
      if (cueGapTimerRef.current) clearTimeout(cueGapTimerRef.current);
    }
    setSuggestions((prev) => [
      ...prev,
      {
        id,
        text: "",
        why: "",
        followup: "",
        at: timeNow(),
        pending: true,
        kind: "live",
        pinned: false,
        ...(focus ? { requestedFocus: focus } : {}),
      },
    ]);

    // Abort a hung request so a mic-toggle renegotiation stall can't leave
    // inFlightRef stuck true and silently freeze all future cues.
    const controller = new AbortController();
    cueAbortRef.current = controller;
    let timedOut = false;
    const cueTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 25000);
    try {
      aiCallsRef.current += 1;
      const res = await fetch("/api/interview/suggest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          knowledgeContext: knowledgeRef.current,
          transcript: labelled.slice(-16000),
          latest,
          latestSpeaker,
          subjectName: candidateRef.current || null,
          role: roleRef.current || null,
          callType: callTypeRef.current,
          previousSuggestions: recentTextsRef.current.slice(0, 5),
          askedQuestions,
          lastQuestion,
          competencies: suggestedCompsRef.current.filter((c) =>
            selectedCompsRef.current.includes(c)
          ),
          goals: goalsRef.current.map((g) => g.text),
          privateNotes: privateNotesRef.current,
          playbook: playbookRef.current,
          planBrief: [planBriefRef.current, salesPlan.scriptRef.current.products.includes("adam") ? adamSalesScriptRef.current : adaptiveSalesScriptRef.current].filter(Boolean).join("\n\n"),
          salesProducts: salesPlan.scriptRef.current.products,
          scriptStage: salesPlan.scriptRef.current.stage,
          scriptVersion: salesPlan.scriptVersionRef?.current,
          allowHold: !force && !focus,
          ...(focus ? {
            requestedFocus: focus,
            focusAreas: [...suggestedCompsRef.current],
          } : {}),
        }),
      });
      if (!res.ok || !res.body) {
        throw new Error((await res.text()) || "Suggestion failed");
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let acc = "";
      const stripUsageTail = (x: string) =>
        x.replace(/\n?\|\|USAGE\|\|[\s\S]*$/, "");
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        acc += decoder.decode(value, { stream: true });
        if (controller.signal.aborted || endRequestedRef.current) return;
        const { ask, why, followup, listenFor, ifYes, ifNo } = splitCue(
          stripUsageTail(acc)
        );
        setSuggestions((prev) =>
          prev.map((s) =>
            s.id === id
              ? { ...s, text: ask, why, followup, listenFor, ifYes, ifNo }
              : s
          )
        );
      }
      if (controller.signal.aborted || endRequestedRef.current) return;
      // Bank the exact token usage appended to the stream.
      const um = acc.match(/\|\|USAGE\|\|([\s\S]*?)\|\|ENDUSAGE\|\|/);
      if (um) {
        try {
          const parsed = JSON.parse(um[1]);
          if (parsed?.usage)
            aiUsdRef.current += usageCostUSD(
              parsed.model === "pro" ? "pro" : "live",
              parsed.usage
            );
        } catch {
          /* ignore */
        }
      }
      const { ask, why, followup, listenFor, ifYes, ifNo } = splitCue(
        stripUsageTail(acc)
      );
      const isHold = ask.toUpperCase() === "HOLD";
      if (isHold || isDuplicate(ask)) {
        setSuggestions((prev) => prev.filter((s) => s.id !== id));
        if (focus) setFocusCue({
          focus,
          message: "No fresh question came back. Tap the focus to try again.",
          error: true,
        });
      } else {
        lastShownRef.current = ask;
        recentTextsRef.current = [ask, ...recentTextsRef.current].slice(0, 8);
        setSuggestions((prev) =>
          prev.map((s) =>
            s.id === id
              ? {
                  ...s,
                  text: ask,
                  why,
                  followup,
                  listenFor,
                  ifYes,
                  ifNo,
                  pending: false,
                }
              : s
          )
        );
        if (focus) setFocusCue({
          id, focus,
          message: "Focus question added. Your main call direction is unchanged.",
        });
      }
    } catch (e: any) {
      if (focus) {
        setSuggestions((prev) => prev.filter((s) => s.id !== id));
        if (!controller.signal.aborted || timedOut) {
          setFocusCue({
            focus,
            message: timedOut
              ? "That took too long. Tap the focus to try again. Your plan is unchanged."
              : "Could not create the focus question. Tap it to try again. Your plan is unchanged.",
            error: true,
          });
        }
        return;
      }
      if (controller.signal.aborted && !timedOut) return;
      setSuggestions((prev) =>
        prev.map((s) =>
          s.id === id ? { ...s, text: `! ${e.message}`, pending: false } : s
        )
      );
    } finally {
      clearTimeout(cueTimer);
      if (controller.signal.aborted && !timedOut) {
        setSuggestions((prev) => prev.filter((s) => s.id !== id));
        if (focus) setFocusCue(null);
      }
      inFlightRef.current = false;
      cueAbortRef.current = null;
      setCueBusy(false);
      setRequestingFocus(null);
      if (focus) lastCueAtRef.current = Date.now();
    }
  }, []);

  // Update the running summary from the conversation so far - themed bullets,
  // incremental. Runs on a light cadence (see handleCandidateTurnEnd), off the
  // cue's critical path, and guards against overlapping calls.
  const updateRunningSummary = useCallback(async () => {
    if (summaryInFlightRef.current) return;
    const labelled = linesRef.current
      .map((l) => `${lineSpeakerLabel(l, personLabelRef.current)}: ${l.text}`)
      .join("\n");
    if (!labelled.trim()) return;
    summaryInFlightRef.current = true;
    setSummaryUpdating(true);
    // Abort a hung request so a stalled fetch (e.g. during a mute toggle's mic
    // renegotiation) can't leave summaryInFlightRef stuck and freeze updates.
    const controller = new AbortController();
    const sumTimer = setTimeout(() => controller.abort(), 20000);
    try {
      aiCallsRef.current += 1;
      const res = await fetch("/api/interview/running-summary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          // A TRAILING WINDOW, not the whole call. This fires every couple of
          // candidate turns, so sending the full transcript each time made the
          // cost of this lane grow with the SQUARE of call length: a two hour
          // call paid roughly four times what it should. The bullets we send
          // as previousBullets already carry everything said earlier, so the
          // model only needs the recent exchange to fold in what is new.
          // Wider than the cue lane's 2400 because this one runs less often
          // and has to catch a whole exchange, not just the last answer.
          transcript: labelled.slice(-4000),
          previousBullets: bulletsRef.current,
          focusAreas: suggestedCompsRef.current,
          role: roleRef.current || null,
        }),
      });
      const data = await res.json();
      addUsageToRef(aiUsdRef, res);
      if (res.ok) {
        const next = {
          context: Array.isArray(data.context) ? data.context : [],
          signals: Array.isArray(data.signals) ? data.signals : [],
          concerns: Array.isArray(data.concerns) ? data.concerns : [],
        };
        bulletsRef.current = next;
        setBullets(next);
        if (data.coverage && typeof data.coverage === "object") {
          // Map the model's keys back to the exact focus labels, then MERGE by
          // keeping the best score seen so far. A later cycle that rewords keys
          // or drops a focus can no longer snap a covered focus back to 0%.
          const mapped = mapCoverageToFocus(
            data.coverage as Record<string, number>,
            suggestedCompsRef.current
          );
          setCoverage((prev) => {
            const merged: Record<string, number> = { ...prev };
            for (const [k, v] of Object.entries(mapped)) {
              merged[k] = Math.max(merged[k] ?? 0, v);
            }
            return merged;
          });
        }
      }
    } catch (e) {
      console.error("Running summary failed:", e);
    } finally {
      clearTimeout(sumTimer);
      summaryInFlightRef.current = false;
      setSummaryUpdating(false);
    }
  }, []);

  // ADVISOR LANE (pro). Every ~30s a Terra pass offers the single best thing
  // to SAY - a technical point, example, accurate analogy, or genuine quote -
  // not a question. Only fires when there's new discussion; HOLDs are dropped.
  const requestInsight = useCallback(async () => {
    if (insightInFlightRef.current) return;
    const lines = linesRef.current;
    if (lines.length < 2 || lines.length <= lastInsightLenRef.current) return;

    const labelled = lines
      .map((l) => `${lineSpeakerLabel(l, personLabelRef.current)}: ${l.text}`)
      .join("\n")
      .slice(-16000);
    if (!labelled.trim()) return;

    insightInFlightRef.current = true;
    lastInsightLenRef.current = lines.length;
    const id = ++suggestIdRef.current;
    setSuggestions((prev) => [
      ...prev,
      {
        id,
        text: "",
        why: "",
        followup: "",
        at: timeNow(),
        pending: true,
        kind: "insight",
        pinned: false,
      },
    ]);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      insightCallsRef.current += 1;
      const res = await fetch("/api/interview/insight", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          knowledgeContext: knowledgeRef.current,
          transcript: labelled,
          role: roleRef.current || null,
          subjectName: candidateRef.current || null,
          recentInsights: recentInsightsRef.current.slice(0, 5),
          competencies: suggestedCompsRef.current.filter((c) =>
            selectedCompsRef.current.includes(c)
          ),
          goals: goalsRef.current.map((g) => g.text),
          privateNotes: privateNotesRef.current,
          playbook: playbookRef.current,
          planBrief: [planBriefRef.current, salesPlan.scriptRef.current.products.includes("adam") ? adamSalesScriptRef.current : adaptiveSalesScriptRef.current].filter(Boolean).join("\n\n"),
          salesProducts: salesPlan.scriptRef.current.products,
          scriptStage: salesPlan.scriptRef.current.stage,
          scriptVersion: salesPlan.scriptVersionRef?.current,
        }),
      });
      addUsageToRef(aiUsdRef, res);
      const text = (await res.text()).trim();
      const { ask, why } = splitCue(text);
      if (!ask || ask.toUpperCase() === "HOLD") {
        setSuggestions((prev) => prev.filter((s) => s.id !== id));
      } else {
        recentInsightsRef.current = [ask, ...recentInsightsRef.current].slice(
          0,
          6
        );
        setSuggestions((prev) =>
          prev.map((s) =>
            s.id === id ? { ...s, text: ask, why, pending: false } : s
          )
        );
      }
    } catch {
      setSuggestions((prev) => prev.filter((s) => s.id !== id));
    } finally {
      clearTimeout(timer);
      insightInFlightRef.current = false;
    }
  }, []);

  // Advisor lane: one Terra pass every ~30s while the call is live AND the
  // smart-insights switch is on (off by call when you don't want the pro cost).
  useEffect(() => {
    if (!callLive || !insightsOn || coachingPaused) return;
    // Cadence is user-dialled (fast 9s / medium 30s / slow 60s). Defaults to
    // slow so the advisor only chimes in occasionally. It still self-censors via
    // HOLD. Changing the speed re-arms the interval (insightSpeed is a dep).
    const id = setInterval(() => {
      requestInsight();
    }, SPEEDS[insightSpeed]);
    return () => clearInterval(id);
  }, [callLive, insightsOn, coachingPaused, requestInsight, insightSpeed]);

  // Fires on every candidate turn-end: always request a live cue, and update
  // the running summary on a LIGHT cadence (first turn, then every 2nd) so we
  // don't triple the live model load.
  const lastObjectionCueAtRef = useRef(0);
  const handleCandidateTurnEnd = useCallback(() => {
    // Pace the cues to the user's chosen speed (fast 9s / medium 30s / slow
    // 60s). You can also tap "Cue me" for one on demand. Rapid turns coalesce
    // into a single, well-timed cue built from the latest context.
    if (!coachingPausedRef.current) {
      const latestProspect = [...linesRef.current].reverse().find(line => line.role === "candidate");
      if (salesPlan.scriptRef.current.products.length && latestProspect && isSpokenObjection(latestProspect.text) && Date.now() - lastObjectionCueAtRef.current >= 8000) {
        lastObjectionCueAtRef.current = Date.now();
        void requestInsight();
      }
      const MIN_CUE_GAP_MS = cueGapMsRef.current;
      const now = Date.now();
      const since = now - lastCueAtRef.current;
      if (since >= MIN_CUE_GAP_MS) {
        lastCueAtRef.current = now;
        requestLiveSuggestion();
      } else {
        if (cueGapTimerRef.current) clearTimeout(cueGapTimerRef.current);
        cueGapTimerRef.current = setTimeout(() => {
          if (coachingPausedRef.current) return;
          lastCueAtRef.current = Date.now();
          requestLiveSuggestion();
        }, MIN_CUE_GAP_MS - since);
      }
    }
    turnsSinceSummaryRef.current += 1;
    const candCount = linesRef.current.filter(
      (l) => l.role === "candidate"
    ).length;
    if (candCount === 1 || turnsSinceSummaryRef.current >= 2) {
      turnsSinceSummaryRef.current = 0;
      updateRunningSummary();
    }
  }, [requestLiveSuggestion, updateRunningSummary, requestInsight]);

  // Changing the interview focus mid-call should re-cue immediately against the
  // conversation so far - so the new focus is reflected right where we are now,
  // not only on the next candidate turn. Debounced so toggling fires once.
  useEffect(() => {
    const hasCandidateTurn = linesRef.current.some(
      (l) => l.role === "candidate"
    );
    if (
      !hasCandidateTurn ||
      selectedComps.length === 0 ||
      coachingPausedRef.current
    )
      return;
    if (focusChangeTimerRef.current) clearTimeout(focusChangeTimerRef.current);
    focusChangeTimerRef.current = setTimeout(() => {
      requestLiveSuggestion();
    }, 600);
    return () => {
      if (focusChangeTimerRef.current) clearTimeout(focusChangeTimerRef.current);
    };
  }, [selectedComps, suggestedComps, requestLiveSuggestion]);

  const loadContext = useCallback(async () => {
    const res = await fetch("/api/interview/context", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: room,
        // Phase 2: if this call is linked to a client, pull their profile + past
        // call history into the plan's context automatically.
        companyId: linkedCompanyRef.current?.id || null,
        workstreamId: linkedWorkstreamRef.current?.id || null,
      }),
    });
    const ctx = await res.json();
    knowledgeRef.current = ctx.context || "";
    activityContextRef.current = ctx.clientActivityContextId || null;
    setActivityContextId(ctx.clientActivityContextId || null);
    const sources = Array.isArray(ctx.sources) ? ctx.sources : [];
    setLoadedDocs(sources);
    loadedDocsCountRef.current = sources.length;
    // If a focus already exists and there are now MORE documents than when it
    // was built, flag it so the user can rebuild the focus to fold them in.
    if (
      suggestedCompsRef.current.length > 0 &&
      sources.length > docsAtFocusRef.current
    ) {
      setNewDocFlag(true);
    }
    return knowledgeRef.current;
  }, [candidate]);

  // Intent-driven plan: brief (top priority) + CV/JD context -> ranked focus
  // areas + character profile + opening questions, in one call.
  const generatePlan = useCallback(async (mode: "focus" | "full" | "refocus", freshContext?: { intent: string; emailContext: string }) => {
    const planIntent = freshContext?.intent ?? brief;
    const planEmailContext = freshContext?.emailContext ?? clientEmailCtx;
    const resetStaleFocus =
      mode === "refocus" &&
      (focusBasisBriefRef.current.trim() !== planIntent.trim() ||
       focusBasisEmailRef.current.trim() !== planEmailContext.trim());
    aiCallsRef.current += 1;
    const planBody = JSON.stringify({
        brief: planIntent || null,
        role: role || null,
        salesProducts: salesPlan.scriptRef.current.products,
        // The linked client, so the planner can tell an INTERNAL board/strategy
        // call (people named in the brief are the topic) from a client call.
        companyId: linkedCompanyRef.current?.id || null,
        workstreamId: linkedWorkstreamRef.current?.id || null,
        // Only the full build is built AROUND the locked focus. focus/refocus
        // derive a fresh list, so don't pin the existing one.
        focusAreas: mode === "full" ? suggestedCompsRef.current : [],
        focusOnly: mode !== "full",
        // A scheduled-call focus is saved inside the planner request itself.
        // React may unmount when the user changes screens, so a later browser
        // autosave cannot be the only place the completed focus is persisted.
        upcomingId: upcomingIdRef.current || null,
        focusBuildMode: mode,
        replaceFocus: resetStaleFocus,
        selectedFocus: selectedCompsRef.current,
        planStage,
        leadSelectionVersion: meetingLead?.leadSelectionVersion || null,
        intentSource: intentEditedRef.current ? "manual" : undefined,
        intentVersion: meetingLead?.intentVersion || null,
        focusBasisEmailContext: planEmailContext,
        clientActivityContextSeen: activityContextRef.current,
        // refocus passes the current list so the model reconciles against it
        // (dedupes by meaning + upgrades in place) instead of deriving blind.
        existingFocus:
          mode === "refocus" && !resetStaleFocus
            ? suggestedCompsRef.current
            : undefined,
        // The name you've corrected is AUTHORITATIVE - send it so the model uses
        // that exact spelling in the focus labels/read instead of the document's.
        subjectName: candidateRef.current || null,
        knowledgeContext: [
          knowledgeRef.current,
          planEmailContext?.trim()
            ? `EMAIL CONTEXT (the email thread with this client so far - this is where most of the relationship has happened before this call; treat as primary substance):\n${planEmailContext.trim()}`
            : "",
          backgroundRef.current
            ? `PUBLIC PAGE RESEARCH (about the person / company):\n${backgroundRef.current}`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      });
    const keepFocusAlive =
      mode !== "full" &&
      new TextEncoder().encode(planBody).byteLength <= 60 * 1024;
    const res = await fetch("/api/interview/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // Let a focus request finish reaching the server during navigation. The
      // browser caps keepalive bodies, so oversized manual briefs use ordinary
      // fetch rather than failing before the server can accept the build.
      keepalive: keepFocusAlive,
      body: planBody,
    });
    addUsageToRef(aiUsdRef, res);
    // Be tolerant of a non-JSON body. If the planner is killed by the platform
    // time cap it returns an HTML/text error page ("An error occurred..."),
    // and a raw res.json() would throw "Unexpected token 'A'". Read text first,
    // parse defensively, and surface a clear, actionable message instead.
    const rawBody = await res.text();
    let data: any = {};
    try {
      data = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      throw new Error("the planner ran long - hit build again");
    }
    if (!res.ok) throw new Error(data.error || "Failed to build plan");

    const focus: string[] = Array.isArray(data.focusAreas)
      ? data.focusAreas
      : [];
    const persistedFocus: string[] = Array.isArray(data.persistedFocus)
      ? data.persistedFocus
      : [];
    const persistedSelectedFocus: string[] = Array.isArray(
      data.persistedSelectedFocus
    )
      ? data.persistedSelectedFocus
      : persistedFocus;
    let refocusAdded = 0;
    let refocusUpgraded = 0;
    if (data.persisted === true && persistedFocus.length > 0) {
      // Use the exact lists confirmed by the server. This keeps the visible
      // page and the version that will reload later identical.
      setSuggestedComps(persistedFocus);
      setSelectedComps(persistedSelectedFocus);
      refocusAdded = Number(data.added) || 0;
      refocusUpgraded = Number(data.upgraded) || 0;
    } else if (mode === "refocus" && resetStaleFocus) {
      // Re-deriving from a changed intent is a replacement, not a merge. This
      // prevents one person's focus surviving into another person's call.
      setSuggestedComps(focus.slice(0, 12));
      setSelectedComps(focus.slice(0, 12));
      refocusAdded = focus.length;
    } else if (mode === "refocus") {
      // Rebuild focus reconciles against the existing list (the route deduped by
      // meaning): apply in-place UPGRADES (a clearly better wording of an
      // existing focus) and APPEND only genuinely new ADDITIONS. Hand-edits and
      // ranking survive; no near-duplicates get tacked on.
      const additions: string[] = Array.isArray(data.additions)
        ? data.additions
            .filter((x: any) => typeof x === "string" && x.trim())
            .map((x: string) => x.trim())
        : [];
      const upgrades: { from: string; to: string }[] = Array.isArray(
        data.upgrades
      )
        ? data.upgrades
            .filter(
              (u: any) =>
                u &&
                typeof u.from === "string" &&
                typeof u.to === "string" &&
                u.from.trim() &&
                u.to.trim()
            )
            .map((u: any) => ({ from: String(u.from).trim(), to: String(u.to).trim() }))
        : [];
      const applyUpgrade = (label: string) => {
        const u = upgrades.find(
          (x) => x.from.toLowerCase().trim() === label.toLowerCase().trim()
        );
        return u ? u.to : label;
      };
      // Near-duplicate guard for focus labels. Exact-match dedup let through
      // pairs like "Partnership page build timeline and messaging" and
      // "Partnership page launch timeline confirmation" - the same topic, worded
      // differently. Treat two labels as the same focus when they share most of
      // the smaller one's meaningful words.
      const FOCUS_STOP = new Set([
        "the","a","an","and","or","of","to","for","in","on","with","at","by",
        "from","as","is","are","be","its","this","that","plus","via","into",
        "about","new","our","their","your",
      ]);
      const salientWords = (s: string) =>
        s
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, " ")
          .split(/\s+/)
          .filter((w) => w.length > 2 && !FOCUS_STOP.has(w));
      const nearDupFocus = (a: string, b: string) => {
        const A = new Set(salientWords(a));
        const B = new Set(salientWords(b));
        if (!A.size || !B.size) return false;
        let shared = 0;
        A.forEach((x) => {
          if (B.has(x)) shared++;
        });
        return shared >= 2 && shared / Math.min(A.size, B.size) >= 0.6;
      };
      const notDupOf = (cand: string, against: string[]) =>
        !against.some(
          (x) =>
            x.toLowerCase().trim() === cand.toLowerCase().trim() ||
            nearDupFocus(cand, x)
        );
      const mergeInto = (prev: string[]) => {
        const upgraded = prev.map(applyUpgrade);
        const kept: string[] = [];
        for (const a of additions) {
          if (notDupOf(a, [...upgraded, ...kept])) kept.push(a);
        }
        return [...upgraded, ...kept];
      };
      // Fallback for an older route that still returns a flat focusAreas list.
      const legacyMerge = (prev: string[]) => {
        const kept = [...prev];
        for (const f of focus) {
          if (notDupOf(f, kept)) kept.push(f);
        }
        return kept;
      };
      const reconciled = data.reconcile === true;
      refocusAdded = reconciled
        ? additions.length
        : focus.filter(
            (f) =>
              !suggestedCompsRef.current
                .map((p) => p.toLowerCase().trim())
                .includes(f.toLowerCase().trim())
          ).length;
      refocusUpgraded = reconciled ? upgrades.length : 0;
      setSuggestedComps((prev) =>
        (reconciled ? mergeInto(prev) : legacyMerge(prev)).slice(0, 12)
      );
      setSelectedComps((prev) =>
        reconciled ? mergeInto(prev) : legacyMerge(prev)
      );
    } else {
      // Lock the focus list once it exists: a regenerate only refreshes the
      // character + opening questions and must NOT touch the focus the user has
      // ranked/edited. Only seed it on the first build.
      setSuggestedComps((prev) => (prev.length > 0 ? prev : focus));
      setSelectedComps((prev) =>
        prev.length > 0 || suggestedCompsRef.current.length > 0 ? prev : focus
      );
    }
    setCharacter(typeof data.character === "string" ? data.character : "");
    if (typeof data.callType === "string") setCallType(data.callType);
    if (
      (mode === "focus" || mode === "refocus") &&
      (focus.length > 0 || persistedFocus.length > 0)
    ) {
      focusBasisBriefRef.current = planIntent;
      focusBasisEmailRef.current = planEmailContext;
      setPrepContextChanged(false);
    }
    // Whatever is in the name field is AUTHORITATIVE: only seed it from the
    // model when it's still empty. Use the live ref (not the stale closure
    // value) so a name you corrected is never overwritten on a rebuild.
    if (
      typeof data.subjectName === "string" &&
      data.subjectName.trim() &&
      !candidateRef.current.trim()
    ) {
      setCandidate(data.subjectName.trim());
    }

    if (data.salesScript || mode === "full") setSalesScript(data.salesScript || null);
    if (mode === "full") {
      setPitchKit(data.pitchKit || null);
      setPlaybook(
        Array.isArray(data.playbook)
          ? data.playbook.filter(
              (p: any) =>
                p && typeof p.label === "string" && typeof p.detail === "string"
            )
          : []
      );
      setPrivateNotes(
        Array.isArray(data.privateNotes)
          ? data.privateNotes.filter(
              (x: any) => typeof x === "string" && x.trim()
            )
          : []
      );
      setGoals(
        Array.isArray(data.goals)
          ? data.goals
              .filter((x: any) => typeof x === "string" && x.trim())
              .map((t: string) => ({ text: t }))
          : []
      );
      const qs: any[] = Array.isArray(data.openingQuestions)
        ? data.openingQuestions
        : [];
      const cards: Suggestion[] = qs.map((item) => ({
        id: ++suggestIdRef.current,
        text: typeof item === "string" ? item : item.q || "",
        why: typeof item === "string" ? "" : item.why || "",
        followup: "",
        at: timeNow(),
        pending: false,
        kind: "opening" as const,
        pinned: false,
      }));
      setSuggestions((prev) => [
        ...prev.filter((s) => s.kind !== "opening"),
        ...[...cards].reverse(),
      ]);
      recentTextsRef.current = [
        ...cards.map((c) => c.text),
        ...recentTextsRef.current,
      ].slice(0, 10);
    }

    // Report whether a real plan came back, and whether it's the generic
    // fallback, so the status line stays honest.
    const ok =
      focus.length > 0 ||
      persistedFocus.length > 0 ||
      suggestedCompsRef.current.length > 0;
    return {
      ok,
      degraded: data.degraded === true,
      added: refocusAdded,
      upgraded: refocusUpgraded,
    };
  }, [brief, role, clientEmailCtx, meetingLead, planStage]);


  const prep = useCallback(
    async (mode: "focus" | "full" | "refocus") => {
      if (intentLoading || prepping) return;
      setPrepping(true);
      setMeterOn(true);
      setStatus(
        mode === "full"
          ? "building the plan..."
          : mode === "refocus"
          ? "rebuilding focus..."
          : "finding focus..."
      );
      try {
        // Always reload context first so a document uploaded since the last
        // build actually reaches the plan (not just on the initial focus).
        let freshContext: { intent: string; emailContext: string } | undefined;
        if (upcomingIdRef.current) {
          setStatus("checking the latest email and intent...");
          const { call } = await crmFetch<{ call: any }>(`/api/crm/upcoming/${upcomingIdRef.current}`);
          if (!call) throw new Error("The scheduled call could not be loaded");
          const fresh = await refreshPrepContext(call);
          if (fresh) {
            if (fresh.needsIdentityConfirmation &&
                !(intentEditedRef.current && brief.trim())) {
              throw new Error(fresh.notice || "Confirm the meeting person or enter your own intent before building focus.");
            }
            freshContext = {
              intent: intentEditedRef.current ? brief : fresh.intent || brief,
              emailContext: fresh.emailContext,
            };
            if (mode === "full" && (
              freshContext.intent.trim() !== focusBasisBriefRef.current.trim() ||
              freshContext.emailContext.trim() !== focusBasisEmailRef.current.trim()
            )) {
              setPrepContextChanged(true);
              throw new Error("Context has changed. Rebuild and review the focus before building the plan.");
            }
          }
        }
        await loadContext();
        const contextUsed = activityContextRef.current;
        const { ok, degraded, added, upgraded } = await generatePlan(mode, freshContext);
        if (mode === "focus") setPlanStage(ok ? "focus" : "none");
        else if (mode === "full" && ok) setPlanStage("full");
        // refocus keeps the current stage - it only re-derives the focus.
        // The focus now reflects the current documents, so clear the prompt.
        if (ok && !degraded && (mode === "focus" || mode === "refocus")) {
          docsAtFocusRef.current = loadedDocsCountRef.current;
          setNewDocFlag(false);
          setActivityContextSeen(contextUsed);
        }
        // Honest, specific status for a rebuild: say what actually changed.
        const refocusMsg = () => {
          const a = added || 0;
          const u = upgraded || 0;
          if (a === 0 && u === 0)
            return "focus already covers the document - nothing new to add";
          const parts: string[] = [];
          if (a > 0) parts.push(`${a} new`);
          if (u > 0) parts.push(`${u} sharpened`);
          return `focus updated (${parts.join(", ")}) - hit Refresh from focus to fold it into the plan`;
        };
        setStatus(
          !ok
            ? "nothing came back - try again"
            : degraded
            ? "generic - edit & rebuild for a tailored plan"
            : mode === "refocus"
            ? refocusMsg()
            : mode === "focus"
            ? "focus ready - rank or delete, then Build the plan"
            : "plan ready"
        );
      } catch (e: any) {
        setStatus(`error: ${e.message || "could not build"}`);
      } finally {
        setPrepping(false);
      }
    },
    [loadContext, generatePlan, refreshPrepContext, intentLoading, prepping, brief]
  );
  const persistSession = useCallback(() => {
    // Fire-and-forget: record the call's intent server-side so a scorecard can
    // be produced even if the call ends without the End button (e.g. a Meet
    // call where the tab is closed). Failure here must never block the call.
    fetch("/api/interview/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: room,
        brief,
        role,
        callType,
        competencies: suggestedComps.filter((c) => selectedComps.includes(c)),
        candidate,
        source,
        companyId: linkedCompanyRef.current?.id || null,
        workstreamId: linkedWorkstreamRef.current?.id || null,
        upcomingId: upcomingIdRef.current || null,
      }),
    }).catch(() => {});
  }, [room, brief, role, callType, suggestedComps, selectedComps, candidate, source]);

  // Single path into the live call - used by BOTH the manual Go live button and
  // the auto-start on first transcript. Guarded so it only ever runs once:
  // persists the session (for scoring) and switches to the cue view.
  const goLive = useCallback((requestBot = true) => {
    if (callLiveRef.current) return;
    callLiveRef.current = true;
    if (requestBot && source === "meet" && meetingUrl.trim()) {
      setBotStartRequest((request) => request + 1);
    }
    setExpandSetup(false);
    setCallLive(true);
    setCueFull(true);
    // An automatically scheduled capture already has its canonical session and
    // saved focus. Resuming must neither send another bot nor overwrite that
    // context with an incompletely hydrated browser's blank fields.
    if (!requestBot && source === "meet") return;
    persistSession();
    // The session create now saves company + scheduled-call identity atomically.
    // Keep this delayed idempotent stamp as a safety net, and run it even when
    // there is no company: an unlinked calendar call still has an exact slot.
    linkSession();
    setTimeout(linkSession, 1500);
    if (linkedCompanyRef.current) {
      // Pin the email-context box to the server at go-live so the saved record
      // matches what this call is actually using - no drift for the brain,
      // assistant, or a later re-open. Fire-and-forget; refs avoid stale state.
      const emailCtx = clientEmailCtxRef.current;
      const companyId = linkedCompanyRef.current.id;
      const workstreamId = linkedWorkstreamRef.current?.id;
      if (companyId && emailCtx.trim()) {
        fetch(
          workstreamId
            ? `/api/crm/workstreams/${workstreamId}`
            : `/api/crm/companies/${companyId}`,
          {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email_context: emailCtx }),
          }
        ).catch(() => {});
      }
    }
  }, [persistSession, linkSession, source, meetingUrl]);

  const resumeExistingSession = useCallback((sessionId: string, live: boolean) => {
    if (sessionId !== room) {
      setRoom(sessionId);
      return;
    }
    if (live) {
      goLive(false);
      setStatus("connected to your existing live call");
    }
  }, [room, goLive]);

  const receiveCaptureState = useCallback((sessionId: string, state: CallCaptureState) => {
    if (sessionId !== room || endRequestedRef.current) return;
    const providerStart = Date.parse(state.startedAt || "");
    if (Number.isFinite(providerStart)) callStartedAtRef.current = providerStart;
    if (!state.terminal) {
      callEndedAtRef.current = null;
      setRestartNotetaker(false);
      return;
    }
    const providerEnd = Date.parse(state.endedAt || "");
    // A terminal bot is not proof that the scheduled meeting took place.
    // Keep the workspace open until the saved speech check finishes.
    callEndedAtRef.current = Number.isFinite(providerEnd) ? Math.min(providerEnd, Date.now()) : Date.now();
    callLiveRef.current = false;
    setCallLive(false);
    setCueFull(false);
    cueAbortRef.current?.abort();
    setCost(estimateCost(captureElapsedSeconds(callStartedAtRef.current, callEndedAtRef.current), 0, {
      deepgramStreams: 0, transport: "recall", aiUsd: aiUsdRef.current,
    }));
    setStatus(state.message);
  }, [room]);

  // Manual starts open the actual meeting and LiveCoach together. Keeping
  // window.open in this click handler is essential because browsers block
  // meeting tabs created later from an effect or after an awaited request.
  const openMeetingAndGoLive = useCallback(() => {
    // Navigation back to an active call must never launch another provider tab
    // or bot, including two clicks before React has rendered the live state.
    if (callLiveRef.current) {
      setExpandSetup(false);
      return;
    }
    if (ended || endRequestedRef.current || callEntryState !== "ready") {
      setStatus("load the scheduled call details before starting");
      return;
    }
    if (restartNotetaker && source === "meet") {
      setBotStartRequest(request => request + 1);
      return;
    }
    if (source === "meet") {
      const url = meetingUrl.trim();
      if (!validMeetingUrl(url)) {
        setStatus("add a supported Teams, Meet or Zoom link before starting");
        setExpandSetup(true);
        return;
      }
      window.open(browserMeetingLaunchUrl(url), "_blank", "noopener,noreferrer");
      setStatus("meeting opened - starting LiveCoach and requesting your notetaker");
    }
    goLive();
  }, [source, meetingUrl, goLive, ended, callEntryState, restartNotetaker]);

  // Dashboard and Prep starts have already opened the meeting in their direct
  // click handler. Once this exact scheduled call is hydrated, start its
  // LiveCoach session and bot once. The one-use marker and ref make refreshes,
  // copied URLs and double navigation safe.
  useEffect(() => {
    if (
      !launchRequested ||
      autoLaunchHandledRef.current ||
      callEntryState !== "ready" ||
      !upcomingId ||
      source !== "meet" ||
      !validMeetingUrl(meetingUrl)
    )
      return;
    autoLaunchHandledRef.current = true;
    setLaunchRequested(false);
    if (restartNotetaker) {
      setBotStartRequest(request => request + 1);
      return;
    }
    setStatus("meeting opened - starting LiveCoach and requesting your notetaker");
    goLive();
  }, [launchRequested, upcomingId, source, meetingUrl, goLive, callEntryState, restartNotetaker]);

  // Keep the ref pointed at the latest goLive so the transcript funnel can call
  // it without taking goLive as a dependency (which would re-create the funnel).
  useEffect(() => {
    goLiveRef.current = goLive;
  }, [goLive]);

  const research = useCallback(async () => {
    const url = publicLink.trim();
    if (!url) return;
    setResearching(true);
    setResearchNote("");
    try {
      const res = await fetch("/api/interview/research", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = await res.json();
      if (res.ok && data.background) {
        setBackground(data.background);
        backgroundRef.current = data.background;
        setResearchNote(`\u2713 added context from ${data.site || "the page"}`);
      } else {
        setResearchNote(
          data.error || "couldn't read that page \u2013 carry on without it"
        );
      }
    } catch {
      setResearchNote("couldn't reach that page \u2013 carry on without it");
    } finally {
      setResearching(false);
    }
  }, [publicLink]);

  // Research the PERSON you're about to meet (not a single page): searches the
  // open web for who they really are and folds a sharp prep brief into the same
  // background the planner already reads, so it shapes your focus. Identity
  // hints come from the linked client, the corrected subject name, and whatever
  // is in the link box (a LinkedIn URL or a name). Saved against the call.
  // GATE phase 2: once an identity is confirmed, write the full brief into the
  // background channel (which the planner folds into focus) and save it.
  const briefPerson = useCallback(async () => {
    const id = personIdRef.current || {};
    const isLinkedin = /linkedin\.com/i.test(publicLink);
    setPersonStage("briefing");
    setResearchNote("");
    try {
      const res = await fetch("/api/interview/research-person", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "brief",
          upcomingId: upcomingIdRef.current || undefined,
          person: id.name || candidateRef.current || undefined,
          company:
            id.org ||
            linkedCompanyRef.current?.name ||
            titleCompanyRef.current ||
            undefined,
          companyId: linkedCompanyRef.current?.id || undefined,
          linkedinUrl: isLinkedin ? publicLink.trim() : undefined,
          intent: brief || undefined,
        }),
      });
      const data = await res.json();
      if (res.ok && data.background) {
        setBackground(data.background);
        backgroundRef.current = data.background;
        setResearchNote(`\u2713 briefed ${data.person || id.name || "them"}`);
      } else {
        setResearchNote(
          data.error || "couldn't brief them \u2013 carry on without it"
        );
      }
    } catch {
      setResearchNote("couldn't brief them \u2013 carry on without it");
    } finally {
      setPersonStage("idle");
      personIdRef.current = null;
    }
  }, [publicLink, brief]);

  // GATE phase 1: find WHO this is and show it for confirmation BEFORE spending
  // on the full brief. A second click (while in "confirm") writes the brief.
  // Identity hints: the linked client, the corrected subject name, and whatever
  // is in the link box (a LinkedIn URL or a name). LinkedIn is never scraped, it
  // is only a pointer for the open-web search.
  const researchPerson = useCallback(async () => {
    if (personStage === "confirm") {
      briefPerson();
      return;
    }
    const hint = publicLink.trim();
    const isLinkedin = /linkedin\.com/i.test(hint);
    const person = candidateRef.current?.trim() || "";
    const company =
      linkedCompanyRef.current?.name || titleCompanyRef.current || "";
    if (!person && !company && !hint) {
      setResearchNote(
        "add their name, link their company, or paste their LinkedIn first"
      );
      return;
    }
    setPersonStage("identifying");
    setResearchNote("");
    try {
      const res = await fetch("/api/interview/research-person", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "identify",
          upcomingId: upcomingIdRef.current || undefined,
          person: person || (hint && !isLinkedin ? hint : undefined),
          company: company || undefined,
          companyId: linkedCompanyRef.current?.id || undefined,
          linkedinUrl: isLinkedin ? hint : undefined,
        }),
      });
      const data = await res.json();
      const id = data && data.identity;
      if (res.ok && id && id.found) {
        personIdRef.current = id;
        const desc = [id.headline, id.org, id.location]
          .filter(Boolean)
          .join(", ");
        setResearchNote(
          `Found ${id.name}${desc ? ` \u2013 ${desc}` : ""}${
            id.confidence ? ` (${id.confidence} confidence)` : ""
          }. Confirm to brief, or paste their LinkedIn and run again if that's not them.`
        );
        setPersonStage("confirm");
      } else {
        setPersonStage("idle");
        setResearchNote(
          (data && data.error) ||
            "couldn't pin down who that is \u2013 add their company or paste a LinkedIn link"
        );
      }
    } catch {
      setPersonStage("idle");
      setResearchNote("couldn't reach research \u2013 try again");
    }
  }, [publicLink, personStage, briefPerson]);

  const handleUploaded = useCallback(
    (detectedName: string | null, docType: string) => {
      if (detectedName) setCandidate(detectedName);
      setDocsReady(true);
      if (docType === "cv") setCvReady(true);
      setStatus(
        docType === "cv"
          ? detectedName
            ? `CV loaded - ${detectedName}`
            : "CV loaded"
          : "doc loaded"
      );
      // Pull the new document into the call's context right away. loadContext
      // also raises the "new document" prompt if a focus already exists, so the
      // user can fold it in - the doc no longer gets silently ignored.
      loadContext().catch(() => {});
    },
    [loadContext]
  );

  // Quick mid-call wrap-up: a fast bullet card to confirm next steps out loud
  // before ending - who's doing what, promises, key points, and important
  // questions raised but not yet answered. Reads the transcript so far.
  const summarizeNow = useCallback(async () => {
    const labelled = linesRef.current
      .map((l) => `${lineSpeakerLabel(l, "Candidate")}: ${l.text}`)
      .join("\n");
    if (labelled.trim().length < 30) {
      setStatus("not enough conversation yet for a wrap-up");
      return;
    }
    setWrapping(true);
    try {
      const res = await fetch("/api/interview/recap-now", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transcript: labelled,
          subjectName: candidateRef.current || null,
        }),
      });
      const d = await res.json();
      setWrapCard({
        actions: Array.isArray(d.actions) ? d.actions : [],
        promises: Array.isArray(d.promises) ? d.promises : [],
        keyPoints: Array.isArray(d.keyPoints) ? d.keyPoints : [],
        openQuestions: Array.isArray(d.openQuestions) ? d.openQuestions : [],
      });
    } catch {
      setStatus("couldn't build the quick wrap-up");
    } finally {
      setWrapping(false);
    }
  }, []);

  const endAndSummarise = useCallback(async () => {
    // Stopping capture and freezing its estimate must not depend on there being
    // enough speech for a summary. A failed admission is not a running call.
    if (endRequestedRef.current) return;
    endRequestedRef.current = true;
    callEndedAtRef.current ??= Date.now();
    callLiveRef.current = false;
    setCallLive(false);
    cueAbortRef.current?.abort();
    // Stop any Meet bot tied to this session so it can't linger billing - works
    // by session id, so it doesn't matter that the browser holds no bot id.
    // No-op for in-app calls (no active bot for this room). Fire and forget.
    fetch("/api/meet/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: room }),
    }).catch(() => {});

    const transcriptLabelled = linesRef.current
      .map((l) => `${lineSpeakerLabel(l, "Candidate")}: ${l.text}`)
      .join("\n");
    // In recap mode (bot couldn't join), summarise from what the user said
    // happened instead of a live transcript.
    let labelled =
      manualRecap && recapText.trim() ? recapText.trim() : transcriptLabelled;
    // A late-opened tab can still be loading its first transcript. Check
    // the private stored capture before declaring that the meeting was empty.
    if (!manualRecap && sourceRef.current === "meet") {
      setStatus("Checking the notetaker’s saved transcript…");
      try {
        const response = await fetch(`/api/meet/backfill?session=${encodeURIComponent(room)}`, {
          cache: "no-store", signal: AbortSignal.timeout(20000),
        });
        if (!response.ok) throw new Error("Transcript lookup failed");
        const { utterances } = await response.json();
        if (!Array.isArray(utterances)) throw new Error("Transcript response incomplete");
        const saved = utterances.filter(row => row.text?.trim())
          .map(row => `${row.speaker?.trim() || "Speaker"}: ${row.text.trim()}`).join("\n");
        if (transcriptWordCount(saved) > transcriptWordCount(labelled)) labelled = saved;
      } catch {
        if (labelled.length < 30) {
          endRequestedRef.current = false;
          setStatus("Could not check the saved transcript. Reopen this call from Recent Calls to check its recording and recap.");
          return;
        }
      }
    }
    if (labelled.length < 30) {
      endRequestedRef.current = false;
      setStatus(
        manualRecap
          ? "add a little more to your recap to summarise"
          : "notetaker ended. No usable transcript was captured. Retry the bot if the meeting is still running, or use Recap by voice"
      );
      return;
    }
    cueAbortRef.current?.abort();
    // End the call NOW. The transcript is already captured in linesRef, so
    // summarising still works - but the live state stops: the cost meter
    // freezes at this moment (no more penny-by-penny ticking) and the
    // transcription stage unmounts so nothing keeps listening or billing.
    callLiveRef.current = false;
    setCallLive(false);
    setEnded(true);
    // Final cost from WALL-CLOCK duration (start -> end), computed from refs so a
    // throttled or backgrounded on-screen meter can never save a too-low or zero
    // cost. The server keeps a duration-based fallback as a second guard.
    const meetCall = sourceRef.current === "meet";
    const finalSecs = captureElapsedSeconds(callStartedAtRef.current, callEndedAtRef.current);
    const finalCostGBP = estimateCost(finalSecs, 0, {
      deepgramStreams: meetCall ? 0 : 2,
      transport: meetCall ? "recall" : "livekit",
      aiUsd: aiUsdRef.current,
    }).totalGBP;
    setSummaryTranscript(labelled);
    const sig = `${labelled}||${suggestedCompsRef.current.join(",")}`;
    // Same call, already summarised -> just re-show the saved results.
    if (cachedSummaryRef.current && cachedSigRef.current === sig) {
      setSummary(cachedSummaryRef.current);
      setStatus("showing saved summary");
      return;
    }
    setSummarising(true);
    setSummaryQueued(false);
    setSummaryLoadingMore(true);
    summaryPollCancelledRef.current = false;
    setStatus("saving call and starting summary...");
    try {
      sonnetCallsRef.current += 1;
      if (linkedCompanyRef.current) linkSession();

      const summaryRequest = {
        knowledgeContext: knowledgeRef.current,
        role: roleRef.current || null,
        candidate: candidateRef.current || null,
        competencies: suggestedCompsRef.current,
        callType: callTypeRef.current,
        companyId: linkedCompanyRef.current?.id || null,
        workstreamId: linkedWorkstreamRef.current?.id || null,
        upcomingId: upcomingIdRef.current || null,
        favouriteCues: favouritesRef.current,
        cost: finalCostGBP,
        source: sourceRef.current,
        userNotes:
          manualRecap && recapText.trim()
            ? recapText.trim()
            : notesRef.current || "",
        manualRecap,
      };

      // Persist the final transcript and queue the scorecard together. The
      // endpoint is idempotent, so one quick retry is safe if the browser loses
      // the response while the call is ending.
      let queued = false;
      let queueError = "could not start the summary";
      for (let attempt = 1; attempt <= 2 && !queued; attempt += 1) {
        try {
          const response = await fetch("/api/interview/session-end", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId: room,
              transcript: labelled,
              totalCost: finalCostGBP,
              upcomingId: upcomingIdRef.current || null,
              summaryRequest,
            }),
          });
          const data = await response.json().catch(() => ({}));
          queued = response.ok && data?.ok === true && data?.summaryQueued === true;
          if (!queued) queueError = data?.error || queueError;
        } catch (error: any) {
          queueError = error?.message || queueError;
        }
        if (!queued && attempt === 1)
          await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!queued) throw new Error(queueError);

      setSummaryQueued(true);
      setStatus("summary running in the background");

      // Stay here if the result is quick, but do not trap the user on this
      // screen. The Continue button can leave immediately and a five-minute
      // recovery job keeps retrying independently of this browser tab.
      const deadline = Date.now() + 60_000;
      while (
        !summaryPollCancelledRef.current &&
        Date.now() < deadline
      ) {
        try {
          const response = await fetch(
            `/api/interview/summary-status?sessionId=${encodeURIComponent(room)}`,
            { cache: "no-store" }
          );
          const data = await response.json().catch(() => ({}));
          if (response.ok && data?.state === "ready" && data?.summary) {
            cachedSummaryRef.current = data.summary;
            cachedSigRef.current = sig;
            setSummary(data.summary);
            setSummaryQueued(false);
            setSummaryLoadingMore(false);
            setStatus("summary ready");
            if (typeof window !== "undefined")
              window.dispatchEvent(new CustomEvent("lc:tasks-updated"));
            return;
          }
          if (response.ok && data?.state === "retrying") {
            setStatus("call saved. summary retry is scheduled");
          }
        } catch {
          // A polling failure does not affect the server-side summary job.
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }

      if (!summaryPollCancelledRef.current) {
        setStatus("call saved. summary will finish automatically");
        router.push("/crm/calls");
      }
    } catch (error: any) {
      console.error("Could not queue call summary", error);
      setStatus("Could not confirm the recap was queued. Check Recent Calls for the saved transcript and recap.");
    } finally {
      setSummarising(false);
      setSummaryQueued(false);
      setSummaryLoadingMore(false);
    }
  }, [linkSession, manualRecap, recapText, room, router]);

  const briefRef = useRef<HTMLTextAreaElement | null>(null);
  // Auto-follow: keep the newest text in view as the brief grows (e.g. while a
  // voice note streams in).
  useEffect(() => {
    const el = briefRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [brief]);

  const appendBrief = useCallback((t: string) => {
    intentEditedRef.current = true;
    setBrief((prev) => (prev.trim() ? `${prev.trim()} ${t}` : t));
  }, []);

  const toggleComp = (c: string) => {
    setSelectedComps((prev) =>
      prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c]
    );
  };

  const deleteComp = (c: string) => {
    setSuggestedComps((prev) => prev.filter((x) => x !== c));
    setSelectedComps((prev) => prev.filter((x) => x !== c));
  };

  const addComp = (c: string) => {
    setSuggestedComps((prev) => (prev.includes(c) ? prev : [...prev, c]));
    setSelectedComps((prev) => (prev.includes(c) ? prev : [...prev, c]));
  };

  // Mid-call strip controls: move a focus left (raise priority - the leftmost
  // active focus is the one being served), and mark one done (covered) which
  // sends it to the far right. Both re-cue immediately via the focus effect.
  const moveFocusLeft = (c: string) => {
    setSuggestedComps((prev) => {
      const i = prev.indexOf(c);
      if (i <= 0) return prev;
      const next = [...prev];
      [next[i - 1], next[i]] = [next[i], next[i - 1]];
      return next;
    });
  };

  const markDoneFocus = (c: string) => {
    setSelectedComps((prev) => prev.filter((x) => x !== c));
    setSuggestedComps((prev) => [...prev.filter((x) => x !== c), c]);
  };

  const togglePin = (id: number) => {
    setSuggestions((prev) =>
      prev.map((s) => {
        if (s.id !== id) return s;
        const nowPinned = !s.pinned;
        // Keep the favourite so it can be saved with the call, and treat a pin
        // as a positive taste signal (like a thumbs up) so future cues learn
        // from it. Un-pinning removes it from both.
        const entry = { text: s.text, why: s.why, kind: s.kind };
        if (nowPinned) {
          if (!favouritesRef.current.some((f) => f.text === s.text))
            favouritesRef.current = [...favouritesRef.current, entry];
          if (!likedRef.current.some((f) => f.text === s.text))
            likedRef.current = [...likedRef.current, entry];
        } else {
          favouritesRef.current = favouritesRef.current.filter(
            (f) => f.text !== s.text
          );
        }
        return { ...s, pinned: nowPinned };
      })
    );
  };

  // Thumbs feedback: up logs a good cue and marks it; down logs it and removes
  // the tile. Banked for the end-of-call debrief and future-call tuning.
  const thumbUp = (sug: Suggestion) => {
    if (!sug.liked)
      likedRef.current = [
        ...likedRef.current,
        { text: sug.text, why: sug.why, kind: sug.kind },
      ];
    setSuggestions((prev) =>
      prev.map((x) => (x.id === sug.id ? { ...x, liked: true } : x))
    );
  };
  const thumbDown = (sug: Suggestion) => {
    dislikedRef.current = [
      ...dislikedRef.current,
      { text: sug.text, why: sug.why, kind: sug.kind },
    ];
    setSuggestions((prev) => prev.filter((x) => x.id !== sug.id));
  };
  const saveFeedback = async (notes: string) => {
    try {
      await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: room,
          liked: likedRef.current,
          disliked: dislikedRef.current,
          notes,
        }),
      });
    } catch {
      /* non-blocking */
    }
  };

  const goalThumbUp = (i: number) => {
    const g = goals[i];
    if (g && !g.liked)
      likedRef.current = [
        ...likedRef.current,
        { text: g.text, why: "goal", kind: "goal" },
      ];
    setGoals((prev) =>
      prev.map((x, idx) => (idx === i ? { ...x, liked: true } : x))
    );
  };
  const goalThumbDown = (i: number) => {
    const g = goals[i];
    if (g)
      dislikedRef.current = [
        ...dislikedRef.current,
        { text: g.text, why: "goal", kind: "goal" },
      ];
    setGoals((prev) => prev.filter((_, idx) => idx !== i));
  };

  const ordered = [...lines].reverse();
  const personLabel = candidate.trim() || "Them";
  const pinned = suggestions.filter((s) => s.pinned);
  // Statements (the "SAY" advisor lane) get their own stream so they don't get
  // buried in the question feed. Pinned ones still promote to the Bulletin.
  const ideas = suggestions
    .filter((s) => s.kind === "insight" && !s.pinned)
    .reverse();
  const feed = suggestions
    .filter((s) => !s.pinned && s.kind !== "insight")
    .reverse();
  // The cue engine works down the ranked list, top first; the first active
  // focus (in rank order) is the one currently being served.
  const servingFocus =
    suggestedComps.find((c) => selectedComps.includes(c)) || "";
  const setupCollapsed = callLive && !expandSetup;
  // BRIEF MODE: once the plan is built (and the user hasn't reopened setup to
  // edit), the tall authoring column collapses to a thin strip and the brief
  // takes the full page width in two columns. Reading mode, not typing mode.
  const briefMode = planStage === "full" && !briefSetupOpen;
  // Which of the three stages the user is in, for the header stepper. This must
  // follow the VIEW being shown, not just whether the call is live: going back
  // to setup mid-call (expandSetup) means they're viewing stage 1/2 even though
  // the call is still live in the background.
  const viewingSetup = !callLive || expandSetup;
  const currentStage: 1 | 2 | 3 = !viewingSetup ? 3 : briefMode ? 2 : 1;
  // Click a stage in the stepper to move between them. Going back never ends
  // the call or loses work - it just changes which view is shown.
  const goStage = (n: 1 | 2 | 3) => {
    if (n === 1) {
      // Intent & focus: reveal the full authoring setup.
      if (callLive) setExpandSetup(true);
      setBriefSetupOpen(true);
    } else if (n === 2) {
      // Pre-call brief: only reachable once a plan exists.
      if (planStage !== "full") return;
      if (callLive) setExpandSetup(true);
      setBriefSetupOpen(false);
    } else {
      // Live: use the same deliberate meeting + notetaker launch as the fixed
      // Start control, or return to the cue view if already live. Preparation is
      // optional and must never lock somebody out of a running automatic call.
      if (callLive) {
        setExpandSetup(false);
        window.requestAnimationFrame(() =>
          document.getElementById("live-call-workspace")?.scrollIntoView({
            block: "start", behavior: "smooth",
          })
        );
      }
      else openMeetingAndGoLive();
    }
  };
  // Overall progress toward the intent: rank-weighted average of how well each
  // focus has been covered so far (top-ranked focuses count most). Page-side,
  // so reordering focus re-weights it instantly without a new model call.
  const intentPct = (() => {
    if (!suggestedComps.length) return 0;
    let wSum = 0;
    let cSum = 0;
    suggestedComps.forEach((c, i) => {
      const w = suggestedComps.length - i;
      const cov = Math.max(0, Math.min(100, coverage[c] ?? 0));
      wSum += w;
      cSum += w * cov;
    });
    return wSum ? Math.round(cSum / wSum) : 0;
  })();

  // Cue card: question is the hero, why is a tiny tag, follow-up is a
  // clearly separated optional section.
  const cueType = (
    s: Suggestion
  ): "opening" | "redirect" | "question" | "statement" => {
    if (s.kind === "insight") return "statement";
    if (s.kind === "opening") return "opening";
    if (
      /didn'?t\s+answer|didn'?t\s+address|off.?topic|changed the subject|redirect|not answer/i.test(
        s.why
      )
    )
      return "redirect";
    return "question";
  };

  const TYPE_META: Record<
    string,
    {
      border: string;
      borderBright: string;
      badge: string;
      whyColor: string;
      label: string;
    }
  > = {
    question: {
      border: "border-amber/40",
      borderBright: "border-amber ring-1 ring-amber/40",
      badge: "border-amber/40 bg-amber/15 text-amber",
      whyColor: "text-amber/60",
      label: "ASK",
    },
    redirect: {
      border: "border-rust/60",
      borderBright: "border-rust ring-1 ring-rust/40",
      badge: "border-rust/50 bg-rust/15 text-rust",
      whyColor: "text-rust/75",
      label: "REDIRECT",
    },
    opening: {
      border: "border-sage/40",
      borderBright: "border-sage ring-1 ring-sage/40",
      badge: "border-sage/40 bg-sage/15 text-sage",
      whyColor: "text-sage/70",
      label: "OPENING",
    },
    statement: {
      border: "border-sky/40",
      borderBright: "border-sky ring-1 ring-sky/40",
      badge: "border-sky/40 bg-sky/15 text-sky",
      whyColor: "text-sky/70",
      label: "SAY",
    },
  };

  // The most recent LIVE cue stands out with a brighter, type-coloured border
  // so a freshly-arrived suggestion is easy to catch mid-conversation.
  const newestLiveId = suggestions.reduce(
    (max, s) => (s.kind === "live" && s.id > max ? s.id : max),
    -1
  );

  const renderCard = (s: Suggestion, compact = false) => {
    const meta = TYPE_META[cueType(s)];
    const fresh = s.kind === "live" && s.id === newestLiveId;
    return (
      <div
        key={s.id}
        ref={compact && s.id === focusCue?.id ? focusCueTargetRef : undefined}
        className={`overflow-hidden rounded-xl border bg-ink/40 ${
          fresh ? meta.borderBright : meta.border
        }`}
      >
        <div className={`flex items-center justify-between ${compact ? "px-3 pt-2" : "px-4 pt-3"}`}>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[0.7rem] font-medium tabular-nums text-bone/70">
              #{s.id}
            </span>
            <span
              className={`rounded-full border px-2.5 py-1 font-mono text-[0.6rem] uppercase tracking-[0.2em] ${meta.badge}`}
            >
              {meta.label}
            </span>
            <span className="font-mono text-[0.6rem] uppercase tracking-[0.15em] text-muted">
              {s.at}
            </span>
          </div>
          {/* Favourite (pin) sits alone in the top corner - well away from the
              thumbs, which live at opposite ends of the footer below. */}
          <button
            onClick={() => togglePin(s.id)}
            className={`shrink-0 rounded-md px-2 py-1 text-lg leading-none transition ${
              s.pinned ? "text-amber" : "text-muted hover:text-amber"
            }`}
            title={s.pinned ? "unpin (favourite)" : "pin (favourite)"}
          >
            {s.pinned ? "\u2605" : "\u2606"}
          </button>
        </div>

        {s.requestedFocus && (
          <p className="px-4 pt-2 text-xs leading-5 text-sky">Focus cue · {s.requestedFocus}</p>
        )}
        {s.pending && !s.text ? (
          <div className={`${compact ? "px-3 pb-2.5 pt-1.5" : "px-4 pb-4 pt-2"}`}>
            <span className={`thinking font-display ${compact ? "text-lg" : "text-lg"}`}>
              {s.requestedFocus ? "creating your focus question…" : "reading the room..."}
            </span>
          </div>
        ) : (
          <>
            <div className={`${compact ? "px-4 pb-3.5 pt-2" : "px-4 pb-4 pt-2"}`}>
              <p className={`font-display font-medium leading-snug text-bone ${compact ? "text-[1.3rem]" : "text-[1.45rem]"}`}>
                {s.text}
              </p>
              {s.why && (
                <p
                  className={`mt-2.5 font-mono uppercase tracking-[0.18em] ${meta.whyColor} ${compact ? "text-[0.72rem]" : "text-[0.62rem]"}`}
                >
                  {s.why}
                </p>
              )}
            </div>
            {!compact && (s.listenFor || s.ifYes || s.ifNo) && (
              <div className="grid gap-2 border-t border-edge/70 bg-sky/[0.04] px-4 py-3 sm:grid-cols-3">
                {s.listenFor ? (
                  <div>
                    <p className="font-mono text-[0.55rem] uppercase tracking-[0.18em] text-sky/75">
                      Listen for
                    </p>
                    <p className="mt-1 text-[0.82rem] leading-snug text-bone/80">
                      {s.listenFor}
                    </p>
                  </div>
                ) : null}
                {s.ifYes ? (
                  <div>
                    <p className="font-mono text-[0.55rem] uppercase tracking-[0.18em] text-sage/75">
                      If positive
                    </p>
                    <p className="mt-1 text-[0.82rem] leading-snug text-bone/80">
                      {s.ifYes}
                    </p>
                  </div>
                ) : null}
                {s.ifNo ? (
                  <div>
                    <p className="font-mono text-[0.55rem] uppercase tracking-[0.18em] text-rust/75">
                      If hesitant
                    </p>
                    <p className="mt-1 text-[0.82rem] leading-snug text-bone/80">
                      {s.ifNo}
                    </p>
                  </div>
                ) : null}
              </div>
            )}
            {!compact && s.followup && (
              <div className="border-t border-edge/70 bg-ink/50 px-4 py-3">
                <p className="mb-1 font-mono text-[0.58rem] uppercase tracking-[0.22em] text-sage/70">
                  then go deeper
                </p>
                <p className="font-sans text-[1rem] leading-snug text-bone/85">
                  {s.followup}
                </p>
              </div>
            )}
            {/* ACTION FOOTER: thumbs pushed to opposite edges (up far-left,
                down far-right) so they can't be mis-tapped for each other. */}
            <div
              className={`flex items-center justify-between border-t border-edge/60 ${
                compact ? "px-2 py-1.5" : "px-2.5 py-2"
              }`}
            >
              <button
                onClick={() => thumbUp(s)}
                title="good cue - log it"
                className={`flex items-center gap-1.5 rounded-lg font-mono uppercase tracking-wider transition ${
                  compact ? "px-2.5 py-1 text-[0.7rem]" : "px-3 py-1.5 text-[0.6rem]"
                } ${
                  s.liked
                    ? "bg-sage/15 text-sage"
                    : "text-muted hover:bg-sage/10 hover:text-sage"
                }`}
              >
                {"\u{1F44D}"}
                {!compact && <span>helpful</span>}
              </button>
              <button
                onClick={() => thumbDown(s)}
                title="not useful - remove & log"
                className={`flex items-center gap-1.5 rounded-lg font-mono uppercase tracking-wider text-muted transition hover:bg-rust/10 hover:text-rust ${
                  compact ? "px-2.5 py-1 text-[0.7rem]" : "px-3 py-1.5 text-[0.6rem]"
                }`}
              >
                {!compact && <span>dismiss</span>}
                {"\u{1F44E}"}
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <main className="lc-call-workspace relative z-10 mx-auto min-w-0 max-w-[1200px] px-4 pb-36 pt-8 sm:px-5 sm:pt-10">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-edge pb-3">
        <h1 className="font-display text-[1.55rem] leading-none tracking-tight text-bone">
          <span className="italic text-amber">Live</span>Coach
        </h1>
        <div className="flex items-center gap-3">
          {cost && (
            <CostMeter
              cost={cost}
              overBudget={overBudget}
              transportLabel={source === "meet" ? "Recall.ai" : "LiveKit"}
              projectedHourly={
                callLive && callStartedAtRef.current
                  ? projectHourlyGBP(
                      cost.totalGBP,
                      captureElapsedSeconds(callStartedAtRef.current, callEndedAtRef.current)
                    )
                  : estimateCost(3600, 25, {
                      knowledgeTokens: knowledgeTokensFromText(
                        knowledgeRef.current
                      ),
                      deepgramStreams: source === "meet" ? 0 : 2,
                      transport: source === "meet" ? "recall" : "livekit",
                      sonnetCalls: 1,
                    }).totalGBP
              }
            />
          )}
          {status && (
            <span className="rounded-full border border-edge bg-ink/60 px-4 py-2 font-mono text-xs lowercase tracking-wide text-muted">
              {status}
            </span>
          )}
        </div>
      </header>

      {upcomingId && callEntryState === "loading" && <p role="status" className="my-5 rounded-2xl border border-amber/40 bg-panel p-5 text-bone">Opening your call. Checking its saved recording and summary…</p>}
      {upcomingId && callEntryState === "ready" && !callLive && !ended && !summarising && !summary &&
        <CallProcessingStatus key={room} sessionId={room} hideAwaiting onReady={id => router.replace(`/crm/calls/${encodeURIComponent(id)}`)} />}

      {!cueFull && productScriptPanel(callLive)}

      {/* Only the pre-call brief requires a plan. Starting or returning to a
          live call is independent of focus, identity suggestions and AI prep. */}
      <nav
        aria-label="Call stages"
        className={`mobile-scroll mb-5 flex items-center gap-1 sm:gap-2 ${
          callLive
            ? "sticky top-0 z-30 -mx-5 border-b border-edge bg-ink/90 px-5 py-2 backdrop-blur"
            : ""
        }`}
      >
        {([
          [1, "Intent & focus"],
          [2, "Pre-call brief"],
          [3, "Live"],
        ] as const).map(([n, label], i) => {
          const reachable = n === 1 || (n === 2
            ? planStage === "full"
            : callLive || (callEntryState === "ready" && !ended && !summarising));
          const active = currentStage === n;
          return (
            <span key={n} className="flex items-center gap-1 sm:gap-2">
              {i > 0 && <span className="text-muted/40">{"›"}</span>}
              <button
                type="button"
                onClick={() => goStage(n)}
                disabled={!reachable}
                aria-current={active ? "step" : undefined}
                title={
                  reachable
                    ? n === 3
                      ? callLive ? "Return to your live call" : "Start the call without waiting for focus"
                      : `Go to ${label}`
                    : n === 2
                      ? "Build the plan to view the pre-call brief"
                      : "Load the call details before starting"
                }
                className={`flex items-center gap-2 rounded-full px-2.5 py-1.5 font-mono text-[0.6rem] uppercase tracking-[0.12em] transition ${
                  active
                    ? "bg-amber/15 text-amber"
                    : reachable
                    ? "text-muted hover:bg-bone/[0.05] hover:text-bone"
                    : "cursor-not-allowed text-muted/30"
                }`}
              >
                <span
                  className={`flex h-4 w-4 items-center justify-center rounded-full text-[0.55rem] ${
                    active ? "bg-amber text-ink" : "bg-bone/10"
                  }`}
                >
                  {n}
                </span>
                <span>{label}</span>
              </button>
            </span>
          );
        })}
      </nav>

      {/* CLIENT LINK - attach this call to a CRM company so its scorecard rolls
          up under that client (and, later, its history feeds the plan). */}
      <div className="mb-5 flex flex-wrap items-center gap-3 rounded-xl border border-edge bg-panel/40 px-4 py-2.5">
        <span className="font-mono text-[0.58rem] uppercase tracking-[0.16em] text-muted">
          Client
        </span>
        <CompanyLinkPicker value={linkedCompany} onChange={handleLinkCompany} />
        {linkedWorkstream ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {linkedWorkstream.departmentName ? (
              <span className="rounded-full border border-sky/35 bg-sky/[0.08] px-2 py-1 font-mono text-[0.52rem] uppercase tracking-wider text-sky">
                {linkedWorkstream.departmentName}
              </span>
            ) : null}
            <span className="rounded-full border border-sage/35 bg-sage/[0.08] px-2 py-1 font-mono text-[0.52rem] uppercase tracking-wider text-sage">
              {linkedWorkstream.name}
            </span>
          </div>
        ) : linkedCompany ? (
          workstreamChoices.length ? (
            <label className="flex flex-wrap items-center gap-2 rounded-lg border border-amber/40 bg-amber/[0.07] px-2.5 py-1.5">
              <span className="font-mono text-[0.5rem] uppercase tracking-wider text-amber">
                Project (optional)
              </span>
              <select
                aria-label="Choose the relationship for this call"
                value=""
                onChange={(event) => chooseWorkstream(event.target.value)}
                className="max-w-[18rem] rounded-md border border-edge bg-ink px-2 py-1 text-xs text-bone outline-none focus:border-amber"
              >
                <option value="">Multiple projects / no single workstream</option>
                {workstreamChoices.map((thread) => (
                  <option key={thread.id} value={thread.id}>
                    {thread.departmentName
                      ? `${thread.departmentName} · ${thread.name}`
                      : thread.name}
                  </option>
                ))}
              </select>
              <span className="w-full text-xs text-muted">
                Leave unselected when the meeting covers several projects. This does not block starting the call.
              </span>
            </label>
          ) : (
            <span className="rounded-full border border-amber/35 bg-amber/[0.07] px-2 py-1 font-mono text-[0.52rem] uppercase tracking-wider text-amber">
              Company-wide thread
            </span>
          )
        ) : null}
        <div className="ml-auto flex items-center gap-3">
          {linkedCompany && (
            <a
              href={`/crm/${linkedCompany.id}`}
              target="_blank"
              rel="noreferrer"
              title="Open the linked client profile"
              className="font-mono text-[0.58rem] uppercase tracking-wider text-amber transition hover:text-bone"
            >
              client context ↗
            </a>
          )}
          <a
            href="/crm"
            target="_blank"
            rel="noreferrer"
            className="font-mono text-[0.58rem] uppercase tracking-wider text-muted transition hover:text-amber"
          >
            all clients ↗
          </a>
        </div>
      </div>

      {/* CONTINUING FROM LAST TIME - recap + carried open items + a standing
          checklist, so a recurring call never starts from a blank slate. */}
      {linkedCompany && (
        <CallCarryover
          companyId={linkedCompany.id}
          upcomingId={upcomingId}
        />
      )}

      {/* BATTLE PLAN - a glanceable, collapsible panel of the prepared objections
          and reminders, available all the way through the call. The prepared
          responses also feed the live advisor, so they surface as cues when the
          matching objection comes up. */}
      {battlecard &&
        ((battlecard.objections && battlecard.objections.length > 0) ||
          (battlecard.doNotSay && battlecard.doNotSay.length > 0) ||
          (battlecard.questionsToAsk && battlecard.questionsToAsk.length > 0)) && (
          <div className="mb-5 overflow-hidden rounded-xl border border-rust/30 bg-rust/[0.04]">
            <button
              type="button"
              onClick={() => setBattlePlanOpen((v) => !v)}
              className="flex w-full items-center gap-2.5 px-4 py-2.5 text-left"
            >
              <span className="font-mono text-[0.58rem] uppercase tracking-[0.16em] text-rust">
                ⚑ Battle plan
              </span>
              <span className="font-mono text-[0.56rem] text-muted">
                {battlecard.objections?.length || 0} objections ready
              </span>
              <span className="ml-auto font-mono text-[0.58rem] uppercase tracking-wider text-muted">
                {battlePlanOpen ? "▾ hide" : "▸ show"}
              </span>
            </button>
            {battlePlanOpen && (
              <div className="flex flex-col gap-3 border-t border-rust/20 px-4 py-3">
                {battlecard.objections && battlecard.objections.length > 0 && (
                  <ul className="flex flex-col gap-2">
                    {battlecard.objections.map((o, i) => (
                      <li
                        key={i}
                        className="rounded-lg border border-edge bg-ink/40 p-2.5"
                      >
                        <p className="font-sans text-[0.8rem] font-medium leading-snug text-bone">
                          {o.objection}
                        </p>
                        {o.response && (
                          <p className="mt-0.5 font-sans text-[0.78rem] leading-snug text-bone/75">
                            <span className="font-mono text-[0.5rem] uppercase tracking-wider text-sage">
                              say{" "}
                            </span>
                            {o.response}
                          </p>
                        )}
                        {o.haveReady && (
                          <p className="mt-1 font-sans text-[0.74rem] leading-snug text-amber/90">
                            <span className="font-mono text-[0.5rem] uppercase tracking-wider">
                              have ready{" "}
                            </span>
                            {o.haveReady}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                <div className="grid gap-3 sm:grid-cols-2">
                  {battlecard.doNotSay && battlecard.doNotSay.length > 0 && (
                    <div>
                      <p className="mb-1 font-mono text-[0.52rem] uppercase tracking-[0.16em] text-rust">
                        Do not say
                      </p>
                      <ul className="flex flex-col gap-0.5">
                        {battlecard.doNotSay.map((t, i) => (
                          <li
                            key={i}
                            className="font-sans text-[0.76rem] leading-snug text-bone/75"
                          >
                            {t}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {battlecard.questionsToAsk &&
                    battlecard.questionsToAsk.length > 0 && (
                      <div>
                        <p className="mb-1 font-mono text-[0.52rem] uppercase tracking-[0.16em] text-sky">
                          Ask them
                        </p>
                        <ul className="flex flex-col gap-0.5">
                          {battlecard.questionsToAsk.map((t, i) => (
                            <li
                              key={i}
                              className="font-sans text-[0.76rem] leading-snug text-bone/75"
                            >
                              {t}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setExpandSetup(true);
                    setBriefSetupOpen(true);
                    requestAnimationFrame(() =>
                      document
                        .getElementById("call-setup")
                        ?.scrollIntoView({ behavior: "smooth", block: "start" })
                    );
                  }}
                  className="font-mono text-[0.56rem] uppercase tracking-wider text-rust/80 transition hover:text-amber"
                >
                  edit call setup ↑
                </button>
              </div>
            )}
          </div>
        )}

      {meetingLead && !callLive && (
        <MeetingLeadPicker lead={meetingLead} disabled={intentLoading || prepping || leadSaving} onConfirm={confirmMeetingLead} />
      )}

      {upcomingId && callEntryState === "ready" && !callLive && !ended && (
        <PreCallBrief key={`${upcomingId}:${meetingLead?.leadSelectionVersion || ""}`} callId={upcomingId} />
      )}

      {setupCollapsed ? (
        <button
          type="button"
          onClick={() => setExpandSetup(true)}
          className="mb-6 flex w-full items-center gap-3 rounded-2xl border border-sage/30 bg-sage/[0.05] px-4 py-3 text-left transition hover:border-sage/50"
        >
          <span className="font-mono text-[0.6rem] uppercase tracking-[0.15em] text-sage">
            plan
          </span>
          <span className="truncate font-mono text-[0.66rem] text-muted">
            {candidate || "untitled"} · {selectedComps.length} focus active
            {suggestedComps.length - selectedComps.length > 0
              ? ` · ${suggestedComps.length - selectedComps.length} covered`
              : ""}
          </span>
          <span className="ml-auto whitespace-nowrap font-mono text-[0.6rem] uppercase tracking-wider text-muted">
            {"\u25B8"} expand setup
          </span>
        </button>
      ) : (
        <div id="call-setup" className="mx-auto mb-6 w-full max-w-5xl scroll-mt-4 overflow-hidden rounded-2xl border border-edge bg-panel/60">
          {callLive && (
            <button
              type="button"
              onClick={() => setExpandSetup(false)}
              className="flex w-full items-center justify-end gap-2 border-b border-edge bg-ink/40 px-4 py-2 font-mono text-[0.6rem] uppercase tracking-wider text-muted transition hover:text-bone"
            >
              {"\u25BE"} collapse setup
            </button>
          )}
        {briefSetupOpen && planStage === "full" && !callLive && (
          <button
            type="button"
            onClick={() => setBriefSetupOpen(false)}
            className="flex w-full items-center justify-end gap-2 border-b border-edge bg-ink/40 px-4 py-2 font-mono text-[0.6rem] uppercase tracking-wider text-muted transition hover:text-amber"
          >
            {"▴"} back to brief
          </button>
        )}
        <div className={briefMode ? "min-w-0" : "grid min-w-0 grid-cols-1 md:grid-cols-2"}>
          {/* LEFT - stepped setup. Condenses to a one-line strip once the brief
              is built, so the plan can use the full page width. */}
          {briefMode ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-edge bg-ink/40 px-5 py-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-[0.6rem] uppercase tracking-[0.12em] text-muted">
                {callType && callType !== "general" && (
                  <span className="text-amber">
                    {"●"} {callType} call
                  </span>
                )}
                {candidate.trim() && (
                  <span className="text-bone/80">{candidate.trim()}</span>
                )}
                <span>
                  {source === "meet" ? "Meet / Teams / Zoom" : "in-app link / bot"}
                </span>
                {loadedDocs.length > 0 && (
                  <span>
                    {loadedDocs.length} doc{loadedDocs.length === 1 ? "" : "s"}
                  </span>
                )}
              </div>
              <button
                onClick={() => setBriefSetupOpen(true)}
                className="shrink-0 rounded-full border border-edge px-3 py-1 font-mono text-[0.58rem] uppercase tracking-wider text-muted transition hover:border-amber/50 hover:text-amber"
              >
                {"▾"} edit setup
              </button>
            </div>
          ) : (
          <div className="min-w-0 flex flex-col border-edge md:border-r">
            {/* STEP 1 - Intent */}
            <div className="min-w-0 border-b border-edge px-4 py-3.5 sm:px-5">
              <div className="mb-2 flex flex-wrap items-center gap-2.5">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-amber font-mono text-[0.6rem] text-amber">
                  1
                </span>
                <span className="font-mono text-[0.65rem] uppercase tracking-[0.18em] text-bone">
                  Intent
                </span>
                <span className="ml-auto">
                  {intentLoading ? (
                    <span className="font-mono text-[0.55rem] uppercase tracking-wider text-amber">
                      loading context
                    </span>
                  ) : (
                    <VoiceNoteButton
                      onText={appendBrief}
                      label="intent"
                      stopKey={`${room}:${callLive}:${ended}`}
                      disabled={prepping || ended}
                    />
                  )}
                </span>
              </div>
              <div className="relative min-h-[9rem]" aria-busy={intentLoading}>
                <textarea
                  ref={briefRef}
                  value={brief}
                  onChange={(e) => {
                    intentEditedRef.current = true;
                    setBrief(e.target.value);
                  }}
                  rows={7}
                  disabled={intentLoading || prepping}
                  placeholder="e.g. Met Steve at a wedding - he runs a finance business and wants help building software. I want to understand his needs, whether he's a serious buyer, and what kind of system fits."
                  className="max-h-[40vh] min-h-[9rem] w-full resize-y overflow-y-auto rounded-lg border border-edge bg-ink/60 px-3 py-2 font-sans text-sm leading-relaxed text-bone outline-none transition placeholder:text-muted/50 focus:border-amber/60 disabled:cursor-wait"
                />
                {intentLoading ? (
                  <div className="absolute inset-0 z-10">
                    <MatrixRain
                      size="compact"
                      messages={[
                        "loading call context",
                        "checking the last conversation",
                        "refreshing the latest email",
                        "preparing your intent",
                      ]}
                    />
                  </div>
                ) : null}
              </div>
              <p className="mt-1.5 font-mono text-[0.62rem] leading-relaxed text-muted">
                Optional preparation. Review or change your intent, then build focus
                when you want. You can start the call without a focus or plan.
              </p>
              {prepIdentityNotice && (
                <p role="status" className="mt-2 text-sm text-sky">
                  {prepIdentityNotice}
                </p>
              )}

              {prepContextChanged && (
                <p role="status" className="mt-2 text-sm text-amber">
                  Email or intent has changed since this focus was built. Rebuild focus to use the latest context.
                </p>
              )}
              {/* Build focus first. Once it exists, the focus is reviewed before
                  the next action appears directly underneath it. */}
              {planStage !== "full" && (
                <div className="mt-3 border-t border-edge/70 pt-3">
                  {planStage === "none" && (
                    <>
                      <button
                        onClick={async () => {
                          if (linkedCompanyRef.current?.id)
                            await saveClientEmailCtx();
                          prep("focus");
                        }}
                        disabled={
                          intentLoading || prepping || (!brief.trim() && !(cvReady && role.trim()))
                        }
                        className="w-full rounded-lg border border-amber/60 bg-amber/15 px-5 py-3 font-mono text-[0.7rem] uppercase tracking-wider text-amber transition hover:bg-amber/25 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {prepping ? "Building focus..." : "Build focus"}
                      </button>
                      <p className="mt-1.5 font-mono text-[0.58rem] leading-relaxed text-muted">
                        Checks the latest email and intent, then uses call actions, client memory and
                        documents. Nothing else is built yet.
                      </p>
                    </>
                  )}

                  {suggestedComps.length > 0 && (
                    <div className="mt-3 rounded-xl border border-amber/40 bg-amber/[0.06] p-3">
                      <div className="mb-1 flex items-center justify-between gap-2">
                        <p className="font-mono text-[0.62rem] uppercase tracking-[0.18em] text-amber">
                          Focus <span className="text-muted">- priority order</span>
                        </p>
                        <button
                          onClick={() => prep("refocus")}
                          disabled={prepping || intentLoading}
                          title="Re-derive the focus from your intent and documents, keeping your edits"
                          className="shrink-0 rounded-full border border-amber/50 bg-amber/10 px-3 py-1 font-mono text-[0.56rem] uppercase tracking-wider text-amber transition hover:bg-amber/20 disabled:opacity-40"
                        >
                          {"\u21BB"} Rebuild
                        </button>
                      </div>
                      <p className="mb-3 font-mono text-[0.58rem] leading-relaxed text-muted">
                        Drag or use the arrows to rank. Remove anything that
                        should not steer the call, or add your own.
                      </p>
                      <SortableFocusList
                        items={suggestedComps}
                        activeItems={selectedComps}
                        onReorder={setSuggestedComps}
                        onToggle={toggleComp}
                        onDelete={deleteComp}
                        onAdd={addComp}
                      />
                    </div>
                  )}

                  {planStage === "focus" && (
                    <div className="mt-3 rounded-xl border border-sage/45 bg-sage/[0.07] p-3">
                      <button
                        onClick={async () => {
                          if (linkedCompanyRef.current?.id)
                            await saveClientEmailCtx();
                          prep("full");
                        }}
                        disabled={
                          intentLoading || prepping || (!brief.trim() && !(cvReady && role.trim()))
                        }
                        className="w-full rounded-lg border border-sage/60 bg-sage/15 px-5 py-3 font-mono text-[0.7rem] uppercase tracking-wider text-sage transition hover:bg-sage/25 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {prepping ? "Building the plan..." : "Build plan from this focus"}
                      </button>
                      <p className="mt-1.5 text-center font-mono text-[0.58rem] leading-relaxed text-muted">
                        Uses only the priorities you kept above.
                      </p>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Email context - the thread so far, where most prep info lives. */}
            {linkedCompany && (
              <div className="min-w-0 border-b border-edge px-4 py-3.5 sm:px-5">
                <div className="mb-2 flex flex-wrap items-center gap-2.5">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-sky font-mono text-[0.55rem] text-sky">
                    {"✉"}
                  </span>
                  <span className="font-mono text-[0.65rem] uppercase tracking-[0.18em] text-bone">
                    Email context
                  </span>
                  <span className="flex w-full flex-wrap items-center justify-between gap-2 sm:ml-auto sm:w-auto sm:justify-end">
                    <span className="font-mono text-[0.52rem] tracking-wider text-muted">
                      {clientEmailCtx.trim() && emailCtxUpdatedAt
                        ? `updated ${new Date(emailCtxUpdatedAt).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}`
                        : emailPullNote || "no email context saved"}
                    </span>
                    {emailCtxSaved && (
                      <span className="font-mono text-[0.54rem] uppercase tracking-wider text-sage">
                        saved ✓
                      </span>
                    )}
                    <VoiceNoteButton
                      label="email context"
                      stopKey={`${room}:${callLive}:${ended}`}
                      disabled={prepping || ended}
                      onText={(t) => {
                        emailEditedRef.current = true;
                        setClientEmailCtx((p) =>
                          p.trim() ? `${p.trim()} ${t}` : t
                        );
                      }}
                    />
                  </span>
                </div>
                {emailPullNote && (
                  <p role="status" className="mb-2 text-xs text-sky">{emailPullNote}</p>
                )}
                <textarea
                  value={clientEmailCtx}
                  onChange={(e) => { emailEditedRef.current = true; setClientEmailCtx(e.target.value); }}
                  onBlur={saveClientEmailCtx}
                  rows={5}
                  placeholder="Latest from the email thread - what they've said, where it's up to, what's outstanding. This shapes the focus and intent, and the cues on the call."
                  className="max-h-[36vh] min-h-[6rem] w-full resize-y overflow-y-auto rounded-lg border border-edge bg-ink/60 px-3 py-2 font-sans text-sm leading-relaxed text-bone outline-none transition placeholder:text-muted/50 focus:border-sky/60"
                />
                <div className="mt-1.5 flex items-center justify-between gap-2">
                  <p className="font-mono text-[0.62rem] leading-relaxed text-muted">
                    Saved to the client and fed into the plan - most of your
                    context lives here.
                  </p>
                  <button
                    type="button"
                    onClick={saveClientEmailCtx}
                    disabled={emailCtxSaving}
                    className="shrink-0 rounded-full border border-sky/60 bg-sky/15 px-3 py-1 font-mono text-[0.56rem] uppercase tracking-wider text-sky transition hover:bg-sky/25 disabled:opacity-40"
                  >
                    {emailCtxSaving ? "saving…" : "save"}
                  </button>
                </div>
              </div>
            )}

            {/* STEP 2 - Who & context */}
            <div className="min-w-0 border-b border-edge px-4 py-3.5 sm:px-5">
              <div className="mb-3 flex flex-wrap items-center gap-2.5">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-amber font-mono text-[0.6rem] text-amber">
                  2
                </span>
                <span className="font-mono text-[0.65rem] uppercase tracking-[0.18em] text-bone">
                  Who &amp; context
                </span>
                <span className="w-full font-mono text-[0.58rem] text-muted sm:ml-auto sm:w-auto">
                  optional - sharpens the plan
                </span>
              </div>
              <div className="flex flex-col gap-2.5">
                <div className="grid min-w-0 grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <label className="block">
                    <span className="mb-1.5 block font-mono text-[0.58rem] uppercase tracking-[0.18em] text-muted">
                      Name
                    </span>
                    <input
                      value={candidate}
                      placeholder="if you have one"
                      onChange={(e) => setCandidate(e.target.value)}
                      className="w-full rounded-lg border border-edge bg-ink/60 px-3 py-2 font-sans text-sm text-bone outline-none transition placeholder:text-muted/60 focus:border-amber/60"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1.5 block font-mono text-[0.58rem] uppercase tracking-[0.18em] text-muted">
                      Role / title
                    </span>
                    <input
                      value={role}
                      placeholder="e.g. Founder"
                      onChange={(e) => setRole(e.target.value)}
                      className="w-full rounded-lg border border-edge bg-ink/60 px-3 py-2 font-sans text-sm text-bone outline-none transition placeholder:text-muted/60 focus:border-amber/60"
                    />
                  </label>
                </div>
                <div>
                  <span className="mb-1.5 block font-mono text-[0.58rem] uppercase tracking-[0.18em] text-muted">
                    Public link - website or public profile
                  </span>
                  <div className="grid min-w-0 grid-cols-2 gap-2 sm:flex sm:flex-wrap">
                    <input
                      value={publicLink}
                      placeholder="https://theircompany.com"
                      onChange={(e) => setPublicLink(e.target.value)}
                      className="col-span-2 min-w-0 w-full rounded-lg border border-edge bg-ink/60 px-3 py-2 font-sans text-sm text-bone outline-none transition placeholder:text-muted/60 focus:border-sky/60 sm:w-auto sm:flex-1"
                    />
                    <button
                      type="button"
                      onClick={research}
                      disabled={researching || !publicLink.trim()}
                      className="min-h-11 min-w-0 rounded-lg border border-sky/50 bg-sky/10 px-3 py-2 font-mono text-[0.62rem] uppercase tracking-wider text-sky transition hover:bg-sky/20 disabled:cursor-not-allowed disabled:opacity-40"
                      title="Read a single public page (a company or about page) and fold it into your plan"
                    >
                      {researching ? "reading..." : "Research page"}
                    </button>
                    <button
                      type="button"
                      onClick={researchPerson}
                      disabled={
                        personStage === "identifying" ||
                        personStage === "briefing"
                      }
                      className="min-h-11 min-w-0 rounded-lg border border-amber/50 bg-amber/10 px-3 py-2 font-mono text-[0.62rem] uppercase tracking-wider text-amber transition hover:bg-amber/20 disabled:cursor-not-allowed disabled:opacity-40"
                      title="Find who you're meeting on the open web. It shows who it found first, you confirm, then it writes the brief into your focus. LinkedIn is never scraped, only used to identify them."
                    >
                      {personStage === "identifying"
                        ? "checking..."
                        : personStage === "briefing"
                        ? "briefing..."
                        : personStage === "confirm"
                        ? "Confirm and brief"
                        : "Research person"}
                    </button>
                    {personStage === "confirm" && (
                      <button
                        type="button"
                        onClick={() => {
                          setPersonStage("idle");
                          personIdRef.current = null;
                          setResearchNote("");
                        }}
                        className="min-h-11 min-w-0 rounded-lg border border-edge px-3 py-2 font-mono text-[0.62rem] uppercase tracking-wider text-muted transition hover:text-bone"
                      >
                        not them
                      </button>
                    )}
                  </div>
                  {(contactEmail || titleCompany) && (
                    <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[0.6rem] leading-relaxed text-muted">
                      {contactEmail && (
                        <span>
                          Contact:{" "}
                          <span className="text-bone">{contactEmail}</span>
                        </span>
                      )}
                      {contactEmail && websiteFromEmail(contactEmail) && (
                        <button
                          type="button"
                          onClick={() =>
                            setPublicLink(websiteFromEmail(contactEmail))
                          }
                          className="rounded border border-sky/40 px-1.5 py-0.5 uppercase tracking-wider text-sky/90 transition hover:bg-sky/10"
                          title={`Put ${websiteFromEmail(contactEmail)} in the Public link`}
                        >
                          use {emailDomain(contactEmail)} as website
                        </button>
                      )}
                      {titleCompany && (
                        <span>
                          Company:{" "}
                          <span className="text-bone">{titleCompany}</span>
                        </span>
                      )}
                    </p>
                  )}
                  {researchNote && (
                    <p className="mt-1.5 font-mono text-[0.6rem] leading-relaxed text-sky/90">
                      {researchNote}
                    </p>
                  )}
                  <p className="mt-1.5 font-mono text-[0.6rem] leading-relaxed text-muted">
                    Research page reads one public page (a company or about
                    page). Research person searches the open web for who you're
                    meeting, using the linked client, the subject name, or a
                    LinkedIn link pasted above, and folds a prep brief into your
                    focus. LinkedIn pages themselves can't be read, the search
                    works around that.
                  </p>
                </div>
                <KnowledgePanel
                  candidate={candidate}
                  sessionId={room}
                  onUploaded={handleUploaded}
                />
                {loadedDocs.length > 0 && (
                  <p className="font-mono text-[0.66rem] text-muted">
                    in context: {loadedDocs.join(" \u00b7 ")}
                  </p>
                )}
              </div>
            </div>

            {/* STEP 3 - Call source */}
            <div className="px-5 py-3.5">
              <div className="mb-3 flex flex-wrap items-center gap-2.5">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-amber font-mono text-[0.6rem] text-amber">
                  3
                </span>
                <span className="font-mono text-[0.65rem] uppercase tracking-[0.18em] text-bone">
                  Call source
                </span>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setSource("inapp")}
                  className={`flex-1 rounded-lg border px-3 py-2 font-mono text-[0.62rem] uppercase tracking-wider transition ${
                    source === "inapp"
                      ? "border-amber bg-amber/15 text-amber"
                      : "border-edge text-muted hover:text-bone"
                  }`}
                >
                  In-app link / bot
                </button>
                <button
                  type="button"
                  onClick={() => setSource("meet")}
                  className={`flex-1 rounded-lg border px-3 py-2 font-mono text-[0.62rem] uppercase tracking-wider transition ${
                    source === "meet"
                      ? "border-amber bg-amber/15 text-amber"
                      : "border-edge text-muted hover:text-bone"
                  }`}
                >
                  Meet / Teams / Zoom
                </button>
              </div>
              {source === "inapp" ? (
                <div className="mt-3 flex flex-col gap-2.5">
                  <div>
                    <p className="mb-1.5 font-mono text-[0.6rem] uppercase tracking-[0.18em] text-amber">
                      Send this secure one-time join link
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="min-w-0 flex-1 break-all rounded-lg border border-edge bg-ink/60 px-3 py-2 font-mono text-xs text-bone">
                        {joinLink || "created when you press copy"}
                      </code>
                      <button
                        onClick={copy}
                        disabled={joinLinkLoading}
                        className="shrink-0 rounded-full border border-amber/50 px-4 py-2 font-mono text-[0.62rem] uppercase tracking-wider text-amber transition hover:bg-amber/10 disabled:opacity-40"
                      >
                        {joinLinkLoading
                          ? "securing..."
                          : copied
                          ? "copied"
                          : "copy"}
                      </button>
                      {joinLink && (
                        <button
                          type="button"
                          onClick={() => {
                            setJoinLink("");
                            setCopied(false);
                          }}
                          disabled={joinLinkLoading}
                          className="shrink-0 rounded-full border border-edge px-3 py-2 font-mono text-[0.58rem] uppercase tracking-wider text-muted transition hover:border-amber/50 hover:text-bone disabled:opacity-40"
                        >
                          new link
                        </button>
                      )}
                    </div>
                    <p className="mt-1.5 font-mono text-[0.55rem] leading-relaxed text-muted">
                      Expires after 24 hours and opens for the first candidate
                      browser only. Pressing copy again reuses the same link.
                    </p>
                  </div>
                  <a
                    href={botLink || "#"}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-block self-start rounded-full border border-sage/50 px-4 py-2 font-mono text-[0.62rem] uppercase tracking-wider text-sage transition hover:bg-sage/10"
                  >
                    Open practice bot (same room)
                  </a>
                </div>
              ) : (
                <div className="mt-3 rounded-lg border border-dashed border-edge bg-ink/30 px-3 py-2.5">
                  <p className="font-mono text-[0.6rem] leading-relaxed text-muted">
                    Paste the meeting link and send the bot in the{" "}
                    <span className="text-amber">Meet / Teams / Zoom</span> panel
                    just below - one place to add the link, send the bot and watch
                    it join. The transcript, cues, summary and scoring then run
                    exactly as an in-app call.
                  </p>
                </div>
              )}
            </div>
          </div>
          )}

          {/* RIGHT - the generated plan (spans full width in brief mode) */}
          <div className="relative min-w-0 flex flex-col gap-3 px-4 py-4 sm:px-5">
            {prepping && suggestedComps.length > 0 ? (
              // BUILDING THE PLAN: the focus the user just locked stays pinned
              // at the top while the rest of the brief unfurls beneath it in
              // place (skeletons). No screen swap - the plan grows from the
              // focus on the same surface.
              <>
                <div className="rounded-xl border border-amber/50 bg-amber/[0.08] p-3.5">
                  <p className="mb-2 flex items-center gap-1.5 font-mono text-[0.6rem] uppercase tracking-[0.18em] text-amber">
                    {"\u{1F512}"} Focus locked
                    <span className="text-muted">- building your plan around it</span>
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {suggestedComps.map((c, i) => (
                      <span
                        key={i}
                        className="rounded-full bg-amber/15 px-2.5 py-1 font-mono text-[0.62rem] text-amber/90"
                      >
                        {i + 1} {"\u00B7"} {c}
                      </span>
                    ))}
                  </div>
                </div>
                <MatrixRain
                  messages={[
                    "reading the brief",
                    "folding in the document",
                    "shaping the approach",
                    "writing the playbook",
                    "setting the goals",
                  ]}
                />
              </>
            ) : prepping ? (
              <MatrixRain
                messages={[
                  "reading the brief",
                  "folding in the document",
                  "shaping the approach",
                  "ranking focus areas",
                  "writing the playbook",
                ]}
              />
            ) : suggestedComps.length === 0 && !character && !background ? (
              <div className="flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-edge p-6 text-center">
                <p className="font-mono text-[0.66rem] uppercase tracking-wider text-bone">
                  Your plan appears here
                </p>
                <p className="mt-1.5 max-w-[15rem] font-mono text-[0.62rem] leading-relaxed text-muted/70">
                  Write the intent (and optionally a link), then Build focus -
                  you'll get the ranked focus to lock in first, then build the
                  full plan around it.
                </p>
              </div>
            ) : (
              <>
                {callType && callType !== "general" && (
                  <span className="self-start rounded-full border border-amber px-3 py-1 font-mono text-[0.58rem] uppercase tracking-[0.12em] text-amber">
                    {"\u25CF"} {callType} call
                  </span>
                )}
                {background && (
                  <div className="rounded-xl border border-sky/40 bg-sky/[0.06] p-3.5">
                    <p className="mb-1 font-mono text-[0.58rem] uppercase tracking-[0.18em] text-sky">
                      Background
                    </p>
                    <p className="whitespace-pre-line font-sans text-sm leading-relaxed text-bone/85">
                      {background}
                    </p>
                  </div>
                )}
                {/* NEW DOCUMENT prompt: a doc was added after the focus was
                    built. Offer to fold it in by rebuilding the focus. */}
                {(newDocFlag || (activityContextId && activityContextId !== activityContextSeen)) && suggestedComps.length > 0 && (
                  <div className="flex items-center gap-3 rounded-xl border border-sky/45 bg-sky/[0.08] px-3.5 py-3">
                    <span className="text-base text-sky">{"\u2295"}</span>
                    <p className="flex-1 font-sans text-[0.78rem] leading-snug text-bone/90">
                      <span className="text-sky">{activityContextId && activityContextId !== activityContextSeen ? "New client action logged" : "New document added"}</span> — rebuild the focus to include it. Your saved intent and manual focus have not been changed.
                    </p>
                    <button
                      onClick={() => prep("refocus")}
                      disabled={prepping || intentLoading}
                      className="shrink-0 rounded-full border border-sky/60 bg-sky/15 px-3 py-1.5 font-mono text-[0.58rem] uppercase tracking-wider text-sky transition hover:bg-sky/25 disabled:opacity-40"
                    >
                      {"\u21BB"} Rebuild focus
                    </button>
                  </div>
                )}
                {/* FOCUS - the spine. Pinned first; once the plan is built it
                    is framed as locked, with the plan unfurled beneath it. */}
                {suggestedComps.length > 0 && planStage === "full" && (
                  <div
                    className={
                      planStage === "full"
                        ? "rounded-xl border border-amber/50 bg-amber/[0.08] p-3.5"
                        : ""
                    }
                  >
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <p className="flex items-center gap-1.5 font-mono text-[0.62rem] uppercase tracking-[0.18em] text-amber">
                        {planStage === "full" ? (
                          <>
                            {"\u{1F512}"} Focus locked{" "}
                            <span className="text-muted">- plan built around this</span>
                          </>
                        ) : (
                          <>
                            Focus <span className="text-muted">- priority order</span>
                          </>
                        )}
                      </p>
                      <button
                        onClick={() => prep("refocus")}
                        disabled={prepping || intentLoading}
                        title="Re-derive the focus from your intent + documents, keeping your edits"
                        className="shrink-0 rounded-full border border-amber/50 bg-amber/10 px-3 py-1 font-mono text-[0.56rem] uppercase tracking-wider text-amber transition hover:bg-amber/20 disabled:opacity-40"
                      >
                        {"\u21BB"} Rebuild focus
                      </button>
                    </div>
                    <p className="mb-3 font-mono text-[0.58rem] leading-relaxed text-muted">
                      {planStage === "full"
                        ? "Edit and hit Refresh from focus to re-steer the plan - this list stays exactly as you set it. Rebuild focus re-derives it from your intent + documents and keeps your edits."
                        : "Drag or arrows to rank. Delete with \u00D7, or add your own. Rebuild focus re-derives the list from your intent + documents and keeps anything you've added."}
                    </p>
                    <SortableFocusList
                      items={suggestedComps}
                      activeItems={selectedComps}
                      onReorder={setSuggestedComps}
                      onToggle={toggleComp}
                      onDelete={deleteComp}
                      onAdd={addComp}
                    />
                  </div>
                )}
                {/* Brief cards flow into two columns once the plan is built, so
                    they fill the full page width instead of one tall column. */}
                <div
                  className={
                    briefMode
                      ? "gap-3 [&>*]:mb-3 [&>*]:break-inside-avoid md:columns-2"
                      : "flex flex-col gap-3"
                  }
                >
                {character && (
                  <div className="rounded-xl border border-sage/40 bg-sage/[0.06] p-3.5">
                    <p className="mb-1 font-mono text-[0.58rem] uppercase tracking-[0.18em] text-sage">
                      Your read on them
                    </p>
                    <p className="font-sans text-sm leading-relaxed text-bone/85">
                      {character}
                    </p>
                  </div>
                )}
                {suggestions.some((s) => s.kind === "opening") && (
                  <div className="rounded-xl border border-edge bg-panel2/40 p-3.5">
                    <p className="mb-2 font-mono text-[0.62rem] uppercase tracking-[0.18em] text-sky">
                      Opening questions{" "}
                      <span className="text-muted">- ways in</span>
                    </p>
                    <ul className="flex flex-col gap-2">
                      {suggestions
                        .filter((s) => s.kind === "opening")
                        .map((s) => (
                          <li
                            key={s.id}
                            className="font-sans text-[0.82rem] leading-snug text-bone/85"
                          >
                            {s.text}
                            {s.why ? (
                              <span className="text-muted"> {"\u2014"} {s.why}</span>
                            ) : null}
                          </li>
                        ))}
                    </ul>
                  </div>
                )}
                {playbook.length > 0 && (
                  <div className="rounded-xl border border-edge bg-panel2/40 p-3.5">
                    <p className="mb-2 font-mono text-[0.62rem] uppercase tracking-[0.18em] text-amber">
                      Playbook{" "}
                      <span className="text-muted">- tailored to this call</span>
                    </p>
                    <ul className="flex flex-col gap-2">
                      {playbook.map((p, i) => (
                        <li
                          key={i}
                          className="font-sans text-[0.82rem] leading-snug text-bone/85"
                        >
                          <span className="text-bone">{p.label}:</span>{" "}
                          {p.detail}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {!salesPlan.products.includes("adam") && salesScript && !salesScript.version && salesScript.steps.length > 0 && (
                  <div className="rounded-xl border border-sage/40 bg-sage/[0.06] p-3.5">
                    <p className="mb-1 font-mono text-[0.62rem] uppercase tracking-[0.18em] text-sage">
                      Adaptive sales script
                    </p>
                    <p className="mb-3 text-[0.76rem] leading-snug text-muted">
                      Use the route, not a rigid speech. Live coaching adapts the next question to their answer.
                    </p>
                    <ol className="space-y-2.5">
                      {salesScript.steps.map((step, i) => (
                        <li key={`${step.stage}-${i}`} className="rounded-lg border border-edge/70 bg-ink/35 p-3">
                          <div className="flex items-center gap-2">
                            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-sage/15 font-mono text-[0.58rem] text-sage">
                              {i + 1}
                            </span>
                            <p className="font-mono text-[0.56rem] uppercase tracking-[0.16em] text-sage/80">
                              {step.stage}
                            </p>
                          </div>
                          <p className="mt-2 font-display text-[1rem] leading-snug text-bone">
                            {step.line}
                          </p>
                          <div className="mt-2 grid gap-2 text-[0.74rem] leading-snug sm:grid-cols-2">
                            {step.listenFor ? (
                              <p className="text-muted">
                                <span className="text-sky">Listen for:</span> {step.listenFor}
                              </p>
                            ) : null}
                            {step.nextMove ? (
                              <p className="text-muted">
                                <span className="text-amber">Then:</span> {step.nextMove}
                              </p>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ol>
                    {salesScript.coachingReminders?.length ? (
                      <div className="mt-3 border-t border-edge/70 pt-3">
                        <p className="font-mono text-[0.54rem] uppercase tracking-[0.16em] text-amber">
                          Learned from your call coaching
                        </p>
                        <ul className="mt-1.5 space-y-1 text-[0.76rem] leading-snug text-bone/75">
                          {salesScript.coachingReminders.map((item, i) => (
                            <li key={i}>• {item}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                )}
                {pitchKit && (
                  <div className="rounded-xl border border-sky/40 bg-sky/[0.06] p-3.5">
                    <p className="mb-2 font-mono text-[0.62rem] uppercase tracking-[0.18em] text-sky">
                      Pitch kit{" "}
                      <span className="text-muted">
                        - what to land with this buyer
                      </span>
                    </p>
                    {Array.isArray(pitchKit.benefits) &&
                      pitchKit.benefits.length > 0 && (
                        <div className="mb-2.5">
                          <p className="mb-1 font-mono text-[0.54rem] uppercase tracking-wider text-amber">
                            benefits to land
                          </p>
                          <ul className="flex flex-col gap-1">
                            {pitchKit.benefits.map((b: any, i: number) => (
                              <li
                                key={i}
                                className="font-sans text-[0.82rem] leading-snug text-bone/85"
                              >
                                <span className="text-bone">{b.benefit}</span>
                                {b.need ? (
                                  <span className="text-muted">
                                    {" — for: "}
                                    {b.need}
                                  </span>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    {Array.isArray(pitchKit.proofPoints) &&
                      pitchKit.proofPoints.length > 0 && (
                        <div className="mb-2.5">
                          <p className="mb-1 font-mono text-[0.54rem] uppercase tracking-wider text-sage">
                            proof points
                          </p>
                          <ul className="flex flex-col gap-1">
                            {pitchKit.proofPoints.map((p: string, i: number) => (
                              <li
                                key={i}
                                className="font-sans text-[0.82rem] leading-snug text-bone/85"
                              >
                                {"•"} {p}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    {Array.isArray(pitchKit.mustMention) &&
                      pitchKit.mustMention.length > 0 && (
                        <div className="mb-2.5">
                          <p className="mb-1 font-mono text-[0.54rem] uppercase tracking-wider text-rust">
                            don't forget
                          </p>
                          <ul className="flex flex-col gap-1">
                            {pitchKit.mustMention.map((p: string, i: number) => (
                              <li
                                key={i}
                                className="font-sans text-[0.82rem] leading-snug text-bone/85"
                              >
                                {"•"} {p}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    {Array.isArray(pitchKit.differentiators) &&
                      pitchKit.differentiators.length > 0 && (
                        <div className="mb-2.5">
                          <p className="mb-1 font-mono text-[0.54rem] uppercase tracking-wider text-sky">
                            only you
                          </p>
                          <ul className="flex flex-col gap-1">
                            {pitchKit.differentiators.map(
                              (p: string, i: number) => (
                                <li
                                  key={i}
                                  className="font-sans text-[0.82rem] leading-snug text-bone/85"
                                >
                                  {"•"} {p}
                                </li>
                              )
                            )}
                          </ul>
                        </div>
                      )}
                    {Array.isArray(pitchKit.objections) &&
                      pitchKit.objections.length > 0 && (
                        <div>
                          <p className="mb-1 font-mono text-[0.54rem] uppercase tracking-wider text-muted">
                            likely objections
                          </p>
                          <ul className="flex flex-col gap-1">
                            {pitchKit.objections.map((o: any, i: number) => (
                              <li
                                key={i}
                                className="font-sans text-[0.82rem] leading-snug text-bone/85"
                              >
                                <span className="text-bone">{o.objection}</span>
                                {o.response ? (
                                  <span className="text-muted">
                                    {" → "}
                                    {o.response}
                                  </span>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                  </div>
                )}
                {goals.length > 0 && (
                  <div className="rounded-xl border border-edge bg-panel2/40 p-3.5">
                    <p className="mb-2 font-mono text-[0.62rem] uppercase tracking-[0.18em] text-sage">
                      Goals{" "}
                      <span className="text-muted">- what a good call looks like</span>
                    </p>
                    <ul className="flex flex-col gap-1.5">
                      {goals.map((g, i) => (
                        <li
                          key={i}
                          className="flex items-start gap-2.5 font-sans text-[0.82rem] leading-snug text-bone/85"
                        >
                          <span className="mt-[0.45rem] h-1.5 w-1.5 shrink-0 rounded-full bg-sage/70" />
                          {g.text}
                        </li>
                      ))}
                      <p className="mt-1 font-mono text-[0.56rem] leading-relaxed text-muted/70">
                        You tick these off live during the call.
                      </p>
                    </ul>
                  </div>
                )}
                {privateNotes.length > 0 && (
                  <div className="rounded-xl border border-dashed border-rust/50 bg-rust/[0.05] p-3.5">
                    <p className="mb-2 font-mono text-[0.62rem] uppercase tracking-[0.18em] text-rust">
                      {"\u2691"} Keep in mind{" "}
                      <span className="text-muted">- private, do NOT raise on the call</span>
                    </p>
                    <ul className="flex flex-col gap-1.5">
                      {privateNotes.map((n, i) => (
                        <li
                          key={i}
                          className="font-sans text-[0.8rem] leading-snug text-bone/80"
                        >
                          {n}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                </div>
              </>
            )}
          </div>
        </div>

        {/* Plan maintenance stays here. Starting, wrapping and ending the call
            live in the fixed control dock so the next action never disappears. */}
        {planStage === "full" && (
        <div className="flex flex-col items-start gap-3 border-t border-edge bg-ink/40 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="font-mono text-[0.63rem] leading-relaxed text-muted">
            Edit the focus anytime, then refresh the questions, playbook and
            goals around it. Start call is always available at the bottom.
          </p>
          <div className="flex shrink-0 flex-wrap gap-2">
            <button
              onClick={async () => {
                // Persist the latest email context first so the planner reads it.
                if (linkedCompanyRef.current?.id) await saveClientEmailCtx();
                prep("full");
              }}
              disabled={intentLoading || prepping || (!brief.trim() && !(cvReady && role.trim()))}
              className="rounded-full border border-amber/60 bg-amber/15 px-5 py-2.5 font-mono text-[0.7rem] uppercase tracking-wider text-amber transition hover:bg-amber/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {prepping ? "working..." : "Refresh from focus"}
            </button>
          </div>
        </div>
        )}

          {manualRecap && (
            <div className="fixed inset-0 z-[65] flex items-center justify-center overflow-y-auto bg-ink/80 p-4 backdrop-blur-sm">
              <div className="my-auto max-h-[calc(100dvh-2rem)] w-full max-w-[640px] overflow-y-auto rounded-2xl border border-sky/40 bg-panel p-6 shadow-2xl">
                <div className="mb-2 flex items-center justify-between gap-3">
                  <p className="font-mono text-[0.68rem] uppercase tracking-[0.2em] text-sky">
                    {"\u2726"} Complete without bot
                  </p>
                  <button
                    type="button"
                    onClick={() => setManualRecap(false)}
                    className="font-mono text-[0.62rem] uppercase tracking-wider text-muted transition hover:text-rust"
                  >
                    close
                  </button>
                </div>
                <p className="mb-4 font-mono text-[0.62rem] leading-relaxed text-muted">
                  Type or dictate what happened, who was involved, the outcome
                  and what needs doing next. LiveCoach will save the summary,
                  create any clear to-dos and mark this scheduled call complete.
                </p>
                <div className="mb-3 flex items-center gap-3">
                  <button
                    type="button"
                    onClick={toggleRecapMic}
                    title={recapListening ? "tap to pause" : "tap to record"}
                    className={`flex h-12 w-12 items-center justify-center rounded-full border text-lg transition ${
                      recapListening
                        ? "border-rust bg-rust text-white animate-pulse"
                        : "border-sky/60 bg-sky/15 text-sky hover:bg-sky/25"
                    }`}
                  >
                    {recapListening ? "\u23F9" : "\u{1F3A4}"}
                  </button>
                  <span className="font-mono text-[0.6rem] uppercase tracking-wider text-muted">
                    {recapListening ? "listening\u2026 tap to pause" : "tap to record"}
                  </span>
                </div>
                <textarea
                  value={recapText}
                  onChange={(e) => setRecapText(e.target.value)}
                  rows={12}
                  placeholder="Add your summary of what happened on the call\u2026"
                  className="w-full resize-y rounded-lg border border-edge bg-ink/60 px-4 py-3 font-sans text-[0.95rem] leading-relaxed text-bone outline-none transition placeholder:text-muted/50 focus:border-sky/60"
                />
                <div className="mt-4 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setManualRecap(false)}
                    className="rounded-full border border-edge px-4 py-2 font-mono text-[0.64rem] uppercase tracking-wider text-muted transition hover:text-bone"
                  >
                    cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setManualRecap(false);
                      endAndSummarise();
                    }}
                    disabled={summarising || recapText.trim().length < 20}
                    className="rounded-full border border-sky/60 bg-sky/20 px-5 py-2.5 font-mono text-[0.68rem] uppercase tracking-wider text-sky transition hover:bg-sky/30 disabled:opacity-40"
                  >
                    {summarising ? "saving\u2026" : `save summary and complete ${"\u25B8"}`}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* call source + join link now live inside setup step 3 above */}

      {callLive && suggestedComps.length > 0 && (
        <div className="sticky top-12 z-20 mb-3 flex flex-wrap items-center gap-3 rounded-2xl border border-edge bg-panel/95 px-4 py-3 shadow-lg backdrop-blur">
          <input
            value={candidate}
            onChange={(e) => setCandidate(e.target.value)}
            placeholder="subject name"
            title="Fix the subject's name - the AI uses this spelling in cues, summary and report even if it was mis-heard"
            className="w-32 shrink-0 rounded-lg border border-edge bg-ink/60 px-2.5 py-1 font-mono text-[0.62rem] text-bone outline-none transition placeholder:text-muted/50 focus:border-amber/60"
          />
          <span className="shrink-0 font-mono text-[0.58rem] uppercase tracking-[0.16em] text-muted">
            intent
          </span>
          <div className="relative h-2 flex-1 overflow-hidden rounded-full bg-ink/70">
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-amber/70 to-amber transition-all duration-700"
              style={{ width: `${intentPct}%` }}
            />
          </div>
          <span className="shrink-0 font-mono text-sm font-medium tabular-nums text-amber">
            {intentPct}%
          </span>
          <button
            type="button"
            onClick={() => requestLiveSuggestion(true)}
            title="Get one suggestion right now. Otherwise cues come at the pace you set."
            className="shrink-0 rounded-full border border-amber/60 bg-amber/15 px-3 py-1.5 font-mono text-[0.55rem] uppercase tracking-wider text-amber transition hover:bg-amber/25"
          >
            {"⚡"} cue me
          </button>
          {/* Collapsed by default so it never competes with the transcript for
              attention. A dot shows when there is something in it. */}
          <button
            type="button"
            onClick={() => setNotesOpen((v) => !v)}
            title="Jot something down. It goes into the scorecard and your daily digest."
            className={`shrink-0 rounded-full border px-3 py-1.5 font-mono text-[0.55rem] uppercase tracking-wider transition ${
              notesOpen || notes.trim()
                ? "border-sky/60 bg-sky/15 text-sky hover:bg-sky/25"
                : "border-edge text-muted hover:border-sky/50 hover:text-sky"
            }`}
          >
            {"✎"} notes{notes.trim() ? " •" : ""}
          </button>
          {/* Cue pacing - dial each lane independently: fast 9s / med 30s / slow 60s. */}
          <div className="flex shrink-0 items-center gap-1">
            <span className="font-mono text-[0.5rem] uppercase tracking-wider text-muted">
              cues
            </span>
            {(["fast", "medium", "slow"] as const).map((sp) => (
              <button
                key={`cue-${sp}`}
                type="button"
                onClick={() => setCueSpeed(sp)}
                title={`Auto cues about every ${SPEEDS[sp] / 1000}s`}
                className={`rounded px-1.5 py-0.5 font-mono text-[0.52rem] uppercase transition ${
                  cueSpeed === sp
                    ? "bg-amber/20 text-amber"
                    : "text-muted hover:text-bone"
                }`}
              >
                {sp[0]}
              </button>
            ))}
            <span className="ml-1 font-mono text-[0.5rem] uppercase tracking-wider text-muted">
              say
            </span>
            {(["fast", "medium", "slow"] as const).map((sp) => (
              <button
                key={`say-${sp}`}
                type="button"
                onClick={() => setInsightSpeed(sp)}
                title={`'Say this' insights about every ${SPEEDS[sp] / 1000}s`}
                className={`rounded px-1.5 py-0.5 font-mono text-[0.52rem] uppercase transition ${
                  insightSpeed === sp
                    ? "bg-sky/20 text-sky"
                    : "text-muted hover:text-bone"
                }`}
              >
                {sp[0]}
              </button>
            ))}
          </div>
          {insightsOn && insightSpeed === "fast" && (
            <span
              title="The 'say this' advisor runs on Terra. At fast that is a call every 9 seconds, your most expensive mode. Use it only for short, high-stakes calls."
              className="flex-none rounded-full border border-rust/50 bg-rust/10 px-2 py-0.5 font-mono text-[0.5rem] uppercase tracking-wider text-rust"
            >
              {"⚠"} say=fast pricey
            </span>
          )}
          <button
            type="button"
            onClick={() => setInsightsOn((v) => !v)}
            title="Smart 'say this' insights (Terra, ~1 call/60s). Toggle off to save cost on calls that don't need it."
            className={`shrink-0 rounded-full border px-3 py-1.5 font-mono text-[0.55rem] uppercase tracking-wider transition ${
              insightsOn
                ? "border-sky/50 bg-sky/10 text-sky"
                : "border-edge text-muted hover:text-bone"
            }`}
          >
            {insightsOn ? "insights on" : "insights off"}
          </button>
          <CostMeter
            cost={cost}
            overBudget={overBudget}
            transportLabel={source === "meet" ? "Recall.ai" : "LiveKit"}
            projectedHourly={
              cost && callStartedAtRef.current
                ? projectHourlyGBP(
                    cost.totalGBP,
                    captureElapsedSeconds(callStartedAtRef.current, callEndedAtRef.current)
                  )
                : 0
            }
          />
        </div>
      )}

      {notesOpen && (
        <div className="mb-3 rounded-2xl border border-sky/40 bg-panel/60 px-4 py-3">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="font-mono text-[0.58rem] uppercase tracking-[0.16em] text-sky">
              your notes
            </span>
            <span className="font-mono text-[0.52rem] text-muted">
              saved with the scorecard when the call ends
            </span>
          </div>
          <textarea
            value={notes}
            onChange={(e) => {
              setNotes(e.target.value);
              notesRef.current = e.target.value;
            }}
            rows={3}
            placeholder="What you actually think. Goes into the scorecard and your daily digest."
            className="w-full resize-y rounded-lg border border-edge bg-ink/60 px-3 py-2 font-sans text-sm leading-relaxed text-bone outline-none transition placeholder:text-muted/50 focus:border-sky/60"
          />
        </div>
      )}

      {callLive && suggestedComps.length > 0 && (
        <div className="mb-3 flex items-center gap-2 overflow-x-auto rounded-2xl border border-edge bg-panel/50 px-4 py-2.5">
          <span className="shrink-0 font-mono text-[0.58rem] uppercase tracking-[0.16em] text-muted">
            focus
          </span>
          {suggestedComps.map((c, i) => {
            const active = selectedComps.includes(c);
            const serving = c === servingFocus;
            return (
              <span
                key={c}
                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-1 font-mono text-[0.6rem] uppercase tracking-wider ${
                  serving
                    ? "border-amber bg-amber/15 text-amber"
                    : active
                    ? "border-edge text-muted"
                    : "border-sage/40 text-sage line-through opacity-70"
                }`}
              >
                <button
                  type="button"
                  onClick={() => moveFocusLeft(c)}
                  disabled={i === 0}
                  title="move left (raise priority)"
                  className="text-current transition hover:opacity-100 disabled:opacity-20"
                >
                  {"\u2190"}
                </button>
                {serving && (
                  <span className="text-rust" title="serving now">
                    {"\u2665"}
                  </span>
                )}
                <span>{c}</span>
                {active ? (
                  <button
                    type="button"
                    onClick={() => markDoneFocus(c)}
                    title="mark done (covered)"
                    className="text-current transition hover:text-rust"
                  >
                    {"\u00D7"}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => toggleComp(c)}
                    title="bring back into play"
                    className="text-sage transition hover:opacity-100"
                  >
                    {"\u21BA"}
                  </button>
                )}
              </span>
            );
          })}
        </div>
      )}

      <div id="live-call-workspace" className="mb-6 scroll-mt-20">
        {/* Unmount the transcription stage once the call has ended so the
            socket / mic / bot listener fully stops (no lingering billing). */}
        {!ended &&
          (upcomingId && callEntryState !== "ready" ? (
            <p role="status" className="rounded-2xl border border-edge p-4 text-sm text-mist">
              {callEntryState === "unavailable"
                ? "This call could not be verified. Reopen it from your calls list to connect live coaching."
                : "Connecting to this meeting's verified call session…"}
            </p>
          ) : source === "meet" ? (
            <MeetStage
              key={room}
              room={room}
              onFinalTranscript={onFinalTranscript}
              onCandidateTurnEnd={handleCandidateTurnEnd}
              onSessionRecovered={resumeExistingSession}
              onCaptureState={receiveCaptureState}
              onCaptureEnded={async (sessionId) => {
                if (sessionId !== room) return;
                if (upcomingId && !linesRef.current.some(line => line.text.trim())) {
                  const result = await fetch(`/api/interview/summary-status?sessionId=${encodeURIComponent(sessionId)}`, {
                    cache: "no-store", signal: AbortSignal.timeout(10000),
                  }).then(response => response.ok ? response.json() : null).catch(() => null);
                  if (result?.phase === "empty" && result.restartUpcomingId === upcomingId &&
                      !callLiveRef.current && upcomingIdRef.current === upcomingId) {
                    setRestartNotetaker(true);
                    setStatus("The notetaker left without capturing speech. Restart it if the meeting is running.");
                    return;
                  }
                }
                if (!callLiveRef.current) void endAndSummarise();
              }}
              meetingUrl={meetingUrl}
              onMeetingUrlChange={setMeetingUrl}
              upcomingId={upcomingId}
              startRequest={botStartRequest}
              restartEmptyCapture={restartNotetaker}
              onSilenceTimeout={() => {
                setStatus(
                  "five minutes of silence detected - ending and summarising"
                );
                endAndSummarise();
              }}
            />
          ) : (
            <CallStage
              room={room}
              identity="Interviewer"
              role="interviewer"
              onFinalTranscript={onFinalTranscript}
              onCandidateTurnEnd={handleCandidateTurnEnd}
            />
          ))}
      </div>

      {/* Quick mid-call wrap-up card: confirm next steps out loud, then end. */}
      {wrapCard && (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-ink/80 p-4 backdrop-blur-sm">
          <div className="mt-6 w-full max-w-[680px] rounded-2xl border border-amber/40 bg-panel p-5 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <p className="font-mono text-[0.62rem] uppercase tracking-[0.2em] text-amber">
                {"✦"} Before you end - quick wrap-up
              </p>
              <button
                type="button"
                onClick={() => setWrapCard(null)}
                className="font-mono text-[0.58rem] uppercase tracking-wider text-muted transition hover:text-bone"
              >
                close
              </button>
            </div>

            {wrapCard.actions.length === 0 &&
            wrapCard.promises.length === 0 &&
            wrapCard.keyPoints.length === 0 &&
            wrapCard.openQuestions.length === 0 ? (
              <p className="font-sans text-sm text-muted">
                Nothing concrete captured yet. Keep talking and tap Summarise
                again.
              </p>
            ) : (
              <div className="flex flex-col gap-3">
                {wrapCard.actions.length > 0 && (
                  <div>
                    <p className="mb-1 font-mono text-[0.56rem] uppercase tracking-[0.18em] text-amber">
                      {"→"} Actions
                    </p>
                    <ul className="flex flex-col gap-1">
                      {wrapCard.actions.map((a, i) => (
                        <li
                          key={i}
                          className="font-sans text-[0.9rem] leading-snug text-bone"
                        >
                          <span className="text-sky">{a.who}:</span> {a.what}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {wrapCard.promises.length > 0 && (
                  <div>
                    <p className="mb-1 font-mono text-[0.56rem] uppercase tracking-[0.18em] text-sage">
                      Promises
                    </p>
                    <ul className="flex flex-col gap-1">
                      {wrapCard.promises.map((p, i) => (
                        <li
                          key={i}
                          className="font-sans text-[0.9rem] leading-snug text-bone/90"
                        >
                          {"•"} {p}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {wrapCard.keyPoints.length > 0 && (
                  <div>
                    <p className="mb-1 font-mono text-[0.56rem] uppercase tracking-[0.18em] text-bone/70">
                      Key points
                    </p>
                    <ul className="flex flex-col gap-1">
                      {wrapCard.keyPoints.map((p, i) => (
                        <li
                          key={i}
                          className="font-sans text-[0.9rem] leading-snug text-bone/90"
                        >
                          {"•"} {p}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {wrapCard.openQuestions.length > 0 && (
                  <div>
                    <p className="mb-1 font-mono text-[0.56rem] uppercase tracking-[0.18em] text-rust">
                      {"⚠"} Still open
                    </p>
                    <ul className="flex flex-col gap-1">
                      {wrapCard.openQuestions.map((p, i) => (
                        <li
                          key={i}
                          className="font-sans text-[0.9rem] leading-snug text-bone/90"
                        >
                          {"•"} {p}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setWrapCard(null)}
                className="rounded-full border border-edge px-4 py-2 font-mono text-[0.58rem] uppercase tracking-wider text-muted transition hover:text-bone"
              >
                keep going
              </button>
              <button
                type="button"
                onClick={() => {
                  setWrapCard(null);
                  endAndSummarise();
                }}
                disabled={summarising}
                className="rounded-full border border-amber/60 bg-amber/15 px-5 py-2 font-mono text-[0.58rem] uppercase tracking-wider text-amber transition hover:bg-amber/25 disabled:opacity-40"
              >
                End call &amp; summarise {"▸"}
              </button>
            </div>
          </div>
        </div>
      )}

      {callLive && rightMin && (
        <button
          type="button"
          onClick={() => setRightMin(false)}
          className="mb-3 flex w-full items-center justify-end gap-2 rounded-xl border border-edge bg-panel/50 px-4 py-2 font-mono text-[0.6rem] uppercase tracking-wider text-muted transition hover:text-bone"
        >
          {"\u229E"} show summary / transcript
        </button>
      )}

      <div className={`grid gap-6 ${rightMin ? "" : "lg:grid-cols-2"}`}>
        {!rightMin && (
          <section className="flex min-h-[72vh] flex-col rounded-2xl border border-edge bg-panel/50 lg:order-2">
            <div className="flex items-center border-b border-edge">
              <button
                type="button"
                onClick={() => setRightTab("summary")}
                className={`px-4 py-3 font-mono text-[0.62rem] uppercase tracking-[0.15em] transition ${
                  rightTab === "summary"
                    ? "border-b-2 border-amber text-amber"
                    : "text-muted hover:text-bone"
                }`}
              >
                Summary so far
                {summaryUpdating && (
                  <span className="ml-1.5 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-sage align-middle" />
                )}
              </button>
              <button
                type="button"
                onClick={() => setRightTab("transcript")}
                className={`px-4 py-3 font-mono text-[0.62rem] uppercase tracking-[0.15em] transition ${
                  rightTab === "transcript"
                    ? "border-b-2 border-amber text-amber"
                    : "text-muted hover:text-bone"
                }`}
              >
                Transcript
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-5 py-4">
              {rightTab === "summary" ? (
                <div className="space-y-4">
                  {goals.length > 0 && (
                    <div className="rounded-xl border border-amber/30 bg-amber/[0.05] p-3.5">
                      <p className="mb-2 font-mono text-[0.58rem] uppercase tracking-[0.18em] text-amber">
                        Goals for this call
                      </p>
                      <ul className="flex flex-col gap-1.5">
                        {goals.map((g, i) => (
                          <li
                            key={i}
                            className="flex items-start gap-2.5 font-sans text-[0.82rem] leading-snug text-bone/85"
                          >
                            <button
                              onClick={() => goalThumbUp(i)}
                              title="good goal"
                              className={`mt-px shrink-0 rounded px-1.5 py-0.5 text-[0.8rem] leading-none transition ${
                                g.liked
                                  ? "bg-sage/15 text-sage"
                                  : "text-muted hover:bg-sage/10 hover:text-sage"
                              }`}
                            >
                              {"\u{1F44D}"}
                            </button>
                            <span className="flex-1">{g.text}</span>
                            <button
                              onClick={() => goalThumbDown(i)}
                              title="remove goal"
                              className="mt-px shrink-0 rounded px-1.5 py-0.5 text-[0.8rem] leading-none text-muted transition hover:bg-rust/10 hover:text-rust"
                            >
                              {"\u{1F44E}"}
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {suggestedComps.length > 0 && (
                    <div>
                      <p className="mb-2 font-mono text-[0.58rem] uppercase tracking-[0.18em] text-amber">
                        Intent coverage
                      </p>
                      <div className="space-y-2">
                        {suggestedComps.map((c) => {
                          const cov = Math.max(
                            0,
                            Math.min(100, coverage[c] ?? 0)
                          );
                          const active = selectedComps.includes(c);
                          return (
                            <div key={c}>
                              <div className="mb-0.5 flex items-center justify-between gap-2 font-mono text-[0.58rem] uppercase tracking-wider">
                                <span
                                  className={
                                    active
                                      ? "text-bone/80"
                                      : "text-sage line-through opacity-70"
                                  }
                                >
                                  {c}
                                </span>
                                <span className="shrink-0 tabular-nums text-muted">
                                  {cov}%
                                </span>
                              </div>
                              <div className="relative h-1.5 overflow-hidden rounded-full bg-ink/70">
                                <div
                                  className="absolute inset-y-0 left-0 rounded-full bg-amber/70 transition-all duration-700"
                                  style={{ width: `${cov}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {bullets.context.length +
                    bullets.signals.length +
                    bullets.concerns.length ===
                  0 ? (
                    <p className="font-mono text-sm leading-relaxed text-muted">
                      Bullets build here as the conversation goes - context,
                      signals, and concerns.
                    </p>
                  ) : (
                    <div className="space-y-4">
                    {bullets.context.length > 0 && (
                      <div>
                        <p className="mb-1.5 font-mono text-[0.58rem] uppercase tracking-[0.18em] text-muted">
                          Context
                        </p>
                        <ul className="space-y-1.5">
                          {bullets.context.map((b, i) => (
                            <li
                              key={i}
                              className="flex gap-2 font-sans text-[0.82rem] leading-snug text-bone/80"
                            >
                              <span className="text-muted">{"\u2013"}</span>
                              <span>{b}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {bullets.signals.length > 0 && (
                      <div>
                        <p className="mb-1.5 font-mono text-[0.58rem] uppercase tracking-[0.18em] text-sage">
                          Signals
                        </p>
                        <ul className="space-y-1.5">
                          {bullets.signals.map((b, i) => (
                            <li
                              key={i}
                              className="flex gap-2 font-sans text-[0.82rem] leading-snug text-bone/80"
                            >
                              <span className="text-sage">{"\u2013"}</span>
                              <span>{b}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {bullets.concerns.length > 0 && (
                      <div>
                        <p className="mb-1.5 font-mono text-[0.58rem] uppercase tracking-[0.18em] text-rust">
                          Concerns
                        </p>
                        <ul className="space-y-1.5">
                          {bullets.concerns.map((b, i) => (
                            <li
                              key={i}
                              className="flex gap-2 font-sans text-[0.82rem] leading-snug text-bone/80"
                            >
                              <span className="text-rust">{"\u2013"}</span>
                              <span>{b}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                  )}
                </div>
              ) : ordered.length === 0 ? (
                <p className="font-mono text-sm text-muted">
                  Join the call and start talking. Each turn is tagged with who
                  said it.
                </p>
              ) : (
                <div className="space-y-3">
                  {ordered.map((l, i) => (
                    <p key={i} className="font-mono text-sm leading-relaxed">
                      <span
                        className={
                          l.role === "interviewer"
                            ? "text-amber"
                            : l.role === "teammate"
                            ? "text-sky"
                            : l.role === "candidate"
                            ? "text-sage"
                            : "text-muted"
                        }
                      >
                        {lineSpeakerLabel(l, personLabel)}
                        :
                      </span>{" "}
                      <span className="text-bone/90">{l.text}</span>
                    </p>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}

        <section className="flex min-h-[72vh] flex-col rounded-2xl border border-amber/40 bg-gradient-to-b from-amber/[0.07] to-transparent lg:order-1">
          <div className="flex items-start justify-between gap-3 border-b border-edge px-6 py-3.5">
            <div>
              <h2 className="font-mono text-xs uppercase tracking-[0.25em] text-amber">
                Ask this next
              </h2>
              <p className="mt-1 font-mono text-[0.58rem] tracking-wide text-muted">
                {"\u2606"} favourite a cue to keep it in the Bulletin
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCueFull(true)}
              title="Expand cues to full screen (wall of cues)"
              className="lc-golden-action shrink-0 rounded-full border border-amber bg-amber px-3 py-1.5 font-mono text-[0.58rem] uppercase tracking-wider text-ink transition hover:bg-amberglow"
            >
              {"\u2922"} Expand
            </button>
          </div>

          {pinned.length > 0 && (
            <div className="border-b border-edge/60 px-5 py-4">
              <p className="mb-2 font-mono text-[0.6rem] uppercase tracking-[0.25em] text-amber/70">
                Bulletin
              </p>
              <div className="flex flex-col gap-2">{pinned.map((s) => renderCard(s))}</div>
            </div>
          )}

          {/* IDEAS TO ADD - the advisor "SAY" lane, its own visible spot so the
              statements you could make don't get lost among the questions. */}
          {insightsOn && ideas.length > 0 && (
            <div className="border-b border-sky/25 bg-sky/[0.04] px-5 py-4">
              <p className="mb-2 font-mono text-[0.6rem] uppercase tracking-[0.25em] text-sky/80">
                {"◆"} Ideas to add{" "}
                <span className="text-muted">- things you could say</span>
              </p>
              <div className="flex flex-col gap-2">
                {ideas.slice(0, 3).map((s) => renderCard(s))}
              </div>
            </div>
          )}

          <div className="flex flex-1 flex-col gap-3 overflow-y-auto px-5 py-5">
            {feed.length === 0 ? (
              <p className="font-mono text-sm text-muted">
                Cues and ideas to say stream in here once the conversation gets
                going - your opening questions are ready in the plan.
              </p>
            ) : (
              feed.map((s) => renderCard(s))
            )}
          </div>
        </section>
      </div>

      {cueFull && (
        <div className="fixed inset-0 z-50 flex flex-col bg-ink">
          <div className="flex flex-wrap items-center gap-3 border-b border-edge px-4 py-3 sm:px-6">
            <div className="flex items-baseline gap-4">
              <h2 className="font-mono text-sm uppercase tracking-[0.25em] text-amber">
                Live cues
              </h2>
              <span className="font-mono text-[0.6rem] uppercase tracking-wider text-muted">
                {pinned.length + ideas.length + feed.length} on screen
              </span>
            </div>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => requestLiveSuggestion(true)}
                title="Create a fresh question from the conversation right now"
                className="rounded-full border border-amber/60 bg-amber/15 px-3 py-1.5 font-mono text-[0.58rem] uppercase tracking-wider text-amber transition hover:bg-amber/25"
              >
                {"⚡"} new cue
              </button>
              <button
                type="button"
                onClick={() => setCoachingPaused((v) => !v)}
                title={
                  coachingPaused
                    ? "Resume automatic questions and insights"
                    : "Pause automatic questions and insights; listening and the transcript continue"
                }
                className={`rounded-full border px-3 py-1.5 font-mono text-[0.58rem] uppercase tracking-wider transition ${
                  coachingPaused
                    ? "border-sage/60 bg-sage/15 text-sage"
                    : "border-edge text-bone hover:border-amber/60"
                }`}
              >
                {coachingPaused ? "▶ resume cues" : "Ⅱ pause cues"}
              </button>
              <div className="flex items-center gap-1 rounded-full border border-edge px-2 py-1">
                <span className="font-mono text-[0.5rem] uppercase tracking-wider text-muted">
                  questions
                </span>
                {(["fast", "medium", "slow"] as const).map((sp) => (
                  <button
                    key={`full-cue-${sp}`}
                    type="button"
                    onClick={() => setCueSpeed(sp)}
                    title={`New questions about every ${SPEEDS[sp] / 1000} seconds`}
                    className={`rounded px-1.5 py-0.5 font-mono text-[0.52rem] uppercase transition ${
                      cueSpeed === sp
                        ? "bg-amber/20 text-amber"
                        : "text-muted hover:text-bone"
                    }`}
                  >
                    {sp[0]}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1 rounded-full border border-edge px-2 py-1">
                <button
                  type="button"
                  onClick={() => setInsightsOn((v) => !v)}
                  title="Turn Terra 'things to say' suggestions on or off"
                  className={`font-mono text-[0.5rem] uppercase tracking-wider ${
                    insightsOn ? "text-sky" : "text-muted"
                  }`}
                >
                  ideas {insightsOn ? "on" : "off"}
                </button>
                {insightsOn &&
                  (["fast", "medium", "slow"] as const).map((sp) => (
                    <button
                      key={`full-say-${sp}`}
                      type="button"
                      onClick={() => setInsightSpeed(sp)}
                      title={`New Terra ideas about every ${SPEEDS[sp] / 1000} seconds`}
                      className={`rounded px-1.5 py-0.5 font-mono text-[0.52rem] uppercase transition ${
                        insightSpeed === sp
                          ? "bg-sky/20 text-sky"
                          : "text-muted hover:text-bone"
                      }`}
                    >
                      {sp[0]}
                    </button>
                  ))}
              </div>
            <button
              type="button"
              onClick={() => setCueFull(false)}
              className="rounded-full border border-rust px-4 py-2 font-mono text-[0.7rem] uppercase tracking-wider text-rust transition hover:bg-rust hover:text-ink"
            >
              Exit full screen
            </button>
            </div>
          </div>
          <div className="max-h-[40vh] overflow-y-auto px-4 sm:px-6">{productScriptPanel(true)}</div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
            <LiveFocusPanel
              focuses={suggestedComps}
              activeFocuses={selectedComps}
              currentFocus={servingFocus}
              coverage={coverage}
              intentCoverage={intentPct}
              busy={cueBusy}
              requestedFocus={requestingFocus || undefined}
              message={focusCue?.message}
              error={focusCue?.error}
              onRequest={(focus) => requestLiveSuggestion(true, focus)}
            />

            <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
              {pinned.length + ideas.length + feed.length === 0 ? (
              <p className="font-mono text-sm text-muted">
                Live cues appear here as the conversation flows.
              </p>
            ) : (
              <div className="flex flex-col gap-6">
                {pinned.length > 0 && (
                  <div>
                    <p className="mb-2 font-mono text-[0.6rem] uppercase tracking-[0.25em] text-amber/70">
                      Bulletin
                    </p>
                    <div className="grid gap-3 lg:grid-cols-3">
                      {pinned.map((s) => renderCard(s, true))}
                    </div>
                  </div>
                )}
                {/* Two lanes side by side: statements to SAY on the left,
                    questions to ASK on the right. */}
                <div className="grid gap-6 md:grid-cols-2">
                  <div>
                    <p className="mb-2 font-mono text-[0.6rem] uppercase tracking-[0.25em] text-sky/80">
                      {"◆"} Things to say
                    </p>
                    {ideas.length === 0 ? (
                      <p className="font-mono text-xs text-muted">
                        Statements stream in here as the conversation gives you
                        openings.
                      </p>
                    ) : (
                      <div className="flex flex-col gap-3">
                        {ideas.map((s) => renderCard(s, true))}
                      </div>
                    )}
                  </div>
                  <div>
                    <p className="mb-2 font-mono text-[0.6rem] uppercase tracking-[0.25em] text-amber/70">
                      {"▸"} Questions to ask
                    </p>
                    {feed.length === 0 ? (
                      <p className="font-mono text-xs text-muted">
                        Questions stream in here once the conversation gets
                        going.
                      </p>
                    ) : (
                      <div className="flex flex-col gap-3">
                        {feed.map((s) => renderCard(s, true))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
              )}
            </div>
          </div>
          <footer className="shrink-0 border-t border-edge bg-panel/95 px-4 py-3 backdrop-blur-xl sm:px-6">
            <div className="mx-auto flex max-w-[860px] flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="font-mono text-[0.55rem] uppercase tracking-wider text-sage">
                  <span className="mr-2 inline-block h-2 w-2 animate-pulse rounded-full bg-sage" />
                  Call live
                </p>
                <p className="mt-1 text-xs text-muted">
                  {source === "meet" ? "Open your meeting here if its tab did not open." : "Finish here without leaving the expanded queue."}
                </p>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:flex">
                {source === "meet" && callEntryState === "ready" && !ended && !summarising && (
                  <MeetingLaunchLink meetingUrl={meetingUrl} className="col-span-2 sm:col-span-1 sm:flex-none" />
                )}
                <button
                  type="button"
                  onClick={() => {
                    setCueFull(false);
                    summarizeNow();
                  }}
                  disabled={wrapping || summarising}
                  className="min-h-11 flex-1 rounded-xl border border-sky/50 bg-sky/10 px-4 py-2.5 font-mono text-[0.6rem] uppercase tracking-wider text-sky transition hover:bg-sky/20 disabled:opacity-40 sm:flex-none"
                >
                  {wrapping ? "Wrapping..." : "Quick wrap"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCueFull(false);
                    endAndSummarise();
                  }}
                  disabled={summarising}
                  className="min-h-11 flex-[1.4] rounded-xl border border-amber/60 bg-amber/15 px-5 py-2.5 font-mono text-[0.62rem] uppercase tracking-wider text-amber transition hover:bg-amber/25 disabled:opacity-40 sm:flex-none"
                >
                  {summarising ? "Summarising..." : "End call and summarise"}
                </button>
              </div>
            </div>
          </footer>
        </div>
      )}

      {/* One persistent next action for the whole call. It replaces the old
          scattered start and end buttons, and stays reachable on mobile. */}
      {!summary &&
        !ended &&
        !cueFull && (
        <CallActionDock className="lc-call-dock fixed inset-x-3 bottom-3 z-40 mx-auto max-w-[760px] rounded-2xl border border-edge bg-panel/95 p-3 shadow-2xl backdrop-blur-xl sm:bottom-5 sm:p-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className={`font-mono text-[0.62rem] uppercase tracking-[0.18em] ${callLive ? "text-sage" : "text-amber"}`}>
                <span className={`mr-2 inline-block h-2 w-2 rounded-full ${callLive ? "animate-pulse bg-sage" : "bg-amber"}`} />
                {callLive
                  ? "Call live"
                  : callEntryState === "unavailable"
                  ? "Call unavailable"
                  : callEntryState === "loading"
                  ? "Loading call details"
                  : restartNotetaker ? "Notetaker left before recording"
                  : planStage === "none" ? "Ready to start" : "Plan ready"}
              </p>
              <p className="mt-1 font-sans text-xs leading-5 text-bone/85 sm:text-sm">
                {callLive
                  ? source === "meet"
                    ? "Coaching is active. Open your meeting here if its tab did not open."
                    : "Questions and coaching are active. Wrap up or end whenever you are ready."
                  : callEntryState === "unavailable"
                  ? "Reopen this meeting from your calls list to verify access. No new call has been started."
                  : callEntryState === "loading"
                  ? "Checking the scheduled call. You will not need to wait for AI preparation."
                  : restartNotetaker
                  ? "If the meeting is running, send the notetaker back to the same call."
                  : planStage === "none"
                  ? "Focus is optional. Start now and use live coaching, then add focus if you want."
                  : planStage === "focus"
                  ? "Focus ready. Build the full plan, start the call, or complete it here if no bot was used."
                  : source === "meet"
                  ? "Open the meeting and start LiveCoach with your notetaker in one step."
                  : "Start once to open the live coaching view."}
              </p>
            </div>
            <div className="grid min-w-0 grid-cols-1 gap-2 min-[380px]:grid-cols-2 sm:flex sm:shrink-0">
              {callLive ? (
                <>
                  {source === "meet" && callEntryState === "ready" && !summarising && (
                    <MeetingLaunchLink meetingUrl={meetingUrl} className="min-[380px]:col-span-2 sm:flex-none" />
                  )}
                  <button
                    type="button"
                    onClick={summarizeNow}
                    disabled={wrapping}
                    title="Check actions, promises and open questions before ending"
                    className="min-h-11 flex-1 rounded-xl border border-sky/50 bg-sky/10 px-4 py-2.5 font-mono text-[0.64rem] uppercase tracking-wider text-sky transition hover:bg-sky/20 disabled:opacity-40 sm:flex-none"
                  >
                    {wrapping ? "Wrapping..." : "Quick wrap"}
                  </button>
                  <button
                    type="button"
                    onClick={endAndSummarise}
                    disabled={summarising}
                    className="min-h-11 flex-[1.4] rounded-xl border border-amber/60 bg-amber/15 px-5 py-2.5 font-mono text-[0.64rem] uppercase tracking-wider text-amber transition hover:bg-amber/25 disabled:opacity-40 sm:flex-none"
                  >
                    End &amp; summarise
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setManualRecap(true)}
                    disabled={callEntryState !== "ready"}
                    title="Add your own summary and mark this scheduled call complete"
                    className="min-h-11 min-w-0 rounded-xl border border-edge px-3 py-2.5 font-mono text-[0.6rem] uppercase tracking-wider text-muted transition hover:border-sky/60 hover:text-sky disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Complete without bot
                  </button>
                  <button
                    type="button"
                    onClick={openMeetingAndGoLive}
                    disabled={callEntryState !== "ready"}
                    className="min-h-11 min-w-0 flex-1 rounded-xl border border-sage/60 bg-sage/20 px-3 py-2.5 sm:px-6 font-mono text-[0.68rem] uppercase tracking-wider text-sage transition hover:bg-sage/30 disabled:cursor-not-allowed disabled:opacity-40 sm:flex-none"
                  >
                    {restartNotetaker && source === "meet" ? "Restart notetaker" : source === "meet" ? "Open meeting + start" : "Start call"} {"\u25B8"}
                  </button>
                </>
              )}
            </div>
          </div>
        </CallActionDock>
      )}

      {/* The live stage unmounts immediately to stop listening and billing.
          This stable overlay covers that layout change while the summary is
          created, so the viewport no longer jumps back up the page. */}
      {summarising && !summary && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-ink/90 p-5 backdrop-blur-md"
          role="status"
          aria-live="polite"
        >
          <div className="w-full max-w-[480px] rounded-2xl border border-amber/40 bg-panel p-6 text-center shadow-2xl sm:p-8">
            <span className="mx-auto mb-4 block h-10 w-10 animate-spin rounded-full border-2 border-edge border-t-amber" />
            <p className="font-display text-xl text-bone">Call ended safely</p>
            <p className="mt-2 font-sans text-sm leading-relaxed text-muted">
              The transcriber has stopped. LiveCoach is building the summary,
              actions and coaching now.
            </p>
            <p className="mt-2 font-sans text-sm leading-relaxed text-bone/80">
              You can continue working. This will finish automatically.
            </p>
            <div className="mt-5 flex items-center justify-center gap-2 font-mono text-[0.6rem] uppercase tracking-wider text-amber">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber" />
              Building your call record
            </div>
            {summaryQueued && (
              <button
                type="button"
                onClick={() => {
                  summaryPollCancelledRef.current = true;
                  router.push("/crm/calls");
                }}
                className="mt-6 min-h-11 w-full rounded-xl border border-sage/60 bg-sage/20 px-5 py-3 font-mono text-[0.66rem] uppercase tracking-wider text-sage transition hover:bg-sage/30"
              >
                Continue to CRM
              </button>
            )}
          </div>
        </div>
      )}

      {summary && (
        <PostCallSummary
          summary={summary}
          sessionId={room}
          loadingMore={summaryLoadingMore}
          candidate={candidate}
          transcript={summaryTranscript}
          companyId={linkedCompany?.id}
          liked={likedRef.current}
          disliked={dislikedRef.current}
          onSaveFeedback={saveFeedback}
          onClose={() => {
            // After reading the individual call summary, land somewhere clean
            // and useful rather than the spent live-call screen: the linked
            // client's profile (with its freshly updated overall AI summary),
            // or the dashboard if this call wasn't tied to a client.
            setSummary(null);
            const cid = linkedCompanyRef.current?.id || linkedCompany?.id;
            router.push(cid ? `/crm/${cid}` : "/crm");
          }}
        />
      )}
      <Suspense fallback={null}>
        <GlobalAssistant
          callWorkspace
          companyId={linkedCompany?.id}
          companyName={linkedCompany?.name}
        />
      </Suspense>
      {/* Hide the sidebar while a full-screen overlay is up (the cue wall or the
          end-of-call summary) so nothing pokes through on the left. */}
      {!cueFull && !summary && <NavMenu />}
    </main>
  );
}
