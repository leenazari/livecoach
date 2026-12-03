"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { crmFetch, getCached } from "@/lib/crm";
import NavMenu from "@/components/crm/NavMenu";
import CompanyLinkPicker from "@/components/crm/CompanyLinkPicker";
import CanonicalRecordLink from "@/components/crm/CanonicalRecordLink";
import UpcomingCalls from "@/components/crm/UpcomingCalls";
import TaskComposer from "@/components/crm/TaskComposer";
import MatrixRain from "@/components/MatrixRain";
import { crmCompanyHref } from "@/lib/crm-navigation";
import { completedCallsToday } from "@/lib/call-list-day";

type CallState = "scored" | "summarising" | "failed" | "unrecorded" | "recording";

type Call = {
  id: string;
  candidate: string | null;
  role: string | null;
  company: string | null;
  company_id?: string | null;
  created_at: string;
  ended_at?: string | null;
  cost: number | string | null;
  ref: string | null;
  scored?: boolean;
  state?: CallState;
  session_id?: string | null;
  error?: string | null;
  hasTranscript?: boolean;
  sharedCall?: boolean;
  needsClient?: boolean;
  nonClientKind?: "internal" | "recruitment" | "calendar" | null;
};

const stateOf = (c: Call): CallState =>
  c.state || (c.scored === false ? "unrecorded" : "scored");

// Scored call -> its scorecard. A call that happened but was never recorded ->
// the quick "log a call" recap for that client. A captured call that is still
// summarising, or whose summary failed, opens its read-only progress page.
const hrefFor = (c: Call): string | null => {
  const s = stateOf(c);
  if (s === "scored") return `/crm/calls/${c.id}`;
  if (s === "unrecorded")
    return `/crm/log-call${
      c.company_id
        ? `?company=${c.company_id}&companyName=${encodeURIComponent(
            c.company || ""
          )}`
        : ""
    }`;
  return c.session_id && !c.sharedCall ? `/crm/calls/processing?sessionId=${encodeURIComponent(c.session_id)}` : null;
};

export default function CallsPage() {
  // Seed from cache so a revisit shows the list instantly (no spinner blink).
  const cached = getCached<{ calls: Call[] }>("/api/crm/calls");
  const [calls, setCalls] = useState<Call[]>(cached?.calls || []);
  const [loading, setLoading] = useState(!cached);
  const [q, setQ] = useState("");
  const [assigningId, setAssigningId] = useState("");
  const [readFailed, setReadFailed] = useState(false);
  const [retrying, setRetrying] = useState("");

  const load = () =>
    crmFetch<{ calls: Call[] }>("/api/crm/calls")
      .then((d) => { setReadFailed(false); setCalls(d.calls || []); })
      .catch(() => setReadFailed(true))
      .finally(() => setLoading(false));

  useEffect(() => {
    load();
  }, []);

  // Poll gently while anything is still summarising so it fills in by itself.
  useEffect(() => {
    if (!calls.some((c) => ["summarising", "recording"].includes(stateOf(c)))) return;
    const t = setInterval(load, 20000);
    return () => clearInterval(t);
  }, [calls]);

  const assign = async (
    callId: string,
    c: { id: string; name: string } | null
  ) => {
    setAssigningId("");
    setCalls((prev) =>
      prev.map((x) =>
        x.id === callId
          ? { ...x, company_id: c?.id || null, company: c?.name || null }
          : x
      )
    );
    try {
      const upcoming = callId.startsWith("upcoming:");
      const url = upcoming ? `/api/crm/upcoming/${encodeURIComponent(callId.slice(9))}`
        : `/api/crm/calls/${encodeURIComponent(callId)}/assign`;
      await crmFetch(url, {
        method: upcoming ? "PATCH" : "POST",
        body: JSON.stringify({ companyId: c?.id || null }),
      });
    } catch {
      load();
    }
  };

  const retry = async (c: Call) => {
    if (!c.session_id) return;
    setRetrying(c.id);
    try {
      await crmFetch("/api/interview/retry-summary", {
        method: "POST",
        body: JSON.stringify({ sessionId: c.session_id }),
      });
    } catch {
      /* the sweep keeps trying either way */
    }
    setRetrying("");
    load();
  };

  const fmtDate = (iso: string) => {
    try {
      return new Date(iso).toLocaleString(undefined, {
        day: "2-digit",
        month: "short",
        year: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return iso;
    }
  };
  const gbp = (n: number | string | null) => {
    // numeric columns arrive as strings from supabase - coerce before format.
    const v = n == null ? NaN : Number(n);
    return Number.isFinite(v)
      ? `£${v.toLocaleString(undefined, {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}`
      : "—";
  };

  const needle = q.trim().toLowerCase();
  const shown = needle
    ? calls.filter(
        (c) =>
          (c.candidate || "").toLowerCase().includes(needle) ||
          (c.company || "").toLowerCase().includes(needle)
      )
    : calls;
  const broken = calls.filter((c) => stateOf(c) === "failed").length;
  const finishedToday = completedCallsToday(calls).filter(c => hrefFor(c));

  return (
    <main className="relative z-10 mx-auto max-w-[1000px] px-5 py-10">
      <header className="mb-5 flex flex-wrap items-center justify-between gap-3 border-b border-edge pb-3">
        <h1 className="font-display text-[1.55rem] leading-none tracking-tight text-bone">
          <span className="italic text-amber">Live</span>Coach{" "}
          <span className="font-mono text-[0.7rem] uppercase tracking-[0.2em] text-muted">
            / calls
          </span>
        </h1>
        <Link
          href="/crm"
          className="rounded-full border border-edge px-4 py-2 font-mono text-[0.62rem] uppercase tracking-wider text-muted transition hover:border-amber/50 hover:text-amber"
        >
          ◂ dashboard
        </Link>
      </header>

      {finishedToday.length > 0 && (
        <section aria-labelledby="completed-today" className="mb-4 rounded-xl border border-edge bg-panel/40 p-4">
          <h2 id="completed-today" className="mb-2 font-mono text-[0.66rem] uppercase tracking-wider text-amber">Completed today</h2>
          <ul className="divide-y divide-edge/50">
            {finishedToday.map(c => (
              <li key={c.id}>
                <Link href={hrefFor(c)!} className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded px-2 py-2 text-bone hover:bg-bone/[0.04]">
                  <span>{c.candidate || "Untitled call"}{c.company && <span className="ml-2 text-xs text-muted">{c.company}</span>}</span>
                  <span className="text-sm text-sky">{stateOf(c) === "scored" ? "View summary ↗" : "View status ↗"}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <TaskComposer />

      {broken > 0 && (
        <div className="mb-3 rounded-lg border border-rust/40 bg-rust/10 px-3 py-2 font-mono text-[0.62rem] text-rust">
          {broken} call{broken === 1 ? "" : "s"} captured but not summarised. The
          transcript is safe, hit retry to rebuild the scorecard.
        </div>
      )}

      <div data-sales-tour="calls-workspace" className="mb-4">
        <UpcomingCalls limit={10} />
      </div>

      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search by name or company…"
        className="mb-4 w-full rounded-lg border border-edge bg-ink/40 px-3 py-2 font-mono text-[0.7rem] text-bone placeholder:text-muted focus:border-amber/50 focus:outline-none"
      />

      {readFailed && (
        <p role="status" className="mb-2 text-sm text-amber">Could not load the latest calls.{" "}
          <button type="button" className="underline" onClick={load}>Refresh calls</button>
        </p>
      )}
      {loading ? (
        <MatrixRain size="panel" messages={["loading call history", "checking recent summaries"]} />
      ) : readFailed && !shown.length ? null : shown.length === 0 ? (
        <div className="rounded-xl border border-dashed border-edge p-8 text-center">
          <p className="font-mono text-[0.66rem] uppercase tracking-wider text-bone">
            No calls yet
          </p>
          <p className="mt-1.5 font-mono text-[0.62rem] leading-relaxed text-muted">
            Calls appear here as soon as they are captured, before the summary
            has even finished.
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-edge">
          {/* header row */}
          <div className="hidden grid-cols-[1.4fr_1.2fr_1fr_0.6fr_auto] gap-3 border-b border-edge bg-panel/60 px-4 py-2.5 font-mono text-[0.54rem] uppercase tracking-wider text-muted sm:grid">
            <span>Name</span>
            <span>Company</span>
            <span>Date / time</span>
            <span className="text-right">Cost</span>
            <span className="text-right">Actions</span>
          </div>
          {shown.map((c) => {
            const st = stateOf(c);
            const href = hrefFor(c);
            return (
              <div
                key={c.id}
                className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-2 border-b border-edge/40 px-4 py-3 last:border-none hover:bg-bone/[0.03] sm:grid-cols-[1.4fr_1.2fr_1fr_0.6fr_auto]"
              >
                <CanonicalRecordLink href={href} className="inline-flex min-h-11 min-w-0 items-center truncate font-sans text-[0.9rem] text-bone sm:text-[0.84rem]" ariaLabel={`Open ${c.candidate || "call"}`}>
                  {c.ref && (
                    <span className="mr-1.5 font-mono text-[0.56rem] uppercase tracking-wider text-muted">
                      {c.ref}
                    </span>
                  )}
                  {c.candidate || "Untitled call"}
                </CanonicalRecordLink>
                <span className="col-start-1 row-start-2 truncate font-mono text-[0.66rem] text-sky sm:col-auto sm:row-auto">
                  {c.company ? (
                    <CanonicalRecordLink href={crmCompanyHref(c.company_id)} className="inline-flex min-h-10 items-center" ariaLabel={`Open ${c.company}`}>
                      {c.company}
                    </CanonicalRecordLink>
                  ) : c.nonClientKind ? (
                    <span className="text-muted">{c.nonClientKind === "internal" ? "Internal" : c.nonClientKind === "recruitment" ? "Recruitment" : "Calendar entry"}</span>
                  ) : c.sharedCall || c.needsClient === false ? (
                    <span className="text-muted">{c.sharedCall ? "Shared call" : "Client linked"}</span>
                  ) : assigningId === c.id ? (
                    <CompanyLinkPicker
                      value={null}
                      suggestedName={c.candidate}
                      onChange={(v) => assign(c.id, v)}
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => setAssigningId(c.id)}
                      className="rounded-full border border-rust/50 bg-rust/10 px-2 py-0.5 font-mono text-[0.54rem] uppercase tracking-wider text-rust transition hover:bg-rust/20"
                      title="attach this call to a client"
                    >
                      attach ▸
                    </button>
                  )}
                </span>
                <span className="col-start-1 row-start-3 font-mono text-[0.62rem] text-muted sm:col-auto sm:row-auto">
                  {fmtDate(c.created_at)}
                  {st === "recording" && <span className="ml-2 text-sage">transcript saving</span>}
                {st === "summarising" && (
                    <span className="ml-1.5 text-sky/80">· summarising…</span>
                  )}
                  {st === "failed" && (
                    <span className="ml-1.5 text-rust">· summary failed</span>
                  )}
                  {st === "unrecorded" && (
                    <span className="ml-1.5 text-amber/80">· not recorded</span>
                  )}
                </span>
                <span className="col-start-2 row-start-2 text-right font-mono text-[0.66rem] text-sage sm:col-auto sm:row-auto">
                  <span className="mr-1 text-[0.5rem] uppercase text-muted sm:hidden">cost</span>
                  {st === "scored" ? gbp(c.cost) : "—"}
                </span>
                <span className="col-start-2 row-span-2 row-start-1 self-center text-right sm:col-auto sm:row-auto">
                  <span className="inline-flex flex-wrap justify-end gap-1.5">
                    {c.hasTranscript ? (
                      <a
                        href={`/api/crm/calls/${encodeURIComponent(c.id)}/transcript`}
                        download
                        className="rounded-full border border-sage/50 bg-sage/10 px-3 py-1 font-mono text-[0.56rem] uppercase tracking-wider text-sage transition hover:bg-sage/20"
                      >
                        transcript ↓
                      </a>
                    ) : null}
                    {st === "failed" ? (
                      <button
                        type="button"
                        onClick={() => retry(c)}
                        disabled={retrying === c.id}
                        className="rounded-full border border-amber/50 bg-amber/10 px-3 py-1 font-mono text-[0.56rem] uppercase tracking-wider text-amber transition hover:bg-amber/20 disabled:opacity-50"
                        title={c.error || "rebuild this summary now"}
                      >
                        {retrying === c.id ? "retrying…" : "retry ↻"}
                      </button>
                    ) : href ? (
                      <Link
                        href={href}
                        className="rounded-full border border-edge px-3 py-1 font-mono text-[0.56rem] uppercase tracking-wider text-muted transition hover:border-amber/50 hover:text-amber"
                      >
                        {st === "unrecorded" ? "log ↗" : st === "scored" ? "view ↗" : "view status ↗"}
                      </Link>
                    ) : (
                      <span className="self-center font-mono text-[0.56rem] uppercase tracking-wider text-muted">
                        working…
                      </span>
                    )}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
      )}

      <NavMenu />
    </main>
  );
}
