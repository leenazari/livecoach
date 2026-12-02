import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";

const require = createRequire(import.meta.url);
const read = file => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://crm.test" });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let streamRequest, tokenRequest, sockets, recorders, streams, tokenCalls, recorderFailure, supportsWebm;
const timers = new Map();
let nextTimer = 1;
const originalTimers = { setTimeout, clearTimeout, setInterval, clearInterval };
globalThis.setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms, interval: false }); return id; };
globalThis.setInterval = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms, interval: true }); return id; };
globalThis.clearTimeout = globalThis.clearInterval = id => timers.delete(id);
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const newStream = () => {
  const tracks = [0, 1].map(() => ({ readyState: "live", stop() { this.readyState = "ended"; } }));
  const stream = { tracks, getTracks: () => tracks };
  streams.push(stream); return stream;
};
class Socket {
  static OPEN = 1;
  constructor() { this.readyState = 0; this.sent = []; sockets.push(this); }
  send(value) { this.sent.push(value); }
  close() { this.readyState = 3; this.closed = true; this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
  message(text, final = true) { this.onmessage?.({ data: JSON.stringify({ channel: { alternatives: [{ transcript: text }] }, is_final: final }) }); }
}
class Recorder {
  static isTypeSupported() { return supportsWebm; }
  constructor(stream, options) { if (recorderFailure === "construct") throw new Error("Unsupported"); this.stream = stream; this.options = options; this.state = "inactive"; recorders.push(this); }
  start() { if (recorderFailure === "start") throw new Error("Busy"); this.state = "recording"; }
  stop() { this.state = "inactive"; this.ondataavailable?.({ data: { size: 99 } }); this.onstop?.(); }
}
globalThis.WebSocket = Socket;
globalThis.MediaRecorder = Recorder;
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: () => streamRequest ? streamRequest.promise : Promise.resolve(newStream()) } } });
const module = { exports: {} };
new Function("require", "module", "exports", ts.transpileModule(read("components/VoiceNoteButton.tsx"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText)(name => name === "@/lib/deepgram" ? {
  getDeepgramToken: () => { tokenCalls++; return tokenRequest ? tokenRequest.promise : Promise.resolve("test-token"); },
  deepgramListenUrl: () => "wss://transcription.test",
} : require(name), module, module.exports);
const Button = module.exports.default;
let root, host, props, words;
async function mount(extra = {}) {
  assert.equal(timers.size, 0);
  streamRequest = tokenRequest = null; sockets = []; recorders = []; streams = []; tokenCalls = 0; recorderFailure = null; supportsWebm = true; words = [];
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  props = { label: "intent", stopKey: "call-a:prep", onText: text => words.push(text), ...extra };
  await act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(Button, props))));
}
async function render(extra = {}) {
  props = { ...props, ...extra };
  await act(async () => root.render(React.createElement(React.StrictMode, null, React.createElement(Button, props))));
}
const click = async () => act(async () => host.querySelector("button").click());
const connect = async () => { await click(); assert.equal(sockets.length, 1); await act(async () => sockets[0].open()); };
function stopped() {
  assert.ok(streams.every(stream => stream.tracks.every(track => track.readyState === "ended")), "All owned microphone tracks stop");
  assert.ok(sockets.every(socket => socket.closed), "All owned sockets close");
  assert.ok(recorders.every(recorder => recorder.state === "inactive"));
  assert.equal(timers.size, 0, "Connection deadlines and keepalive timers are cleared");
}
async function unmount() { await act(async () => root.unmount()); host.remove(); stopped(); }

try {
  await mount(); await connect();
  assert.equal(host.querySelector("button").getAttribute("aria-label"), "Stop intent microphone");
  await act(async () => { sockets[0].message("Saved intent"); sockets[0].message("unfinished", false); });
  assert.deepEqual(words, ["Saved intent"]);
  const oldMessage = sockets[0].onmessage, oldAudio = recorders[0].ondataavailable;
  await click(); stopped();
  oldMessage({ data: JSON.stringify({ channel: { alternatives: [{ transcript: "Late private meeting speech" }] }, is_final: true }) });
  oldAudio({ data: { size: 42 } });
  assert.deepEqual(words, ["Saved intent"], "Stopping preserves existing text and rejects late results");
  assert.equal(sockets[0].sent.length, 0, "No audio flush is transmitted after Stop");
  await unmount();

  await mount(); await connect();
  const notetaker = { stopped: false, stop() { this.stopped = true; } };
  await render({ stopKey: "call-a:live" }); stopped();
  assert.equal(notetaker.stopped, false, "Intent cleanup does not stop the independent meeting capture");
  assert.equal(host.querySelector("button").disabled, false, "An explicit new note remains possible in expanded live setup");
  await click(); await act(async () => sockets[1].open());
  assert.equal(recorders[1].state, "recording");
  const previousClientMessage = sockets[1].onmessage;
  await render({ stopKey: "call-b:prep", onText: text => words.push(`new-client ${text}`) }); stopped();
  previousClientMessage({ data: JSON.stringify({ channel: { alternatives: [{ transcript: "Previous client private words" }] }, is_final: true }) });
  assert.deepEqual(words, [], "A late result cannot enter the newly selected call's writer");
  await unmount();

  await mount(); await connect(); await unmount();
  assert.equal(sockets[0].onmessage, null, "Hiding/collapsing setup detaches the old writer");
  await mount(); await connect(); await render({ disabled: true }); stopped();
  assert.equal(host.querySelector("button").disabled, true);
  await unmount();
  for (const event of [new dom.window.KeyboardEvent("keydown", { key: "Escape" }), new dom.window.Event("pagehide")]) {
    await mount(); await connect();
    await act(async () => (event.type === "keydown" ? document : window).dispatchEvent(event));
    stopped(); await unmount();
  }

  await mount(); streamRequest = deferred(); await click();
  assert.match(host.textContent, /connecting/); assert.match(host.querySelector("button").getAttribute("aria-label"), /Stop/);
  await click();
  const lateStream = newStream(); await act(async () => streamRequest.resolve(lateStream));
  stopped(); assert.equal(tokenCalls, 0); assert.equal(sockets.length, 0, "Cancel during permission prevents a late connection");
  await unmount();
  await mount(); streamRequest = deferred(); await click();
  await act(async () => root.unmount()); host.remove();
  const afterUnmount = newStream(); await act(async () => streamRequest.resolve(afterUnmount));
  stopped(); assert.equal(sockets.length, 0);

  await mount(); tokenRequest = deferred(); await click();
  await render({ stopKey: "call-a:live" });
  await act(async () => tokenRequest.resolve("late-token"));
  stopped(); assert.equal(sockets.length, 0, "Call start during token fetch cannot restart recording");
  await unmount();
  await mount(); await click();
  const lateOpen = sockets[0].onopen;
  await click(); lateOpen(); stopped(); assert.equal(recorders.length, 0);
  await unmount();
  await mount(); tokenRequest = deferred(); const cancelledToken = tokenRequest; await click(); await click(); tokenRequest = null;
  await connect(); assert.equal(recorders.length, 1, "Only the explicit restarted attempt can record");
  await act(async () => cancelledToken.resolve("cancelled-token"));
  assert.equal(sockets.length, 1, "A cancelled token request cannot interfere with the newer capture");
  assert.equal(recorders[0].state, "recording");
  await unmount();

  for (const failure of ["token", "construct", "start", "socket-error", "socket-close", "recorder-error"]) {
    await mount();
    if (failure === "token") { tokenRequest = deferred(); tokenRequest.reject(new Error("SECRET provider details")); await click(); }
    else {
      recorderFailure = failure;
      await connect();
      if (failure === "socket-error") await act(async () => sockets[0].onerror?.());
      if (failure === "socket-close") await act(async () => sockets[0].onclose?.());
      if (failure === "recorder-error") await act(async () => recorders[0].onerror?.());
    }
    stopped(); assert.ok(host.querySelector('[role="alert"]')); assert.doesNotMatch(host.textContent, /SECRET/);
    await unmount();
  }
  await mount(); streamRequest = deferred(); await click();
  await act(async () => streamRequest.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })));
  stopped(); assert.match(host.textContent, /Microphone access was blocked/); await unmount();
  await mount(); await click();
  const deadline = [...timers.values()].find(timer => timer.ms === 30000);
  await act(async () => deadline.fn()); stopped(); assert.match(host.textContent, /did not connect/); await unmount();
  await mount(); supportsWebm = false; await connect();
  assert.equal(recorders[0].options, undefined, "Use the browser format instead of failing on unsupported WebM");
  await unmount();
  await mount(); await connect(); await render({ onText: text => words.push(`latest ${text}`) });
  await act(async () => sockets[0].message("words")); assert.deepEqual(words, ["latest words"]); await unmount();

  const call = read("app/call/page.tsx");
  const source = ts.createSourceFile("call.tsx", call, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const usages = [];
  const visit = node => { if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === "VoiceNoteButton") usages.push(node.getText(source)); ts.forEachChild(node, visit); };
  visit(source);
  assert.equal(usages.length, 2);
  for (const usage of usages) {
    assert.match(usage, /stopKey=\{`\$\{room\}:\$\{callLive\}:\$\{ended\}`\}/);
    assert.match(usage, /disabled=\{prepping \|\| ended\}/);
  }
  console.log("Voice-note lifecycle passed. Stop, call transition, unmount, async cancellation, late callbacks, errors, timeout, Escape and private-context isolation covered.");
} finally {
  Object.assign(globalThis, originalTimers);
  dom.window.close();
}
