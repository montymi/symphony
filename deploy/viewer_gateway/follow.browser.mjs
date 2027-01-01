// Opt in with the gateway venv active, Node 24, Playwright and Chromium installed:
// node --test follow.browser.mjs. Every HTTP request is intercepted, including Edge.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";

const { chromium } = createRequire(import.meta.url)("playwright");
const [seal, policy, tvPolicy] = JSON.parse(execFileSync("python", ["-c",
  "import app, json; print(json.dumps([app.profile_seal_js(), app.CSP, app.TV_CSP]))"
], { cwd: new URL(".", import.meta.url), encoding: "utf8" }));
const origin = "https://symphony.montymi.com", edge = "https://edge.montymi.com";
const read = name => readFileSync(new URL("./ui/" + name, import.meta.url), "utf8");
const runs = ["a", "b", "c"].map((letter, i) => ({
  name: "sesh-" + letter.repeat(64), revision: 3 - i, ticket_id: 42, state: "stopped", updated_at: 100 - i
}));
const start = 1700000000000;
const events = Array.from({ length: 203 }, (_, i) => ({
  seq: i + 1, kind: "fixture", at: start + (i === 201 ? 200 : i) * 1000, data: "private fixture"
}));

async function until(check) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await sleep(40);
  }
  assert.fail("Timed out waiting for " + check);
}

test("a TV follows only authorized, recorded positions and never sends a write", { timeout: 45000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const sent = [], reads = [], errors = [];
  let signedIn = true, deny = false, mismatch = false, hold;
  async function openPage(tv) {
    const ctx = await browser.newContext({ serviceWorkers: "block", viewport: { width: tv ? 1600 : 390, height: 900 } });
    // A cookie left by a previous controller must never start publishing from a TV.
    if (tv) await ctx.addCookies([{ name: "styx_tv", value: "1", url: origin, secure: true }]);
    const page = await ctx.newPage();
    page.on("pageerror", e => errors.push(String(e)));
    await page.route("**/*", async route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname;
      const json = (body, status = 200) => route.fulfill({ json: body, status });
      if (tv) reads.push(req.method() + " " + url.href);
      if (!tv && url.origin === edge) {
        const reply = json => route.fulfill({ json, headers: {
          "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true"
        } });
        if (path === "/api/screens" && req.method() === "GET") {
          return reply({ showing: null, screens: [{ target: "lounge", name: "Lounge", on: true }] });
        }
        if (req.method() === "POST" && path === (sent.length ? "/api/screens/place" : "/api/screens/show")) {
          sent.push(JSON.parse(req.postData()).url);
          return reply({ showing: "lounge" });
        }
      }
      if (req.method() !== "GET" || url.origin !== origin) {
        errors.push(req.method() + " " + url.href);
        return route.abort();
      }
      if (path === "/ui") return route.fulfill({ contentType: "text/html", body: read("index.html"),
        headers: { "Content-Security-Policy": tv ? tvPolicy : policy } });
      if (path === "/ui/profile-seal.js") return route.fulfill({ contentType: "text/javascript", body: seal });
      if (/^\/ui\/(ui\.css|(ui|place|theme|palettes)\.js)$/.test(path)) return route.fulfill({
        contentType: path.endsWith(".js") ? "text/javascript" : "text/css", body: read(path.slice(4))
      });
      if (path === "/api/auth/me") return json({ can_sign_in: true, signed_in: !tv || signedIn });
      if (path === "/ui/api/runs") return json({ visibility: "per-initiator", runs: tv ? runs.slice(0, 2) : runs });
      const row = runs.find(r => path.startsWith("/ui/api/runs/" + r.name));
      if (!row) return json({}, 404);
      if (tv && deny) return json({}, 401);
      if (path.endsWith("/usage")) return json({ calls: [] });
      if (path.endsWith("/events")) {
        const after = Number(url.searchParams.get("after"));
        const part = events.slice(after, after + 200);
        return json({ events: part, last: part.at(-1)?.seq ?? after });
      }
      if (tv && hold && row === runs[0]) await hold;
      return json({ run: { ...row, ticket: 42, revision: tv && mismatch ? 99 : row.revision } });
    });
    return page;
  }
  const phone = await openPage(false), tv = await openPage(true);
  const move = url => tv.evaluate(value => location.assign(value), url);
  const latest = () => sent.at(-1) || "";
  const selected = seq => tv.evaluate(n => document.querySelector("#inspector .ev")?.dataset.seq === String(n), seq);
  const click = selector => phone.evaluate(s => document.querySelector(s).click(), selector);
  await phone.goto(origin + "/ui?private=omit#draft");
  await until(() => phone.evaluate(() => document.querySelector("#me").shadowRoot && document.querySelector("#timeline") !== null));
  // Shift+Enter is the seal's keyboard equivalent of holding the profile button.
  await phone.evaluate(() => document.querySelector("#me").shadowRoot.querySelector("button")
    .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true })));
  await until(() => phone.evaluate(() => {
    const tv = Array.from(document.body.children).map(n => n.shadowRoot?.querySelector('[role="dialog"] button')).find(Boolean);
    if (!tv || !tv.textContent.includes("Lounge")) return false;
    tv.click();
    return true;
  }));
  await until(() => latest().includes(runs[0].name));
  const first = latest();
  await tv.goto(origin + "/ui?tv=1#styx-follow=" + "x".repeat(32));
  await until(() => tv.evaluate(() => document.querySelector("#run").textContent.includes("Waiting")));
  assert.ok(!reads.some(r => r.includes("/runs/")));
  await move(first);
  await until(() => tv.evaluate(() => document.querySelector(".rh-title")?.textContent.includes("revision 3")));
  await click('.run-item[data-name="' + runs[1].name + '"]');
  await until(() => phone.evaluate(() => document.querySelectorAll("ol.events .ev").length === 203));
  await click('[data-range="60000"]');
  await click('ol.events [data-seq="201"] button');
  await until(() => latest().includes("seq=201"));
  const second = latest();
  assert.match(second, /rev=2&at=1700000200000&seq=201&range=60000$/);
  await move(second);
  await until(() => selected(201)); // same timestamp as 202, on the second page
  assert.equal(await tv.evaluate(() => document.querySelector("#pb-slider").value), "200000");
  await click("#pb-next");
  await until(() => latest().includes("seq=202"));
  await move(latest());
  await until(() => selected(202));
  await phone.evaluate(() => {
    const slider = document.querySelector("#pb-slider");
    slider.value = "15321";
    slider.dispatchEvent(new Event("input"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
  await until(() => latest().includes("at=1700000015321") && !latest().includes("seq="));
  await move(latest());
  await until(() => tv.evaluate(() => document.querySelector("#pb-slider").value === "15321" && document.querySelector("#inspector").hidden));
  await click("#pb-live");
  await until(() => !latest().includes("at="));
  await move(latest());
  await until(() => tv.evaluate(() => document.querySelector("#inspector").hidden && document.querySelector("#pb-live").disabled));
  await click("#replay-run");
  const count = sent.length;
  await until(() => sent.length >= count + 2);
  await click("#pb-play");
  const paused = await phone.evaluate(() => Number(document.querySelector("#pb-slider").value));
  await until(() => Math.abs(Number(new URLSearchParams(new URL(latest()).hash.slice(1)).get("at")) - start - paused) <= 1);
  await move(latest());
  await until(() => tv.evaluate(() => document.querySelector("#pb-status").textContent === "Viewing recorded history"));
  assert.equal(await phone.evaluate(() => location.search + location.hash), "?private=omit#draft");
  assert.ok(sent.every(s => s.startsWith(origin + "/ui?tv=1#on=1") && s.split("#")[1].length <= 200 && !/private|draft|fixture/.test(s)));

  // Finish a slow response after the member has already selected a different run.
  let release;
  hold = new Promise(resolve => { release = resolve; });
  const before = reads.length;
  await move(first);
  await until(() => reads.slice(before).some(r => r.endsWith(runs[0].name)));
  await move(second);
  await until(() => selected(201));
  release();
  hold = null;
  await sleep(160);
  assert.ok(await selected(201));

  for (const url of [first + "&action=run", second.replace("rev=2", "rev=3"), first.replace(runs[0].name, runs[2].name)]) {
    const count = reads.length;
    await move(url);
    await until(() => tv.evaluate(() => !document.querySelector(".rh-title") && !document.querySelector("#run").textContent.includes("Loading")));
    assert.ok(!reads.slice(count).some(r => r.includes("/runs/")));
  }
  assert.ok(!reads.some(r => r.includes(runs[2].name)));
  mismatch = true;
  const prior = reads.length;
  await move(first);
  await until(() => reads.slice(prior).some(r => r.endsWith(runs[0].name)));
  await until(() => tv.evaluate(() => document.querySelector("#run").textContent.includes("unavailable")));
  mismatch = false;
  signedIn = false;
  const gated = reads.length;
  await tv.goto(second.replace("/ui?", "/ui?signin=test&"));
  await until(() => tv.evaluate(() => !document.querySelector("#signin").hidden));
  const back = await tv.evaluate(() => new URL(document.querySelector("#signin").href).searchParams.get("return_to"));
  assert.equal(back, "/ui?tv=1&resume=1");
  assert.ok(!reads.slice(gated).some(r => r.includes("/ui/api/")));
  signedIn = true;
  await tv.goto(origin + back);
  await until(() => selected(201));
  deny = true;
  await move(first);
  await until(() => tv.evaluate(() => !document.querySelector("#signin").hidden && !document.querySelector("#timeline")));
  assert.ok(reads.every(r => r.startsWith("GET " + origin + "/") && !r.includes("profile-seal") && !r.includes("logout")));
  assert.deepEqual(errors, []);
});
