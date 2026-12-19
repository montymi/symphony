// Symphony run viewer. Every value from the API goes into the page with textContent, never as markup.
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const usd = (micro) => "$" + (Number(micro) / 1e6).toFixed(4);
  const num = (n) => Number(n).toLocaleString("en-US");
  const ago = (ms) => { const s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 90 ? s + "s ago" : s < 5400 ? Math.round(s / 60) + "m ago" : Math.round(s / 3600) + "h ago"; };
  let current = null, last = 0, timer = null, runsTimer = null;

  async function get(path) {
    const r = await fetch(path, { credentials: "same-origin", headers: { Accept: "application/json" } });
    if (r.status === 401 || r.status === 403) { showGate(r.status === 403 ? "You are signed in, but not permitted here." : null); throw new Error("auth"); }
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }
  function link(text, ok) { const s = $("link"); s.textContent = text; s.className = "link " + (ok ? "ok" : "bad"); }
  function showGate(message) {
    $("viewer").hidden = true; $("gate").hidden = false; $("signout-form").hidden = true;
    $("visibility").hidden = true;
    $("gate-note").textContent = message || "Sign in to see Symphony's runs.";
    $("signin").hidden = message !== null && message !== undefined;
    clearTimeout(timer); clearTimeout(runsTimer); link("signed out", false);
  }
  function showViewer() { $("gate").hidden = true; $("viewer").hidden = false; $("signout-form").hidden = false; }

  // Tickets are albums, runs are tracks. The cover is a gradient from the ticket number: drawn, not fetched.
  const hue = (id) => (Number(id) * 47) % 360;
  let expanded = null;
  async function loadRuns() {
    try {
      const { runs, visibility, review, legacy_unassigned } = await get("/ui/api/runs");
      showViewer(); link("connected", true);
      $("visibility").hidden = false;
      $("visibility").textContent = visibility === "per-initiator"
        ? (review ? "Admin review: all runs. " + num(legacy_unassigned ?? 0) + " legacy runs have no assigned initiator."
          : "Your runs. Symphony admins can review all run history.")
        : "Shared runs. All admitted viewers can see this history.";
      const nav = $("runs"); nav.replaceChildren();
      if (!runs.length) nav.append(el("p", "empty", "No runs yet."));
      const albums = new Map();
      for (const r of runs) { if (!albums.has(r.ticket_id)) albums.set(r.ticket_id, []); albums.get(r.ticket_id).push(r); }
      if (expanded === null && runs.length) expanded = runs[0].ticket_id;
      for (const [ticket, tracks] of albums) {
        tracks.sort((x, y) => y.updated_at - x.updated_at);
        const open_ = ticket === expanded;
        const card = el("section", "album" + (open_ ? " open" : ""));
        const head = el("button", "sleeve"); head.type = "button"; head.setAttribute("aria-expanded", String(open_));
        const cover = el("span", "cover", "#" + ticket); cover.style.setProperty("--h", String(hue(ticket)));
        const spent = tracks.reduce((n, t) => n + Number(t.charged_microdollars ?? 0), 0);
        const running = tracks.some((t) => t.state === "running" || t.state === "starting");
        head.append(cover, el("span", "a-title", "Ticket " + ticket), el("span", "a-sub", tracks.length + (tracks.length === 1 ? " track" : " tracks") + " · " + usd(spent) + (running ? " · playing" : "")));
        head.addEventListener("click", () => { expanded = expanded === ticket ? null : ticket; loadRunsNow(); });
        card.append(head);
        if (open_) {
          const list = el("ol", "tracks");
          tracks.forEach((r, i) => {
            const li = el("li"); const b = el("button", "run-item" + (r.name === current ? " active" : "")); b.type = "button";
            b.append(el("span", "t", (i + 1) + ". rev " + r.revision), el("span", "s st-" + String(r.state).replace(/[^a-z]/g, ""), r.state),
              el("span", "m", ago(r.updated_at) + " · " + usd(r.charged_microdollars ?? 0) + " spent · " + (r.remaining_microdollars == null ? "no budget" : usd(r.remaining_microdollars) + " left")));
            b.addEventListener("click", () => open(r.name, true));
            li.append(b); list.append(li);
          });
          card.append(list);
        }
        nav.append(card);
      }
      if (!current && runs.length) open(runs[0].name);
    } catch (e) { if (e.message !== "auth") link("unavailable", false); }
    runsTimer = setTimeout(loadRuns, 10000);
  }
  function loadRunsNow() { clearTimeout(runsTimer); loadRuns(); }

  async function open(name, byTap) {
    current = name; last = 0; clearTimeout(timer);
    const pane = $("run"); pane.replaceChildren(el("p", "empty", "Loading…"));
    for (const b of document.querySelectorAll(".run-item")) b.classList.remove("active");
    await refresh(true);
    if (byTap && window.matchMedia && window.matchMedia("(max-width:899px)").matches) pane.scrollIntoView({ block: "start" });
  }

  async function refresh(first) {
    if (!current) return;
    const name = current;
    try {
      const [meta, usage, ev] = await Promise.all([get(`/ui/api/runs/${name}`), get(`/ui/api/runs/${name}/usage`), get(`/ui/api/runs/${name}/events?after=${first ? 0 : last}&limit=200`)]);
      if (name !== current) return;
      const pane = $("run");
      if (first) {
        pane.replaceChildren(el("h2", "", "#" + meta.run.ticket + " revision " + meta.run.revision), el("p", "state", meta.run.state), replayButton(name), el("div", "", ""), el("h3", "", "Events"), el("ol", "events")); pane.children[3].id = "usage";
        if (meta.run.ownership === "legacy-unassigned") pane.append(el("p", "empty", "Legacy run: no initiator has been assigned. Available to admins for review."));
      }
      drawUsage($("usage"), usage);
      const list = pane.querySelector("ol.events");
      pane.querySelector(".state").textContent = meta.run.state;
      for (const e of ev.events) list.append(drawEvent(e));
      last = ev.last;
      timer = setTimeout(() => refresh(false), ev.events.length === 200 ? 300 : 3000);
    } catch (e) { if (e.message !== "auth") link("unavailable", false); timer = setTimeout(() => refresh(false), 8000); }
  }

  // Replay: fetch the whole trace, clear the list, and lay the events back down in order.
  function replayButton(name) {
    const b = el("button", "replay", "Replay"); b.type = "button";
    b.addEventListener("click", async () => {
      b.disabled = true; clearTimeout(timer);
      try {
        const all = []; let after = 0;
        for (let i = 0; i < 40; i++) { const ev = await get(`/ui/api/runs/${name}/events?after=${after}&limit=200`); all.push(...ev.events); if (ev.events.length < 200) { after = ev.last; break; } after = ev.last; }
        if (name !== current) return;
        const list = $("run").querySelector("ol.events"); list.replaceChildren();
        const quick = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        for (const e of all) { list.append(drawEvent(e)); if (!quick) await new Promise((r) => setTimeout(r, 160)); if (name !== current) return; }
        last = after;
      } catch (e) { if (e.message !== "auth") link("unavailable", false); }
      finally { b.disabled = false; if (name === current) timer = setTimeout(() => refresh(false), 3000); }
    });
    return b;
  }

  function drawUsage(box, u) {
    box.replaceChildren();
    const t = u.totals || {};
    const row = el("dl", "totals");
    for (const [k, v] of [["calls", num(t.calls ?? 0)], ["prompt tokens", num(t.prompt ?? 0)], ["completion tokens", num(t.completion ?? 0)], ["cached", num(t.cached ?? 0)],
      ["charged", usd(t.charged ?? 0)], ["held (unsettled)", usd(t.heldMicrodollars ?? 0)], ["remaining", t.remainingMicrodollars == null ? "no budget" : usd(t.remainingMicrodollars)]]) row.append(el("dt", "", k), el("dd", "", v));
    box.append(el("h3", "", "Usage"), row);
    const calls = u.calls || [];
    if (!calls.length) return;
    const tbl = el("table", "calls"); const head = el("tr");
    for (const h of ["#", "prompt", "completion", "charged", "settled", "finish", "ms"]) head.append(el("th", "", h));
    tbl.append(head);
    calls.slice(-60).forEach((c, i) => { const r = el("tr"); for (const v of [i + 1, num(c.prompt_tokens ?? 0), num(c.completion_tokens ?? 0), usd(c.charged_microdollars ?? 0), c.settlement ?? "", c.finish_reason ?? "", c.latency_ms ?? ""]) r.append(el("td", "", String(v))); tbl.append(r); });
    box.append(tbl);
  }

  const parse = (d) => { if (typeof d !== "string") return d ?? {}; try { return JSON.parse(d); } catch { return d; } };
  const short = (v, n) => { const t = String(v ?? ""); return t.length > n ? t.slice(0, n) + "…" : t; };
  // A tool call's own arguments are a JSON string; show them as the few facts a reader wants.
  function callLine(c) {
    const row = el("div", "tc");
    row.append(el("span", "tc-name", String(c.name ?? "?")));
    let target = c.path ?? "";
    if (!target && typeof c.args === "string") { const a = parse(c.args); target = typeof a === "object" ? (a.file_path ?? a.path ?? a.pattern ?? "") : ""; }
    if (target) row.append(el("span", "tc-path", String(target)));
    if (c.edit) row.append(el("span", "tc-note", "edit " + num(c.edit.oldLength ?? 0) + " → " + num(c.edit.newLength ?? 0) + " chars"));
    if (c.file) row.append(el("span", "tc-note", "new file " + num(c.file.contentLength ?? 0) + " chars"));
    return row;
  }
  function drawBody(kind, d) {
    const box = el("div", "ev-body");
    if (kind === "model.response") {
      if (d.content) box.append(el("div", "said", short(d.content, 1500)));
      for (const c of d.toolCalls || []) box.append(callLine(c));
    } else if (kind === "model.request") {
      for (const m of d.new || []) {
        if (m.role === "tool") { const r = el("div", "tr" + (/^Error/.test(m.preview || "") ? " bad" : "")); r.append(el("span", "tr-role", "result"), el("span", "tr-text", short(m.preview, 240))); box.append(r); }
        else { for (const c of m.toolCalls || []) box.append(callLine(c)); if (m.preview) box.append(el("div", "said", short(m.preview, 600))); }
      }
    }
    return box;
  }
  function summary(kind, d) {
    if (typeof d !== "object" || d === null) return "";
    const bits = [];
    if (d.call != null) bits.push("call " + d.call);
    if (kind === "model.response") { if (d.finish) bits.push(d.finish); if (d.latencyMs != null) bits.push((d.latencyMs / 1000).toFixed(1) + "s"); if (d.usage) bits.push(num(d.usage.prompt) + " in · " + num(d.usage.completion) + " out"); }
    if (kind === "model.request") { if (d.messages != null) bits.push(d.messages + " messages"); if (d.bytes != null) bits.push(Math.round(d.bytes / 1024) + " KiB"); }
    return bits.join(" · ");
  }
  function drawEvent(e) {
    const kind = String(e.kind ?? "");
    const li = el("li", "ev ev-" + kind.replace(/[^a-z]/g, ""));
    const when = new Date(e.at ?? e.ts ?? Date.now()).toISOString().slice(11, 19);
    const d = parse(e.data ?? e.detail ?? e.payload ?? {});
    const main = el("div", "ev-main");
    main.append(el("div", "ev-sum", summary(kind, d)));
    if (typeof d === "object" && d !== null) main.append(drawBody(kind, d));
    const raw = el("details", "raw"); raw.append(el("summary", "", "JSON"), el("pre", "", typeof d === "string" ? d : JSON.stringify(d, null, 2)));
    main.append(raw);
    li.append(el("span", "when", when), el("span", "kind", kind), main);
    return li;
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
