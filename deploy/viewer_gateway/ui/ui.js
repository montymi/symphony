// Symphony run viewer. Every value from the API goes into the page with textContent, never as markup.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const usd = (micro) => "$" + (Number(micro) / 1e6).toFixed(2);
  const usd4 = (micro) => "$" + (Number(micro) / 1e6).toFixed(4);
  const num = (n) => Number(n ?? 0).toLocaleString("en-US");
  const short = (v, n) => { const t = String(v ?? ""); return t.length > n ? t.slice(0, n) + "…" : t; };
  const span = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? s + "s" : s < 3600 ? Math.floor(s / 60) + "m " + String(s % 60).padStart(2, "0") + "s" : Math.floor(s / 3600) + "h " + String(Math.floor((s % 3600) / 60)).padStart(2, "0") + "m"; };
  const ago = (ms) => { const s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 90 ? s + "s ago" : s < 5400 ? Math.round(s / 60) + "m ago" : s < 172800 ? Math.round(s / 3600) + "h ago" : Math.round(s / 86400) + "d ago"; };
  const parse = (d) => { if (typeof d !== "string") return d ?? {}; try { return JSON.parse(d); } catch { return d; } };

  // One timezone for every time on the page: UTC or the viewer's own. Remembered between visits.
  let tz = "utc"; try { if (localStorage.getItem("symphony.tz") === "local") tz = "local"; } catch {}
  const clock = (ms) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, ...(tz === "utc" ? { timeZone: "UTC" } : {}) }).format(ms);
  const zoneName = () => tz === "utc" ? "UTC" : (new Intl.DateTimeFormat("en-GB", { timeZoneName: "short" }).formatToParts(Date.now()).find((p) => p.type === "timeZoneName") || { value: "local" }).value;

  const ACTIVE = ["running", "starting", "reserved", "stopping"];
  let current = null, last = 0, timer = null, runsTimer = null, tick = null;
  let trace = [], meta = null, usage = null, listed = new Map(), expanded = null;

  async function get(path) {
    const r = await fetch(path, { credentials: "same-origin", headers: { Accept: "application/json" } });
    if (r.status === 401 || r.status === 403) { showGate(r.status === 403 ? "You are signed in, but not permitted here." : null); throw new Error("auth"); }
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }
  function link(text, ok) { const s = $("link"); s.textContent = text; s.className = "link " + (ok ? "ok" : "bad"); }
  function showGate(message) {
    $("viewer").hidden = true; $("gate").hidden = false; $("signout-form").hidden = true; $("visibility").hidden = true;
    $("gate-note").textContent = message || "Sign in to see Symphony's runs.";
    $("signin").hidden = message !== null && message !== undefined;
    clearTimeout(timer); clearTimeout(runsTimer); clearInterval(tick); link("signed out", false);
  }
  function showViewer() { $("gate").hidden = true; $("viewer").hidden = false; $("signout-form").hidden = false; }

  // What a finished run says about how it ended. A run that is still going has no outcome yet.
  function verdict(r) {
    if (ACTIVE.includes(r.state)) return { cls: "live", text: r.state };
    if (r.pr) return { cls: "good", text: "delivered" };
    if (r.outcome === "failed" || r.outcome_code) return { cls: "bad", text: "failed" + (r.outcome_code ? " · " + r.outcome_code : "") + (r.outcome_detail ? " (" + r.outcome_detail + ")" : "") };
    if (r.outcome) return { cls: "good", text: r.outcome };
    return { cls: "idle", text: r.state };
  }

  // ---- the run list ------------------------------------------------------------------------------------
  async function loadRuns() {
    try {
      const { runs, visibility, review, legacy_unassigned } = await get("/ui/api/runs");
      showViewer(); link("connected", true);
      const vis = $("visibility"); vis.hidden = false;
      vis.textContent = visibility === "per-initiator"
        ? (review ? "Admin review: all runs. " + num(legacy_unassigned ?? 0) + " legacy runs have no assigned initiator." : "Your runs. Symphony admins can review all run history.")
        : "Shared runs. All admitted viewers can see this history.";
      listed = new Map(runs.map((r) => [r.name, r]));
      const nav = $("runs"); nav.replaceChildren(el("h2", "rail-title", "Runs"));
      if (!runs.length) nav.append(el("p", "empty", "No runs yet."));
      const groups = new Map();
      for (const r of runs) { if (!groups.has(r.ticket_id)) groups.set(r.ticket_id, []); groups.get(r.ticket_id).push(r); }
      if (expanded === null && runs.length) expanded = runs[0].ticket_id;
      for (const [ticket, rs] of groups) {
        rs.sort((a, b) => b.updated_at - a.updated_at);
        const open_ = ticket === expanded, live = rs.some((r) => ACTIVE.includes(r.state));
        const group = el("section", "group" + (open_ ? " open" : ""));
        const head = el("button", "group-head"); head.type = "button"; head.setAttribute("aria-expanded", String(open_));
        head.append(el("span", "g-title", "Ticket #" + ticket), el("span", "g-sub", rs.length + (rs.length === 1 ? " run" : " runs") + " · " + usd(rs.reduce((n, r) => n + Number(r.charged_microdollars ?? 0), 0))));
        if (live) head.prepend(el("span", "dot live", ""));
        head.addEventListener("click", () => { expanded = expanded === ticket ? null : ticket; loadRunsNow(); });
        group.append(head);
        if (open_) {
          const list = el("ol", "run-list");
          for (const r of rs) {
            const v = verdict(r), li = el("li"), b = el("button", "run-item" + (r.name === current ? " active" : "")); b.type = "button"; b.dataset.name = r.name;
            b.append(el("span", "dot " + v.cls, ""), el("span", "ri-title", "revision " + r.revision), el("span", "ri-verdict " + v.cls, v.text),
              el("span", "ri-meta", ago(r.updated_at) + " · " + usd(r.charged_microdollars ?? 0) + " · " + num(r.model_calls) + " calls"));
            b.addEventListener("click", () => open(r.name, true));
            li.append(b); list.append(li);
          }
          group.append(list);
        }
        nav.append(group);
      }
      if (!current && runs.length) open(runs[0].name);
    } catch (e) { if (e.message !== "auth") link("unavailable", false); }
    runsTimer = setTimeout(loadRuns, 10000);
  }
  function loadRunsNow() { clearTimeout(runsTimer); loadRuns(); }

  // ---- one run -------------------------------------------------------------------------------------------
  async function open(name, byTap) {
    current = name; last = 0; trace = []; meta = null; usage = null; clearTimeout(timer); clearInterval(tick);
    const pane = $("run"); pane.replaceChildren(el("p", "empty", "Loading…"));
    for (const b of document.querySelectorAll(".run-item")) b.classList.toggle("active", b.dataset.name === name);
    await refresh(true);
    tick = setInterval(drawLive, 1000);
    if (byTap && window.matchMedia && window.matchMedia("(max-width:899px)").matches) pane.scrollIntoView({ block: "start" });
  }

  function skeleton(name) {
    const pane = $("run");
    const head = el("header", "run-head");
    const title = el("div", "rh-title"); title.append(el("h2", "", ""), el("span", "pill", ""));
    const sub = el("p", "rh-sub", ""); sub.id = "rh-sub";
    const side = el("div", "rh-actions"); side.append(replayButton(name));
    head.append(title, sub, side);
    const metrics = el("div", "metrics"); metrics.id = "metrics";
    const cols = el("div", "cols");
    const feed = el("section", "feed");
    const fh = el("div", "feed-head"); fh.append(el("h3", "", "Events · newest first"), filters());
    feed.append(fh, el("ol", "events hide-reads"));
    const side2 = el("aside", "side");
    const calls = el("details", "calls-box"); calls.append(el("summary", "", "Model calls"), el("div", "", ""));
    calls.querySelector("div").id = "usage";
    side2.append(calls);
    cols.append(feed, side2);
    pane.replaceChildren(head, metrics, el("h3", "sec", "Timeline"), timelineBox(), cols);
    if (meta?.run?.ownership === "legacy-unassigned") pane.append(el("p", "empty", "Legacy run: no initiator has been assigned. Available to admins for review."));
  }

  // Show or hide kinds of event without redrawing them: a class on the list does it.
  function filters() {
    const box = el("div", "chips"), defs = [["reads", "Reads"], ["requests", "Requests"], ["problems", "Problems only"]];
    for (const [key, label] of defs) {
      const b = el("button", "chip", label); b.type = "button"; b.dataset.key = key;
      const list = () => $("run").querySelector("ol.events");
      const on = () => key === "problems" ? list().classList.contains("only-problems") : !list().classList.contains("hide-" + key);
      const paint = () => b.classList.toggle("on", on());
      b.addEventListener("click", () => { const l = list(); if (key === "problems") l.classList.toggle("only-problems"); else l.classList.toggle("hide-" + key); paint(); });
      setTimeout(paint, 0);
      box.append(b);
    }
    return box;
  }

  async function refresh(first) {
    if (!current) return;
    const name = current;
    try {
      const [m, u, ev] = await Promise.all([get(`/ui/api/runs/${name}`), get(`/ui/api/runs/${name}/usage`), get(`/ui/api/runs/${name}/events?after=${first ? 0 : last}&limit=200`)]);
      if (name !== current) return;
      meta = m; usage = u;
      if (first) skeleton(name);
      const list = $("run").querySelector("ol.events");
      // Newest on top: each batch is laid down oldest to newest, each at the top, so nothing needs scrolling.
      for (const e of ev.events) { trace.push(e); const li = drawEvent(e); if (!first) li.classList.add("fresh"); list.prepend(li); }
      last = ev.last;
      drawHead(); drawMetrics(); drawUsage($("usage"), u); drawTimeline();
      timer = setTimeout(() => refresh(false), ev.events.length === 200 ? 300 : ACTIVE.includes(m.run.state) ? 2500 : 8000);
    } catch (e) { if (e.message !== "auth") link("unavailable", false); timer = setTimeout(() => refresh(false), 8000); }
  }

  function drawHead() {
    const r = meta.run, row = listed.get(r.name) || {}, v = verdict({ ...row, state: r.state });
    const pane = $("run");
    pane.querySelector(".rh-title h2").textContent = "Ticket #" + r.ticket + " · revision " + r.revision;
    const pill = pane.querySelector(".pill"); pill.textContent = v.text; pill.className = "pill " + v.cls;
    drawLive();
  }
  // What changes every second without a request: elapsed time, how long it has been quiet.
  function drawLive() {
    const sub = $("rh-sub"); if (!sub || !meta || !trace.length) return;
    const r = meta.run, live = ACTIVE.includes(r.state), first = Number(trace[0].at), lastAt = Number(trace[trace.length - 1].at);
    const quiet = Date.now() - lastAt, bits = [];
    bits.push("started " + clock(first) + " " + zoneName());
    bits.push((live ? "running " : "ran ") + span((live ? Date.now() : lastAt) - first));
    if (live) bits.push("last event " + span(quiet) + " ago" + (quiet > 120000 ? " (the model may be thinking)" : ""));
    if (live && r.expires_at) bits.push("expires in " + span(Number(r.expires_at) - Date.now()));
    sub.textContent = bits.join(" · ");
    const q = $("m-quiet"); if (q) { q.textContent = live ? span(quiet) : "—"; q.parentNode.classList.toggle("warn", live && quiet > 120000); }
  }

  function metric(id, label, value, sub, bar) {
    const m = el("div", "metric"); m.append(el("div", "m-label", label), el("div", "m-value", value));
    if (id) m.querySelector(".m-value").id = id;
    if (sub) m.append(el("div", "m-sub", sub));
    if (bar != null) { const b = el("div", "m-bar"), f = el("div", "m-fill"); f.style.setProperty("--w", Math.max(0, Math.min(100, bar)) + "%"); b.append(f); m.append(b); }
    return m;
  }
  function drawMetrics() {
    const box = $("metrics"), t = (usage && usage.totals) || {}, row = listed.get(current) || {};
    const calls = Number(t.calls ?? 0), left = row.calls_left, budget = row.remaining_microdollars != null ? Number(t.charged ?? 0) + Number(t.remainingMicrodollars ?? row.remaining_microdollars) : null;
    const reads = trace.filter((e) => e.kind === "repo.read").length;
    const hidden = Number(t.reasoning ?? 0);
    box.replaceChildren(
      metric("", "Model calls", num(calls) + (left != null ? " of " + num(calls + Number(left)) : ""), calls ? "avg " + span((trace.filter((e) => e.kind === "model.response").reduce((n, e) => n + Number(parse(e.data).latencyMs || 0), 0)) / Math.max(1, calls)) + " per call" : "", left != null ? (calls / Math.max(1, calls + Number(left))) * 100 : null),
      metric("", "Spend", usd(t.charged ?? 0), budget != null ? "of " + usd(budget) : "no budget", budget ? (Number(t.charged ?? 0) / budget) * 100 : null),
      metric("", "Output tokens", num(t.completion ?? 0), hidden ? num(hidden) + " reasoning" : "prompt " + num(t.prompt ?? 0) + " · cached " + num(t.cached ?? 0)),
      metric("", "Repository reads", num(reads), ""),
      metric("m-quiet", "Quiet for", "—", "since the last event"));
    drawLive();
  }

  function replayButton(name) {
    const b = el("button", "replay", "Replay"); b.type = "button";
    b.addEventListener("click", async () => {
      b.disabled = true; clearTimeout(timer);
      try {
        const all = []; let after = 0;
        for (let i = 0; i < 40; i++) { const ev = await get(`/ui/api/runs/${name}/events?after=${after}&limit=200`); all.push(...ev.events); after = ev.last; if (ev.events.length < 200) break; }
        if (name !== current) return;
        const list = $("run").querySelector("ol.events"); list.replaceChildren(); trace = [];
        const quick = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        for (const e of all) { trace.push(e); list.prepend(drawEvent(e)); drawTimeline(); if (!quick) await new Promise((r) => setTimeout(r, 120)); if (name !== current) return; }
        last = after;
      } catch (e) { if (e.message !== "auth") link("unavailable", false); }
      finally { b.disabled = false; if (name === current) timer = setTimeout(() => refresh(false), 3000); }
    });
    return b;
  }

  function drawUsage(box, u) {
    box.replaceChildren();
    const calls = u.calls || [];
    if (!calls.length) { box.append(el("p", "empty", "No model calls yet.")); return; }
    const wrap = el("div", "table-wrap"), tbl = el("table", "calls"), head = el("tr");
    for (const h of ["#", "prompt", "out", "$", "time"]) head.append(el("th", "", h));
    tbl.append(head);
    const slowest = Math.max(...calls.map((c) => Number(c.latency_ms ?? 0)));
    for (const c of calls.slice().reverse().slice(0, 120)) {
      const r = el("tr", Number(c.latency_ms ?? 0) === slowest && slowest > 60000 ? "slow" : "");
      for (const v of [c.call_no, num(c.prompt_tokens), num(c.completion_tokens), usd4(c.charged_microdollars ?? 0), span(Number(c.latency_ms ?? 0))]) r.append(el("td", "", String(v)));
      tbl.append(r);
    }
    wrap.append(tbl); box.append(wrap);
  }

  // ---- one event ------------------------------------------------------------------------------------------
  function callLine(c) {
    const row = el("div", "tc");
    row.append(el("span", "tc-name", String(c.name ?? "?")));
    let target = c.path ?? "";
    if (!target && typeof c.args === "string") { const a = parse(c.args); target = typeof a === "object" ? (a.file_path ?? a.path ?? a.pattern ?? "") : ""; }
    if (target) row.append(el("span", "tc-path", String(target)));
    if (c.edit) row.append(el("span", "tc-note", "edit " + num(c.edit.oldLength ?? 0) + " → " + num(c.edit.newLength ?? 0) + " chars"));
    if (c.file) row.append(el("span", "tc-note", "new file " + num(c.file.length ?? c.file.contentLength ?? 0) + " chars"));
    return row;
  }
  const problem = (m) => m.role === "tool" && /^(Error|Refused)/.test(m.preview || "");

  function describe(kind, d) {
    const body = el("div", "ev-body");
    let label = kind, text = "", bad = false;
    if (kind === "model.response") {
      label = "model"; const bits = ["call " + d.call];
      if (d.latencyMs != null) bits.push(span(d.latencyMs));
      if (d.usage) bits.push(num(d.usage.completion) + " out" + (d.usage.reasoning != null ? " (" + num(d.usage.reasoning) + " reasoning)" : ""));
      const calls = d.toolCalls || [];
      text = bits.join(" · ") + (calls.length ? " → " + calls.map((c) => c.name + (c.path ? " " + c.path.split("/").pop() : "")).join(", ").slice(0, 160) : d.finish ? " → " + d.finish : "");
      if (d.reasoning) { const det = el("details", "reasoning"); det.append(el("summary", "", "reasoning · " + num(d.reasoningLength ?? d.reasoning.length) + " chars" + ((d.reasoningLength ?? 0) > d.reasoning.length ? " (start shown)" : "")), el("pre", "reasoning-text", d.reasoning)); body.append(det); }
      else if ((d.usage?.completion ?? 0) > 2000) body.append(el("div", "note", num(d.usage.completion) + " output tokens; the provider returned no reasoning text"));
      if (d.content) body.append(el("div", "said", short(d.content, 1500)));
      for (const c of calls) body.append(callLine(c));
    } else if (kind === "model.request") {
      label = "request"; const fresh = d.new || [], errs = fresh.filter(problem);
      text = "call " + d.call + " · " + num(d.messages) + " messages · " + Math.round((d.bytes || 0) / 1024) + " KiB" + (errs.length ? " · " + errs.length + " refused" : "");
      bad = errs.length > 0;
      for (const m of fresh) {
        if (m.role === "tool") { const r = el("div", "tr" + (problem(m) ? " bad" : "")); r.append(el("span", "tr-role", "result"), el("span", "tr-text", short(m.preview, 300))); body.append(r); }
        else { for (const c of m.toolCalls || []) body.append(callLine(c)); if (m.preview) body.append(el("div", "said", short(m.preview, 600))); }
      }
    } else if (kind === "repo.read") { label = "read"; text = d.path || ""; }
    else if (kind === "repo.error" || kind === "model.error") { label = "error"; text = (d.path || "") + (d.stage ? " " + d.stage : ""); bad = true; }
    else if (kind === "run.outcome") { label = "outcome"; text = (d.outcome || "") + (d.code ? " · " + d.code : "") + (d.detail ? " (" + d.detail + ")" : "") + (d.retained ? " · lock retained" : "") + (d.released ? " · claim released" : ""); bad = d.outcome === "failed"; }
    else if (kind === "trace.truncated") { label = "trace"; text = "the trace reached its size limit; later events are not kept"; bad = true; }
    return { label, text, body, bad };
  }

  function drawEvent(e) {
    const kind = String(e.kind ?? ""), d = parse(e.data ?? e.detail ?? e.payload ?? {}), at = Number(e.at ?? e.ts ?? Date.now());
    const x = typeof d === "object" && d !== null ? describe(kind, d) : { label: kind, text: String(d), body: el("div", "ev-body"), bad: false };
    const li = el("li", "ev ev-" + kind.replace(/[^a-z]/g, "") + (x.bad ? " is-bad" : ""));
    li.dataset.at = String(at); li.dataset.seq = String(e.seq ?? "");
    const w = el("span", "when", clock(at)); w.dataset.at = String(at);
    const head = el("div", "ev-line"); head.append(w, el("span", "kind", x.label), el("span", "ev-text", x.text));
    li.append(head);
    if (x.body.childNodes.length) li.append(x.body);
    const raw = el("details", "raw"); raw.append(el("summary", "", "JSON"), el("pre", "", typeof d === "string" ? d : JSON.stringify(d, null, 2)));
    li.append(raw);
    return li;
  }

  // ---- the timeline ------------------------------------------------------------------------------------------
  // The run laid out in time: a bar per model call (how long the model took before it answered), a tick per read,
  // a marker where the agent proposed an edit or a file, red where something was refused. Click a mark to jump to
  // its event. The axis follows the timezone toggle.
  function timelineBox() {
    const box = el("div", "timeline"); box.id = "timeline";
    const bar = el("div", "tl-bar");
    for (const [v, label] of [["utc", "UTC"], ["local", "Local"]]) {
      const b = el("button", "tz" + (tz === v ? " on" : ""), label); b.type = "button"; b.dataset.tz = v;
      b.addEventListener("click", () => { tz = v; try { localStorage.setItem("symphony.tz", v); } catch {} for (const x of document.querySelectorAll("button.tz")) x.classList.toggle("on", x.dataset.tz === tz); for (const w of document.querySelectorAll(".ev .when")) w.textContent = clock(Number(w.dataset.at)); drawTimeline(); drawLive(); });
      bar.append(b);
    }
    bar.append(el("span", "tl-note", ""));
    box.append(bar, el("div", "tl-svg"), el("div", "tl-legend", "bars: model calls (length = time to answer) · ticks: reads · ◆ proposed edit or file · red: refused"));
    return box;
  }
  function drawTimeline() {
    const box = $("timeline"); if (!box || !trace.length) return;
    const NS = "http://www.w3.org/2000/svg", W = 1000, H = 150;
    const t0 = Math.min(...trace.map((e) => Number(e.at) - (parse(e.data).latencyMs || 0)));
    const running = meta && ACTIVE.includes(meta.run.state);
    const t1 = Math.max(running ? Date.now() : 0, ...trace.map((e) => Number(e.at)));
    const x = (t) => 6 + ((t - t0) / Math.max(1, t1 - t0)) * (W - 12);
    const mk = (tag, attrs, text) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (text) { const t = document.createElementNS(NS, "title"); t.textContent = text; n.append(t); } return n; };
    const svg = mk("svg", { viewBox: `0 0 ${W} ${H}`, class: "tl", role: "img", "aria-label": "Run timeline" });
    const go = (seq) => { const li = document.querySelector(`.ev[data-seq="${seq}"]`); if (li) { li.scrollIntoView({ block: "center" }); li.classList.add("flash"); setTimeout(() => li.classList.remove("flash"), 1200); } };
    for (let i = 0; i <= 5; i++) { const t = t0 + ((t1 - t0) * i) / 5, px = x(t); svg.append(mk("line", { x1: px, x2: px, y1: 18, y2: 118, class: "grid" }), mk("text", { x: Math.min(W - 30, Math.max(30, px)), y: 140, class: "axis", "text-anchor": "middle" }, clock(t))); }
    const lane = { model: 28, read: 82, prop: 100 };
    for (const e of trace) {
      const d = parse(e.data), at = Number(e.at), seq = e.seq;
      if (e.kind === "model.response") {
        const lat = d.latencyMs || 0, a = x(at - lat), b = Math.max(a + 1.5, x(at));
        const r = mk("rect", { x: a, y: lane.model, width: b - a, height: 36, class: "mcall" + (lat > 60000 ? " slow" : "") }, `call ${d.call} · ${span(lat)} · ${num(d.usage?.completion ?? 0)} out` + (d.usage?.reasoning != null ? ` (${num(d.usage.reasoning)} reasoning)` : ""));
        r.addEventListener("click", () => go(seq)); svg.append(r);
        for (const c of d.toolCalls || []) if (c.name === "propose_edit" || c.name === "propose_new_file") { const m = mk("path", { d: `M${b} ${lane.prop - 7} l6 7 l-6 7 l-6 -7 z`, class: "prop" }, `${c.name} ${c.path ?? ""}`); m.addEventListener("click", () => go(seq)); svg.append(m); }
      } else if (e.kind === "repo.read") {
        svg.append(mk("line", { x1: x(at), x2: x(at), y1: lane.read - 8, y2: lane.read + 8, class: "read" }, `read ${d.path ?? ""}`));
      } else if (e.kind === "model.error" || e.kind === "repo.error" || e.kind === "run.outcome") {
        const m = mk("circle", { cx: x(at), cy: 70, r: 5, class: "bad" }, e.kind + (d.code ? " " + d.code : "")); m.addEventListener("click", () => go(seq)); svg.append(m);
      } else if (e.kind === "model.request") {
        for (const m of d.new || []) if (problem(m)) svg.append(mk("circle", { cx: x(at), cy: 70, r: 3.5, class: "bad" }, "refused: " + String(m.preview).slice(0, 80)));
      }
    }
    box.querySelector(".tl-svg").replaceChildren(svg);
    box.querySelector(".tl-note").textContent = `${zoneName()} · ${span(t1 - t0)} elapsed${running ? " · live" : ""} · ${trace.length} events`;
  }

  (async () => {
    try {
      const me = await (await fetch("/api/auth/me", { credentials: "same-origin" })).json();
      if (!me.can_sign_in) return showGate("Sign-in is not available yet. Try again in a minute.");
      if (!me.signed_in) return showGate(null);
      loadRuns();
    } catch { showGate("Sign-in is not available yet. Try again in a minute."); }
  })();
})();
