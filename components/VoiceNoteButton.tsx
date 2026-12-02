"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getDeepgramToken, deepgramListenUrl } from "@/lib/deepgram";

type Capture = {
  stream: MediaStream | null;
  socket: WebSocket | null;
  recorder: MediaRecorder | null;
  keepAlive: ReturnType<typeof setInterval> | null;
  deadline: ReturnType<typeof setTimeout> | null;
  stopKey: string | number | undefined;
};

// This recorder owns ONLY its own mic stream, socket and timers. It never
// stops the meeting notetaker or the separate live-call audio connection.
export default function VoiceNoteButton({
  onText,
  disabled = false,
  stopKey,
  label = "brief",
}: {
  onText: (text: string) => void;
  disabled?: boolean;
  stopKey?: string | number;
  label?: string;
}) {
  const [phase, setPhase] = useState<"idle" | "starting" | "recording">("idle");
  const [error, setError] = useState("");
  const captureRef = useRef<Capture | null>(null);
  const mountedRef = useRef(false);
  const onTextRef = useRef(onText);
  const disabledRef = useRef(disabled);
  const stopKeyRef = useRef(stopKey);
  onTextRef.current = onText;
  disabledRef.current = disabled;
  stopKeyRef.current = stopKey;

  const stop = useCallback(() => {
    const capture = captureRef.current;
    // Invalidate first. Late permission/token/socket callbacks cannot restart
    // capture or append meeting speech into a hidden or different intent box.
    captureRef.current = null;
    if (capture) {
      if (capture.keepAlive) clearInterval(capture.keepAlive);
      if (capture.deadline) clearTimeout(capture.deadline);
      if (capture.recorder) {
        capture.recorder.ondataavailable = null;
        capture.recorder.onerror = null;
        capture.recorder.onstop = null;
        try { if (capture.recorder.state !== "inactive") capture.recorder.stop(); } catch { /* already stopped */ }
      }
      capture.stream?.getTracks().forEach(track => {
        try { track.stop(); } catch { /* stop every remaining track */ }
      });
      if (capture.socket) {
        capture.socket.onopen = null;
        capture.socket.onmessage = null;
        capture.socket.onerror = null;
        capture.socket.onclose = null;
        try { capture.socket.close(); } catch { /* already closed */ }
      }
    }
    if (mountedRef.current) setPhase("idle");
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") stop(); };
    window.addEventListener("pagehide", stop);
    document.addEventListener("keydown", escape);
    return () => {
      mountedRef.current = false;
      stop();
      window.removeEventListener("pagehide", stop);
      document.removeEventListener("keydown", escape);
    };
  }, [stop]);
  useEffect(() => { stop(); }, [stopKey, stop]);
  useEffect(() => { if (disabled) stop(); }, [disabled, stop]);

  const start = async () => {
    if (captureRef.current || disabledRef.current || !mountedRef.current) return;
    const capture: Capture = { stream: null, socket: null, recorder: null, keepAlive: null, deadline: null, stopKey: stopKeyRef.current };
    captureRef.current = capture;
    const current = () => mountedRef.current && captureRef.current === capture &&
      !disabledRef.current && stopKeyRef.current === capture.stopKey;
    const fail = (message: string) => {
      if (!current()) return;
      stop();
      setError(message);
    };
    setError("");
    setPhase("starting");
    capture.deadline = setTimeout(() => fail("The microphone did not connect. Your existing text is unchanged. Try again or type your note."), 30000);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!current()) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      capture.stream = stream;
      const token = await getDeepgramToken();
      if (!current()) return;
      const ws = new WebSocket(deepgramListenUrl(), ["bearer", token]);
      capture.socket = ws;

      ws.onopen = () => {
        if (!current()) return;
        try {
          const options = MediaRecorder.isTypeSupported?.("audio/webm") ? { mimeType: "audio/webm" } : undefined;
          const rec = new MediaRecorder(stream, options);
          capture.recorder = rec;
          rec.ondataavailable = (e) => {
            if (current() && e.data.size > 0 && ws.readyState === WebSocket.OPEN) {
              try { ws.send(e.data); } catch { fail("The transcription connection stopped. Your existing text is unchanged. Start the microphone again or type your note."); }
            }
          };
          rec.onerror = () => fail("The microphone stopped recording. Your existing text is unchanged. Start it again or type your note.");
          rec.onstop = () => fail("The microphone stopped recording. Your existing text is unchanged. Start it again or type your note.");
          rec.start(250);
          if (capture.deadline) clearTimeout(capture.deadline);
          capture.deadline = null;
          capture.keepAlive = setInterval(() => {
            if (current() && ws.readyState === WebSocket.OPEN) {
              try { ws.send(JSON.stringify({ type: "KeepAlive" })); } catch { fail("The transcription connection stopped. Your existing text is unchanged. Start the microphone again or type your note."); }
            }
          }, 3000);
          setPhase("recording");
        } catch {
          fail("This browser could not start the microphone recorder. Your existing text is unchanged. Try Chrome or Edge, or type your note.");
        }
      };

      ws.onmessage = (msg) => {
        if (!current()) return;
        try {
          const data = JSON.parse(msg.data);
          const text: string = data?.channel?.alternatives?.[0]?.transcript || "";
          if (typeof text !== "string" || !text.trim() || !data.is_final) return;
          onTextRef.current(text);
        } catch {
          /* ignore keepalive / non-JSON frames */
        }
      };
      ws.onerror = () => fail("The transcription connection failed. Your existing text is unchanged. Start the microphone again or type your note.");
      ws.onclose = () => fail("The transcription connection closed. Your existing text is unchanged. Start the microphone again or type your note.");
    } catch (e: unknown) {
      fail(e instanceof Error && e.name === "NotAllowedError"
        ? "Microphone access was blocked. Allow it in your browser site settings, or type your note."
        : "The microphone could not connect. Your existing text is unchanged. Try again or type your note.");
    }
  };

  const active = phase !== "idle";
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => captureRef.current ? stop() : void start()}
        disabled={disabled && !active}
        aria-pressed={active}
        aria-label={active ? `Stop ${label} microphone` : `Record ${label}`}
        title={active ? "Stop microphone now. Escape also stops recording." : `Record ${label}`}
        className={`rounded-full border px-3.5 py-1.5 font-mono text-[0.65rem] uppercase tracking-wider transition ${
          active
            ? "border-rust bg-rust/15 text-rust"
            : "border-edge text-muted hover:border-amber/50 hover:text-bone disabled:cursor-not-allowed disabled:opacity-40"
        }`}
      >
        {active ? "\u25A0 stop mic" : `\u25CF record ${label}`}
      </button>
      {active && (
        <span role="status" className="font-mono text-[0.65rem] text-rust">
          {phase === "starting" ? "connecting… you can stop now" : "listening… Esc to stop"}
        </span>
      )}
      {error && (
        <span role="alert" className="font-mono text-[0.65rem] text-rust">! {error}</span>
      )}
    </div>
  );
}
