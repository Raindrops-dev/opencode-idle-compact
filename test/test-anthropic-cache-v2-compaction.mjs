// Acceptance test for idle/finish compaction and native-warming coordination in
// index.js. OpenCode writes the summary. Offline: a fake plugin context.
// Provider/model names are deliberately fictional: the plugin must decide from catalog data and options only.
// Run: npm test
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import plugin, { sizeTokens } from "../index.js";

const here = dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, ms = 5000) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) await sleep(10); }; // bounded poll, not a guessed duration
const dir = mkdtempSync(join(tmpdir(), "cache-compaction-"));
const MIN = 60_000;
const NATIVE = "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK";

// ---- fictional catalog (shape of GET /api/model data entries) ----
const m = (providerID, id, cost, context) => ({ providerID, id, cost, limit: { context, output: 128000 } });
const c = (input, output, read, write, size) => ({ input, output, cache: { read, write }, ...(size ? { tier: { type: "context", size } } : {}) });
const CATALOG = [
  m("acme", "messages-pro", [c(3, 15, 0.3, 3.75)], 1_000_000), // Anthropic-style caching: bills cache writes
  m("acme", "flat-claude", [c(2, 10, 0.2, 0)], 1_000_000), // no cache-write price: TTL rewrite must not apply
  m("acme", "dirt-cheap", [c(0.1, 0.5, 0.01, 0)], 1_000_000),
  m("omni", "router-gpt", [c(2, 10, 0.2, 0), c(4, 20, 0.4, 0, 200000)], 1_050_000), // context-tiered price
  m("sub", "free", [], 1_000_000), // subscription: no per-token price
  m("nominal", "per-request", [c(3, 15, 0.3, 3.75)], 1_000_000), // nominal prices, but billed per request (flatRate)
  m("gate", "router-claude", [c(1, 5, 0.1, 1.25)], 200_000), // top-level cache marker route (topLevelCache)
  m("gate", "unpriced-router", [], 1_000_000), // topLevelCache route with no price: reaches the warm scope unpriced
  m("acme", "zero-cost", [c(0, 0, 0, 0)], 1_000_000), // priced at zero: economics apply (saving 0), not "unpriced"
  { ...m("omni", "native-compact", [c(2, 10, 0.2, 0)], 1_000_000), settings: { compaction: { type: "native" } } },
];
// The id the plugin must send for one idle stretch, written out from the spec (OpenCode's `Identifier.create(false, idleAt)`
// with counter 1, tail from sha256 instead of random bytes), not by calling the plugin.
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const hex12 = (idleAt) => ((BigInt(idleAt) * 4096n + 1n) & (2n ** 48n - 1n)).toString(16).padStart(12, "0");
const idleCompactID = (sessionID, idleAt) =>
  "msg_" + hex12(idleAt) + [...createHash("sha256").update(`${sessionID}:${idleAt}`).digest().subarray(0, 14)].map((b) => B62[b % 62]).join("");
const ref = (s) => { const i = s.indexOf("/"); return { providerID: s.slice(0, i), id: s.slice(i + 1) }; };

function fakeStorage(pageSize = 2) {
  const map = new Map();
  return {
    map,
    get: async (k) => (map.has(k) ? structuredClone(map.get(k)) : undefined),
    set: async (k, v) => { map.set(k, structuredClone(v)); },
    remove: async (k) => { map.delete(k); },
    scan: async ({ prefix = "", after, limit = pageSize } = {}) => {
      const keys = [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = after ? keys.findIndex((k) => k > after) : 0;
      const slice = start < 0 ? [] : keys.slice(start, start + limit);
      const entries = slice.map((key) => ({ key, value: structuredClone(map.get(key)) }));
      return { entries, ...(start >= 0 && start + limit < keys.length ? { next: slice.at(-1) } : {}) };
    },
  };
}

// Separate module instances, loaded up front: an import inside a case would eat its timing margins.
const spares = [];
for (let i = 0; i < 320; i++) spares.push((await import(`../index.js?${i}`)).default);
const copy = () => spares.pop() ?? assert.fail("load more module instances");
// The next free paced slot is shared by all module copies: each case starts with a free one, like a new process.
const PACE = Symbol.for("anthropic-cache.pace");
const freshPlugin = () => { delete globalThis[PACE]; return copy(); };

async function harness(options = {}, { parents = {}, waitFor, genText, idleAt = {}, storage, location, compactFn, contextFn, plug } = {}) {
  // With entries to restore, an instance gets its own module, like a new process: restores take process-wide slots.
  if (!plug) { delete globalThis[PACE]; plug = storage?.map.size ? copy() : plugin; }
  const logFile = join(dir, `log-${Math.random()}.jsonl`);
  const hooks = {}, generated = [], compacted = [], texts = [], waits = [], contexts = [];
  const ctx = {
    options: { logFile, flatRate: ["nominal/*"], topLevelCache: ["gate/*"], ...options },
    ...(location ? { location } : {}),
    ...(storage ? { storage } : {}),
    model: { list: async () => ({ location: { directory: "/x" }, data: CATALOG }) },
    generate: { text: async (input) => { texts.push(input); return genText ? genText(input) : { text: "SUMMARY" }; } },
    session: {
      hook: async (name, fn) => { hooks[name] = fn; },
      generate: async (input) => { generated.push(input); const r = ctx.onGenerate ? await ctx.onGenerate(input) : undefined; return r ?? { text: "" }; },
      compact: async (input) => { compacted.push(input); return compactFn ? compactFn(input) : {}; },
      ...(contextFn ? { context: async (input) => { contexts.push(input); return contextFn(input); } } : {}),
      get: async ({ sessionID }) => ({ id: sessionID, parentID: parents[sessionID], time: { created: 0, updated: 0, idle: idleAt[sessionID]?.() } }),
      wait: async ({ sessionID }) => { waits.push(sessionID); if (waitFor) await waitFor(sessionID); },
    },
  };
  const cleanup = await plug.setup(ctx);
  const log = () => { try { return readFileSync(logFile, "utf8"); } catch { return ""; } };
  return { hooks, generated, compacted, texts, waits, contexts, ctx, cleanup, log };
}

// A messages body of about `tokens` tokens (estimate = JSON chars / 4), optionally with explicit breakpoints.
const filler = (tokens) => "x".repeat(tokens * 4);
const body = (tokens, { breakpoints = true, extra = {} } = {}) => ({
  max_tokens: 32000, stream: true,
  system: [{ type: "text", text: "sys", ...(breakpoints ? { cache_control: { type: "ephemeral" } } : {}) }],
  messages: [{ role: "user", content: [{ type: "text", text: filler(tokens), ...(breakpoints ? { cache_control: { type: "ephemeral" } } : {}) }] }],
  ...extra,
});
const req = (b, headers = {}) => new Request("https://llm.example/v1/messages", {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof b === "string" ? b : JSON.stringify(b),
});
const contextEvent = (sessionID, model, b) => ({ sessionID, agent: "build", model: ref(model), system: b.system, messages: b.messages, options: {}, tools: {} });
// One real agent step, in OpenCode's order: context hook, then the HTTP request, then the response.
async function turn(h, sessionID, model, b, headers, response = new Response("{}", { status: 200 })) {
  await h.hooks.context(contextEvent(sessionID, model, b));
  const e = { sessionID, kind: "primary", model: ref(model), request: req(b, headers) };
  await h.hooks["http.request"](e);
  await h.hooks["http.response"]({ ...e, response });
  return e;
}
const compactionEvent = (sessionID, model, b) => ({ ...contextEvent(sessionID, model, b), messages: [...b.messages, { role: "user", content: [{ type: "text", text: "SUMMARIZE-INSTRUCTION" }] }] });

// 0. no provider or model names in the plugin code (comments and the plugin's own ID excepted)
{
  const src = readFileSync(join(here, "../index.js"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1").replaceAll("anthropic-cache", "");
  const hit = src.match(/claude|anthropic|copilot|openrouter|mercury|deepseek|gemini|\bgpt|vertex|foundry|openai|grok|kimi|mimo|\bglm/i);
  assert.equal(hit, null, `hardcoded provider/model name in plugin code: ${hit?.[0]}`);
}

// 1. TTL rewrite is decided by the request body (explicit breakpoints) and the catalog (cache-write price)
{
  const h = await harness({ keepWarm: false });
  const ttlOf = async (e) => JSON.parse(await e.request.text()).system[0].cache_control?.ttl;
  assert.equal(await ttlOf(await turn(h, "t1", "acme/messages-pro", body(10))), "1h", "breakpoints + cache-write price -> 1h");
  const flat = await turn(h, "t2", "acme/flat-claude", body(10));
  assert.equal(await ttlOf(flat), undefined, "no cache-write price -> untouched");
  const unknown = await turn(h, "t3", "nowhere/unlisted", body(10));
  assert.equal(await ttlOf(unknown), undefined, "model not in catalog -> untouched");
  const top = await turn(h, "t4", "gate/router-claude", body(10, { breakpoints: false }));
  assert.deepEqual(JSON.parse(await top.request.text()).cache_control, { type: "ephemeral", ttl: "1h" }, "topLevelCache pattern -> top-level marker");
  const notTop = await turn(h, "t5", "acme/messages-pro", body(10, { breakpoints: false }));
  assert.equal(JSON.parse(await notTop.request.text()).cache_control, undefined, "no breakpoints and no topLevelCache match -> untouched");
  h.cleanup();
}

// 1b. Provider usage, not the context estimate, sets the final idle size.
{
  const usageResponse = (usage) => new Response(JSON.stringify({ usage }));
  const streamResponse = () => new Response([
    'data: {"type":"message_start","message":{"usage":{"input_tokens":1000,"cache_creation_input_tokens":19000,"cache_read_input_tokens":79000,"output_tokens":1}}}',
    'data: {"type":"message_delta","usage":{"output_tokens":1000}}',
    'data: [DONE]',
  ].join("\n"));
  for (const [scope, model, response] of [
    ["warm", "acme/messages-pro", streamResponse()],
    ["root", "omni/router-gpt", usageResponse({ prompt_tokens: 99000, completion_tokens: 1000 })],
    ["root", "sub/free", usageResponse({ input_tokens: 99000, output_tokens: 1000 })],
    ["root", "omni/router-gpt", new Response('data: {"type":"response.completed","response":{"usage":{"input_tokens":99000,"output_tokens":1000}}}\n\ndata: [DONE]\n')],
    ["child", "acme/messages-pro", usageResponse({ input_tokens: 1000, cache_read_input_tokens: 98000, output_tokens: 1000 })],
  ]) {
    const storage = fakeStorage();
    const h = await harness({ warmAfterMinutes: 400 / MIN, maxIdleMinutes: 120 / MIN, idleCompactMinutes: 120 / MIN, childIdleSeconds: 0.12, childResumeRate: 1 },
      { storage, parents: scope === "child" ? { measured: "parent" } : {} });
    await turn(h, "measured", model, body(10, { breakpoints: scope === "warm" }),
      scope === "child" ? { "x-parent-session-id": "parent" } : {}, response);
    await until(() => storage.map.get("idle/measured")?.tokens === 100000);
    const savedTokens = storage.map.get("idle/measured")?.tokens;
    await until(() => h.log().includes('"event":"compact.idle"'));
    assert.deepEqual(h.compacted, [{ sessionID: "measured", delivery: "queue" }], `${scope}: small estimate + usage at compactMinTokens -> compacted`);
    assert.equal(savedTokens, 100000, `${scope}: usage including reply persists even when estimate is below threshold`);
    assert.match(h.log(), new RegExp(`"compact.idle"[^\\n]*"scope":"${scope}"`));
    assert.doesNotMatch(h.log(), /"event":"usage"/, "debug false: usage still sizes the session without logging");
    h.cleanup();
  }
  // A child stream can outlast its idle timer; late usage must restore the check, not just its storage entry.
  {
    const storage = fakeStorage();
    let controller, release, idleSince;
    const busy = new Promise((r) => { release = r; });
    const h = await harness({ debug: true, childIdleSeconds: 0.08, childResumeRate: 1 },
      { storage, parents: { late: "parent" }, waitFor: () => busy, idleAt: { late: () => idleSince } });
    const response = new Response(new ReadableStream({ start(c) { controller = c; } }));
    await turn(h, "late", "acme/messages-pro", body(10), { "x-parent-session-id": "parent" }, response);
    await until(() => h.log().includes('"reason":"below compactMinTokens"'));
    assert.match(h.log(), /"compact.skip"[^\n]*"sessionID":"late"[^\n]*"reason":"below compactMinTokens"/, "child timer fired before usage arrived");
    assert.equal(storage.map.has("idle/late"), false, "below-threshold child deadline was dropped");
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ usage: { input_tokens: 99000, output_tokens: 1000 } })));
    controller.close();
    await until(() => storage.map.get("idle/late")?.tokens === 100000);
    assert.equal(storage.map.get("idle/late")?.tokens, 100000, "late usage lifts child to compactMinTokens");
    assert.ok(storage.map.get("idle/late")?.due <= Date.now(), "late usage keeps the elapsed deadline");
    assert.equal(h.compacted.length, 0, "late usage cannot compact a still-busy child");
    idleSince = Date.now();
    release();
    await sleep(30);
    assert.equal(h.compacted.length, 0, "late usage still respects the quiet period after idle");
    await until(() => h.log().includes('"event":"compact.idle"') && !storage.map.has("idle/late"));
    assert.deepEqual(h.compacted, [{ sessionID: "late", id: idleCompactID("late", idleSince), delivery: "queue" }], "child: timer skipped small estimate, then late usage -> compacted");
    assert.match(h.log(), /"reason":"busy: quiet period from time.idle"/);
    assert.equal(storage.map.has("idle/late"), false, "late child compaction removes the deadline");
    h.cleanup();
  }
  for (const scope of ["warm", "root"]) {
    const storage = fakeStorage();
    const h = await harness({ debug: true, warmAfterMinutes: 400 / MIN, maxIdleMinutes: 120 / MIN, idleCompactMinutes: 120 / MIN }, { storage });
    await turn(h, "smaller", "acme/messages-pro", body(150000, { breakpoints: scope === "warm" }), {}, usageResponse({ input_tokens: 49900, output_tokens: 100 }));
    await until(() => !storage.map.has("idle/smaller"), 50); // stop before the 120 ms idle timer can remove it
    assert.equal(storage.map.has("idle/smaller"), false, `${scope}: usage below threshold removes estimated-large deadline`);
    await sleep(150);
    assert.equal(h.compacted.length, 0, `${scope}: large estimate + small real usage -> not compacted`);
    assert.match(h.log(), /"reason":"below compactMinTokens"/);
    assert.match(h.log(), /"event":"usage"[^\n]*"usage":\{"input_tokens":49900,"output_tokens":100\}/, "debug usage log unchanged");
    h.cleanup();
  }
  // Missing/malformed/all-zero usage keeps the estimate; unrelated generates cannot resize primary context.
  for (const response of [new Response("not JSON"), usageResponse({}), usageResponse({ input_tokens: "bad" }),
    usageResponse({ input_tokens: 0, output_tokens: 0 }), usageResponse({ prompt_tokens: 0, completion_tokens: 0 })]) {
    const h = await harness({ keepWarm: false, idleCompactMinutes: 80 / MIN });
    const e = await turn(h, "fallback", "omni/router-gpt", body(150000, { breakpoints: false }), {}, response);
    await h.hooks["http.response"]({ ...e, kind: "generate", response: usageResponse({ input_tokens: 1 }) });
    await until(() => h.compacted.length > 0);
    assert.equal(h.compacted.length, 1, "unusable usage: chars/4 fallback still compacts");
    h.cleanup();
  }
  // A delayed clone read cannot overwrite a newer context, even though touch reuses the same track object.
  for (const later of ["context", "primary", "compaction", "unload"]) {
    const storage = fakeStorage();
    const h = await harness({ keepWarm: false, idleCompactMinutes: 5000 / MIN }, { storage });
    let controller;
    const delayed = new Response(new ReadableStream({ start(c) { controller = c; } }));
    const e = await turn(h, "stale", "omni/router-gpt", body(150000, { breakpoints: false }), {}, delayed);
    await sleep(10);
    if (later === "context") await h.hooks.context(contextEvent("stale", "omni/router-gpt", body(10, { breakpoints: false })));
    if (later === "primary") await turn(h, "stale", "omni/router-gpt", body(10, { breakpoints: false }));
    if (later === "compaction") await h.hooks.compaction(compactionEvent("stale", "omni/router-gpt", body(10)));
    if (later === "unload") h.cleanup();
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: 200000 } })));
    controller.close();
    await sleep(20);
    if (later === "unload") assert.equal(storage.map.get("idle/stale")?.tokens < 200000, true, "unloaded instance cannot refresh persisted usage");
    else assert.equal(storage.map.has("idle/stale"), false, `${later}: old response cannot restore a removed deadline`);
    // An old response arriving after new activity must also be ignored before its body read starts.
    if (later === "primary") {
      await h.hooks["http.response"]({ ...e, response: usageResponse({ prompt_tokens: 200000 }) });
      await sleep(10);
      assert.equal(storage.map.has("idle/stale"), false, "old response headers after newer primary cannot resize it");
    }
    h.cleanup();
  }
  // Usage refreshes the persisted size without moving an already scheduled deadline (both root and warm).
  for (const scope of ["root", "warm"]) {
    const storage = fakeStorage();
    const h = await harness({ warmAfterMinutes: 50, maxIdleMinutes: 40, idleCompactMinutes: 30 }, { storage });
    const b = body(150000, { breakpoints: scope === "warm" });
    await h.hooks.context(contextEvent("due", "acme/messages-pro", b));
    const e = { sessionID: "due", kind: "primary", model: ref("acme/messages-pro"), request: req(b) };
    await h.hooks["http.request"](e);
    await until(() => storage.map.has("idle/due"));
    const due = storage.map.get("idle/due")?.due;
    assert.equal(typeof due, "number");
    await h.hooks["http.response"]({ ...e, response: usageResponse({ input_tokens: 160000, output_tokens: 1000 }) });
    await until(() => storage.map.get("idle/due")?.tokens === 161000);
    assert.equal(storage.map.get("idle/due")?.tokens, 161000);
    assert.equal(storage.map.get("idle/due")?.due, due, `${scope}: usage does not restart the idle deadline`);
    h.cleanup();
  }
}

// 2. plugin-warmed session: native warms count as cache touches (after a successful response), carrier uses the
//    native prompt, final compaction lands at lastActive + maxIdle (not at the next tick), native re-warm vetoed after it.
//    Time unit U ms; margins of at least U between every deadline and its check.
{
  const U = 100;
  const h = await harness({ warmAfterMinutes: 4 * U / MIN, maxIdleMinutes: 9 * U / MIN, idleCompactMinutes: 3 * U / MIN });
  h.ctx.onGenerate = async ({ sessionID }) => {
    const e = { sessionID, kind: "generate", model: ref("acme/messages-pro"), request: req({ messages: [] }) };
    await h.hooks["http.request"](e);
    await h.hooks["http.response"]({ ...e, response: new Response("{}", { status: 200 }) });
  };
  await turn(h, "w1", "acme/messages-pro", body(150_000));
  await sleep(2 * U);
  // a native warm at ~2U (keep-alive prompt as the last user message): rewritten to 1h, re-arms the plugin timer
  const nb = body(150_000); nb.messages.push({ role: "user", content: [{ type: "text", text: NATIVE }] });
  const native = { sessionID: "w1", kind: "generate", model: ref("acme/messages-pro"), request: req(nb) };
  await h.hooks["http.request"](native);
  assert.equal(JSON.parse(await native.request.text()).system[0].cache_control.ttl, "1h", "native warm gets the 1h TTL");
  await h.hooks["http.response"]({ ...native, response: new Response("{}", { status: 200 }) });
  await sleep(3 * U); // ~5U: the original 4U tick must have moved to ~6U
  assert.equal(h.generated.length, 0, "plugin tick is re-armed after a successful native warm");
  await until(() => h.generated.length > 0);
  assert.equal(h.generated.length, 1, "plugin tick follows the native touch");
  assert.deepEqual(h.generated[0], { sessionID: "w1", prompt: NATIVE }, "carrier uses the native keep-alive prompt");
  assert.equal(h.compacted.length, 0, "no root idle compaction for a plugin-warmed session at idleCompactMinutes");
  await sleep(5 * U); // Wait past the would-be second tick (~10U) to check that it did not replay.
  assert.deepEqual(h.compacted, [{ sessionID: "w1", delivery: "queue" }], "one queued compaction at lastActive + maxIdle");
  assert.equal(h.generated.length, 1, "compaction replaces the tick that would pass maxIdle");
  assert.match(h.log(), /"compact.idle"[^\n]*"scope":"warm"/);
  // after an idle compaction, OpenCode's native warming of the compacted session is vetoed before the network
  const again = { sessionID: "w1", kind: "generate", model: ref("acme/messages-pro"), request: req(nb) };
  await assert.rejects(h.hooks["http.request"](again), /idle-compacted/, "native re-warm after idle compaction is aborted");
  assert.match(h.log(), /"native.warm.vetoed"/);
  // real activity clears the veto
  await h.hooks.context(contextEvent("w1", "acme/messages-pro", body(10)));
  await h.hooks["http.request"]({ sessionID: "w1", kind: "generate", model: ref("acme/messages-pro"), request: req(nb) });
  h.cleanup();
}

// A native warm can re-arm the final tick while its first idle check is waiting.
{
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = await harness({ warmAfterMinutes: 200 / MIN, maxIdleMinutes: 30 / MIN, compactMinTokens: 1 },
    { waitFor: () => gate, idleAt: { duplicate: () => 0 } });
  try {
    const model = "acme/messages-pro";
    await turn(h, "duplicate", model, body(150_000));
    await until(() => h.waits.length >= 1, 1000);
    assert.equal(h.waits.length, 1, "first final tick is waiting");
    const nb = body(150_000); nb.messages.push({ role: "user", content: [{ type: "text", text: NATIVE }] });
    const native = { sessionID: "duplicate", kind: "generate", model: ref(model), request: req(nb) };
    await h.hooks["http.request"](native);
    await h.hooks["http.response"]({ ...native, response: new Response("{}", { status: 200 }) });
    await until(() => h.waits.length >= 2, 1000);
    assert.equal(h.waits.length, 2, "second final tick is waiting");
    release();
    await sleep(30);
    assert.deepEqual(h.compacted, [{ sessionID: "duplicate", id: idleCompactID("duplicate", 0), delivery: "queue" }], "overlapping final ticks compact once");
  } finally {
    release();
    h.cleanup();
  }
}

// 3. other root sessions: compaction after idleCompactMinutes, decided by catalog economics
{
  const run = async (model, tokens, options = {}, flags = {}) => {
    const h = await harness({ idleCompactMinutes: 100 / MIN, ...options }, flags);
    await turn(h, "r", model, body(tokens, { breakpoints: false }));
    await sleep(40);
    const early = h.compacted.length;
    await sleep(110);
    h.cleanup();
    return { ...h, early };
  };
  const big = await run("omni/router-gpt", 150_000);
  assert.equal(big.early, 0, "nothing before idleCompactMinutes");
  assert.deepEqual(big.compacted, [{ sessionID: "r", delivery: "queue" }], "priced root, large context -> compacted");
  assert.ok(big.waits.includes("r"), "waits for the session to be idle before compacting");
  assert.match(big.log(), /"compact.idle"[^\n]*"scope":"root"/);
  assert.equal((await run("omni/router-gpt", 50_000)).compacted.length, 0, "below compactMinTokens");
  assert.equal((await run("acme/dirt-cheap", 150_000)).compacted.length, 0, "saving below compactSaveMin for a cheap model");
  const free = await run("sub/free", 150_000);
  assert.deepEqual(free.compacted, [{ sessionID: "r", delivery: "queue" }], "unpriced (subscription) model: compacted on size (compactUnpriced default)");
  assert.equal((await run("sub/free", 150_000, { compactUnpriced: false })).compacted.length, 0, "unpriced model with compactUnpriced:false");
  assert.equal((await run("nominal/per-request", 150_000)).compacted.length, 0, "flatRate model");
  assert.equal((await run("omni/router-gpt", 150_000, { compactOnIdle: false })).compacted.length, 0, "compactOnIdle:false");
  // activity while waiting for idle cancels the compaction
  let release;
  const h = await harness({ idleCompactMinutes: 30 / MIN }, { waitFor: () => new Promise((r) => { release = r; }) });
  await turn(h, "busy", "omni/router-gpt", body(150_000, { breakpoints: false }));
  await until(() => release); // timer fired, wait() pending (session busy, e.g. a long tool call)
  await h.hooks.context(contextEvent("busy", "omni/router-gpt", body(150_000, { breakpoints: false })));
  release();
  await sleep(10);
  assert.equal(h.compacted.length, 0, "new activity during the idle wait -> no compaction");
  h.cleanup();
}

// 4. subagent sessions: compact after the child finished, with the resume-rate economics
{
  const run = async (model, tokens, options = {}) => {
    const h = await harness({ childIdleSeconds: 0.04, ...options }, { parents: { k: "root1" } });
    await turn(h, "k", model, body(tokens, { breakpoints: false }), { "x-parent-session-id": "root1" });
    await sleep(70);
    h.cleanup();
    return h;
  };
  const sonnetLike = await run("acme/messages-pro", 150_000);
  assert.deepEqual(sonnetLike.compacted, [{ sessionID: "k", delivery: "queue" }], "expensive child -> compacted after finish");
  assert.match(sonnetLike.log(), /"compact.idle"[^\n]*"scope":"child"/);
  assert.equal((await run("acme/dirt-cheap", 150_000)).compacted.length, 0, "cheap child: expected saving too small");
  assert.equal((await run("nominal/per-request", 150_000)).compacted.length, 0, "flatRate child");
  assert.equal((await run("acme/messages-pro", 150_000, { childCompact: false })).compacted.length, 0, "childCompact:false");
  assert.equal((await run("acme/messages-pro", 150_000, { childResumeRate: 0.0001 })).compacted.length, 0, "childResumeRate drives the decision");
  assert.equal((await run("acme/messages-pro", 150_000, { childResumeRate: 0 })).compacted.length, 0, "childResumeRate 0 is honoured, not replaced by the default");
  // a re-prompt before the quiet period ends postpones the compaction
  const h = await harness({ childIdleSeconds: 0.2 }, { parents: { k2: "root1" } });
  await turn(h, "k2", "acme/messages-pro", body(150_000, { breakpoints: false }), { "x-parent-session-id": "root1" });
  await sleep(100);
  await turn(h, "k2", "acme/messages-pro", body(150_000, { breakpoints: false }), { "x-parent-session-id": "root1" });
  await sleep(140);
  assert.equal(h.compacted.length, 0, "quiet period restarted by new activity");
  await until(() => h.compacted.length > 0);
  assert.equal(h.compacted.length, 1, "one compaction after the child is quiet");
  h.cleanup();
}

// 4b. unpriced models: size-only compaction in all three scopes, `basis: "size"` logged only for it
{
  const U = 25;
  const estimate = (b) => JSON.stringify({ system: b.system, messages: b.messages }).length / 4; // the plugin's estimate
  const exactOf = (scope) => estimate(body(150_000, { breakpoints: scope === "warm" }));
  const run = async (scope, model, options = {}) => {
    const flags = scope === "child" ? { parents: { u: "root1" } } : {};
    const h = await harness(scope === "child" ? { childIdleSeconds: 0.04, ...options }
      : scope === "root" ? { idleCompactMinutes: 40 / MIN, ...options }
      : { warmAfterMinutes: 8 * U / MIN, maxIdleMinutes: 2 * U / MIN, ...options }, flags);
    // warm: explicit breakpoints on a topLevelCache route make the session plugin-warmed; the others carry none
    await turn(h, "u", model, body(150_000, { breakpoints: scope === "warm" }), scope === "child" ? { "x-parent-session-id": "root1" } : {});
    await sleep(scope === "child" ? 70 : scope === "root" ? 85 : 100);
    h.cleanup();
    return h;
  };
  const MODELS = { root: ["sub/free", "nowhere/unlisted"], child: ["sub/free", "nowhere/unlisted"], warm: ["gate/unpriced-router", "gate/unlisted"] };
  for (const scope of ["root", "child", "warm"]) {
    for (const model of MODELS[scope]) { // empty cost, and model missing from the catalog
      const what = `${scope} ${model}`;
      const base = scope === "warm" ? { compactMinTokens: 1 } : {};
      const on = await run(scope, model, base);
      assert.deepEqual(on.compacted, [{ sessionID: "u", delivery: "queue" }], `${what}: unpriced, above compactMinTokens -> compacted`);
      assert.match(on.log(), new RegExp(`"compact.idle"[^\\n]*"scope":"${scope}"[^\\n]*"basis":"size"`), `${what}: basis size logged`);
      assert.equal((await run(scope, model, { compactMinTokens: exactOf(scope) })).compacted.length, 1, `${what}: exactly at compactMinTokens -> compacted`);
      const below = await run(scope, model, { compactMinTokens: exactOf(scope) + 1 });
      assert.equal(below.compacted.length, 0, `${what}: below compactMinTokens -> skipped`);
      assert.doesNotMatch(below.log(), /"compact.idle"/);
      const off = await run(scope, model, { ...base, compactUnpriced: false });
      assert.equal(off.compacted.length, 0, `${what}: compactUnpriced:false -> skipped`);
      assert.equal((await run(scope, model, { ...base, flatRate: [model] })).compacted.length, 0, `${what}: flatRate wins over compactUnpriced`);
    }
  }
  // priced models keep their economics and log no basis; a priced zero-cost entry is priced (saving 0 < compactSaveMin)
  const priced = await run("root", "omni/router-gpt");
  assert.equal(priced.compacted.length, 1);
  assert.doesNotMatch(priced.log(), /"basis"/, "priced decision: no basis field");
  const zero = await run("root", "acme/zero-cost");
  assert.equal(zero.compacted.length, 0, "priced zero-cost entry is not treated as unpriced");
  assert.equal((await run("root", "acme/zero-cost", { compactSaveMin: 0 })).compacted.length, 1, "priced zero-cost: economics decide (saving 0 >= 0)");
  assert.doesNotMatch((await run("root", "acme/zero-cost", { compactSaveMin: 0 })).log(), /"basis"/, "priced zero-cost: no basis field");
}

// 5. Neither plugin-requested nor other compactions supply a summary.
{
  const h = await harness({ idleCompactMinutes: 20 / MIN, warmSummary: false, coreCompactionWarm: true });
  const b = body(150_000, { breakpoints: false });
  await turn(h, "z", "omni/router-gpt", b);
  await until(() => h.compacted.length > 0);
  assert.equal(h.compacted.length, 1, "plugin requested idle compaction");
  for (const sid of ["z", "other"]) {
    const event = compactionEvent(sid, "omni/router-gpt", b);
    await h.hooks.compaction(event);
    assert.equal(event.result, undefined, "compaction hook never sets event.result");
  }
  assert.equal(h.generated.length, 0, "compaction does not generate a summary");
  assert.doesNotMatch(h.log(), /error/i, "legacy option loads without errors");
  h.cleanup();
}

// Native warming preserves the real request frame.
{
  const h = await harness({ idleCompactMinutes: 20 / MIN, keepWarm: false });
  const genBody = (prompt) => ({ max_tokens: 1000, system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }], messages: [...body(150_000).messages, { role: "assistant", content: [{ type: "text", text: "last reply" }] }, { role: "user", content: [{ type: "text", text: prompt }] }] });
  const real = body(150_000, { extra: { tools: [{ name: "read", input_schema: {}, cache_control: { type: "ephemeral" } }], thinking: { type: "adaptive" } } });
  real.system.push({ type: "text", text: "<voice_mode>added by another plugin</voice_mode>" });
  await turn(h, "fr", "acme/messages-pro", real);
    const nb = genBody(NATIVE);
    const nw = { sessionID: "fr", kind: "generate", model: ref("acme/messages-pro"), request: req(nb) };
    await h.hooks.context(contextEvent("fr", "acme/messages-pro", real)); // activity: lifts the idle-compacted veto
    await h.hooks["http.request"](nw);
    const nsent = JSON.parse(await nw.request.text());
    assert.equal(nsent.system[1]?.text, "<voice_mode>added by another plugin</voice_mode>", "native warm gets the frame");
    assert.equal(nsent.messages.at(-1).content[0].text, NATIVE);
    // a prefix field absent from the real request is removed from the generate too (absence is part of the prefix)
    const bare = body(150_000); // no tools, no thinking
    await turn(h, "nt", "acme/messages-pro", bare);
    const tg = genBody(NATIVE); tg.tools = [{ name: "extra", input_schema: {} }]; tg.thinking = { type: "enabled", budget_tokens: 1024 };
    const te = { sessionID: "nt", kind: "generate", model: ref("acme/messages-pro"), request: req(tg) };
    await h.hooks["http.request"](te);
    const tsent = JSON.parse(await te.request.text());
    assert.equal(tsent.tools, undefined, "tools absent from the real request -> removed from the generate");
    assert.equal(tsent.thinking, undefined, "thinking absent from the real request -> removed from the generate");
    assert.equal(tsent.max_tokens, 1000, "output controls still the generate's own");
    // a later real request that cannot be stored as a frame clears the old one: no stale prefix fields afterwards
    await h.hooks["http.request"]({ sessionID: "fr", kind: "primary", model: ref("acme/messages-pro"), request: req("not json") });
    const after = { sessionID: "fr", kind: "generate", model: ref("acme/messages-pro"), request: req(genBody(NATIVE)) };
    await h.hooks["http.request"](after);
    assert.equal(JSON.parse(await after.request.text()).system.length, 1, "stale frame cleared by an unstorable real request");
    await turn(h, "fr", "acme/messages-pro", real); // restore the frame for the cases below
    // a generate that itself chains server-side state is not swapped either
    const sg = genBody(NATIVE); sg.previous_response_id = "resp_9";
    const se = { sessionID: "fr", kind: "generate", model: ref("acme/messages-pro"), request: req(sg) }; // frame has 2 system blocks
    await h.hooks["http.request"](se);
    const ssent = JSON.parse(await se.request.text());
    assert.equal(ssent.system.length, 1, "no frame swap into a generate carrying previous_response_id");
    assert.equal(ssent.previous_response_id, "resp_9");
    // different route (URL) or chained server-side state: no frame swap
    const other = { sessionID: "fr", kind: "generate", model: ref("acme/messages-pro"), request: new Request("https://other.example/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(genBody(NATIVE)) }) };
    await h.hooks["http.request"](other);
    assert.equal(JSON.parse(await other.request.text()).system.length, 1, "no frame swap across routes");
    const chained = body(150_000, { extra: { previous_response_id: "resp_1" } });
    await turn(h, "ch", "acme/messages-pro", chained);
    const cg = { sessionID: "ch", kind: "generate", model: ref("acme/messages-pro"), request: req(genBody(NATIVE)) };
    await h.hooks["http.request"](cg);
    assert.equal(JSON.parse(await cg.request.text()).previous_response_id, undefined, "no frame swap when the real request chains server-side state");
    h.cleanup();
  }

// Pricing uses the core compaction setting.
{
  const defaults = await harness({ idleCompactMinutes: 20 / MIN });
  await turn(defaults, "c0", "omni/router-gpt", body(150_000, { breakpoints: false }));
  await until(() => defaults.compacted.length > 0);
  assert.equal(defaults.compacted.length, 1, "omitted coreCompactionWarm -> warm pricing for non-native model");
  defaults.cleanup();
  const native = await harness({ idleCompactMinutes: 20 / MIN });
  await turn(native, "cn", "omni/native-compact", body(150_000, { breakpoints: false }));
  await sleep(40);
  assert.equal(native.compacted.length, 0, "omitted coreCompactionWarm -> cold pricing for native model");
  native.cleanup();
  const cold = await harness({ idleCompactMinutes: 20 / MIN, coreCompactionWarm: false });
  await turn(cold, "c1", "omni/router-gpt", body(150_000, { breakpoints: false }));
  await sleep(40);
  assert.equal(cold.compacted.length, 0, "cold pricing -> not worth it");
  cold.cleanup();
  const warm = await harness({ idleCompactMinutes: 20 / MIN, coreCompactionWarm: true });
  await turn(warm, "c2", "omni/router-gpt", body(150_000, { breakpoints: false }));
  await until(() => warm.compacted.length > 0);
  assert.equal(warm.compacted.length, 1, "coreCompactionWarm:true -> warm pricing");
  warm.cleanup();
}

// 6. any compaction stops plugin warming and pending idle timers for that session
{
  const h = await harness({ warmAfterMinutes: 30 / MIN, maxIdleMinutes: 500 / MIN, idleCompactMinutes: 30 / MIN });
  const b = body(2000);
  await turn(h, "s", "acme/messages-pro", b);
  await h.hooks.compaction(compactionEvent("s", "acme/messages-pro", b));
  await turn(h, "g", "omni/router-gpt", body(150_000, { breakpoints: false }));
  await h.hooks.compaction(compactionEvent("g", "omni/router-gpt", body(10, { breakpoints: false })));
  await sleep(60);
  assert.equal(h.generated.length, 0, "no warm after a compaction");
  assert.equal(h.compacted.length, 0, "no idle compaction after a compaction");
  h.cleanup();
}

// 7. timers (review fixes)
// 7a. the final tick checks activity since it was ARMED: a context event without a request (cancelled step) voids it;
//     the session then follows the normal root idle path
{
  const U = 75;
  const h = await harness({ warmAfterMinutes: 6 * U / MIN, maxIdleMinutes: 3 * U / MIN, idleCompactMinutes: 5 * U / MIN });
  await turn(h, "ft", "acme/messages-pro", body(150_000)); // plugin-warmed; final tick at 3U (warm would pass maxIdle)
  await sleep(U);
  await h.hooks.context(contextEvent("ft", "acme/messages-pro", body(150_000))); // activity at ~U, request cancelled
  await sleep(3 * U); // ~4U: after the stale final tick, before the root deadline at ~6U
  assert.equal(h.compacted.length, 0, "stale final tick does not compact");
  await until(() => h.log().includes('"event":"compact.idle"'));
  assert.deepEqual(h.compacted, [{ sessionID: "ft", delivery: "queue" }], "root idle path takes over");
  assert.match(h.log(), /"compact.idle"[^\n]*"scope":"root"/);
  h.cleanup();
}
// 7b. the quiet period counts from idle: a session still busy when its timer fires gets a full quiet period after
//     the wait instead of compacting right away
{
  let first = true;
  const U = 80;
  const h = await harness({ childIdleSeconds: 2 * U / 1000 }, { parents: { kb: "root1" }, waitFor: () => (first ? (first = false, sleep(3 * U)) : undefined) });
  await turn(h, "kb", "acme/messages-pro", body(150_000, { breakpoints: false }), { "x-parent-session-id": "root1" });
  await sleep(6 * U); // timer at 2U, wait until ~5U, re-armed to ~7U
  assert.equal(h.compacted.length, 0, "no compaction right when the busy session became idle");
  await until(() => h.compacted.length > 0);
  assert.equal(h.compacted.length, 1, "compaction one quiet period after idle");
  h.cleanup();
}
// 7c. native warm detection: only the exact keep-alive prompt as the LAST user message; a quoted copy elsewhere is not
//     a native warm (not vetoed, not a cache touch)
{
  const h = await harness({ idleCompactMinutes: 20 / MIN });
  await turn(h, "q2", "omni/router-gpt", body(150_000, { breakpoints: false }));
  await until(() => h.compacted.length > 0);
  assert.equal(h.compacted.length, 1, "idle-compacted");
  const qb = body(10); qb.messages.push({ role: "user", content: [{ type: "text", text: `quoted: ${NATIVE}` }] }, { role: "user", content: [{ type: "text", text: "something else" }] });
  await h.hooks["http.request"]({ sessionID: "q2", kind: "generate", model: ref("omni/router-gpt"), request: req(qb) });
  assert.doesNotMatch(h.log(), /"native.warm.vetoed"/, "a quoted keep-alive prompt is not a native warm");
  h.cleanup();
}
// 7d. a failed native warm does not count as a cache touch
{
  const U = 100;
  const h = await harness({ warmAfterMinutes: 4 * U / MIN, maxIdleMinutes: 40 * U / MIN });
  await turn(h, "nf", "acme/messages-pro", body(10));
  await sleep(2 * U);
  const nb = body(10); nb.messages.push({ role: "user", content: [{ type: "text", text: NATIVE }] });
  const e = { sessionID: "nf", kind: "generate", model: ref("acme/messages-pro"), request: req(nb) };
  await h.hooks["http.request"](e);
  // an unrelated generate of the same session succeeds meanwhile: it must not count as the native warm's touch
  const other = { sessionID: "nf", kind: "generate", model: ref("acme/messages-pro"), request: req(body(10)) };
  await h.hooks["http.response"]({ ...other, response: new Response("{}", { status: 200 }) });
  await h.hooks["http.response"]({ ...e, response: new Response("{}", { status: 529 }) });
  await sleep(3 * U); // ~5U: after the original tick at 4U, before a moved tick at 6U
  assert.equal(h.generated.length, 1, "failed native warm did not move the plugin tick");
  h.cleanup();
}

// 7e. a context-only step (cancelled before its request) while an ordinary warm is pending also hands over to the
//     root idle path, like a stale final tick (7a)
{
  const U = 75;
  const h = await harness({ warmAfterMinutes: 3 * U / MIN, maxIdleMinutes: 6000 / MIN, idleCompactMinutes: 5 * U / MIN });
  await turn(h, "cw", "acme/messages-pro", body(150_000)); // plugin-warmed; first warm due at 3U
  await sleep(U);
  await h.hooks.context(contextEvent("cw", "acme/messages-pro", body(150_000))); // activity at ~U, no request
  await sleep(4 * U); // ~5U: the pending warm due at 3U saw new activity
  assert.equal(h.generated.length, 0, "stale warm does not replay");
  await until(() => h.log().includes('"event":"compact.idle"'));
  assert.deepEqual(h.compacted, [{ sessionID: "cw", delivery: "queue" }], "root idle path takes over");
  assert.match(h.log(), /"compact.idle"[^\n]*"scope":"root"/);
  h.cleanup();
}

// 7f. an idle session's wait resolves asynchronously (in-process, a DB read, the Effect runtime): a few ms of wait latency
//     is not "busy". Busy = the wait itself took at least min(1 s, half the quiet period), measured from its own start
//     to its own resolution (catalog time excluded).
{
  const h = await harness({ idleCompactMinutes: 200 / MIN }, { waitFor: () => sleep(5) });
  await turn(h, "aw", "omni/router-gpt", body(150_000, { breakpoints: false }));
  await until(() => h.compacted.length > 0);
  assert.deepEqual(h.compacted, [{ sessionID: "aw", delivery: "queue" }], "async idle wait still compacts");
  h.cleanup();
}

// 7g. exact quiet period from core's time.idle (when the session's last execution ended): a session that went idle
//     shortly before its timer fired is compacted one full quiet period after that idle time, not right away
{
  const U = 100;
  const t0 = Date.now() + 2 * U;
  const h = await harness({ idleCompactMinutes: 3 * U / MIN }, { idleAt: { ti: () => t0 + 55 } });
  await turn(h, "ti", "omni/router-gpt", body(150_000, { breakpoints: false }));
  await sleep(4 * U); // after the first timer at 3U, before the full quiet period at ~5.5U
  assert.equal(h.compacted.length, 0, "not compacted 5 ms after the session became idle");
  await until(() => h.compacted.length > 0);
  assert.deepEqual(h.compacted, [{ sessionID: "ti", id: idleCompactID("ti", t0 + 55), delivery: "queue" }], "compacted one quiet period after time.idle");
  h.cleanup();
}

// 8. maxIdleMinutes permits values below 24 hours; idleCompactMinutes keeps its exclusive 60-minute ceiling.
//    and cleanup logging (warm.stop reason "unload", compact.dropped count)
{
  const parseSetup = (h) => h.log().trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.event === "setup");
  {
    const h = await harness({ debug: true, idleCompactMinutes: 20 / MIN });
    await turn(h, "fired-idle", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => h.compacted.length > 0);
    assert.equal(h.compacted.length, 1, "idle timer fired and queued compaction");
    h.cleanup();
    assert.doesNotMatch(h.log(), /"compact\.dropped"/, "already-fired idle timer is not counted as dropped on cleanup");
  }
  const d0 = await harness({ debug: true });
  assert.equal(parseSetup(d0).maxIdleMs, 50 * MIN, "default maxIdleMs is 50 min");
  assert.equal(parseSetup(d0).idleCompactMs, 30 * MIN, "default idleCompactMs is 30 min");
  d0.cleanup();
  assert.doesNotMatch(d0.log(), /"compact\.dropped"/, "no compact.dropped when no track timer was pending");
  for (const maxIdleMinutes of [60, 170, 1439]) {
    const d = await harness({ debug: true, maxIdleMinutes });
    assert.equal(parseSetup(d).maxIdleMs, maxIdleMinutes * MIN, `maxIdleMinutes ${maxIdleMinutes} accepted`);
    console.log(`maxIdleMinutes ${maxIdleMinutes}: maxIdleMs ${parseSetup(d).maxIdleMs}`);
    d.cleanup();
  }
  for (const maxIdleMinutes of [1440, 0, "170", NaN, Infinity]) {
    const d = await harness({ debug: true, maxIdleMinutes });
    assert.equal(parseSetup(d).maxIdleMs, 50 * MIN, `maxIdleMinutes ${maxIdleMinutes} falls back to 50 min`);
    console.log(`maxIdleMinutes ${typeof maxIdleMinutes === "string" ? JSON.stringify(maxIdleMinutes) : String(maxIdleMinutes)}: maxIdleMs ${parseSetup(d).maxIdleMs}`);
    d.cleanup();
  }
  for (const idleCompactMinutes of [90, 60]) {
    const d = await harness({ debug: true, idleCompactMinutes });
    assert.equal(parseSetup(d).idleCompactMs, 30 * MIN, `idleCompactMinutes ${idleCompactMinutes} falls back to 30 min`);
    d.cleanup();
  }
  const h = await harness();
  await turn(h, "w-unload", "acme/messages-pro", body(10));
  await turn(h, "r-unload", "omni/router-gpt", body(10, { breakpoints: false }));
  h.cleanup();
  const entries = h.log().trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(entries.some((e) => e.event === "warm.stop" && e.sessionID === "w-unload" && e.reason === "unload"), "cleanup logs warm.stop reason unload");
  assert.ok(entries.some((e) => e.event === "compact.dropped" && e.count >= 1), "cleanup logs compact.dropped with count >= 1");
}

// 9. persistent idle-compaction timers across plugin reload via ctx.storage
{
  const loc = { directory: "/proj/a", workspaceID: "ws1" };
  // (a) instance A arms a root session, cleanup runs before timer fires, instance B at same location restores and
  //     compacts after remaining time (not a full new period); compact.rearmed count 1 logged; (d) entry removed after
  {
    const storage = fakeStorage();
    const a = await harness({ idleCompactMinutes: 240 / MIN }, { storage, location: loc });
    await turn(a, "rearm-root", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await sleep(80);
    a.cleanup(); // ~160 ms remaining
    assert.equal(a.compacted.length, 0, "A unloaded before timer fired");

    // B has a huge idleCompactMinutes (5000 ms); only the restored deadline can fire within the poll's budget.
    const b = await harness({ idleCompactMinutes: 5000 / MIN }, { storage, location: loc });
    await sleep(60);
    assert.equal(b.compacted.length, 0, "not compacted before remaining time");
    await until(() => b.log().includes('"event":"compact.idle"') && !storage.map.has("idle/rearm-root"), 1000);
    assert.deepEqual(b.compacted, [{ sessionID: "rearm-root", delivery: "queue" }], "B compacted after remaining time");
    assert.match(b.log(), /"event":"compact\.rearmed","count":1/, "compact.rearmed count 1 logged");
    assert.match(b.log(), /"compact\.idle"[^\n]*"scope":"root"/);
    // (d) after the plugin's own compaction (compact.idle) the entry is removed
    assert.equal(storage.map.has("idle/rearm-root"), false, "storage entry removed after compact.idle");
    b.cleanup();
  }
  // plugin-warmed session updates due to lastActive + maxIdleMs and restores with root scope
  {
    const storage = fakeStorage();
    const a = await harness({ warmAfterMinutes: 200 / MIN, maxIdleMinutes: 70 / MIN, idleCompactMinutes: 5000 / MIN }, { storage, location: loc });
    await turn(a, "rearm-warm", "acme/messages-pro", body(150_000));
    await until(() => storage.map.get("idle/rearm-warm")?.warm);
    a.cleanup();
    const b = await harness({ idleCompactMinutes: 5000 / MIN }, { storage, location: loc });
    await until(() => b.log().includes('"event":"compact.idle"') && !storage.map.has("idle/rearm-warm"), 1000);
    assert.deepEqual(b.compacted, [{ sessionID: "rearm-warm", delivery: "queue" }], "formerly warmed session restored and compacted at maxIdleMs");
    assert.match(b.log(), /"compact\.idle"[^\n]*"scope":"root"/, "restored with root scope");
    assert.equal(storage.map.has("idle/rearm-warm"), false);
    b.cleanup();
  }
  // (b) instance B at a different ctx.location.directory (or workspaceID) does not restore it
  {
    const storage = fakeStorage();
    const a = await harness({ idleCompactMinutes: 40 / MIN }, { storage, location: loc });
    await turn(a, "other-dir", "omni/router-gpt", body(150_000, { breakpoints: false }));
    a.cleanup();
    const b = await harness({ idleCompactMinutes: 40 / MIN }, { storage, location: { directory: "/proj/b", workspaceID: "ws1" } });
    const bWs = await harness({ idleCompactMinutes: 40 / MIN }, { storage, location: { directory: "/proj/a", workspaceID: "ws2" } });
    await sleep(70);
    assert.equal(b.compacted.length, 0, "different directory does not restore");
    assert.doesNotMatch(b.log(), /"compact\.rearmed"/);
    assert.equal(bWs.compacted.length, 0, "different workspaceID does not restore");
    assert.ok(storage.map.has("idle/other-dir"), "foreign entry left untouched in shared storage");
    b.cleanup(); bWs.cleanup();
  }
  // (c) a stale entry (due more than 60 min ago) is removed and not compacted
  {
    const storage = fakeStorage();
    await storage.set("idle/stale", { dir: loc.directory, ws: loc.workspaceID, child: false, model: ref("omni/router-gpt"), tokens: 150_000, due: Date.now() - 60 * MIN - 1000 });
    const b = await harness({ idleCompactMinutes: 40 / MIN }, { storage, location: loc });
    await until(() => !storage.map.has("idle/stale"));
    assert.equal(b.compacted.length, 0, "stale entry not compacted");
    assert.equal(storage.map.has("idle/stale"), false, "stale entry removed from storage");
    assert.doesNotMatch(b.log(), /"compact\.rearmed"/);
    b.cleanup();
  }
  // (e) child session restores with child scope (and pagination across >pageSize entries works); onCompaction removes entry
  {
    const storage = fakeStorage(1); // page size 1 forces `next` cursor pagination
    const a = await harness({ childIdleSeconds: 0.08, idleCompactMinutes: 5000 / MIN }, { storage, location: loc, parents: { k1: "r", k2: "r" } });
    await turn(a, "k1", "acme/messages-pro", body(150_000, { breakpoints: false }), { "x-parent-session-id": "r" });
    await turn(a, "k2", "acme/messages-pro", body(150_000, { breakpoints: false }), { "x-parent-session-id": "r" });
    await hCompactionCheck(a, storage);
    await until(() => storage.map.has("idle/k1"));
    a.cleanup();
    const b = await harness({ childIdleSeconds: 5, idleCompactMinutes: 5000 / MIN }, { storage, location: loc, parents: { k1: "r" } });
    await until(() => b.log().includes('"event":"compact.idle"'), 1000);
    assert.deepEqual(b.compacted, [{ sessionID: "k1", delivery: "queue" }], "child session restored and compacted");
    assert.match(b.log(), /"event":"compact\.rearmed","count":1/);
    assert.match(b.log(), /"compact\.idle"[^\n]*"scope":"child"/, "child restores with child scope");
    b.cleanup();
  }
  async function hCompactionCheck(h, storage) {
    await until(() => storage.map.has("idle/k2"));
    assert.ok(storage.map.has("idle/k2"));
    await h.hooks.compaction(compactionEvent("k2", "acme/messages-pro", body(10, { breakpoints: false })));
    await until(() => !storage.map.has("idle/k2"));
    assert.equal(storage.map.has("idle/k2"), false, "onCompaction removes idle/<id>");
  }
  // (g) review round 1 regressions: (1) core compaction during scan does not re-arm; (2) stale scan snapshot does not
  //     drop a fresh live deadline; (3) per-session storage serialization prevents delayed context set from overwriting
  //     warmed primary set or resurrecting after onCompaction remove; (4) below-compactMinTokens not saved, and terminal
  //     economics skip drops persisted entry.
  {
    const holdScan = (s) => {
      let release;
      const page = { entries: [...s.map].map(([key, value]) => ({ key, value: structuredClone(value) })) };
      s.scan = () => new Promise((r) => { release = () => r(page); });
      return () => release();
    };
    // 1. core compaction during scan of an otherwise untracked session
    {
      const storage = fakeStorage();
      await storage.set("idle/core-race", { dir: loc.directory, ws: loc.workspaceID, child: false, model: ref("omni/router-gpt"), tokens: 150_000, due: Date.now() });
      const release = holdScan(storage);
      const h = await harness({ idleCompactMinutes: 40 / MIN }, { storage, location: loc });
      await h.hooks.compaction(compactionEvent("core-race", "omni/router-gpt", body(10, { breakpoints: false })));
      await until(() => !storage.map.has("idle/core-race"));
      assert.equal(storage.map.has("idle/core-race"), false);
      release();
      await sleep(50);
      assert.equal(h.compacted.length, 0, "compaction during scan suppresses restore");
      h.cleanup();
    }
    // 2. stale scan snapshot versus concurrent live context activity
    {
      const storage = fakeStorage();
      await storage.set("idle/stale-race", { dir: loc.directory, ws: loc.workspaceID, child: false, model: ref("omni/router-gpt"), tokens: 150_000, due: Date.now() - 60 * MIN - 1000 });
      const release = holdScan(storage);
      const h = await harness({ idleCompactMinutes: 80 / MIN }, { storage, location: loc });
      await h.hooks.context(contextEvent("stale-race", "omni/router-gpt", body(150_000, { breakpoints: false })));
      release();
      await sleep(20);
      assert.ok(storage.map.has("idle/stale-race"), "stale scan snapshot must not delete fresh live deadline");
      h.cleanup();
    }
    // 3. per-session serialized storage ops: delayed context set vs warmed primary set, and vs onCompaction remove
    {
      const storage = fakeStorage();
      let first = true, release;
      const origSet = storage.set;
      storage.set = (k, v) => {
        if (first) { first = false; const copy = structuredClone(v); return new Promise((r) => { release = async () => { await origSet(k, copy); r(); }; }); }
        return origSet(k, v);
      };
      const h = await harness({ idleCompactMinutes: 40 / MIN, maxIdleMinutes: 200 / MIN, warmAfterMinutes: 300 / MIN }, { storage, location: loc });
      const t0 = Date.now();
      const b = body(150_000);
      await h.hooks.context(contextEvent("write-order", "acme/messages-pro", b));
      await h.hooks["http.request"]({ sessionID: "write-order", kind: "primary", model: ref("acme/messages-pro"), request: req(b) });
      await release();
      await until(() => storage.map.get("idle/write-order")?.warm);
      assert.ok(storage.map.get("idle/write-order")?.due >= t0 + 180, "warmed primary deadline not overwritten by earlier context set");
      h.cleanup();

      const storage2 = fakeStorage();
      let release2;
      const origSet2 = storage2.set;
      storage2.set = (k, v) => { const copy = structuredClone(v); return new Promise((r) => { release2 = async () => { await origSet2(k, copy); r(); }; }); };
      const h2 = await harness({ idleCompactMinutes: 40 / MIN }, { storage: storage2, location: loc });
      await h2.hooks.context(contextEvent("write-remove", "omni/router-gpt", body(150_000, { breakpoints: false })));
      await h2.hooks.compaction(compactionEvent("write-remove", "omni/router-gpt", body(10, { breakpoints: false })));
      await release2();
      await until(() => !storage2.map.has("idle/write-remove"));
      assert.equal(storage2.map.has("idle/write-remove"), false, "onCompaction remove ordered after earlier context set");
      h2.cleanup();
    }
    // 4. growth: below-compactMinTokens not saved; terminal economics skip (why) drops persisted entry
    {
      const storage = fakeStorage();
      const h = await harness({ idleCompactMinutes: 120 / MIN }, { storage, location: loc });
      await turn(h, "small-ctx", "omni/router-gpt", body(10, { breakpoints: false }));
      await turn(h, "small-warm", "acme/messages-pro", body(10));
      await sleep(10);
      assert.equal(storage.map.size, 0, "sessions below compactMinTokens do not persist idle entries");
      await turn(h, "cheap-skip", "acme/dirt-cheap", body(150_000, { breakpoints: false }));
      await until(() => storage.map.has("idle/cheap-skip"));
      assert.equal(storage.map.has("idle/cheap-skip"), true, "above compactMinTokens saved on arm");
      await until(() => !storage.map.has("idle/cheap-skip"));
      assert.equal(h.compacted.length, 0);
      assert.equal(storage.map.has("idle/cheap-skip"), false, "terminal economics skip drops persisted entry");
      h.cleanup();
    }
    // 4b. below-threshold context removes an armed idle deadline; busy re-arm persists the remaining quiet window
    {
      const storage = fakeStorage();
      const h = await harness({ idleCompactMinutes: 160 / MIN }, { storage, location: loc });
      await turn(h, "drop-below", "omni/router-gpt", body(150_000, { breakpoints: false }));
      await until(() => storage.map.has("idle/drop-below"));
      assert.ok(storage.map.has("idle/drop-below"), "large context saves an idle deadline");
      await h.hooks.context(contextEvent("drop-below", "omni/router-gpt", body(10, { breakpoints: false })));
      await until(() => !storage.map.has("idle/drop-below"), 70); // stop before the 160 ms idle timer can remove it
      assert.equal(storage.map.has("idle/drop-below"), false, "below threshold clears the persisted idle deadline");
      h.cleanup();

      const storage2 = fakeStorage();
      const t0 = Date.now();
      const h2 = await harness({ idleCompactMinutes: 60 / MIN }, { storage: storage2, location: loc, idleAt: { "busy-rearm": () => t0 + 55 } });
      await turn(h2, "busy-rearm", "omni/router-gpt", body(150_000, { breakpoints: false }));
      await until(() => storage2.map.has("idle/busy-rearm"));
      const original = storage2.map.get("idle/busy-rearm")?.due;
      assert.ok(typeof original === "number", "busy session initially stores a deadline");
      await until(() => storage2.map.get("idle/busy-rearm")?.due > original);
      const due = storage2.map.get("idle/busy-rearm")?.due;
      assert.ok(typeof due === "number" && due > original, "busy re-arm updates the stored deadline to the remaining quiet window");
      h2.cleanup();
    }
  }
}

// 10. rootCompact: false stops root-scope idle compaction only: warm and
//     child compaction stay, a restored warm deadline still fires, a restored root deadline does not.
{
  const loc = { directory: "/proj/rc", workspaceID: "ws1" };
  // (a) root session: nothing compacted with rootCompact:false; still compacted with the default
  const root = async (options) => {
    const h = await harness({ idleCompactMinutes: 40 / MIN, ...options });
    await turn(h, "r", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await sleep(80);
    h.cleanup();
    return h;
  };
  assert.equal((await root({ rootCompact: false })).compacted.length, 0, "rootCompact:false -> no root compaction");
  assert.equal((await root({})).compacted.length, 1, "rootCompact default true -> root compacted");
  // (b) child session still compacted with rootCompact:false
  {
    const h = await harness({ childIdleSeconds: 0.04, rootCompact: false }, { parents: { k: "root1" } });
    await turn(h, "k", "acme/messages-pro", body(150_000), { "x-parent-session-id": "root1" });
    await until(() => h.compacted.length > 0);
    h.cleanup();
    assert.deepEqual(h.compacted, [{ sessionID: "k", delivery: "queue" }], "rootCompact:false keeps child compaction");
  }
  // (c) plugin-warmed session still gets its final warm compaction with rootCompact:false
  {
    const h = await harness({ warmAfterMinutes: 200 / MIN, maxIdleMinutes: 50 / MIN, idleCompactMinutes: 5000 / MIN, rootCompact: false });
    await turn(h, "w", "acme/messages-pro", body(150_000));
    await until(() => h.log().includes('"event":"compact.idle"'));
    h.cleanup();
    assert.deepEqual(h.compacted, [{ sessionID: "w", delivery: "queue" }], "rootCompact:false keeps warm compaction");
    assert.match(h.log(), /"compact.idle"[^\n]*"scope":"warm"/);
  }
  // (d) reload: a warm deadline saved by A is restored and fires in B with rootCompact:false; a root one is not
  {
    const storage = fakeStorage();
    const a = await harness({ warmAfterMinutes: 200 / MIN, maxIdleMinutes: 70 / MIN, idleCompactMinutes: 80 / MIN }, { storage, location: loc });
    await turn(a, "rc-warm", "acme/messages-pro", body(150_000));
    await turn(a, "rc-root", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => storage.map.get("idle/rc-warm")?.warm && storage.map.has("idle/rc-root"));
    a.cleanup();
    const b = await harness({ idleCompactMinutes: 5000 / MIN, rootCompact: false }, { storage, location: loc });
    await sleep(110);
    b.cleanup();
    assert.deepEqual(b.compacted, [{ sessionID: "rc-warm", delivery: "queue" }], "restored warm deadline fires; restored root deadline does not");
  }
}

// 11. excludeSessions: excluded sessions (root, warm, child, or restored from storage) are never compacted by the
//     plugin, have their idle deadlines dropped, and still receive prompt cache TTL and keep-warm; non-excluded
//     sessions in the same run still compact; non-array / non-string option entries are ignored.
{
  const loc = { directory: "/proj/ex", workspaceID: "ws1" };
  // (a) excluded root + warm session vs non-excluded sessions in the same run; TTL and keep-warm still apply;
  //     invalid option values are ignored
  {
    const U = 100;
    const storage = fakeStorage();
    const h = await harness(
      { warmAfterMinutes: 2 * U / MIN, maxIdleMinutes: 5 * U / MIN, idleCompactMinutes: 2 * U / MIN, excludeSessions: ["ex-root", "ex-warm", "", 42, null] },
      { storage, location: loc },
    );
    h.ctx.onGenerate = async ({ sessionID }) => {
      const e = { sessionID, kind: "generate", model: ref("acme/messages-pro"), request: req({ messages: [] }) };
      await h.hooks["http.request"](e);
      await h.hooks["http.response"]({ ...e, response: new Response("{}", { status: 200 }) });
    };
    await turn(h, "ex-root", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await turn(h, "ok-root", "omni/router-gpt", body(150_000, { breakpoints: false }));
    const warmTurn = await turn(h, "ex-warm", "acme/messages-pro", body(150_000));
    assert.equal(JSON.parse(await warmTurn.request.text()).system[0].cache_control.ttl, "1h", "excluded session still gets 1h cache TTL");
    await turn(h, "ok-warm", "acme/messages-pro", body(150_000));
    await until(() => storage.map.has("idle/ok-root"));
    assert.equal(storage.map.has("idle/ex-root"), false, "excluded root deadline not persisted");
    assert.equal(storage.map.has("idle/ex-warm"), false, "excluded warm deadline not persisted");
    assert.equal(storage.map.has("idle/ok-root"), true, "non-excluded root deadline persisted");
    await until(() => h.compacted.length > 0); // ok-root, at 2U
    delete globalThis[PACE]; // as if the 32 s gap had passed: ok-warm's final tick (5U) finds the slot free
    await sleep(5 * U);
    h.cleanup();
    assert.ok(h.generated.some((g) => g.sessionID === "ex-warm"), "excluded warm session still gets keep-warm replay");
    const ids = h.compacted.map((c) => c.sessionID).sort();
    assert.deepEqual(ids, ["ok-root", "ok-warm"], "excluded root and warm sessions not compacted; non-excluded sessions compacted");
    assert.match(h.log(), /"event":"compact\.excluded","sessionID":"ex-root"/, "compact.excluded logged for excluded session");
  }
  // (b) excluded child session is not compacted; non-excluded child in the same run is; non-array excludeSessions ignored
  {
    const h = await harness(
      { childIdleSeconds: 0.04, excludeSessions: ["ex-child"] },
      { parents: { "ex-child": "r1", "ok-child": "r1" } },
    );
    await turn(h, "ex-child", "acme/messages-pro", body(150_000, { breakpoints: false }), { "x-parent-session-id": "r1" });
    await turn(h, "ok-child", "acme/messages-pro", body(150_000, { breakpoints: false }), { "x-parent-session-id": "r1" });
    await sleep(80);
    h.cleanup();
    assert.deepEqual(h.compacted, [{ sessionID: "ok-child", delivery: "queue" }], "excluded child not compacted; non-excluded child compacted");
    const bad = await harness({ idleCompactMinutes: 30 / MIN, excludeSessions: "not-an-array" });
    await turn(bad, "not-an-array", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => bad.compacted.length > 0);
    bad.cleanup();
    assert.equal(bad.compacted.length, 1, "non-array excludeSessions is ignored");
  }
  // (c) restored persisted deadline for an excluded session does not fire and is dropped from storage
  {
    const storage = fakeStorage();
    const a = await harness({ idleCompactMinutes: 80 / MIN }, { storage, location: loc });
    await turn(a, "rearm-ex", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await turn(a, "rearm-ok", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => storage.map.has("idle/rearm-ex") && storage.map.has("idle/rearm-ok"));
    a.cleanup();
    assert.equal(storage.map.has("idle/rearm-ex"), true, "persisted before exclusion");
    const b = await harness({ idleCompactMinutes: 5000 / MIN, excludeSessions: ["rearm-ex"] }, { storage, location: loc });
    await sleep(90);
    b.cleanup();
    assert.deepEqual(b.compacted, [{ sessionID: "rearm-ok", delivery: "queue" }], "restored excluded session does not fire; non-excluded does");
    assert.equal(storage.map.has("idle/rearm-ex"), false, "excluded session's persisted deadline dropped on restore");
  }
}

// 11. one compaction per idle stretch across processes. The id of a compaction is derived from the session and its
//     time.idle, so a second process that fires the same persisted deadline sends the same id and core admits it once.
const events = (h) => h.log().trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
// A fake of core's admitCompaction: a held id returns its item; once delivered, the same id is a conflict. Like the real
// plugin API (`packages/plugin/src/promise/adapter.ts`), `compact` returns the admitted item and `context` the message
// array themselves, with no `{ data }` wrapper.
function fakeCore() {
  const core = { items: new Map(), delivered: new Set(), admitted: 0, messages: [] };
  core.compact = async ({ sessionID, id }) => {
    if (core.delivered.has(id)) throw Object.assign(new Error(""), { _tag: "Session.CompactionConflictError", sessionID, inputID: id });
    if (!core.items.has(id)) { core.items.set(id, { id, type: "compaction" }); core.admitted += 1; }
    return core.items.get(id);
  };
  core.context = async () => core.messages;
  return core;
}
{
  const loc = { directory: "/proj/x-process", workspaceID: "ws1" };
  const idle0 = Date.now() - 5000; // idle long before the deadline: no busy re-arm
  // A. two processes, one storage, one core. The first compacts and its item is delivered; the second then fires the same
  //    deadline: same id, nothing admitted twice, logged as a duplicate, not a failure.
  for (const delivered of [true, false]) {
    const core = fakeCore(), storage = fakeStorage();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const h1 = await harness({ idleCompactMinutes: 80 / MIN }, { storage, location: loc, compactFn: core.compact, idleAt: { dup: () => idle0 } });
    await turn(h1, "dup", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => storage.map.has("idle/dup"));
    const h2 = await harness({ idleCompactMinutes: 80 / MIN }, { storage, location: loc, compactFn: core.compact, idleAt: { dup: () => idle0 }, waitFor: () => gate });
    await until(() => h2.log().includes('"event":"compact.rearmed"'));
    assert.match(h2.log(), /"compact.rearmed"/, "the second process restored the first one's persisted deadline");
    await until(() => h1.compacted.length > 0, 1000);
    assert.equal(h1.compacted.length, 1, "first process compacted");
    if (delivered) for (const id of core.items.keys()) core.delivered.add(id);
    delete globalThis[PACE]; // the second process has its own slot
    release();
    await until(() => h2.compacted.length > 0, 1000);
    assert.equal(h2.compacted.length, 1, "second process fired the same deadline");
    await until(() => h2.log().includes(delivered ? '"event":"compact.duplicate"' : '"event":"compact.idle"') && !storage.map.has("idle/dup"));
    const want = idleCompactID("dup", idle0);
    assert.deepEqual(h2.compacted, [{ sessionID: "dup", id: want, delivery: "queue" }]);
    assert.deepEqual(h1.compacted, h2.compacted, "both processes send the identical id");
    assert.equal(core.admitted, 1, "exactly one compaction admitted");
    const e1 = events(h1).filter((e) => e.event.startsWith("compact.") && e.sessionID === "dup");
    const e2 = events(h2).filter((e) => e.event.startsWith("compact.") && e.sessionID === "dup");
    assert.deepEqual(e1.map((e) => e.event), ["compact.idle"]);
    assert.equal(e1[0].inboxID, want, "D: compact.idle carries the returned item's id");
    if (delivered) {
      assert.deepEqual(e2.map((e) => e.event), ["compact.duplicate"], "delivered: logged as a duplicate, not a failure");
      assert.deepEqual({ ...e2[0], t: undefined, pid: undefined }, { t: undefined, pid: undefined, event: "compact.duplicate", sessionID: "dup", scope: "root", inboxID: want });
    } else {
      assert.deepEqual(e2.map((e) => e.event), ["compact.idle"], "pending: core returns the held item");
      assert.equal(e2[0].inboxID, want, "same inbox item in both logs");
    }
    assert.equal(storage.map.has("idle/dup"), false, "no deadline left in storage");
    h1.cleanup(); h2.cleanup();
  }
  // Other errors keep today's handling: compact.failed, and the session may be compacted again.
  {
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { compactFn: async () => { throw new Error("boom"); }, idleAt: { bad: () => idle0 } });
    await turn(h, "bad", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => h.log().includes('"event":"compact.failed"'));
    const names = events(h).filter((e) => e.sessionID === "bad").map((e) => e.event);
    assert.deepEqual(names, ["compact.failed"], "other errors: compact.failed");
    h.cleanup();
  }
  // A2. process A compacts and finishes, which advances time.idle: B's timer then fires with a newer time.idle, so the idle-keyed
  //     id differs. B reads the context and sizes it: a completed compaction with no anchor after it means the old size lost its
  //     basis, so the whole context (the summary plus what came after) is sized at ~4 chars/token and the economics decide.
  //     The old tracked size is 150,000 either from the character estimate or from HTTP usage; the result is the same.
  const summary = { type: "compaction", status: "completed", reason: "auto", summary: "S".repeat(4000) };
  for (const http of [false, true]) for (const [name, after, calls] of [
    ["only an idle marker after the compaction", [{ type: "idle", outcome: "succeeded" }], 0],
    ["nothing after the compaction", [], 0],
    ["a short skill entry", [{ type: "skill", name: "s", text: "short" }], 0],
    ["a short system entry", [{ type: "system", text: "short" }], 0],
    ["an effort switch", [{ type: "model-switched" }, { type: "agent-switched" }], 0],
    ["a short user turn", [{ type: "user", text: "more" }], 0],
    ["a short assistant turn without usage", [{ type: "assistant", content: [] }], 0],
    // a large tail still compacts: a shell row of 600,000 characters is ~150,000 tokens (a background one, status exited, too)
    ["a large shell row after the compaction", [{ type: "shell", command: "cat big", status: "exited", metadata: { background: true }, output: { output: "x".repeat(600_000) } }], 1],
    ["a large user turn after the compaction", [{ type: "user", text: "x".repeat(600_000) }], 1],
  ]) {
    const name2 = `${name}${http ? " (HTTP-sized)" : ""}`;
    const core = fakeCore(), storage = fakeStorage();
    const loc = { directory: "/proj/x-finished", workspaceID: "ws1" };
    core.messages = [{ type: "user", text: "hi" }, { type: "assistant", model: { providerID: "omni", id: "router-gpt" }, content: [], tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 150000, write: 0 } } }];
    let idleB = idle0, release;
    const gate = new Promise((resolve) => { release = resolve; });
    const h1 = await harness({ idleCompactMinutes: 80 / MIN }, { storage, location: loc, compactFn: core.compact, contextFn: core.context, idleAt: { fin: () => idle0 } });
    await turn(h1, "fin", "omni/router-gpt", body(150_000, { breakpoints: false }), {}, http ? new Response(JSON.stringify({ usage: { input_tokens: 149000, output_tokens: 1000 } })) : undefined);
    await until(() => storage.map.has("idle/fin"));
    const h2 = await harness({ debug: true, idleCompactMinutes: 80 / MIN }, { storage, location: loc, compactFn: core.compact, contextFn: core.context, idleAt: { fin: () => idleB }, waitFor: () => gate });
    await until(() => h2.log().includes('"event":"compact.rearmed"'));
    assert.match(h2.log(), /"compact.rearmed"/, `${name2}: the second process restored the deadline`);
    await until(() => h1.compacted.length > 0, 1000);
    assert.equal(h1.compacted.length, 1, `${name2}: first process compacted`);
    // the compaction ran: the context is now the compaction, then what came after; time.idle moved on
    core.messages = [summary, ...after];
    idleB = Date.now() - 1000;
    delete globalThis[PACE]; // the second process has its own slot
    release();
    if (calls) await until(() => h2.compacted.length > 0);
    else await sleep(120);
    assert.equal(h2.compacted.length, calls, `${name2}: second process made ${calls} compaction call(s)`);
    if (!calls) {
      assert.match(h2.log(), /"compact.skip"[^\n]*"sessionID":"fin"[^\n]*"reason":"below compactMinTokens"/, `${name2}: sized from the small context`);
      assert.equal(storage.map.has("idle/fin"), false, `${name2}: deadline dropped`);
    } else assert.notEqual(h2.compacted[0].id, h1.compacted[0].id, `${name2}: a newer idle stretch has its own id`);
    h1.cleanup(); h2.cleanup();
  }
  // a compaction that did not complete is no proof; neither is a context without one
  for (const [name, messages] of [
    ["failed compaction", [{ type: "compaction", status: "failed" }]],
    ["running compaction", [{ type: "compaction", status: "running" }]],
    ["no compaction", [{ type: "idle" }]],
  ]) {
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { contextFn: async () => messages, idleAt: { nc: () => idle0 } });
    await turn(h, "nc", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => h.compacted.length > 0);
    assert.equal(h.compacted.length, 1, `${name}: still compacts`);
    h.cleanup();
  }
  // B. id shape and determinism
  {
    const idleAt = 1763565050735;
    const ids = [];
    for (const [sessionID, at] of [["ses_a", idleAt], ["ses_a", idleAt], ["ses_a", idleAt + 1], ["ses_b", idleAt]]) {
      const h = await harness({ idleCompactMinutes: 20 / MIN }, { idleAt: { [sessionID]: () => at } });
      await turn(h, sessionID, "omni/router-gpt", body(150_000, { breakpoints: false }));
      await until(() => h.compacted.length > 0);
      assert.equal(h.compacted.length, 1);
      ids.push(h.compacted[0].id);
      h.cleanup();
    }
    for (const id of ids) assert.match(id, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    assert.equal(ids[0], ids[1], "same (session, time.idle) -> same id");
    assert.notEqual(ids[0], ids[2], "different time.idle -> different id");
    assert.notEqual(ids[0], ids[3], "different session -> different id");
    assert.equal(ids[0].slice(4, 16), ((BigInt(idleAt) * 4096n + 1n) & (2n ** 48n - 1n)).toString(16).padStart(12, "0"), "time chars of idleAt * 4096 + 1, low 48 bits");
  }
  // C. without time.idle: no id; D: inboxID falls back to nothing when core returns no item
  {
    const h = await harness({ idleCompactMinutes: 20 / MIN });
    await turn(h, "noidle", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => h.log().includes('"event":"compact.idle"'));
    assert.deepEqual(h.compacted, [{ sessionID: "noidle", delivery: "queue" }]);
    assert.equal("id" in h.compacted[0], false, "no time.idle -> compact called without id");
    assert.equal(events(h).find((e) => e.event === "compact.idle")?.inboxID, undefined);
    h.cleanup();
  }
  // D. the fake's returned id, even when it differs from the one sent
  {
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { compactFn: async () => ({ id: "msg_returned" }), idleAt: { ret: () => idle0 } });
    await turn(h, "ret", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => h.log().includes('"event":"compact.idle"'));
    assert.equal(events(h).find((e) => e.event === "compact.idle")?.inboxID, "msg_returned", "inboxID is the returned item's id");
    h.cleanup();
  }
}

// 12. when no provider usage arrived, size from the usage OpenCode recorded (session.context), as core's estimatePrompt does.
{
  const claude = { input: 2, output: 250, reasoning: 0, cache: { read: 648967, write: 1632 } }; // 650851 in total
  const assistant = (tokens, extra = {}) => ({ type: "assistant", id: "msg_a", model: { providerID: "omni", id: "router-gpt" }, content: [], ...(tokens && { tokens }), ...extra });
  const user = (text) => ({ type: "user", id: "msg_u", text });
  const sized = (h) => events(h).find((e) => e.event === "compact.idle")?.estimatedTokens;
  // E. a route that never produces usage, with a history of over 1M characters-per-4: the recorded usage wins
  {
    const big = body(1_100_000, { breakpoints: false });
    const chars = Math.round(JSON.stringify({ system: big.system, messages: big.messages }).length / 4);
    assert.ok(chars > 1_000_000);
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { contextFn: async () => [user("hi"), assistant(claude)] });
    await turn(h, "claude-agent", "omni/router-gpt", big);
    await until(() => sized(h) !== undefined);
    assert.equal(h.compacted.length, 1);
    assert.equal(sized(h), 650851, "estimatedTokens from the session's recorded usage, not the character estimate");
    assert.deepEqual(h.contexts, [{ sessionID: "claude-agent" }]);
    h.cleanup();
  }
  // messages after the newest assistant message with tokens count at ~4 chars/token; an assistant message without tokens
  // or with an error is skipped
  {
    const tail = [assistant(undefined), user("x".repeat(4000))];
    const messages = [assistant({ ...claude, input: 1 }), assistant(claude), ...tail, assistant({ ...claude, input: 9 }, { error: { type: "x" } })];
    const after = [assistant(undefined), user("x".repeat(4000)), messages[4]];
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { contextFn: async () => messages });
    await turn(h, "tail", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => sized(h) !== undefined);
    assert.equal(sized(h), Math.round(650851 + JSON.stringify(after).length / 4));
    h.cleanup();
  }
  // a large character estimate, a small recorded size: not compacted (the session did not need it)
  {
    const h = await harness({ debug: true, idleCompactMinutes: 20 / MIN }, { contextFn: async () => [assistant({ input: 1000, output: 100, reasoning: 0, cache: { read: 48000, write: 0 } })] });
    await turn(h, "small-real", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await sleep(120);
    assert.equal(h.compacted.length, 0, "recorded usage below compactMinTokens -> not compacted");
    assert.match(h.log(), /"compact.skip"[^\n]*"sessionID":"small-real"[^\n]*"reason":"below compactMinTokens"/);
    h.cleanup();
  }
  // F. no usable usage in the context, or the read fails: the character estimate, as before
  for (const [name, contextFn] of [
    ["no assistant message", async () => [user("hi")]],
    ["assistant without tokens", async () => [user("hi"), assistant(undefined)]],
    ["empty context", async () => []],
    ["not an array", async () => ({})],
    ["wrapped in { data }: only the array itself is accepted", async () => ({ data: [assistant(claude)] })],
    ["zero usage", async () => [assistant({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })]],
    ["read fails", async () => { throw new Error("context unavailable"); }],
    // 6. only the current provider's count counts (core's hasMeasuredPrompt): after a provider switch there is none
    ["only another provider's usage", async () => [assistant(claude, { model: { providerID: "other", id: "x" } })]],
    ["no provider on the assistant message", async () => [assistant(claude, { model: undefined })]],
  ]) {
    const b = body(150_000, { breakpoints: false });
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { contextFn });
    await turn(h, "fb", "omni/router-gpt", b);
    await until(() => sized(h) !== undefined);
    assert.equal(h.contexts.length, 1, `${name}: context read once`);
    assert.equal(h.compacted.length, 1, `${name}: compacted on the character estimate`);
    assert.equal(sized(h), Math.round(JSON.stringify({ system: b.system, messages: b.messages }).length / 4), `${name}: character estimate`);
    h.cleanup();
  }
  // F. provider usage seen: the size stays the provider usage (the context is read once, for the already-compacted check only)
  {
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { contextFn: async () => [assistant(claude)] });
    await turn(h, "usage", "omni/router-gpt", body(150_000, { breakpoints: false }), {}, new Response(JSON.stringify({ usage: { input_tokens: 99000, output_tokens: 1000 } })));
    await until(() => sized(h) !== undefined);
    assert.equal(h.compacted.length, 1);
    assert.equal(sized(h), 100000, "provider usage sizes the session, not the recorded usage");
    assert.equal(h.contexts.length, 1, "one context read (already-compacted check)");
    h.cleanup();
  }
  // a plugin context without session.context (older OpenCode): the character estimate
  {
    const h = await harness({ idleCompactMinutes: 20 / MIN });
    assert.equal(h.ctx.session.context, undefined);
    await turn(h, "old", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => h.compacted.length > 0);
    assert.equal(h.compacted.length, 1, "no session.context: compacted on the character estimate as before");
    h.cleanup();
  }
  // the size basis is persisted and restored: a restored character estimate reads the context, a restored usage size does not
  {
    const loc = { directory: "/proj/sized", workspaceID: "ws1" };
    // the context is read once either way (already-compacted check); only the chars basis takes its size from it
    for (const [response, basis, reads] of [[new Response("{}"), "chars", 1], [new Response(JSON.stringify({ usage: { input_tokens: 99000, output_tokens: 1000 } })), "usage", 0]]) {
      const storage = fakeStorage();
      const a = await harness({ idleCompactMinutes: 60 / MIN }, { storage, location: loc });
      await turn(a, "persist", "omni/router-gpt", body(150_000, { breakpoints: false }), {}, response);
      await until(() => storage.map.get("idle/persist")?.sized === basis);
      a.cleanup();
      assert.equal(storage.map.get("idle/persist")?.sized, basis, `${basis}: basis persisted`);
      const b = await harness({ idleCompactMinutes: 5000 / MIN }, { storage, location: loc, contextFn: async () => [assistant({ ...claude, cache: { read: 148967, write: 1632 } })] });
      await until(() => sized(b) !== undefined, 1000);
      assert.equal(b.compacted.length, 1, `${basis}: restored deadline fired`);
      assert.equal(b.contexts.length, 1, `${basis}: one context read`);
      assert.equal(sized(b), reads ? 150851 : 100000);
      b.cleanup();
    }
  }
  // 5. the anchor's settled local tool results were never seen by the provider: counted at ~4 chars/token like core.
  //    Hosted (executed) tools and unsettled ones are not.
  {
    const measured = { input: 1000, output: 100, reasoning: 0, cache: { read: 58900, write: 0 } }; // 60000
    const local = [{ type: "text", text: "x".repeat(240_000) }];
    const tool = (state, extra = {}) => ({ type: "tool", id: "t", name: "read", state, time: {}, ...extra });
    const done = tool({ status: "completed", input: {}, content: local });
    // core replays an error-state tool as `{ error, content: content ?? [] }`, so the error text counts too.
    const bigError = { type: "tool.execution", message: "e".repeat(240_000) };
    const replayed = (error, content = []) => Math.round(60000 + JSON.stringify([{ error, content }]).length / 4);
    for (const [name, content, want] of [
      ["settled local tool result", [done], Math.round(60000 + JSON.stringify([local]).length / 4)],
      ["error with content", [tool({ status: "error", input: {}, error: { type: "x", message: "m" }, content: local })], replayed({ type: "x", message: "m" }, local)],
      ["hosted (executed) tool", [{ ...done, executed: true }], 60000],
      ["running tool", [tool({ status: "running", input: {}, metadata: {} })], 60000],
      ["error without content", [tool({ status: "error", input: {}, error: { type: "x", message: "m" } })], 60000],
      ["error with a 240,000-character message", [tool({ status: "error", input: {}, error: bigError })], replayed(bigError)],
    ]) {
      const h = await harness({ debug: true, idleCompactMinutes: 20 / MIN }, { contextFn: async () => [assistant(measured, { content })] });
      await turn(h, "tools", "omni/router-gpt", body(150_000, { breakpoints: false }));
      if (want >= 100000) await until(() => sized(h) !== undefined);
      else await sleep(120);
      if (want >= 100000) {
        assert.equal(h.compacted.length, 1, `${name}: compacted`);
        assert.equal(sized(h), want, `${name}: measured + local tool output`);
        assert.ok(Math.abs(want - 120000) < 100, "about 120,000");
      } else {
        assert.equal(h.compacted.length, 0, `${name}: 60,000 stays below compactMinTokens`);
        assert.match(h.log(), /"reason":"below compactMinTokens"/);
      }
      h.cleanup();
    }
  }
  // 3. the context is read only after the session settled, and its size is what the economics check sees. A session busy when
  //    the timer fires, still showing an old 50,000 record, finishes at 150,000: it is compacted, not skipped on the old size.
  {
    let settled = false, release;
    const gate = new Promise((resolve) => { release = resolve; });
    const old = [assistant({ input: 1000, output: 100, reasoning: 0, cache: { read: 48900, write: 0 } })]; // 50,000
    const fresh = [assistant(claude)];
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { contextFn: async () => (settled ? fresh : old), waitFor: () => gate, idleAt: { busy: () => Date.now() - 5000 } });
    await turn(h, "busy", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await sleep(120);
    assert.deepEqual(h.waits, ["busy"], "the timer fired and is waiting for the session");
    assert.deepEqual(h.contexts, [], "no context read while the session is busy");
    assert.equal(h.compacted.length, 0);
    settled = true; release();
    await until(() => sized(h) !== undefined);
    assert.deepEqual(h.contexts, [{ sessionID: "busy" }], "one read, after the wait");
    assert.equal(h.compacted.length, 1);
    assert.equal(sized(h), 650851, "sized from the settled context");
    h.cleanup();
  }
  // 3. a read that comes back after newer activity is not applied
  {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { contextFn: async () => { await gate; return [assistant(claude)]; }, idleAt: { race: () => Date.now() - 5000 } });
    await turn(h, "race", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => h.contexts.length > 0);
    assert.equal(h.contexts.length, 1, "read in flight");
    await turn(h, "race", "omni/router-gpt", body(150_000, { breakpoints: false }), {}, new Response(JSON.stringify({ usage: { input_tokens: 99000, output_tokens: 1000 } })));
    release();
    await until(() => sized(h) !== undefined);
    assert.equal(h.compacted.length, 1, "only the newer activity's timer compacts");
    assert.equal(sized(h), 100000, "the old read did not overwrite the newer provider usage");
    h.cleanup();
  }
  // 1. HTTP usage of the SAME request arrives while the context is being read: the decision uses that usage (50,000, below
  //    compactMinTokens), not the character estimate (150,000) the timer started with.
  {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const h = await harness({ debug: true, idleCompactMinutes: 20 / MIN }, { contextFn: async () => { await gate; return [user("hi")]; }, idleAt: { same: () => Date.now() - 5000 } });
    const b = body(150_000, { breakpoints: false });
    await h.hooks.context(contextEvent("same", "omni/router-gpt", b));
    const e = { sessionID: "same", kind: "primary", model: ref("omni/router-gpt"), request: req(b) };
    await h.hooks["http.request"](e);
    await until(() => h.contexts.length > 0);
    assert.equal(h.contexts.length, 1, "read in flight");
    await h.hooks["http.response"]({ ...e, response: new Response(JSON.stringify({ usage: { input_tokens: 49000, output_tokens: 1000 } })) });
    await sleep(20);
    release();
    await sleep(120);
    assert.equal(h.compacted.length, 0, "50,000 is below compactMinTokens: no compaction on the stale character estimate");
    assert.equal(sized(h), undefined, "no compact.idle logged with the character estimate");
    assert.match(h.log(), /"compact.skip"[^\n]*"sessionID":"same"[^\n]*"reason":"below compactMinTokens"/);
    h.cleanup();
  }
  // 2. an output-only record (no prompt counts) is not the anchor (core's hasMeasuredPrompt): the newest record with a
  //    positive prompt count is, and the newer record counts as unmeasured text.
  {
    const prompt = assistant({ input: 1000, output: 100, reasoning: 0, cache: { read: 148900, write: 0 } }); // 150,000
    const outputOnly = assistant({ input: 0, output: 1000, reasoning: 0, cache: { read: 0, write: 0 } });
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { contextFn: async () => [prompt, outputOnly] });
    await turn(h, "outonly", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await until(() => sized(h) !== undefined);
    assert.equal(h.compacted.length, 1, "compacted on the 150,000-token prompt");
    assert.equal(sized(h), Math.round(150000 + JSON.stringify([outputOnly]).length / 4), "anchored on the prompt record, not the output-only one");
    assert.ok(Math.abs(sized(h) - 150000) < 100, "about 150,000");
    h.cleanup();
  }
}

// 13. typed inline media (a string `mime`/`mediaType`/`media_type` with a string `data`/`uri` payload) is sized as
//     OpenCode core's compaction.ts (v2.3.2) sizes it (image 1,500 tokens, PDF 2,000), not by its base64 characters.
//     Strings on their own and other media types stay text. A failed session.context read is logged, without its message.
{
  const MB = "A".repeat(1_000_000);
  const assistant = (content = []) => ({ type: "assistant", id: "msg_a", model: { providerID: "omni", id: "router-gpt" }, content,
    tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 48900, write: 0 } } }); // 50,000 measured
  const sized = (h) => events(h).find((e) => e.event === "compact.idle")?.estimatedTokens;
  const compactedHistory = (...more) => [{ type: "compaction", status: "completed", reason: "auto", summary: "S" }, ...more];
  // Size of one context through each path with no provider usage; `at(h)` returns the estimate the idle decision logged.
  const viaSession = async (history, id) => { // a completed compaction with no usable anchor: the whole context is sized
    const h = await harness({ idleCompactMinutes: 20 / MIN, compactMinTokens: 1000 }, { contextFn: async () => history });
    await turn(h, id, "sub/free", body(10, { breakpoints: false }));
    await until(() => sized(h) !== undefined);
    const n = sized(h); h.cleanup(); return n;
  };
  const viaHook = async (messages, id) => { // the context hook's own fallback (no HTTP usage, no session.context)
    const h = await harness({ idleCompactMinutes: 20 / MIN, compactMinTokens: 1000 });
    await h.hooks.context({ sessionID: id, agent: "build", model: ref("sub/free"), system: [{ type: "text", text: "sys" }], messages, options: {}, tools: {} });
    await until(() => sized(h) !== undefined);
    const n = sized(h); h.cleanup(); return n;
  };
  const viaBody = async (blocks, id) => { // the request-body fallback, observed in the persisted idle size
    const storage = fakeStorage();
    const h = await harness({ idleCompactMinutes: 60 / MIN, maxIdleMinutes: 60, compactMinTokens: 1 }, { storage });
    const b = body(10);
    b.messages.push(...blocks);
    const e = { sessionID: id, kind: "primary", model: ref("acme/messages-pro"), request: req(b) };
    await h.hooks["http.request"](e);
    await h.hooks["http.response"]({ ...e, response: new Response("{}") });
    await until(() => storage.map.has("idle/" + id));
    const n = storage.map.get("idle/" + id)?.tokens; h.cleanup(); return { tokens: n, e };
  };
  const near = (n, media) => n >= media && n < media + 1000;

  // Shape 1: a tool result file, `{ type: "file", uri: "data:<mime>;base64,...", mime, name }`, in the anchor's own results:
  // about 50,000 + 1,500 (image) or + 2,000 (PDF), so no compaction at the default compactMinTokens 100,000 (the base64 text
  // alone would count about 250,000). Other media (audio) stays text: its characters count, as before.
  for (const [name, mime, media] of [["image", "image/png", 1500], ["pdf", "application/pdf", 2000]]) {
    const file = { type: "file", uri: `data:${mime};base64,${MB}`, mime, name: "f" };
    const messages = [{ type: "user", id: "msg_u", text: "hi" }, assistant([{ type: "tool", id: "t", name: "read", state: { status: "completed", input: {}, content: [file] }, time: {} }])];
    const h = await harness({ idleCompactMinutes: 20 / MIN, compactMinTokens: 50_000 }, { contextFn: async () => messages });
    await turn(h, "media-" + name, "omni/router-gpt", body(10, { breakpoints: false }));
    await until(() => sized(h) !== undefined);
    assert.equal(h.compacted.length, 1, `${name}: sized above the 50,000 threshold`);
    assert.ok(sized(h) >= 50_000 + media && sized(h) < 60_000, `${name}: about ${50_000 + media} tokens, got ${sized(h)}`);
    h.cleanup();
    const d = await harness({ debug: true, idleCompactMinutes: 20 / MIN }, { contextFn: async () => messages });
    await turn(d, "media-default-" + name, "omni/router-gpt", body(10, { breakpoints: false }));
    await sleep(120);
    assert.equal(d.compacted.length, 0, `${name}: below the default compactMinTokens`);
    assert.match(d.log(), /"compact.skip"[^\n]*"reason":"below compactMinTokens"/);
    d.cleanup();
  }
  {
    const audio = { type: "file", uri: `data:audio/wav;base64,${MB}`, mime: "audio/wav", name: "f" };
    const n = await viaSession(compactedHistory({ type: "user", id: "msg_u", text: "hi" }, assistant([{ type: "tool", id: "t", name: "read", state: { status: "completed", input: {}, content: [audio] }, time: {} }])), "media-audio");
    assert.ok(n >= 250_000, `other media keeps its characters (core counts 0, the old size is kept), got ${n}`);
  }
  // Shape 2: a user attachment in session.context, `files: [{ data: <raw base64>, mime, name, source }]`
  {
    const n = await viaSession(compactedHistory({ type: "user", id: "msg_u", text: "hi", files: [{ data: MB, mime: "image/png", name: "a.png", source: { type: "file", path: "/a.png" } }] }), "media-user-file");
    assert.ok(near(n, 1500), `user attachment: image counted as 1,500 tokens, got ${n}`);
  }
  // Shape 3: the context hook's asset (core `Asset.toJSON()`), `{ type: "base64", data, mediaType }`
  {
    const n = await viaHook([{ role: "user", content: [{ type: "base64", data: MB, mediaType: "image/png" }] }], "media-hook");
    assert.ok(near(n, 1500), `context hook asset: image counted as 1,500 tokens, got ${n}`);
    const p = await viaHook([{ role: "user", content: [{ type: "base64", data: MB, mediaType: "application/pdf" }] }], "media-hook-pdf");
    assert.ok(near(p, 2000), `context hook asset: PDF counted as 2,000 tokens, got ${p}`);
  }
  // Shape 4: the Anthropic request body, `source: { type: "base64", media_type, data }`; audio keeps its characters
  for (const [mime, media] of [["image/png", 1500], ["application/pdf", 2000]]) {
    const { tokens } = await viaBody([{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: mime, data: MB }, cache_control: { type: "ephemeral" } }] }], "media-body");
    assert.ok(near(tokens, media), `${mime}: body fallback counts ${media} tokens for the block, got ${tokens}`);
  }
  {
    const { tokens } = await viaBody([{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "audio/wav", data: MB }, cache_control: { type: "ephemeral" } }] }], "media-body-audio");
    assert.ok(tokens >= 250_000, `audio: body fallback keeps its characters, got ${tokens}`);
  }

  // Regression: a tool-call input that only looks like a media block must not throw, and the request goes through intact
  {
    const input = { type: "base64", media_type: 1, data: "x" };
    const { tokens, e } = await viaBody([{ role: "assistant", content: [{ type: "tool_use", id: "tu", name: "write", input, cache_control: { type: "ephemeral" } }] }], "media-lookalike");
    assert.ok(tokens > 0 && tokens < 1000, `look-alike input sized as text, got ${tokens}`);
    assert.ok(JSON.stringify(await e.request.clone().json()).includes('"media_type":1'), "the request still carries the tool input");
    assert.equal(sizeTokens({ type: "base64", media_type: 1, data: "x" }), JSON.stringify({ type: "base64", media_type: 1, data: "x" }).length / 4);
  }
  // Regression: a user text that merely starts like a data URI is text, counted at its characters
  {
    const n = await viaHook([{ role: "user", content: [{ type: "text", text: "data:text/plain;base64," + MB }] }], "media-text");
    assert.ok(n >= 250_000, `a data-URI-looking string stays text, got ${n}`);
    const m2 = await viaHook([{ role: "user", content: [{ type: "text", text: "data:image/png;base64," + MB }] }], "media-text-image");
    assert.ok(m2 >= 250_000, `a data-URI string with no typed media object stays text, got ${m2}`);
  }
  // Regression: MIME case, a long data-URI parameter, and a raw-base64 uri with `mime`
  for (const [name, file] of [
    ["IMAGE/PNG", { type: "file", uri: `data:IMAGE/PNG;base64,${MB}`, mime: "IMAGE/PNG", name: "f" }],
    ["long data-URI parameter", { type: "file", uri: `data:image/png;name=${"n".repeat(300)};base64,${MB}`, mime: "image/png", name: "f" }],
    ["raw base64 uri", { type: "file", uri: MB, mime: "image/png", name: "f" }],
  ]) {
    const n = await viaHook([{ role: "user", content: [file] }], "media-case");
    assert.ok(near(n, 1500), `${name}: counted as 1,500 tokens, got ${n}`);
  }

  // A failed or non-array session.context read: one compact.context-failed line (session and error class only), and the
  // decision uses the earlier (character) size as before; a usable or empty array logs nothing
  const MARKER = "SECRET-MARKER-9f3a";
  for (const [name, contextFn, error] of [
    ["throws", async () => { throw new Error(`context unavailable ${MARKER}`); }, "Error"],
    ["throws a tagged object", async () => { throw { _tag: "Session.NotFound", message: MARKER }; }, "Session.NotFound"],
    ["throws a string", async () => { throw MARKER; }, "error"],
    ["throws a non-string tag", async () => { throw { _tag: { m: MARKER } }; }, "error"],
    ["not an array", async () => ({ data: [], marker: MARKER }), "not an array"],
    ["undefined", async () => undefined, "not an array"],
  ]) {
    const b = body(150_000, { breakpoints: false });
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { contextFn });
    await turn(h, "ctx-failed", "omni/router-gpt", b);
    await until(() => sized(h) !== undefined);
    const failed = events(h).filter((e) => e.event === "compact.context-failed");
    assert.equal(failed.length, 1, `${name}: one compact.context-failed line`);
    assert.equal(failed[0].sessionID, "ctx-failed");
    assert.equal(failed[0].error, error, `${name}: error`);
    assert.deepEqual(Object.keys(failed[0]).sort(), ["error", "event", "pid", "sessionID", "t"], `${name}: no content in the line`);
    assert.ok(!h.log().includes(MARKER), `${name}: the marker is not in the log`);
    assert.equal(h.compacted.length, 1, `${name}: compacted on the earlier size`);
    assert.equal(sized(h), Math.round(JSON.stringify({ system: b.system, messages: b.messages }).length / 4), `${name}: earlier size`);
    h.cleanup();
  }
  for (const [name, contextFn] of [["empty array", async () => []], ["usable array", async () => [assistant()]]]) {
    const h = await harness({ idleCompactMinutes: 20 / MIN }, { contextFn });
    await turn(h, "ctx-ok", "omni/router-gpt", body(150_000, { breakpoints: false }));
    await sleep(120);
    assert.doesNotMatch(h.log(), /compact.context-failed/, `${name}: no failure logged`);
    h.cleanup();
  }
}

// 14. An evicted session (16 newer warmed ones) is not warmed again, and is still compacted once, at the deadline
//     already saved for it, by the instance that owns it.
{
  const U = 100;
  const loc = { directory: "/proj/evict", workspaceID: "ws1" };
  const options = { warmAfterMinutes: 4 * U / MIN, maxIdleMinutes: 10 * U / MIN };
  const fill = async (h) => { for (let i = 0; i < 16; i++) await turn(h, `filler-${i}`, "acme/messages-pro", body(10)); };
  // Warm "ev" in one instance, then evict it from `other` (default: the same instance). Fillers are too small to compact.
  const evict = async (extra = {}, { other, ...flags } = {}) => {
    // A module instance per case: an evicted session's compaction takes a process-wide slot (section 15).
    const plug = freshPlugin();
    const at = [];
    const h = await harness({ ...options, ...extra }, { plug, compactFn: () => { at.push(Date.now()); return {}; }, ...flags });
    const from = Date.now();
    await turn(h, "ev", "acme/messages-pro", body(150_000));
    const by = other ? await harness(options, { plug, location: { directory: "/proj/other", workspaceID: "ws1" } }) : h;
    await fill(by);
    assert.match(by.log(), /"warm\.stop","sessionID":"ev","reason":"evicted"/);
    return { h, by, at, from, done: () => { h.cleanup(); if (other) by.cleanup(); } };
  };
  const once = [{ sessionID: "ev", delivery: "queue" }];
  // (a) once, not before the deadline, no warm, persisted entry still saved as warmed
  {
    const storage = fakeStorage();
    const { h, at, from, done } = await evict({}, { storage, location: loc });
    await until(() => storage.map.get("idle/ev")?.warm);
    const saved = storage.map.get("idle/ev");
    assert.equal(saved?.warm, true, "evicted entry stays persisted as warm");
    assert.ok(saved.due >= from + 10 * U, "evicted entry keeps the full deadline");
    await sleep(6 * U);
    assert.equal(h.compacted.length, 0, "evicted session not compacted before its deadline");
    await until(() => h.compacted.length > 0);
    await sleep(3 * U);
    assert.deepEqual(h.compacted, once, "evicted session compacted once");
    assert.ok(at[0] >= saved.due - 5, "at its saved deadline");
    assert.equal(h.generated.filter((g) => g.sessionID === "ev").length, 0, "no warm after eviction");
    assert.equal(storage.map.has("idle/ev"), false);
    done();
  }
  // (b) evicted by another instance: the owner compacts
  {
    const { h, by, done } = await evict({}, { other: true });
    await until(() => h.compacted.length > 0);
    assert.deepEqual(h.compacted, once, "the owning instance compacts");
    assert.equal(by.compacted.length, 0, "the evicting instance does not");
    done();
  }
  // (c) rootCompact:false does not apply to a warmed session
  {
    const { h, done } = await evict({ rootCompact: false });
    await until(() => h.compacted.length > 0);
    assert.deepEqual(h.compacted, once, "rootCompact:false keeps the evicted session's compaction");
    done();
  }
  // (d) new activity, a compaction and unload each cancel it; compactOnIdle:false saves no deadline, so nothing is armed
  for (const [name, extra, cancel] of [
    ["new activity", { idleCompactMinutes: 5000 / MIN }, (h) => h.hooks.context(contextEvent("ev", "acme/messages-pro", body(150_000)))],
    ["compaction", {}, (h) => h.hooks.compaction(compactionEvent("ev", "acme/messages-pro", body(10)))],
    ["unload", {}, (h) => h.cleanup()],
    ["compactOnIdle:false", { compactOnIdle: false }, () => {}],
  ]) {
    const { h, done } = await evict(extra);
    await cancel(h);
    await sleep(14 * U);
    assert.equal(h.compacted.length, 0, `${name}: the old deadline does not fire`);
    done();
  }
  // (e) unloaded before the deadline: the next instance restores it
  {
    const storage = fakeStorage();
    const { h, done } = await evict({}, { storage, location: loc });
    await until(() => storage.map.get("idle/ev")?.warm);
    done();
    const b = await harness({ rootCompact: false, idleCompactMinutes: 5000 / MIN }, { storage, location: loc });
    await until(() => b.compacted.length > 0);
    assert.deepEqual(b.compacted, once, "restored by the next instance");
    assert.equal(h.compacted.length, 0);
    b.cleanup();
  }
}

// 15. Compactions of evicted sessions and of restored entries (and of ordinary root and warmed ones, section 17) are
//     admitted one per 32 s in the whole process. Simulated time (timers and Date.now), so no minute is waited.
//     16. (inside, same clock) Activity during the warm final tick's reads, and a failed wait.
{
  // Timers fire 1 ms early, as Node's can by the wall clock. `advance` runs them in order and lets each one's work finish.
  const fakeClock = () => {
    const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };
    const start = real.now();
    let now = start;
    const timers = new Set();
    globalThis.setTimeout = (fn, ms = 0) => { const timer = { fn, at: now + (ms > 1 ? ms - 1 : ms), _destroyed: false, unref() {} }; timers.add(timer); return timer; };
    globalThis.clearTimeout = (timer) => { if (timer) { timer._destroyed = true; timers.delete(timer); } };
    Date.now = () => now;
    const settle = () => new Promise((r) => real.setTimeout(r, 5));
    return {
      start,
      at: () => now - start,
      async advance(ms) {
        const end = now + ms;
        await settle();
        for (;;) {
          const next = [...timers].sort((a, b) => a.at - b.at)[0];
          if (!next || next.at > end) break;
          clearTimeout(next);
          now = Math.max(now, next.at);
          next.fn();
          await settle();
        }
        now = end;
      },
      pending: () => timers.size,
      restore() { globalThis.setTimeout = real.setTimeout; globalThis.clearTimeout = real.clearTimeout; Date.now = real.now; },
    };
  };
  // One case: its own module instance and free slot, clock, storage and record of compact calls.
  const paced = async (run) => {
    const plug = freshPlugin();
    const clock = fakeClock(), storage = fakeStorage(), calls = [], all = [];
    const open = async (directory, options = {}, flags = {}) => {
      const h = await harness(options, { plug, storage, location: { directory }, contextFn: async () => [],
        compactFn: ({ sessionID }) => { calls.push({ sessionID, at: clock.at() }); return {}; }, ...flags });
      all.push(h);
      return h;
    };
    const save = (id, directory, due) => storage.set(`idle/${id}`,
      { dir: directory, child: false, model: ref("omni/router-gpt"), tokens: 150_000, due: clock.start + due });
    // Compactions as [session, seconds], to the nearest second.
    const seen = () => calls.map((c) => [c.sessionID, Math.round(c.at / 1000)]);
    try { await run({ clock, storage, open, save, seen, raw: () => calls.map((c) => c.at) }); } finally { for (const h of all) h.cleanup(); clock.restore(); }
  };
  const checks = (h, id) => [h.waits.filter((w) => w === id).length, h.contexts.filter((c) => c.sessionID === id).length];
  const big = () => body(150_000, { breakpoints: false });

  // (0) raw admission times of five sessions due at once: no three starts within 60 s, also when the reads of one of them,
  //     at its slot, take 2 s
  await paced(async ({ clock, open, save, raw }) => {
    for (const id of ["g1", "g2", "g3", "g4", "g5"]) await save(id, "/a", -1000);
    const h = await open("/a");
    const get = h.ctx.session.get;
    h.ctx.session.get = async (input) => {
      if (input.sessionID === "g2" && clock.at() > 10_000) await new Promise((r) => setTimeout(r, 2000));
      return get(input);
    };
    await clock.advance(10 * MIN);
    const at = raw();
    assert.equal(at.length, 5);
    for (let i = 2; i < at.length; i++) assert.ok(at[i] - at[i - 2] > 60_000, `three admissions within 60 s: ${at.slice(i - 2, i + 1)}`);
  });

  // (a) evicted sessions with one deadline, in two instances; (g) each is checked at its deadline and once at its slot
  await paced(async ({ clock, storage, open, seen }) => {
    const options = { maxIdleMinutes: 10 };
    const a = await open("/a", options), b = await open("/b", options);
    for (const [h, id] of [[a, "a1"], [a, "a2"], [b, "b1"], [b, "b2"]]) await turn(h, id, "acme/messages-pro", body(150_000));
    for (let i = 0; i < 16; i++) await turn(b, `filler-${i}`, "acme/messages-pro", body(10));
    await clock.advance(10 * MIN - 1000);
    assert.deepEqual(seen(), [], "nothing before the deadline");
    const due = storage.map.get("idle/b2").due;
    await clock.advance(2000);
    assert.deepEqual(seen(), [["a1", 600]], "one admission at the deadline");
    assert.equal(storage.map.get("idle/b2")?.due, due, "a waiting entry keeps its saved deadline");
    await clock.advance(5 * MIN);
    assert.deepEqual(seen(), [["a1", 600], ["a2", 632], ["b1", 664], ["b2", 696]], "one admission per 32 s, across instances");
    for (const [h, id, n] of [[a, "a1", 1], [a, "a2", 2], [b, "b1", 2], [b, "b2", 2]]) {
      assert.deepEqual(checks(h, id), [n, n], `${id}: waits and context reads, one per slot at most`);
    }
  });

  // (b) restored overdue entries in two instances; a restored one that comes due meanwhile queues behind them;
  //     (f) an ordinary root timer queues behind them too
  await paced(async ({ clock, open, save, seen }) => {
    for (const [id, directory] of [["a1", "/a"], ["a2", "/a"], ["b1", "/b"], ["b2", "/b"]]) await save(id, directory, -1000);
    await save("future", "/a", 90_000);
    const a = await open("/a", { idleCompactMinutes: 0.5 });
    await open("/b");
    await clock.advance(1000);
    assert.deepEqual(seen(), [["a1", 0]], "overdue entries do not start together");
    await turn(a, "live", "omni/router-gpt", big()); // ordinary root timer, 30 s from now
    await clock.advance(5 * MIN);
    assert.deepEqual(seen(), [["a1", 0], ["a2", 32], ["b1", 64], ["b2", 96], ["live", 128], ["future", 160]]);
  });

  // (c) busy at the first check, or at its slot: the re-armed check does not share a slot with another
  await paced(async ({ clock, open, save, seen }) => {
    for (const id of ["k1", "k2", "k3"]) await save(id, "/a", -1000);
    await open("/a", { idleCompactMinutes: 0.5 }, { idleAt: {
      k1: () => clock.start, // just went idle: its first check restarts the quiet period
      k3: () => clock.start + (clock.at() < 16_000 ? -60 * MIN : 31_000), // ran again shortly before its slot at 32 s
    } });
    await clock.advance(10 * MIN);
    assert.deepEqual(seen(), [["k2", 0], ["k1", 64], ["k3", 96]]);
  });

  // (d) new activity or a compaction while waiting cancels the wait; the others still are compacted, and the new
  //     activity's ordinary timer queues behind them
  await paced(async ({ clock, open, save, seen }) => {
    for (const id of ["d1", "d2", "d3", "d4"]) await save(id, "/a", -1000);
    const h = await open("/a", { idleCompactMinutes: 0.5 });
    await clock.advance(10_000);
    await h.hooks.context(contextEvent("d2", "omni/router-gpt", big()));
    await h.hooks.compaction(compactionEvent("d3", "omni/router-gpt", body(10)));
    await clock.advance(10 * MIN);
    assert.deepEqual(seen(), [["d1", 0], ["d4", 96], ["d2", 128]]);
  });

  // (e) unload while waiting keeps the persisted entry and does not compact
  await paced(async ({ clock, storage, open, save, seen }) => {
    for (const id of ["e1", "e2"]) await save(id, "/a", -1000);
    const h = await open("/a");
    await clock.advance(10_000);
    const saved = storage.map.get("idle/e2");
    h.cleanup();
    await clock.advance(10 * MIN);
    assert.deepEqual(seen(), [["e1", 0]]);
    assert.deepEqual(storage.map.get("idle/e2"), saved, "the waiting entry stays persisted");
  });

  // (h) restored before the deadline (an evicted session, after a restart): paced too, in two instances
  await paced(async ({ clock, open, save, seen }) => {
    await save("h1", "/a", 90_000);
    await save("h2", "/b", 90_000);
    await open("/a");
    await open("/b");
    await clock.advance(89_000);
    assert.deepEqual(seen(), [], "nothing before the deadline");
    await clock.advance(5 * MIN);
    assert.deepEqual(seen(), [["h1", 90], ["h2", 122]], "the first at its deadline, the next 32 s later");
  });

  // (i) a single restored entry with a free slot is admitted at its deadline
  await paced(async ({ clock, open, save, seen }) => {
    await save("i1", "/a", 90_000);
    await open("/a");
    await clock.advance(5 * MIN);
    assert.deepEqual(seen(), [["i1", 90]]);
  });

  // (j) one module copy per folder, as OpenCode loads a local plugin: the folders still share one queue
  await paced(async ({ clock, open, save, seen }) => {
    const folders = { "/a": ["a1", "a2"], "/b": ["b1", "b2"], "/c": ["c1"] };
    for (const [directory, ids] of Object.entries(folders)) for (const id of ids) await save(id, directory, -1000);
    for (const directory of Object.keys(folders)) await open(directory, {}, { plug: copy() });
    await clock.advance(5 * MIN);
    assert.deepEqual(seen(), [["a1", 0], ["a2", 32], ["b1", 64], ["b2", 96], ["c1", 128]]);
  });

  // (k) a shared value that is no slot of the next day (not an object, no number, over 24 h ahead) counts as free
  for (const left of [() => 7, () => null, () => ({ next: "1" }), (now) => ({ next: now + 25 * 60 * MIN })]) {
    await paced(async ({ clock, open, save, seen }) => {
      globalThis[PACE] = left(clock.start);
      for (const id of ["v1", "v2"]) await save(id, "/a", -1000);
      await open("/a");
      await clock.advance(5 * MIN);
      assert.deepEqual(seen(), [["v1", 0], ["v2", 32]], `left behind: ${JSON.stringify(left(0))}`);
    });
  }

  // (l) a backlog longer than an hour (150 sessions, 80 minutes) stays one queue: no two share a slot
  await paced(async ({ clock, open, save, seen }) => {
    const folders = ["/a", "/b", "/c", "/d", "/e"];
    for (let i = 0; i < 150; i++) await save(`q${i}`, folders[i % folders.length], -1000);
    for (const directory of folders) await open(directory, {}, { plug: copy() });
    await clock.advance(90 * MIN);
    assert.equal(new Set(seen().map(([id]) => id)).size, 150, "all compacted");
    assert.deepEqual(seen().map(([, at]) => at), Array.from({ length: 150 }, (_, i) => i * 32), "one start per 32 s");
  });

  // 16. A real request while the warm final tick (at 600 s) is held in a read keeps its own warm record and timer:
  //     still warmed, compacted once at its new deadline, not at the old one. Without `session.context` the wait is
  //     awaited after the catalog read's check, like the get.
  for (const [read, flags] of [["wait", { contextFn: undefined }], ["wait", {}], ["get", {}]]) {
    await paced(async ({ clock, open, seen }) => {
      let held, release;
      const what = `${read}${"contextFn" in flags ? " without session.context" : ""}`;
      const h = await open("/a", { warmAfterMinutes: 4, maxIdleMinutes: 10 }, { ...flags, waitFor: () => (read === "wait" ? held : undefined) });
      await turn(h, "w", "acme/messages-pro", body(150_000));
      await clock.advance(10 * MIN - 1000);
      assert.equal(h.generated.length, 2, `${what}: warmed at 4 and 8 min`);
      held = new Promise((r) => { release = r; });
      const get = h.ctx.session.get;
      if (read === "get") h.ctx.session.get = async (input) => { await held; return get(input); };
      await clock.advance(1000);
      assert.equal(h.waits.length, 1, `${what}: the final tick is under way`);
      await turn(h, "w", "acme/messages-pro", body(150_000));
      release();
      h.ctx.session.get = get;
      await clock.advance(1000);
      assert.deepEqual(seen(), [], `${what}: nothing at the old deadline`);
      assert.doesNotMatch(h.log(), /"warm\.stop"/, `${what}: the new warm record stays`);
      await clock.advance(10 * MIN - 2000);
      assert.equal(h.generated.length, 4, `${what}: the new record is warmed again`);
      assert.deepEqual(seen(), [], `${what}: nothing before the new deadline`);
      await clock.advance(20 * MIN);
      assert.deepEqual(seen(), [["w", 1200]], `${what}: one compaction, at the new deadline`);
    });
  }

  // A failed wait (thrown while `fail(sessionID, time)` is true) for three restored entries, slots at 0, 32 and 64 s.
  const failing = (fail, then) => paced(async ({ clock, storage, open, save, seen }) => {
    for (const id of ["r1", "r2", "r3"]) await save(id, "/a", -1000);
    const h = await open("/a", {}, { waitFor: (id) => { if (fail(id, clock.at())) throw new Error("wait unavailable"); } });
    await clock.advance(1000);
    const saved = storage.map.get("idle/r2");
    await clock.advance(10 * MIN);
    then({ clock, storage, h, saved, seen: seen(), waits: h.waits.filter((w) => w === "r2").length });
  });
  // fails once at its reserved slot (32 s): retried at 64 s, which r3 holds, so compacted in the next slot
  let fails = 1;
  await failing((id, at) => id === "r2" && at > 10_000 && fails-- > 0, ({ seen, waits }) => {
    assert.deepEqual(seen, [["r1", 0], ["r3", 64], ["r2", 96]], "the retry takes its own slot: never two in one");
    assert.equal(waits, 4, "deadline, failed slot, retry, the retry's slot");
  });
  // fails twice (the slot, then the retry): no compaction, the saved deadline kept, no further timer
  fails = 2;
  await failing((id, at) => id === "r2" && at > 10_000 && fails-- > 0, ({ clock, storage, saved, seen, waits }) => {
    assert.deepEqual(seen, [["r1", 0], ["r3", 64]], "two failures: not compacted");
    assert.equal(waits, 3, "one retry only");
    assert.deepEqual(storage.map.get("idle/r2"), saved, "the saved deadline stays");
    assert.equal(clock.pending(), 0, "no further timer");
  });
  // fails at the slot and again at the retry's own slot, with a good check between: still only one retry
  await failing((id, at) => id === "r2" && ((at > 10_000 && at < 40_000) || at > 80_000), ({ clock, seen, waits }) => {
    assert.deepEqual(seen, [["r1", 0], ["r3", 64]]);
    assert.equal(waits, 4, "no second retry");
    assert.equal(clock.pending(), 0);
  });

  // a single restored entry, or an evicted session, whose wait fails once at its deadline is compacted one gap later
  await paced(async ({ clock, open, save, seen }) => {
    await save("s1", "/a", 90_000);
    let fails = 1;
    await open("/a", {}, { waitFor: () => { if (fails-- > 0) throw new Error("wait unavailable"); } });
    await clock.advance(10 * MIN);
    assert.deepEqual(seen(), [["s1", 122]], "compacted at the retry, 32 s later");
  });
  await paced(async ({ clock, open, seen }) => {
    let fails = 1;
    const h = await open("/a", { maxIdleMinutes: 10 }, { waitFor: (id) => { if (id === "e" && fails-- > 0) throw new Error("wait unavailable"); } });
    await turn(h, "e", "acme/messages-pro", body(150_000));
    for (let i = 0; i < 16; i++) await turn(h, `filler-${i}`, "acme/messages-pro", body(10));
    await clock.advance(20 * MIN);
    assert.deepEqual(seen(), [["e", 632]], "evicted session: compacted at the retry");
  });

  // a warm final tick still held in its wait when the session is evicted does not use the evicted check's one retry
  await paced(async ({ clock, open, seen }) => {
    let reject, waits = 0;
    const h = await open("/a", { maxIdleMinutes: 10 }, { contextFn: undefined, waitFor: (id) => {
      if (id !== "e") return;
      waits += 1;
      if (waits === 1) return new Promise((_, r) => { reject = r; }); // the warm tick's
      if (waits === 2) throw new Error("wait unavailable"); // the first evicted check's
    } });
    await turn(h, "e", "acme/messages-pro", body(150_000));
    await clock.advance(10 * MIN);
    for (let i = 0; i < 16; i++) await turn(h, `filler-${i}`, "acme/messages-pro", body(10));
    reject(new Error("wait unavailable"));
    await clock.advance(5 * MIN);
    assert.deepEqual(seen(), [["e", 632]], "the evicted check keeps its own retry");
    assert.equal(waits, 3);
  });

  // newer activity while `session.compact` is held: its saved deadline stays, whether the old call succeeds or conflicts
  for (const outcome of ["success", "conflict"]) {
    await paced(async ({ clock, storage, open, seen }) => {
      let release;
      const h = await open("/a", { idleCompactMinutes: 0.5 });
      const compact = h.ctx.session.compact;
      h.ctx.session.compact = async (input) => {
        const res = await compact(input);
        if (release) return res; // only the first call is held
        await new Promise((r) => { release = r; });
        if (outcome === "conflict") throw Object.assign(new Error(""), { _tag: "Session.CompactionConflictError" });
        return res;
      };
      await turn(h, "n", "omni/router-gpt", big());
      await clock.advance(40_000);
      await turn(h, "n", "omni/router-gpt", big());
      release();
      await clock.advance(1000);
      assert.equal(storage.map.get("idle/n")?.due, clock.start + 70_000, `${outcome}: the newer deadline stays saved`);
      await clock.advance(10 * MIN);
      assert.deepEqual(seen(), [["n", 30], ["n", 70]], `${outcome}: one compaction at the new deadline`);
      assert.equal(storage.map.has("idle/n"), false);
    });
  }

  // new activity, a compaction or unload while the failing wait is pending: no retry, and a new activity keeps its timer
  for (const [name, cancel, want] of [
    ["new activity", (h) => h.hooks.context(contextEvent("c1", "omni/router-gpt", big())), [["c1", 30]]],
    ["compaction", (h) => h.hooks.compaction(compactionEvent("c1", "omni/router-gpt", body(10))), []],
    ["unload", (h) => h.cleanup(), []],
  ]) {
    await paced(async ({ clock, open, save, seen }) => {
      await save("c1", "/a", -1000);
      let fail;
      const h = await open("/a", { idleCompactMinutes: 0.5 }, { contextFn: undefined,
        waitFor: () => (fail ? undefined : new Promise((_, reject) => { fail = reject; })) });
      await clock.advance(0);
      await cancel(h);
      fail(new Error("wait unavailable"));
      await clock.advance(0);
      assert.equal(clock.pending(), want.length, `${name}: no retry timer`);
      await clock.advance(10 * MIN);
      assert.deepEqual(seen(), want, name);
    });
  }

  // an ordinary root timer that fails at its deadline, before it has a slot: not retried
  await paced(async ({ clock, open, seen }) => {
    const h = await open("/a", { idleCompactMinutes: 0.5 }, { waitFor: () => { throw new Error("wait unavailable"); } });
    await turn(h, "u1", "omni/router-gpt", big());
    await clock.advance(10 * MIN);
    assert.deepEqual(seen(), []);
    assert.equal(h.waits.length, 1);
    assert.equal(clock.pending(), 0);
  });

  // 17. Ordinary idle compactions of root and warmed sessions take slots too. Both kinds fall due 10 min after their
  //     request here: the warmed final tick (`maxIdleMinutes`, before the first warm at 55) and the root timer.
  const due10 = { maxIdleMinutes: 10, idleCompactMinutes: 10, childIdleSeconds: 600 };
  const kinds = [
    ["root", "omni/router-gpt", big],
    ["warmed", "acme/messages-pro", () => body(150_000)],
  ];
  const send = ([, model, b], h, id) => turn(h, id, model, b());
  const [root, warmed] = kinds;

  // (a) both kinds in two folders (one module copy each), due at once: 32 s apart, each once; a child is not queued
  await paced(async ({ clock, open, seen }) => {
    const a = await open("/a", due10, { plug: copy(), parents: { kid: "ra1" } }), b = await open("/b", due10, { plug: copy() });
    for (const [kind, h, id] of [[root, a, "ra1"], [warmed, a, "wa1"], [root, a, "ra2"], [warmed, a, "wa2"], [root, b, "rb1"], [warmed, b, "wb1"]]) await send(kind, h, id);
    await turn(a, "kid", "acme/messages-pro", big(), { "x-parent-session-id": "ra1" });
    await clock.advance(10 * MIN - 1000);
    assert.deepEqual(seen(), [], "nothing before the deadline");
    await clock.advance(20 * MIN);
    const queued = seen().filter(([id]) => id !== "kid");
    assert.deepEqual(queued.map(([, at]) => at), [600, 632, 664, 696, 728, 760], "one start per 32 s across kinds and folders");
    assert.deepEqual(queued.map(([id]) => id).sort(), ["ra1", "ra2", "rb1", "wa1", "wa2", "wb1"], "each compacted once");
    assert.deepEqual(seen().filter(([id]) => id === "kid"), [["kid", 600]], "a child session is not queued");
    assert.equal(a.generated.length + b.generated.length, 0, "no keep-warm request while waiting");
    assert.equal(clock.pending(), 0);
  });

  // (b) a session due alone starts at its deadline, also 40 s after another one
  for (const kind of kinds) {
    await paced(async ({ clock, open, seen, raw }) => {
      const h = await open("/a", { ...due10, debug: true });
      await send(kind, h, "s1");
      await clock.advance(40_000);
      await send(kind, h, "s2");
      await clock.advance(30 * MIN);
      assert.deepEqual(seen(), [["s1", 600], ["s2", 640]], kind[0]);
      assert.ok(raw()[0] <= 10 * MIN && raw()[1] <= 10 * MIN + 40_000, `${kind[0]}: not after its deadline`);
      assert.doesNotMatch(h.log(), /waiting for its slot/);
    });
  }

  // (c) x2 waits for its slot at 632 s; activity at 610 s cancels the wait, and only the new activity's deadline counts
  for (const kind of kinds) {
    const [what, model, b] = kind;
    for (const [name, cancel, again] of [
      ["a request", (h) => send(kind, h, "x2"), true],
      ["a context event without a request", (h) => h.hooks.context(contextEvent("x2", model, b())), true],
      ["a compaction", (h) => h.hooks.compaction(compactionEvent("x2", model, body(10))), false],
      ["unload", (h) => h.cleanup(), false],
    ]) {
      await paced(async ({ clock, storage, open, seen }) => {
        const h = await open("/a", due10);
        await send(kind, h, "x1");
        await send(kind, h, "x2");
        await clock.advance(10 * MIN + 10_000);
        assert.deepEqual(seen(), [["x1", 600]], `${what}, ${name}: x2 waits`);
        await cancel(h);
        await clock.advance(60 * MIN);
        assert.deepEqual(seen(), again ? [["x1", 600], ["x2", 1210]] : [["x1", 600]], `${what}, ${name}`);
        assert.equal(storage.map.has("idle/x2"), name === "unload", `${what}, ${name}: saved deadline`);
        assert.equal(h.generated.length, 0);
        assert.equal(clock.pending(), 0);
      });
    }
  }

  // (d) a native warm succeeds while w2's final tick waits: sent before the wait, during it, or while the tick was still
  //     held in `session.wait` (which arms a second final tick). Neither a second nor a lost compaction.
  for (const when of ["before the wait", "during the wait", "while the tick is held"]) {
    await paced(async ({ clock, open, seen }) => {
      let release;
      const held = when === "while the tick is held" ? new Promise((r) => { release = r; }) : undefined;
      // `time.idle` long ago: a held wait must not read as a busy session
      const h = await open("/a", due10, { waitFor: (id) => (id === "w2" ? held : undefined), idleAt: { w2: () => clock.start - MIN } });
      await send(warmed, h, "w1");
      await send(warmed, h, "w2");
      const nb = body(150_000); nb.messages.push({ role: "user", content: [{ type: "text", text: NATIVE }] });
      const native = async () => {
        const e = { sessionID: "w2", kind: "generate", model: ref("acme/messages-pro"), request: req(nb) };
        await h.hooks["http.request"](e);
        return () => h.hooks["http.response"]({ ...e, response: new Response("{}", { status: 200 }) });
      };
      await clock.advance(10 * MIN - 5000);
      let respond = when === "before the wait" ? await native() : undefined;
      await clock.advance(15_000);
      assert.deepEqual(seen(), [["w1", 600]], `${when}: w2 waits`);
      respond ??= await native();
      await respond();
      await clock.advance(1000);
      if (held) assert.equal(h.waits.filter((id) => id === "w2").length, 2, "two final ticks are waiting");
      release?.();
      await clock.advance(60 * MIN);
      assert.deepEqual(seen(), [["w1", 600], ["w2", 632]], when);
      assert.equal(h.generated.length, 0, `${when}: no keep-warm request`);
      assert.equal(clock.pending(), 0);
    });
  }

  // (e) 16 newer warmed sessions arrive while w2 waits: compacted once, at its slot
  await paced(async ({ clock, open, seen }) => {
    const h = await open("/a", due10);
    await send(warmed, h, "w1");
    await send(warmed, h, "w2");
    await clock.advance(10 * MIN + 10_000);
    for (let i = 0; i < 16; i++) await turn(h, `filler-${i}`, "acme/messages-pro", body(10));
    await clock.advance(60 * MIN);
    assert.deepEqual(seen(), [["w1", 600], ["w2", 632]]);
    assert.equal(h.generated.length, 0);
  });

  // at its slot: a failed wait is retried once (one gap later); a session that ran again meanwhile waits a quiet period
  for (const kind of kinds) {
    await paced(async ({ clock, open, seen }) => {
      let fails = 1;
      const h = await open("/a", due10, { waitFor: (id) => { if (id === "x2" && clock.at() > 10 * MIN + 10_000 && fails-- > 0) throw new Error("wait unavailable"); } });
      await send(kind, h, "x1");
      await send(kind, h, "x2");
      await clock.advance(30 * MIN);
      assert.deepEqual(seen(), [["x1", 600], ["x2", 664]], `${kind[0]}: failed wait at the slot`);
    });
    await paced(async ({ clock, open, seen }) => {
      const h = await open("/a", due10, { idleAt: { x2: () => clock.start + (clock.at() < 10 * MIN + 10_000 ? -60 * MIN : 10 * MIN + 20_000) } });
      await send(kind, h, "x1");
      await send(kind, h, "x2");
      await clock.advance(60 * MIN);
      assert.deepEqual(seen(), [["x1", 600], ["x2", 1220]], `${kind[0]}: busy at the slot`);
      assert.equal(h.generated.length, 0);
    });
  }

  // 18. A session moved to another folder. One module copy per folder, shared storage. `move` changes what
  //     `session.get` reports, a later step runs in the new folder's copy, and a compaction's hook goes to the copy of the
  //     folder the session is in, as core runs it there. `calls`: [session, folder of the copy that asked, seconds].
  const moving = (run) => paced(async ({ clock, storage, open, save }) => {
    const where = {}, copies = {}, calls = [];
    const folder = async (directory, options = {}, flags = {}) => {
      const h = await open(directory, options, { plug: copy(), compactFn: async ({ sessionID }) => {
        calls.push([sessionID, directory, Math.round(clock.at() / 1000)]);
        await copies[where[sessionID] ?? "/a"]?.hooks.compaction(compactionEvent(sessionID, "omni/router-gpt", body(10)));
        return {};
      }, ...flags });
      const get = h.ctx.session.get;
      h.ctx.session.get = async (input) => ({ ...(await get(input)), location: { directory: where[input.sessionID] ?? "/a" } });
      return (copies[directory] = h);
    };
    const record = (id) => storage.map.get(`idle/${id}`);
    await run({ clock, storage, folder, save, calls, record, move: (id, to) => { where[id] = to; } });
  });
  const small = () => body(10);

  for (const kind of kinds) {
    const [what, model, b] = kind;
    // moved, no step since: the old copy compacts once, at its deadline, as before
    await moving(async ({ clock, folder, calls, record, move }) => {
      const a = await folder("/a", due10);
      await folder("/b", due10);
      await send(kind, a, "m");
      move("m", "/b");
      await clock.advance(30 * MIN);
      assert.deepEqual(calls, [["m", "/a", 600]], `${what}, moved and not used`);
      assert.equal(record("m"), undefined);
      assert.doesNotMatch(a.log(), /"compact\.moved"/);
      assert.equal(clock.pending(), 0);
    });
    // moved and used again: only the new copy compacts, at its own deadline, and its record survives the old one
    await moving(async ({ clock, folder, calls, record, move }) => {
      const a = await folder("/a", due10), c = await folder("/b", due10);
      await send(kind, a, "m");
      move("m", "/b");
      await clock.advance(MIN);
      await send(kind, c, "m");
      await clock.advance(9 * MIN + 1000);
      assert.deepEqual(calls, [], `${what}, moved and used: nothing at the old deadline`);
      assert.deepEqual([record("m")?.dir, record("m")?.due - clock.start], ["/b", 11 * MIN], `${what}: the new record stays`);
      assert.match(a.log(), /"compact\.moved","sessionID":"m"/);
      await clock.advance(30 * MIN);
      assert.deepEqual(calls, [["m", "/b", 660]], `${what}, moved and used: once, by the new copy`);
      assert.equal(clock.pending(), 0);
    });
    // the new folder's step is too small to store a record: the old copy's one is gone, so it does not compact either
    await moving(async ({ clock, folder, calls, move }) => {
      const a = await folder("/a", due10), c = await folder("/b", due10);
      await send(kind, a, "m");
      move("m", "/b");
      await turn(c, "m", model, small());
      await clock.advance(30 * MIN);
      assert.deepEqual(calls, [], `${what}, moved, small step in the new folder`);
      assert.match(a.log(), /"compact\.moved"/);
    });
    // the new copy compacts first: the old one finds its record gone
    await moving(async ({ clock, folder, calls, move }) => {
      const a = await folder("/a", due10), c = await folder("/b", { maxIdleMinutes: 5, idleCompactMinutes: 5 });
      await send(kind, a, "m");
      move("m", "/b");
      await send(kind, c, "m");
      await clock.advance(30 * MIN);
      assert.deepEqual(calls, [["m", "/b", 300]], `${what}, new copy first: one compaction`);
    });
    // moved away, used there, and moved back without a step: the record still says who has it
    await moving(async ({ clock, folder, calls, move }) => {
      const a = await folder("/a", due10), c = await folder("/b", due10);
      await send(kind, a, "m");
      move("m", "/b");
      await clock.advance(MIN);
      await send(kind, c, "m");
      await clock.advance(MIN);
      move("m", "/a");
      await clock.advance(30 * MIN);
      assert.deepEqual(calls, [["m", "/b", 660]], `${what}, moved back unused: once, by the copy of the last step`);
    });
    // moved during a running turn that goes on in the new folder: both timers fire while it is still busy
    await moving(async ({ clock, folder, calls, record, move }) => {
      let release, idle;
      const held = new Promise((r) => { release = r; });
      const flags = { waitFor: () => held, idleAt: { m: () => idle } };
      const a = await folder("/a", due10, flags), c = await folder("/b", due10, flags);
      await send(kind, a, "m");
      await clock.advance(1000);
      move("m", "/b");
      await send(kind, c, "m");
      await clock.advance(11 * MIN - 1000);
      assert.deepEqual(calls, [], `${what}, running turn: nothing while busy`);
      idle = clock.start + 11 * MIN;
      release();
      await clock.advance(1000);
      assert.equal(record("m")?.dir, "/b", `${what}, running turn: the old copy did not overwrite the record`);
      await clock.advance(30 * MIN);
      assert.deepEqual(calls, [["m", "/b", 1260]], `${what}, running turn: once, by the new copy, a quiet period after idle`);
    });
    // moved while waiting for its slot (632 s)
    for (const used of [false, true]) {
      await moving(async ({ clock, folder, calls, move }) => {
        const a = await folder("/a", due10), c = await folder("/b", due10);
        await send(kind, a, "x1");
        await send(kind, a, "x2");
        await clock.advance(10 * MIN + 10_000);
        move("x2", "/b");
        if (used) await send(kind, c, "x2");
        await clock.advance(60 * MIN);
        assert.deepEqual(calls, [["x1", "/a", 600], used ? ["x2", "/b", 1210] : ["x2", "/a", 632]],
          `${what}, moved while waiting${used ? " and used" : ""}`);
        assert.equal(clock.pending(), 0);
      });
    }
    // not moved, the folder only spelled differently and `workspaceID` null: no change, no delay
    await moving(async ({ clock, folder, calls }) => {
      const a = await folder("/a", { ...due10, warmAfterMinutes: 4 });
      const get = a.ctx.session.get;
      a.ctx.session.get = async (input) => ({ ...(await get(input)), location: { directory: "/a/", workspaceID: null } });
      await send(kind, a, "m");
      await clock.advance(30 * MIN);
      assert.deepEqual(calls, [["m", "/a", 600]], `${what}, same folder, other spelling`);
      assert.equal(a.generated.length, what === "warmed" ? 2 : 0, `${what}, same folder: warmed as before`);
      assert.doesNotMatch(a.log(), /"compact\.moved"|"warm\.stop"/);
    });
    // not moved, a workspace folder: the plugin API's `session.get` carries no `workspaceID`, the copy's location does
    await moving(async ({ clock, folder, calls }) => {
      const a = await folder("/a", { ...due10, warmAfterMinutes: 4 }, { location: { directory: "/a", workspaceID: "ws1" } });
      await send(kind, a, "m");
      await clock.advance(30 * MIN);
      assert.deepEqual(calls, [["m", "/a", 600]], `${what}, workspace folder`);
      assert.equal(a.generated.length, what === "warmed" ? 2 : 0, `${what}, workspace folder: warmed as before`);
      assert.doesNotMatch(a.log(), /"compact\.moved"|"warm\.stop"/);
    });
    // the storage read fails: compacted as before, moved or not
    for (const to of [undefined, "/b"]) {
      await moving(async ({ clock, storage, folder, calls, move }) => {
        const a = await folder("/a", { ...due10, warmAfterMinutes: 4 });
        await folder("/b", due10);
        storage.get = async () => { throw new Error("storage unreadable"); };
        await send(kind, a, "m");
        if (to) move("m", to);
        await clock.advance(30 * MIN);
        assert.deepEqual(calls, [["m", "/a", 600]], `${what}, storage read fails, ${to ? "moved" : "not moved"}`);
        assert.equal(a.generated.length, what === "warmed" && !to ? 2 : 0, `${what}, storage read fails: keep-warm requests`);
      });
    }
    // no storage: nothing to tell a takeover by, so compacted as before
    await moving(async ({ clock, folder, calls, move }) => {
      const a = await folder("/a", due10, { storage: undefined });
      await send(kind, a, "m");
      move("m", "/b");
      await clock.advance(30 * MIN);
      assert.deepEqual(calls, [["m", "/a", 600]], `${what}, no storage`);
    });
  }

  // a restored entry counts as this copy's own record: gone after a step elsewhere means taken over
  await moving(async ({ clock, folder, save, calls, move }) => {
    await save("r", "/a", 90_000);
    await folder("/a", due10);
    const c = await folder("/b", due10);
    await clock.advance(1000);
    move("r", "/b");
    await turn(c, "r", "omni/router-gpt", small());
    await clock.advance(30 * MIN);
    assert.deepEqual(calls, [], "restored, then used elsewhere");
  });

  // the old copy's own "not worth it" drop (here: its context read shows a compacted history) keeps the new record
  await moving(async ({ clock, folder, calls, record, move }) => {
    const a = await folder("/a", due10, { contextFn: async () => [{ type: "compaction", status: "completed" }] });
    const c = await folder("/b", due10);
    await turn(a, "m", "omni/router-gpt", big());
    move("m", "/b");
    await clock.advance(MIN);
    await turn(c, "m", "omni/router-gpt", big());
    await clock.advance(9 * MIN + 1000);
    assert.equal(record("m")?.dir, "/b", "the old copy's drop leaves another folder's record");
    await clock.advance(30 * MIN);
    assert.deepEqual(calls, [["m", "/b", 660]], "old copy's drop: once, by the new copy");
  });

  // a warmed session that moved: the old copy sends no carrier (ticks at 4 and 8 min) and keeps the compaction
  const warm10 = { maxIdleMinutes: 10, warmAfterMinutes: 4 };
  const [, warmedModel, warmedBody] = warmed;
  await moving(async ({ clock, folder, calls, move }) => {
    const a = await folder("/a", warm10);
    await folder("/b", warm10);
    await send(warmed, a, "m");
    await clock.advance(MIN);
    move("m", "/b");
    await clock.advance(30 * MIN);
    assert.equal(a.generated.length, 0, "moved: no keep-warm request from the old folder");
    assert.match(a.log(), /"warm\.stop","sessionID":"m","reason":"moved"/);
    assert.deepEqual(calls, [["m", "/a", 600]], "moved: compacted once, at the saved deadline");
    assert.equal(clock.pending(), 0);
  });
  await moving(async ({ clock, folder, calls, move }) => {
    const a = await folder("/a", warm10), c = await folder("/b", warm10);
    await send(warmed, a, "m");
    move("m", "/b");
    await clock.advance(MIN);
    await send(warmed, c, "m");
    await clock.advance(30 * MIN);
    assert.deepEqual([a.generated.length, c.generated.length], [0, 2], "moved and used: only the new folder warms");
    assert.deepEqual(calls, [["m", "/b", 660]], "warmed, moved and used: once, by the new copy");
  });
  // moved back without a step: the folder matches again, the record is still the other copy's
  await moving(async ({ clock, folder, calls, move }) => {
    const a = await folder("/a", warm10), c = await folder("/b", warm10);
    await send(warmed, a, "m");
    move("m", "/b");
    await clock.advance(MIN);
    await send(warmed, c, "m");
    await clock.advance(MIN);
    move("m", "/a");
    await clock.advance(30 * MIN);
    assert.deepEqual([a.generated.length, c.generated.length], [0, 0], "moved back: no keep-warm request");
    assert.deepEqual(calls, [["m", "/b", 660]], "warmed, moved back: once, by the copy of the last step");
  });
  // the session read fails at the warm tick: one read, no carrier, then compacted as saved
  await moving(async ({ clock, folder, calls }) => {
    const a = await folder("/a", warm10);
    await send(warmed, a, "m");
    const get = a.ctx.session.get;
    let reads = 0;
    a.ctx.session.get = async (input) => { if (clock.at() < 10 * MIN - 1000) { reads += 1; throw new Error("unreadable"); } return get(input); };
    await clock.advance(30 * MIN);
    assert.deepEqual([reads, a.generated.length], [1, 0], "session read fails: no paid request, no further tick");
    assert.match(a.log(), /"warm\.stop","sessionID":"m","reason":"session read failed"/);
    assert.deepEqual(calls, [["m", "/a", 600]]);
    assert.equal(clock.pending(), 0);
  });
  // a session read that keeps failing does not stop an ordinary compaction
  await moving(async ({ clock, folder, calls }) => {
    const a = await folder("/a", due10);
    a.ctx.session.get = async () => { throw new Error("unreadable"); };
    await turn(a, "m", "omni/router-gpt", big());
    await clock.advance(30 * MIN);
    assert.deepEqual(calls, [["m", "/a", 600]], "session read fails at the idle check: as before");
  });
  // activity while the warm tick's session read is held: the stale tick sends nothing
  for (const [name, act, carriers] of [
    ["a request", (a) => send(warmed, a, "m"), 2],
    ["a context event without a request", (a) => a.hooks.context(contextEvent("m", warmedModel, warmedBody())), 0],
    ["a compaction", (a) => a.hooks.compaction(compactionEvent("m", warmedModel, body(10))), 0],
  ]) {
    await moving(async ({ clock, folder, calls }) => {
      const a = await folder("/a", { ...warm10, idleCompactMinutes: 10 });
      await send(warmed, a, "m");
      const get = a.ctx.session.get;
      let release;
      const held = new Promise((r) => { release = r; });
      a.ctx.session.get = async (input) => { await held; return get(input); };
      await clock.advance(4 * MIN);
      a.ctx.session.get = get;
      await act(a);
      release();
      await clock.advance(1000);
      assert.equal(a.generated.length, 0, `${name} during the read: no carrier from the old tick`);
      await clock.advance(60 * MIN);
      assert.equal(a.generated.length, carriers, name);
      assert.equal(calls.length, name === "a compaction" ? 0 : 1, `${name}: compaction`);
    });
  }

  // 19. The warm final tick (600 s) finds the session busy and re-arms (idle at 595 s, so 1195 s). What happens
  //     at 700 s must not leave the session without a compaction.
  for (const [name, then, want] of [
    ["nothing", () => {}, 1195],
    ["a context event without a request", (h) => h.hooks.context(contextEvent("w", warmedModel, warmedBody())), 1300],
    ["a request", (h) => send(warmed, h, "w"), 1300],
    ["a native warm", async (h) => {
      const nb = warmedBody(); nb.messages.push({ role: "user", content: [{ type: "text", text: NATIVE }] });
      const e = { sessionID: "w", kind: "generate", model: ref(warmedModel), request: req(nb) };
      await h.hooks["http.request"](e);
      await h.hooks["http.response"]({ ...e, response: new Response("{}", { status: 200 }) });
    }, 1195],
    ["16 newer warmed sessions", async (h) => { for (let i = 0; i < 16; i++) await turn(h, `filler-${i}`, warmedModel, body(10)); }, 1195],
  ]) {
    await paced(async ({ clock, storage, open, seen }) => {
      const h = await open("/a", due10, { idleAt: { w: () => clock.start + 595_000 } });
      await send(warmed, h, "w");
      await clock.advance(700_000);
      assert.deepEqual(seen(), [], "busy at the final tick");
      await then(h);
      await clock.advance(60 * MIN);
      assert.deepEqual(seen(), [["w", want]], `busy final tick, then ${name}`);
      assert.equal(storage.map.has("idle/w"), false);
      assert.equal(h.generated.length, 0);
      assert.equal(clock.pending(), 0);
    });
  }
}

rmSync(dir, { recursive: true, force: true });
console.log("anthropic-cache-v2 compaction: all checks passed");
