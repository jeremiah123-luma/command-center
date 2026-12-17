// Offline tests for the Worker's pure logic. No network, no Cloudflare: fetch and KV are faked.
// Run with:  npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { shortCode, onTopic, getCanvas, postState, getState, placesFromEnv, handleLoginPost, LOGIN_IP_LIMIT, LOGIN_ALL_LIMIT } from "../src/worker.js";

// A tiny in-memory stand-in for Workers KV.
function fakeKV() {
  const mem = new Map();
  return {
    get: async (k, type) => { const v = mem.get(k); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    put: async (k, v) => { mem.set(k, v); },
    delete: async (k) => { mem.delete(k); },
  };
}

test("shortCode turns Canvas course codes into short labels", () => {
  assert.equal(shortCode("FA26-CHEM101A003"), "CHEM 101A");
  assert.equal(shortCode("FA26-MATH101007"), "MATH 101");
  assert.equal(shortCode("FA26-CS101-MC"), "CS 101");
  assert.equal(shortCode("FA26-FYSSEMY23"), "FYS");
  assert.equal(shortCode("", "CHEM 101 Commons Fall"), "CHEM 101 Commons");
});

test("onTopic keeps spiritual and philosophical titles and drops the rest", () => {
  assert.ok(onTopic("On prayer and the Psalms"));
  assert.ok(onTopic("Augustine on the restless heart"));
  assert.ok(!onTopic("Ten productivity apps I use every day"));
  assert.ok(!onTopic("Why the faster horse lost"), "a word prefix like 'fast' must not match 'faster'");
});

test("getCanvas follows pagination, keeps graded items only, and sorts by due date", async () => {
  const pages = {
    "/courses": [{ body: [{ id: 1, course_code: "FA26-CS101-MC", name: "Intro to Computing" }] }],
    "/planner/items": [
      { body: [
        { plannable_type: "assignment", course_id: 1, plannable_id: 11, plannable: { id: 11, title: "Lab 3", due_at: "2026-10-20T03:59:00Z", points_possible: 10 }, html_url: "/a/11" },
        { plannable_type: "announcement", course_id: 1, plannable_id: 99, plannable: { id: 99, title: "Welcome" } },
      ], next: "page2" },
      { body: [
        { plannable_type: "quiz", course_id: 1, plannable_id: 12, plannable: { id: 12, title: "Quiz 2", due_at: "2026-10-18T03:59:00Z" }, submissions: { submitted: true } },
      ] },
    ],
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    const path = u.pathname.replace("/api/v1", "");
    const page = u.searchParams.get("page") === "2" ? 1 : 0;
    const entry = pages[path][page];
    const headers = new Headers({ "content-type": "application/json" });
    if (entry.next) headers.set("link", `<https://canvas.test/api/v1${path}?page=2>; rel="next"`);
    return new Response(JSON.stringify(entry.body), { status: 200, headers });
  };
  try {
    const env = { CANVAS_BASE: "https://canvas.test", CANVAS_TOKEN: "test-token", STATE: fakeKV() };
    const snap = await getCanvas(env, true);
    assert.equal(snap.ok, true);
    assert.deepEqual(snap.items.map((i) => i.title), ["Quiz 2", "Lab 3"], "announcement dropped, page 2 included, sorted by due");
    assert.equal(snap.items[1].course, "CS 101");
    assert.deepEqual(snap.counts, { open: 1, submitted: 1 });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("getCanvas reports a missing token instead of throwing", async () => {
  const snap = await getCanvas({ STATE: fakeKV() }, true);
  assert.equal(snap.ok, false);
  assert.equal(snap.error, "canvas_token_missing");
});

test("dismissing, undismissing, and notes round-trip through state", async () => {
  const env = { STATE: fakeKV() };
  const call = (body) => postState(new Request("https://x/api/state", { method: "POST", body: JSON.stringify(body) }), env).then((r) => r.json());
  let s = await call({ dismiss: "assignment-11" });
  assert.deepEqual(s.ignored, ["assignment-11"]);
  s = await call({ note: "  buy a lab notebook  " });
  assert.equal(s.notes[0].text, "buy a lab notebook");
  s = await call({ undismiss: "assignment-11", deleteNote: s.notes[0].id });
  assert.deepEqual(s.ignored, []);
  assert.deepEqual(s.notes, []);
  const state = await getState(env);
  assert.equal(state.google, false);
});

test("home coordinates come from the HOME_LATLON secret, and nothing is returned without it", () => {
  assert.deepEqual(placesFromEnv({ HOME_LATLON: "51.5,-0.1" }).home, { lat: 51.5, lon: -0.1 });
  assert.equal(placesFromEnv({}).home, null);
  assert.equal(placesFromEnv({ HOME_LATLON: "not,numbers" }).home, null);
  const exam = { title: "Chem Exam 1", course: "CHEM 101", start: "2026-10-05T16:15:00-04:00", end: "2026-10-05T17:45:00-04:00", kw: "chem" };
  assert.deepEqual(placesFromEnv({ EXAMS_JSON: JSON.stringify([exam, { title: "no dates" }]) }).exams, [exam]);
  assert.deepEqual(placesFromEnv({}).exams, []);
  assert.deepEqual(placesFromEnv({ EXAMS_JSON: "not json" }).exams, []);
  assert.deepEqual(placesFromEnv({ EXAMS_JSON: JSON.stringify([{ ...exam, kw: "(" }, { ...exam, kw: "" }]) }).exams, []);
  assert.equal(shortCode("", "Fall 2026 Introductory Physics Commons (all sections)").length <= 24, true);
});

const pinTry = (env, pin, ip) => handleLoginPost(new Request("https://cc.test/login", {
  method: "POST", headers: { "cf-connecting-ip": ip }, body: new URLSearchParams({ pin }),
}), env);

test("wrong PINs from one address lock that address", async () => {
  const env = { PIN: "4821", SESSION_SECRET: "s", STATE: fakeKV() };
  for (let i = 0; i < LOGIN_IP_LIMIT; i++) assert.equal((await pinTry(env, "0000", "1.1.1.1")).status, 401);
  assert.equal((await pinTry(env, "4821", "1.1.1.1")).status, 429, "even the right PIN waits out the lock");
  assert.equal((await pinTry(env, "4821", "2.2.2.2")).status, 302, "another address still gets in");
});

test("wrong PINs spread over many addresses lock the PIN screen for everyone", async () => {
  const env = { PIN: "4821", SESSION_SECRET: "s", STATE: fakeKV() };
  for (let i = 0; i < LOGIN_ALL_LIMIT; i++) assert.equal((await pinTry(env, "0000", `10.0.0.${i}`)).status, 401);
  assert.equal((await pinTry(env, "4821", "9.9.9.9")).status, 429, "a fresh address is locked too");
});

test("every answer carries the security headers, including static files and redirects", async () => {
  const env = { STATE: fakeKV(), ASSETS: { fetch: async () => new Response("hi", { headers: { "content-type": "text/plain" } }) } };
  for (const path of ["/manifest.webmanifest", "/", "/api/health"]) {
    const r = await worker.fetch(new Request("https://cc.test" + path), env, {});
    assert.equal(r.headers.get("x-frame-options"), "DENY", path);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff", path);
  }
});
