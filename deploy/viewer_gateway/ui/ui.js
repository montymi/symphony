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
  let current = null, last = 0, timer = null, runsTimer = null, tick = null, ticks = 0;
  let trace = [], meta = null, usage = null, listed = new Map(), expanded, selected = null, range = 0, announced = "";

  // The codes the controller records, in words. The code itself stays on the page, small, for anyone who needs to search for it.
  const REASONS = {
    validation_failed: "the checks never started", validation_refused: "the checks were refused", validation_check_failed: "a check failed",
    validation_commit_mismatch: "the commit did not match", validation_cleanup_failed: "the check sandbox did not stop cleanly",
    worker_patch_budget: "it ran out of room for edits", worker_broker_unreachable: "it lost contact with the broker",
    worker_tool_refused: "it asked for a file it may not touch", worker_broker_refused: "the broker refused a request", worker_broker_error: "the broker or the model failed",
    worker_agent_failed: "the agent stopped without a result", worker_result_too_large: "the result was too large", worker_failed: "the worker failed",
    worker_import_failed: "the worker could not start", worker_config_invalid: "the worker was misconfigured", worker_envelope_invalid: "the worker's input was invalid",
    proposal_invalid: "the proposed edits were invalid", dispatch_failed: "the run could not start or finish",
  };
  const why = (code) => REASONS[code] || String(code || "").replace(/_/g, " ");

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
  const announce = (text) => { if (text && text !== announced) { announced = text; const a = $("announce"); if (a) a.textContent = text; } };

  // How a run ended, said once in words. Shape and text carry the state as well as colour: ✕ failed, ✓ delivered, ● running.
  function verdict(r) {
    if (ACTIVE.includes(r.state)) return { cls: "live", glyph: "●", word: "Running", reason: "", code: "" };
    if (r.pr) return { cls: "good", glyph: "✓", word: "Delivered", reason: "", code: "" };
    if (r.outcome === "failed" || r.outcome_code) {
      const code = r.outcome_code ? r.outcome_code + (r.outcome_detail ? " (" + r.outcome_detail + ")" : "") : "";
      return { cls: "bad", glyph: "✕", word: "Failed", reason: r.outcome_code ? why(r.outcome_code) : "", code };
    }
    if (r.outcome) return { cls: "good", glyph: "✓", word: r.outcome[0].toUpperCase() + r.outcome.slice(1), reason: "", code: "" };
    return { cls: "idle", glyph: "○", word: "Stopped", reason: "", code: "" };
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
      renderRuns();
      if (!current && runs.length) open(runs[0].name);
    } catch (e) { if (e.message !== "auth") link("unavailable", false); }
    runsTimer = setTimeout(loadRuns, 10000);
  }
  // undefined = initial view; null = the viewer explicitly collapsed every ticket.
  function renderRuns() {
    const nav = $("runs"), runs = [...listed.values()];
    const scroll = nav.scrollTop;
    const focus = nav.contains(document.activeElement) ? document.activeElement.dataset : null;
    nav.replaceChildren(el("h2", "rail-title", "Runs"));
    if (!runs.length) nav.append(el("p", "empty", "No runs yet."));
    const groups = new Map();
    for (const r of runs) { if (!groups.has(r.ticket_id)) groups.set(r.ticket_id, []); groups.get(r.ticket_id).push(r); }
    if (expanded === undefined && runs.length) expanded = runs[0].ticket_id;
    for (const [ticket, rs] of groups) {
      rs.sort((a, b) => b.updated_at - a.updated_at);
      const open_ = ticket === expanded, live = rs.some((r) => ACTIVE.includes(r.state));
      const group = el("section", "group" + (open_ ? " open" : ""));
      const head = el("button", "group-head"); head.type = "button"; head.dataset.ticket = String(ticket);
      head.setAttribute("aria-expanded", String(open_)); head.setAttribute("aria-controls", "runs-ticket-" + ticket);
      head.append(el("span", "g-title", "Ticket #" + ticket), el("span", "g-sub", rs.length + (rs.length === 1 ? " run" : " runs") + " · " + usd(rs.reduce((n, r) => n + Number(r.charged_microdollars ?? 0), 0))));
      if (live) head.prepend(el("span", "glyph live", "●"));
      head.addEventListener("click", () => { expanded = open_ ? null : ticket; renderRuns(); });
      group.append(head);
      const list = el("ol", "run-list"); list.id = "runs-ticket-" + ticket; list.hidden = !open_;
      if (open_) {
        for (const r of rs) {
          const v = verdict(r), li = el("li"), b = el("button", "run-item" + (r.name === current ? " active" : "")); b.type = "button"; b.dataset.name = r.name;
          if (r.name === current) b.setAttribute("aria-current", "true");
          b.append(el("span", "glyph " + v.cls, v.glyph), el("span", "ri-title", "Revision " + r.revision), el("span", "ri-verdict " + v.cls, v.word),
            el("span", "ri-meta", ago(r.updated_at) + " · " + usd(r.charged_microdollars ?? 0) + " · " + num(r.model_calls) + " calls"));
          b.addEventListener("click", () => open(r.name, true));
          li.append(b); list.append(li);
        }
      }
      group.append(list); nav.append(group);
    }
    // Replacing the live list must not steal keyboard focus or reset the history scroll.
    if (focus) {
      const target = [...nav.querySelectorAll("button")].find((b) =>
        (focus.ticket !== undefined && b.dataset.ticket === focus.ticket) || (focus.name !== undefined && b.dataset.name === focus.name));
      if (target) target.focus({ preventScroll: true });
    }
    nav.scrollTop = scroll;
  }

  // ---- one run -------------------------------------------------------------------------------------------
  async function open(name, byTap) {
    current = name; last = 0; trace = []; meta = null; usage = null; selected = null; range = 0; announced = "";
    clearTimeout(timer); clearInterval(tick);
    const pane = $("run"); pane.replaceChildren(el("p", "empty", "Loading…"));
    for (const b of document.querySelectorAll(".run-item")) {
      const active = b.dataset.name === name;
      b.classList.toggle("active", active);
      if (active) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
    }
    await refresh(true);
    tick = setInterval(() => { ticks++; drawLive(); if (ticks % 5 === 0 && meta && ACTIVE.includes(meta.run.state)) drawTimeline(); }, 1000);
    if (byTap && window.matchMedia && window.matchMedia("(max-width:1099px)").matches) pane.scrollIntoView({ block: "start" });
  }

  function skeleton(name) {
    const pane = $("run");
    const head = el("header", "run-head");
    const title = el("div", "rh-title"); title.append(el("h2", "", ""), el("span", "pill", ""), el("span", "code", ""));
    const sub = el("p", "rh-sub", ""); sub.id = "rh-sub";
    const side = el("div", "rh-actions"); side.append(replayButton(name));
    head.append(title, sub, side);
    const metrics = el("div", "metrics"); metrics.id = "metrics";
    // Left: the timeline and whatever is selected on it. Right: the events, newest first, scrolling on their own.
    const left = el("div", "left");
    left.append(el("h3", "sec", "Run timeline"), timelineBox(), inspectorBox());
    const calls = el("details", "calls-box"); calls.append(el("summary", "", "Calls and cost"), el("div", "", "")); calls.querySelector("div").id = "usage";
    left.append(calls);
    const feed = el("section", "feed");
    const fh = el("div", "feed-head"); fh.append(el("h3", "", "Events, newest first"), filters());
    feed.append(fh, el("ol", "events hide-reads"));
    const work = el("div", "work"); work.append(left, feed);
    pane.replaceChildren(head, metrics, work);
    if (meta?.run?.ownership === "legacy-unassigned") pane.append(el("p", "empty", "Legacy run: no initiator has been assigned. Available to admins for review."));
  }

  // Show or hide kinds of event without redrawing them: a class on the list does it. Each chip says whether it is on.
  function filters() {
    const box = el("div", "chips"), defs = [["reads", "Show file reads", true], ["requests", "Show requests", true], ["problems", "Problems only", false]];
    for (const [key, label, inverse] of defs) {
      const b = el("button", "chip", label); b.type = "button";
      const list = () => $("run").querySelector("ol.events");
      const on = () => key === "problems" ? list().classList.contains("only-problems") : !list().classList.contains("hide-" + key);
      const paint = () => { const v = on(); b.classList.toggle("on", v); b.setAttribute("aria-pressed", String(v)); b.textContent = (v ? "✓ " : "") + label; };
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
    const r = meta.run, row = listed.get(r.name) || {};
    const outcome = [...trace].reverse().find((e) => e.kind === "run.outcome"), od = outcome ? parse(outcome.data) : {};
    const v = verdict({ ...row, state: r.state, outcome: od.outcome ?? row.outcome, outcome_code: od.code ?? row.outcome_code, outcome_detail: od.detail ?? row.outcome_detail });
    const pane = $("run");
    pane.querySelector(".rh-title h2").textContent = "Ticket #" + r.ticket + " · revision " + r.revision;
    const pill = pane.querySelector(".pill"); pill.className = "pill " + v.cls; pill.textContent = v.glyph + " " + v.word + (v.reason ? ": " + v.reason : "");
    pane.querySelector(".rh-title .code").textContent = v.code;
    announce(v.word + (v.reason ? ": " + v.reason : "") + ". Ticket " + r.ticket + " revision " + r.revision + ".");
    drawLive();
  }
  // What changes every second without a request: elapsed time, how long it has been quiet.
  function drawLive() {
    const sub = $("rh-sub"); if (!sub || !meta || !trace.length) return;
    const r = meta.run, live = ACTIVE.includes(r.state), first = Number(trace[0].at), lastAt = Number(trace[trace.length - 1].at);
    const quiet = Date.now() - lastAt, bits = [];
    bits.push("Started " + clock(first) + " " + zoneName());
    bits.push((live ? "running for " : "ran for ") + span((live ? Date.now() : lastAt) - first));
    if (live && r.expires_at) bits.push("expires in " + span(Number(r.expires_at) - Date.now()));
    let text = bits.join(" · ") + ".";
    if (live && quiet > 120000) text += " No event for " + span(quiet) + ". The model may still be working.";
    sub.textContent = text;
    const q = $("m-quiet"); if (q) { q.textContent = live ? span(quiet) : ago(lastAt).replace(" ago", ""); q.parentNode.classList.toggle("warn", live && quiet > 120000); }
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
    const hidden = Number(t.reasoning ?? 0), live = meta && ACTIVE.includes(meta.run.state);
    const modelMs = trace.filter((e) => e.kind === "model.response").reduce((n, e) => n + Number(parse(e.data).latencyMs || 0), 0);
    box.replaceChildren(
      metric("", "Model calls", num(calls) + (left != null ? " of " + num(calls + Number(left)) : ""), calls ? "average " + span(modelMs / Math.max(1, calls)) + " per call" : "", left != null ? (calls / Math.max(1, calls + Number(left))) * 100 : null),
      metric("", "Spend", usd(t.charged ?? 0), budget != null ? "of " + usd(budget) : "no budget set", budget ? (Number(t.charged ?? 0) / budget) * 100 : null),
      metric("", "Tokens written", num(t.completion ?? 0), hidden ? num(hidden) + " of them reasoning" : "read " + num(t.prompt ?? 0) + " · cached " + num(t.cached ?? 0)),
      metric("", "Files read", num(reads), ""),
      metric("m-quiet", live ? "Since last event" : "Ended", "—", live ? "" : "ago"));
    drawLive();
  }

  function replayButton(name) {
    const b = el("button", "replay", "Replay run"); b.type = "button";
    b.addEventListener("click", async () => {
      b.disabled = true; clearTimeout(timer);
      try {
        const all = []; let after = 0;
        for (let i = 0; i < 40; i++) { const ev = await get(`/ui/api/runs/${name}/events?after=${after}&limit=200`); all.push(...ev.events); after = ev.last; if (ev.events.length < 200) break; }
        if (name !== current) return;
        const list = $("run").querySelector("ol.events"); list.replaceChildren(); trace = []; selected = null;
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
    for (const h of ["Call", "Read", "Wrote", "Cost", "Took"]) head.append(el("th", "", h));
    tbl.append(head);
    const slowest = Math.max(...calls.map((c) => Number(c.latency_ms ?? 0)));
    for (const c of calls.slice().reverse().slice(0, 120)) {
      const r = el("tr", Number(c.latency_ms ?? 0) === slowest && slowest > 60000 ? "slow" : "");
      for (const v of [c.call_no, num(c.prompt_tokens), num(c.completion_tokens), usd4(c.charged_microdollars ?? 0), span(Number(c.latency_ms ?? 0))]) r.append(el("td", "", String(v)));
      tbl.append(r);
    }
    wrap.append(tbl); box.append(wrap);
  }


  // ---- Markdown ----------------------------------------------------------------------------------------------
  // A small, safe renderer for the model's reasoning and replies: headings, paragraphs, **bold**, *italic*, `code`, fenced code,
  // lists, quotes and rules. It builds DOM nodes from the text, so raw HTML in the text is shown as text, and a link is shown as its
  // words and address, never made clickable.
  function inlineMd(parent, text) {
    const re = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\*[^*\s][^*\n]*\*)|(\b_[^_\s][^_\n]*_\b)|(\[[^\]\n]+\]\([^)\s]+\))/g;
    let i = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > i) parent.append(document.createTextNode(text.slice(i, m.index)));
      const t = m[0];
      if (m[1]) parent.append(el("code", "md-ic", t.slice(1, -1)));
      else if (m[2]) parent.append(el("strong", "", t.slice(2, -2)));
      else if (m[3] || m[4]) parent.append(el("em", "", t.slice(1, -1)));
      else { const k = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(t); parent.append(document.createTextNode(k[1] + " (" + k[2] + ")")); }
      i = m.index + t.length;
    }
    if (i < text.length) parent.append(document.createTextNode(text.slice(i)));
  }
  const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const BLOCK_START = /^(\s*)(`{3,}|~{3,}|#{1,6}\s|[-*+]\s|\d+[.)]\s|>|(-{3,}|\*{3,}|_{3,})\s*$)/;
  function markdown(text) {
    const root = el("div", "md"), lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^\s*$/.test(line)) { i++; continue; }
      let m;
      if ((m = /^\s*(`{3,}|~{3,})/.exec(line))) {
        const mark = m[1][0], n = m[1].length, buf = []; i++;
        while (i < lines.length && !new RegExp("^\\s*" + (mark === "`" ? "`" : "~") + "{" + n + ",}\\s*$").test(lines[i])) buf.push(lines[i++]);
        i++;
        const pre = el("pre", "md-code"); pre.append(el("code", "", buf.join("\n"))); root.append(pre); continue;
      }
      if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) { const h = el("h" + Math.min(6, m[1].length + 3), "md-h"); inlineMd(h, m[2]); root.append(h); i++; continue; }
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { root.append(el("hr", "md-hr")); i++; continue; }
      if (/^\s*>/.test(line)) {
        const buf = []; while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ""));
        const q = el("blockquote", "md-quote"); inlineMd(q, buf.join("\n")); root.append(q); continue;
      }
      if (ITEM.test(line)) {
        const list = el(/\d/.test(ITEM.exec(line)[2]) ? "ol" : "ul", "md-list");
        while (i < lines.length && (m = ITEM.exec(lines[i]))) {
          const li = el("li"); inlineMd(li, m[3]); i++;
          while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !ITEM.test(lines[i])) { li.append(document.createTextNode(" ")); inlineMd(li, lines[i].trim()); i++; }
          list.append(li);
        }
        root.append(list); continue;
      }
      const buf = [];
      while (i < lines.length && !/^\s*$/.test(lines[i]) && (buf.length === 0 || !BLOCK_START.test(lines[i]))) buf.push(lines[i++]);
      const p = el("p", "md-p"); inlineMd(p, buf.join("\n")); root.append(p);
    }
    return root;
  }

  // ---- one event ------------------------------------------------------------------------------------------
  function callLine(c) {
    const row = el("div", "tc");
    row.append(el("span", "tc-name", String(c.name ?? "?")));
    let target = c.path ?? "";
    if (!target && typeof c.args === "string") { const a = parse(c.args); target = typeof a === "object" ? (a.file_path ?? a.path ?? a.pattern ?? "") : ""; }
    if (target) row.append(el("span", "tc-path", String(target)));
    if (c.edit) row.append(el("span", "tc-note", "edit " + num(c.edit.oldLength ?? 0) + " → " + num(c.edit.newLength ?? 0) + " characters"));
    if (c.file) row.append(el("span", "tc-note", "new file, " + num(c.file.length ?? c.file.contentLength ?? 0) + " characters"));
    return row;
  }
  const problem = (m) => m.role === "tool" && /^(Error|Refused)/.test(m.preview || "");
  const fileName = (p) => String(p || "").split("/").pop();

  // Long text is clamped to a few lines, with a button to read the rest.
  function clamped(text, rich) {
    const wrap = el("div", "said-wrap"), t = el("div", "said clamp"); if (rich) t.append(markdown(text)); else t.textContent = text; wrap.append(t);
    if (text.length > 360 || text.split("\n").length > 6) {
      const b = el("button", "more", "Show all"); b.type = "button"; b.setAttribute("aria-expanded", "false");
      b.addEventListener("click", () => { const open_ = t.classList.toggle("clamp") === false; b.textContent = open_ ? "Show less" : "Show all"; b.setAttribute("aria-expanded", String(open_)); });
      wrap.append(b);
    } else t.classList.remove("clamp");
    return wrap;
  }

  // The model's reasoning, shown as Markdown. The event carries a preview; the complete text is kept beside it and fetched when
  // this is opened, so a long reasoning never makes the event list heavy.
  function reasoningBlock(d, seq) {
    const total = d.reasoningLength ?? d.reasoning.length, clippedPreview = total > d.reasoning.length;
    const det = el("details", "reasoning"), body = el("div", "reasoning-text");
    det.append(el("summary", "", "Reasoning · " + num(total) + " characters" + (clippedPreview && !d.reasoningFull ? " (only the first " + num(d.reasoning.length) + " were kept)" : "")), body);
    let loaded = false;
    det.addEventListener("toggle", async () => {
      if (!det.open || loaded) return;
      loaded = true;
      body.replaceChildren(markdown(d.reasoning));
      if (clippedPreview && d.reasoningFull && current && seq != null) {
        const note = el("p", "note", "Loading all " + num(total) + " characters…"); body.append(note);
        try { const r = await get(`/ui/api/runs/${current}/events/${seq}/reasoning`); body.replaceChildren(markdown(r.text)); }
        catch (e) { note.textContent = "The rest could not be loaded. Showing the first " + num(d.reasoning.length) + " characters."; loaded = false; }
      }
    });
    return det;
  }

  function describe(kind, d, seq) {
    const body = el("div", "ev-body");
    let label = kind, text = "", bad = false;
    if (kind === "model.response") {
      const calls = d.toolCalls || [], closing = d.finish === "stop" && !calls.length && d.content;
      label = closing ? "closing report" : "reply";
      const bits = ["Call " + d.call];
      if (d.latencyMs != null) bits.push("replied in " + span(d.latencyMs));
      if (d.usage) bits.push(num(d.usage.completion) + " tokens" + (d.usage.reasoning != null ? " (" + num(d.usage.reasoning) + " reasoning)" : ""));
      bits.push(calls.length ? "asked for " + calls.map((c) => c.name + (c.path ? " " + fileName(c.path) : "")).join(", ").slice(0, 150) : d.finish === "stop" ? "ended its turn" : d.finish || "");
      text = bits.filter(Boolean).join(" · ");
      if (d.reasoning) body.append(reasoningBlock(d, seq));
      else if ((d.usage?.completion ?? 0) > 2000) body.append(el("div", "note", "The provider sent no reasoning text for these " + num(d.usage.completion) + " tokens."));
      if (d.content) body.append(clamped(d.content, true));
      for (const c of calls) body.append(callLine(c));
    } else if (kind === "model.request") {
      label = "sent"; const fresh = d.new || [], errs = fresh.filter(problem);
      text = "Call " + d.call + " · " + num(d.messages) + " messages · " + Math.round((d.bytes || 0) / 1024) + " KiB" + (errs.length ? " · " + errs.length + " refused" : "");
      bad = errs.length > 0;
      for (const m of fresh) {
        if (m.role === "tool") { const r = el("div", "tr" + (problem(m) ? " bad" : "")); r.append(el("span", "tr-role", problem(m) ? "✕ refused" : "result"), el("span", "tr-text", short(m.preview, 300))); body.append(r); }
        else { for (const c of m.toolCalls || []) body.append(callLine(c)); if (m.preview) body.append(clamped(short(m.preview, 600))); }
      }
    } else if (kind === "repo.read") { label = "file read"; text = d.path || ""; }
    else if (kind === "repo.error" || kind === "model.error") { label = "error"; text = (d.path || "") + (d.stage ? " " + d.stage : ""); bad = true; }
    else if (kind === "run.outcome") {
      label = "result"; bad = d.outcome === "failed";
      text = (bad ? "Failed" : d.outcome || "Ended") + (d.code ? ": " + why(d.code) + "." : ".") + (d.detail ? " Stopped at: " + d.detail + "." : "") + (d.retained ? " The dispatch lock was kept." : "") + (d.released ? " The claim was given back." : "");
      if (d.code) body.append(el("div", "note", d.code + (d.detail ? " (" + d.detail + ")" : "")));
    } else if (kind === "trace.truncated") { label = "trace"; text = "The trace reached its size limit; later events are not kept."; bad = true; }
    return { label, text, body, bad };
  }

  function drawEvent(e, inspector) {
    const kind = String(e.kind ?? ""), d = parse(e.data ?? e.detail ?? e.payload ?? {}), at = Number(e.at ?? e.ts ?? Date.now());
    const x = typeof d === "object" && d !== null ? describe(kind, d, e.seq) : { label: kind, text: String(d), body: el("div", "ev-body"), bad: false };
    const li = el(inspector ? "div" : "li", "ev ev-" + kind.replace(/[^a-z]/g, "") + (x.bad ? " is-bad" : "") + (!inspector && selected === e.seq ? " sel" : ""));
    li.dataset.at = String(at); li.dataset.seq = String(e.seq ?? "");
    const w = el("span", "when", clock(at)); w.dataset.at = String(at);
    const head = el(inspector ? "div" : "button", "ev-line"); if (!inspector) { head.type = "button"; head.setAttribute("aria-label", "Show details: " + x.label + " " + x.text); head.addEventListener("click", () => select(e.seq)); }
    head.append(w, el("span", "kind", (x.bad ? "✕ " : "") + x.label), el("span", "ev-text", x.text));
    li.append(head);
    if (inspector) {
      if (x.body.childNodes.length) li.append(x.body);
      const raw = el("details", "raw"); raw.append(el("summary", "", "Raw data"), el("pre", "", typeof d === "string" ? d : JSON.stringify(d, null, 2)));
      li.append(raw);
    } else if (x.body.childNodes.length && (kind === "run.outcome" || kind === "model.response")) li.append(x.body);
    return li;
  }

  // ---- the timeline ------------------------------------------------------------------------------------------
  // A time axis along the top with its labels, one named lane for each kind of thing (the model, files read, edits,
  // problems), the stretch between calls shaded when it is long, a "now" line while the run is live, and range
  // presets. Selecting a mark shows that event in the inspector beside it; the page does not move.
  const SELECTABLE = ["model.response", "run.outcome", "model.error", "repo.error"];
  function timelineBox() {
    const box = el("div", "timeline"); box.id = "timeline";
    const bar = el("div", "tl-bar");
    const rg = el("div", "seg"); rg.setAttribute("role", "group"); rg.setAttribute("aria-label", "Range");
    for (const [ms, label] of [[0, "Whole run"], [300000, "Last 5 min"], [60000, "Last 1 min"]]) {
      const b = el("button", "tz" + (range === ms ? " on" : ""), label); b.type = "button"; b.dataset.range = String(ms); b.setAttribute("aria-pressed", String(range === ms));
      b.addEventListener("click", () => { range = ms; for (const x of box.querySelectorAll("button[data-range]")) { const on = Number(x.dataset.range) === range; x.classList.toggle("on", on); x.setAttribute("aria-pressed", String(on)); } drawTimeline(); });
      rg.append(b);
    }
    const tzg = el("div", "seg"); tzg.setAttribute("role", "group"); tzg.setAttribute("aria-label", "Times shown in");
    tzg.append(el("span", "seg-label", "Times:"));
    for (const [v, label] of [["utc", "UTC"], ["local", "Local"]]) {
      const b = el("button", "tz" + (tz === v ? " on" : ""), label); b.type = "button"; b.dataset.tz = v; b.setAttribute("aria-pressed", String(tz === v));
      b.addEventListener("click", () => { tz = v; try { localStorage.setItem("symphony.tz", v); } catch {} for (const x of document.querySelectorAll("button[data-tz]")) { x.classList.toggle("on", x.dataset.tz === tz); x.setAttribute("aria-pressed", String(x.dataset.tz === tz)); } for (const w of document.querySelectorAll(".ev .when")) w.textContent = clock(Number(w.dataset.at)); drawTimeline(); drawLive(); });
      tzg.append(b);
    }
    bar.append(rg, tzg);
    box.append(bar, el("div", "tl-svg"), el("p", "tl-sum", ""));
    if (typeof ResizeObserver === "function") new ResizeObserver(() => drawTimeline()).observe(box);
    return box;
  }

  function drawTimeline() {
    const box = $("timeline"); if (!box || !trace.length) return;
    const NS = "http://www.w3.org/2000/svg", wrap = box.querySelector(".tl-svg");
    const W = Math.max(360, Math.floor(wrap.clientWidth || 1000)), GUT = W < 520 ? 66 : 96, H = 214, L = GUT + 4, R = W - 10;
    const first = Math.min(...trace.map((e) => Number(e.at) - (parse(e.data).latencyMs || 0)));
    const running = !!meta && ACTIVE.includes(meta.run.state), now = Date.now();
    const end = Math.max(running ? now : 0, ...trace.map((e) => Number(e.at)));
    const t0 = range ? Math.max(first, end - range) : first, t1 = end;
    const x = (t) => L + ((Math.min(Math.max(t, t0), t1) - t0) / Math.max(1, t1 - t0)) * (R - L);
    const mk = (tag, attrs, text) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); if (text !== undefined) n.textContent = text; return n; };
    const tip = (node, text) => { const t = document.createElementNS(NS, "title"); t.textContent = text; node.append(t); return node; };
    const svg = mk("svg", { viewBox: `0 0 ${W} ${H}`, width: String(W), height: String(H), class: "tl", role: "group", "aria-label": "Run timeline" });
    const lanes = { model: [44, 84, "Model"], read: [96, 118, "Files read"], edit: [130, 152, "Edits"], bad: [164, 186, "Problems"] };
    // lane names and rules
    for (const [, [y0, y1, name]] of Object.entries(lanes)) svg.append(mk("rect", { x: L, y: y0, width: R - L, height: y1 - y0, class: "lane" }), mk("text", { x: 4, y: (y0 + y1) / 2 + 4, class: "lane-name" }, name));
    // the time axis: labelled ticks along the top, each with the time and how far into the run it is
    const n = Math.max(3, Math.min(8, Math.floor((R - L) / 150)));
    for (let i = 0; i <= n; i++) {
      const t = t0 + ((t1 - t0) * i) / n, px = x(t), anchor = i === 0 ? "start" : i === n ? "end" : "middle";
      svg.append(mk("line", { x1: px, x2: px, y1: 34, y2: 190, class: "grid" }),
        mk("text", { x: px, y: 14, class: "axis", "text-anchor": anchor }, clock(t)),
        mk("text", { x: px, y: 28, class: "axis2", "text-anchor": anchor }, "+" + span(t - first)));
    }
    // the stretches with no model call, when they are long enough to matter
    const spans = trace.filter((e) => e.kind === "model.response").map((e) => [Number(e.at) - (parse(e.data).latencyMs || 0), Number(e.at)]).sort((a, b) => a[0] - b[0]);
    let cursor = first;
    for (const [a, b] of spans) { if (a - cursor > 5000 && a > t0 && cursor < t1) svg.append(tip(mk("rect", { x: x(cursor), y: lanes.model[0], width: Math.max(1, x(a) - x(cursor)), height: lanes.model[1] - lanes.model[0], class: "gap" }), "No model call for " + span(a - cursor))); cursor = Math.max(cursor, b); }
    if (running && now - cursor > 5000) svg.append(tip(mk("rect", { x: x(cursor), y: lanes.model[0], width: Math.max(1, x(now) - x(cursor)), height: lanes.model[1] - lanes.model[0], class: "gap" }), "No model call for " + span(now - cursor)));
    const marks = [], mark = (node, e, name) => { node.setAttribute("tabindex", "0"); node.setAttribute("role", "button"); node.setAttribute("aria-label", name); if (selected === e.seq) node.classList.add("sel"); node.addEventListener("click", () => select(e.seq)); node.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); select(e.seq); } else if (ev.key === "ArrowRight") { ev.preventDefault(); step(e.seq, 1); } else if (ev.key === "ArrowLeft") { ev.preventDefault(); step(e.seq, -1); } }); svg.append(node); marks.push(node); };
    let modelMs = 0;
    for (const e of trace) {
      const d = parse(e.data), at = Number(e.at);
      if (e.kind === "model.response") {
        const lat = d.latencyMs || 0, a = x(at - lat), b = x(at); modelMs += lat;
        if (at < t0) continue;
        const w = Math.max(2, b - a - 1), slow = lat > 60000;
        const name = `Call ${d.call}, replied in ${span(lat)}, ${num(d.usage?.completion ?? 0)} tokens`;
        const r = tip(mk("rect", { x: a, y: lanes.model[0] + 2, width: w, height: lanes.model[1] - lanes.model[0] - 4, class: "mcall" + (slow ? " slow" : "") }), name + (d.usage?.reasoning != null ? ` (${num(d.usage.reasoning)} reasoning)` : ""));
        mark(r, e, name);
        if (w > 86) svg.append(mk("text", { x: a + 6, y: (lanes.model[0] + lanes.model[1]) / 2 + 4, class: "bar-label" }, `#${d.call} · ${span(lat)}`));
        else if (w > 30) svg.append(mk("text", { x: a + 4, y: (lanes.model[0] + lanes.model[1]) / 2 + 4, class: "bar-label" }, `#${d.call}`));
        for (const c of d.toolCalls || []) if (c.name === "propose_edit" || c.name === "propose_new_file") { const cy = (lanes.edit[0] + lanes.edit[1]) / 2, m = tip(mk("path", { d: `M${b} ${cy - 8} l7 8 l-7 8 l-7 -8 z`, class: "prop" }), `${c.name} ${c.path ?? ""}`); mark(m, e, `${c.name === "propose_edit" ? "Edit" : "New file"}: ${fileName(c.path)}, in call ${d.call}`); }
      } else if (e.kind === "repo.read") {
        if (at >= t0) svg.append(tip(mk("line", { x1: x(at), x2: x(at), y1: lanes.read[0] + 3, y2: lanes.read[1] - 3, class: "read" }), `Read ${d.path ?? ""}`));
      } else if (e.kind === "model.error" || e.kind === "repo.error" || e.kind === "run.outcome") {
        if (at >= t0) mark(tip(mk("text", { x: x(at), y: (lanes.bad[0] + lanes.bad[1]) / 2 + 6, class: "x", "text-anchor": "middle" }, "✕"), e.kind + (d.code ? " " + d.code : "")), e, e.kind === "run.outcome" ? "Result: " + (d.outcome || "ended") : "Error: " + e.kind);
      } else if (e.kind === "model.request") {
        for (const m of d.new || []) if (problem(m) && at >= t0) svg.append(tip(mk("text", { x: x(at), y: (lanes.bad[0] + lanes.bad[1]) / 2 + 6, class: "x", "text-anchor": "middle" }, "✕"), "Refused: " + String(m.preview).slice(0, 90)));
      }
    }
    if (running) svg.append(mk("line", { x1: x(now), x2: x(now), y1: 34, y2: 190, class: "now" }), mk("text", { x: Math.min(x(now), R - 4), y: 205, class: "now-label", "text-anchor": "end" }, "now"));
    wrap.replaceChildren(svg);
    const busy = Math.min(modelMs, end - first), pct = Math.round((busy / Math.max(1, end - first)) * 100);
    box.querySelector(".tl-sum").textContent = `${zoneName()} · ${span(end - first)} in all · the model was working for ${span(busy)} (${pct}%) · ${trace.length} events${running ? " · live" : ""}`;
  }

  // ---- what is selected --------------------------------------------------------------------------------------
  function inspectorBox() {
    const box = el("section", "inspector"); box.id = "inspector"; box.hidden = true; box.setAttribute("aria-label", "Selected event");
    return box;
  }
  function select(seq) {
    selected = seq;
    const e = trace.find((x) => x.seq === seq), box = $("inspector"); if (!e || !box) return;
    const bar = el("div", "insp-bar"), title = el("h3", "", "Selected event");
    const btn = (label, aria, fn) => { const b = el("button", "insp-btn", label); b.type = "button"; b.setAttribute("aria-label", aria); b.addEventListener("click", fn); return b; };
    bar.append(title, btn("◀", "Previous event", () => step(seq, -1)), btn("▶", "Next event", () => step(seq, 1)), btn("Close", "Close the selected event", () => deselect()));
    box.replaceChildren(bar, drawEvent(e, true)); box.hidden = false;
    for (const n of document.querySelectorAll("#run .sel")) n.classList.remove("sel");
    const li = document.querySelector(`ol.events .ev[data-seq="${seq}"]`); if (li) li.classList.add("sel");
    drawTimeline();
  }
  function deselect() { selected = null; const box = $("inspector"); if (box) { box.hidden = true; box.replaceChildren(); } for (const n of document.querySelectorAll("#run .sel")) n.classList.remove("sel"); drawTimeline(); }
  function step(seq, dir) {
    const list = trace.filter((e) => SELECTABLE.includes(e.kind)), i = list.findIndex((e) => e.seq === seq);
    const next = list[Math.min(list.length - 1, Math.max(0, (i < 0 ? 0 : i) + dir))]; if (next) select(next.seq);
  }
  document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && selected !== null) deselect(); });

  (async () => {
    try {
      const me = await (await fetch("/api/auth/me", { credentials: "same-origin" })).json();
      if (!me.can_sign_in) return showGate("Sign-in is not available yet. Try again in a minute.");
      if (!me.signed_in) return showGate(null);
      loadRuns();
    } catch { showGate("Sign-in is not available yet. Try again in a minute."); }
  })();
})();
