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
    $("gate-note").textContent = message || "Sign in to see Symphony's runs.";
    $("signin").hidden = message !== null && message !== undefined;
    clearTimeout(timer); clearTimeout(runsTimer); link("signed out", false);
  }
  function showViewer() { $("gate").hidden = true; $("viewer").hidden = false; $("signout-form").hidden = false; }

  async function loadRuns() {
    try {
      const { runs } = await get("/ui/api/runs");
      showViewer(); link("connected", true);
      const nav = $("runs"); nav.replaceChildren();
      if (!runs.length) nav.append(el("p", "empty", "No runs yet."));
      for (const r of runs) {
        const b = el("button", "run-item" + (r.name === current ? " active" : ""));
        b.type = "button";
        b.append(el("span", "t", "#" + r.ticket_id + " rev " + r.revision), el("span", "s st-" + String(r.state).replace(/[^a-z]/g, ""), r.state),
          el("span", "m", ago(r.updated_at) + " · " + usd(r.charged_microdollars ?? 0) + " spent · " + (r.remaining_microdollars == null ? "no budget" : usd(r.remaining_microdollars) + " left")));
        b.addEventListener("click", () => open(r.name));
        nav.append(b);
      }
      if (!current && runs.length) open(runs[0].name);
    } catch (e) { if (e.message !== "auth") link("unavailable", false); }
    runsTimer = setTimeout(loadRuns, 10000);
  }

  async function open(name) {
    current = name; last = 0; clearTimeout(timer);
    const pane = $("run"); pane.replaceChildren(el("p", "empty", "Loading…"));
    for (const b of document.querySelectorAll(".run-item")) b.classList.remove("active");
    await refresh(true);
  }

  async function refresh(first) {
    if (!current) return;
    const name = current;
    try {
      const [meta, usage, ev] = await Promise.all([get(`/ui/api/runs/${name}`), get(`/ui/api/runs/${name}/usage`), get(`/ui/api/runs/${name}/events?after=${first ? 0 : last}&limit=200`)]);
      if (name !== current) return;
      const pane = $("run");
      if (first) { pane.replaceChildren(el("h2", "", "#" + meta.run.ticket + " revision " + meta.run.revision), el("p", "state", meta.run.state), el("div", "", ""), el("h3", "", "Events"), el("ol", "events")); pane.children[2].id = "usage"; }
      drawUsage($("usage"), usage);
      const list = pane.querySelector("ol.events");
      pane.querySelector(".state").textContent = meta.run.state;
      for (const e of ev.events) list.append(drawEvent(e));
      last = ev.last;
      timer = setTimeout(() => refresh(false), ev.events.length === 200 ? 300 : 3000);
    } catch (e) { if (e.message !== "auth") link("unavailable", false); timer = setTimeout(() => refresh(false), 8000); }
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

  function drawEvent(e) {
    const li = el("li", "ev ev-" + String(e.kind || "").replace(/[^a-z]/g, ""));
    const when = new Date(e.at ?? e.ts ?? Date.now()).toISOString().slice(11, 19);
    li.append(el("span", "when", when), el("span", "kind", String(e.kind ?? "")));
    const body = e.data ?? e.detail ?? e.payload ?? {};
    li.append(el("span", "what", typeof body === "string" ? body : JSON.stringify(body).slice(0, 2000)));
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
