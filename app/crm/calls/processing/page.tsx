"use client";

import { Suspense } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import CallProcessingStatus from "@/components/CallProcessingStatus";

function ProcessingCall() {
  const router = useRouter();
  const sessionId = useSearchParams().get("sessionId") || "";
  return <main className="mx-auto max-w-3xl px-5 py-10">
    <h1 className="font-display text-3xl text-bone">Your call record</h1>
    {sessionId ? <CallProcessingStatus key={sessionId} sessionId={sessionId}
      onReady={id => router.replace(`/crm/calls/${encodeURIComponent(id)}`)} />
      : <p className="mt-5 text-muted">Choose the call from <Link href="/crm/calls" className="underline">your Calls list</Link> to check its recording.</p>}
  </main>;
}

export default function Page() {
  return <Suspense fallback={<p role="status" className="p-8 text-muted">Opening your call record…</p>}><ProcessingCall /></Suspense>;
}
