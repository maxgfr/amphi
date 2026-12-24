// The recorder itself, with a stand-in for the browser's microphone and
// MediaRecorder: what reaches the disk while it runs, and what was there before.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { fresh, getBlob, list, put, resetDbForTests } from "../data/db.ts";
import type { Source } from "../data/schema.ts";
import { draftChunks, loadDraft, saveChunk, saveDraft } from "./draft.ts";
import { recorderState, startRecording, stopRecording } from "./recorder.ts";

let recorder: FakeRecorder;
let track: EventTarget;
const made = (r: FakeRecorder) => {
  recorder = r;
};
class FakeRecorder extends EventTarget {
  static isTypeSupported = () => true;
  mimeType = "audio/webm";
  state = "inactive";
  constructor() {
    super();
    made(this);
  }
  start() {
    this.state = "recording";
  }
  chunk(text: string) {
    this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob([text]) }));
  }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.dispatchEvent(new Event("stop"));
  }
}

const globals = { MediaRecorder: FakeRecorder, document: { visibilityState: "hidden", addEventListener() {}, removeEventListener() {} } } as Record<string, unknown>;
const saved = new Map<string, PropertyDescriptor | undefined>();
beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetDbForTests();
  for (const [k, value] of Object.entries(globals)) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  }
  track = Object.assign(new EventTarget(), { stop() {} });
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) }, configurable: true });
});
afterEach(() => {
  for (const [k, d] of saved) {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete (globalThis as Record<string, unknown>)[k];
  }
  delete (navigator as unknown as Record<string, unknown>).mediaDevices;
});

const textOf = async (s: Source | undefined) => new Response((await getBlob(s?.blobId ?? ""))?.data).text();
const settled = () => Bun.sleep(30);

test("starting a new recording keeps the one that was interrupted", async () => {
  const c = await put("courses", { ...fresh(), kind: "course", title: "Law" });
  const d = { id: "r1", courseId: c.id, mime: "audio/webm", startedAt: 1, elapsed: 20, markers: [], chunks: 0, updatedAt: 0 };
  await saveDraft(await saveChunk(await saveChunk(d, 0, new Blob(["first "])), 1, new Blob(["lecture"])));

  await startRecording({ courseId: c.id });
  expect(recorderState()).toBe("recording");
  recorder.chunk("second");
  await settled();
  const now = await stopRecording();
  const all = await list("sources");
  expect(all).toHaveLength(2);
  expect(await textOf(now ?? undefined)).toBe("second");
  expect(await textOf(all.find((s) => s.id !== now?.id))).toBe("first lecture");
});

test("what was recorded is kept when the microphone is unplugged", async () => {
  const c = await put("courses", { ...fresh(), kind: "course", title: "Law" });
  // The browser stops the recorder by itself, and says the track ended before or after that.
  for (const order of ["track first", "recorder first"]) {
    await startRecording({ courseId: c.id });
    recorder.chunk("one ");
    await settled();
    const ends = [() => track.dispatchEvent(new Event("ended")), () => (recorder.chunk("two"), recorder.dispatchEvent(new Event("stop")))];
    recorder.state = "inactive";
    for (const end of order === "track first" ? ends : ends.reverse()) {
      end();
      await settled();
    }
    expect([order, recorderState()]).toEqual([order, "idle"]);
  }
  expect(await Promise.all((await list("sources")).map(textOf))).toEqual(["one two", "one two"]);
  expect(await loadDraft()).toBeUndefined();
});

test("a chunk that did not reach the disk is written with the next one, so nothing after it is out of reach", async () => {
  const c = await put("courses", { ...fresh(), kind: "course", title: "Law" });
  await startRecording({ courseId: c.id });
  const write = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = () => {
    throw new DOMException("full", "QuotaExceededError");
  };
  try {
    recorder.chunk("one ");
    await settled();
  } finally {
    IDBObjectStore.prototype.put = write;
  }
  recorder.chunk("two");
  await settled();
  const d = await loadDraft();
  expect(d?.chunks).toBe(2);
  expect(await new Blob(await draftChunks(d!)).text()).toBe("one two");
  await stopRecording();
});
