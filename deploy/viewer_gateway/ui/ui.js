// Symphony run viewer. Every value from the API goes into the page with textContent, never as markup.
import { TV, keepForSignIn, publisher, readPlace, resumeDisplay } from "./place.js";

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
  let generation = 0, historyLoading = false, playable = [], recorded = null, playhead = null, playbackTimer = null, playbackSpeed = 8, timelineScale = null;

  const display = new URLSearchParams(location.search).has("tv");
  let requested = null, publish = null, admitted = false;

  // The TV never loads the seal. Even a stale styx_tv cookie would otherwise
  // start its automatic publisher before the first authenticated read.
  if (display) {
    resumeDisplay();
    document.body.dataset.tv = "1";
    document.body.dataset.view = "run";
    $("viewer").inert = true;
    $("runs").hidden = $("theme-btn").hidden = true;
    $("signout-form").remove();
    $("signin").href = "/api/auth/start?return_to=" + encodeURIComponent(TV + "&resume=1");
    window.addEventListener("hashchange", follow);
    window.addEventListener("styx:follow", (event) => {
      if (location.pathname + location.search !== TV) return;
      event.preventDefault();
      follow();
    });
  }

  function follow() {
    if (!admitted) {
      if (!$("signin").hidden) keepForSignIn();
      return;
    }
    requested = readPlace(location.hash);
    const row = requested && listed.get(requested.name);
    if (!row || row.revision !== requested.revision) {
      resetRun(null, requested ? "This run is unavailable." : "Waiting for a run…");
    } else if (row.name !== current) {
      open(row.name);
    } else if (meta) {
      applyPosition();
    }
  }

  // Never operate the player by clicking controls or starting a playback timer.
  // A position may arrive before its page of 200 events, or during a live poll.
  function applyPosition() {
    const { at, seq, range: windowMs } = requested;
    const changed = range !== windowMs;
    range = windowMs;
    const pending = (at !== null && (!recorded || at < recorded.start || at > recorded.end)) ||
      (seq !== null && !trace.some(e => e.seq === seq));
    if (pending) {
      if (playhead !== null || selected !== null) goLatest();
      $("pb-status").textContent = historyLoading ? "Loading recorded history…" : "Position unavailable";
      return;
    }
    if (at !== null) {
      // An explicit null keeps the inspector closed at this playhead.
      seek(at, seq);
    } else {
      if (playhead !== null) goLatest();
      setSelected(seq, true);
      paintPlayback();
    }
    if (changed) drawTimeline();
  }

  // The codes the controller records, in words. The code itself stays on the page, small, for anyone who needs to search for it.
  const REASONS = {
    validation_failed: "the checks never started", validation_refused: "the checks were refused", validation_check_failed: "a check failed",
    validation_commit_mismatch: "the commit did not match", validation_cleanup_failed: "the check sandbox did not stop cleanly",
    worker_patch_budget: "it ran out of room for edits", worker_broker_unreachable: "it lost contact with the broker",
    worker_tool_refused: "it asked for a file it may not touch", worker_broker_refused: "the broker refused a request", worker_broker_error: "the broker or the model failed",
    worker_agent_failed: "the agent stopped without a result", worker_result_too_large: "the result was too large", worker_failed: "the worker failed",
    worker_import_failed: "the worker could not start", worker_config_invalid: "the worker was misconfigured", worker_envelope_invalid: "the worker's input was invalid",
    proposal_invalid: "the proposed edits were invalid", dispatch_failed: "the run could not start or finish",
    contract_refused: "the result did not fit the ticket's spec rows", scope_needed: "it asked for more files",
    admission_statement_missing: "no signed approval was found", claim_released: "the claim was given back",
    // Which rule of the ticket's contract refused the run.
    spec_header: "the ticket's spec header or its three opening lines are malformed", spec_row: "a spec row is malformed",
    spec_base_stale: "the ticket pins a commit that is no longer the repository's head", graph_not_current: "Ariadne's index is not at the pinned commit",
    graph_context: "Ariadne's context for the ticket did not check out", spec_files_unapproved: "a spec row names a file that was not approved",
    parent_delivery: "the earlier delivery it builds on did not check out", parent_ticket: "the earlier ticket changed or left review",
    source_edit_before_red: "it changed a source file before its tests were seen to fail", edit_outside_spec: "it changed a file no spec row names",
    test_tag_missing: "a test file lacks its SPEC_B tag", test_tag_already_there: "a SPEC_B tag was already in the test file before the run",
    red_proof_invalid: "the carried proof of failing tests did not check out", red_never_recorded: "its tests were never seen to fail first",
    before_never_recorded: "the tests of the behavior it edits were never seen to pass on the old code", test_steps_missing: "a test does not carry its row's Given, When and Then",
    tests_changed_after_red: "it changed the tests after they were seen to fail", no_source_change: "it changed no source file",
  };
  const why = (code) => REASONS[code] || String(code || "").replace(/_/g, " ");
  // The phone shows one screen at a time, like a player: the library of runs, or the run that is playing.
  const phone = () => !!window.matchMedia && window.matchMedia("(max-width:699px)").matches;
  function show(view) { document.body.dataset.view = view; drawMini(); if (phone()) window.scrollTo(0, 0); }

  async function get(path) {
    const r = await fetch(path, { credentials: "same-origin", headers: { Accept: "application/json" } });
    if (r.status === 401 || r.status === 403) { showGate(r.status === 403 ? "You are signed in, but not permitted here." : null); throw new Error("auth"); }
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }
  function link(text, ok) { const s = $("link"); s.textContent = text; s.className = "link " + (ok ? "ok" : "bad"); }
  function showGate(message) {
    admitted = false;
    resetRun(null, "");
    listed.clear();
    $("runs").replaceChildren();
    $("mini")?.remove(); $("tabs")?.remove();
    $("viewer").hidden = true; $("gate").hidden = false;
    if (!display) $("signout-form").hidden = true;
    $("me").hidden = true; $("visibility").hidden = true;
    $("gate-note").textContent = message || "Sign in to see Symphony's runs.";
    $("signin").hidden = message !== null && message !== undefined;
    if (display) keepForSignIn();
    clearTimeout(runsTimer); link("signed out", false);
  }
  function showViewer() { $("gate").hidden = true; $("viewer").hidden = false; if (!display) $("signout-form").hidden = false; }
  const announce = (text) => { if (text && text !== announced) { announced = text; const a = $("announce"); if (a) a.textContent = text; } };

  // Cover art is drawn from the ticket number, so a ticket looks the same everywhere. Nothing is downloaded.
  const hue = (ticket) => String((Number(ticket) * 67 + 140) % 360);
  function art(ticket, cls) {
    const box = el("span", "art " + cls, "#" + ticket); box.setAttribute("aria-hidden", "true");
    box.style.setProperty("--h", hue(ticket));
    return box;
  }
  const ICONS = {
    home: "M3 11 12 3l9 8v10h-6v-6H9v6H3z",
    search: "M10.5 3a7.5 7.5 0 0 1 5.9 12.1l4.6 4.5-1.4 1.4-4.5-4.6A7.5 7.5 0 1 1 10.5 3zm0 2a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z",
    playing: "M4 9h3v12H4zm6.5-6h3v18h-3zM17 13h3v8h-3z",
    down: "M5 8.5 12 15.5l7-7 1.4 1.4L12 18.3 3.6 9.9z",
  };
  function icon(name) {
    const NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg"), path = document.createElementNS(NS, "path");
    svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("class", "icon"); svg.setAttribute("aria-hidden", "true");
    path.setAttribute("d", ICONS[name]); svg.append(path);
    return svg;
  }

  // How a run ended, said once in words. Shape and text carry the state as well as colour: ✕ failed, ✓ delivered, ● running.
  function verdict(r) {
    if (ACTIVE.includes(r.state)) return { cls: "live", glyph: "●", word: "Running", reason: "", code: "" };
    if (r.pr) return { cls: "good", glyph: "✓", word: "Delivered", reason: "", code: "" };
    if (r.outcome === "failed" || r.outcome_code) {
      const http = Number.isInteger(r.outcome_status) && r.outcome_status >= 400 && r.outcome_status <= 599 ? "HTTP " + r.outcome_status : "";
      const code = r.outcome_code ? r.outcome_code + (r.outcome_detail ? " (" + r.outcome_detail + (http ? ", " + http : "") + ")" : http ? " (" + http + ")" : "") : "";
      // The detail is the narrower cause when it is one this page knows in words.
      return { cls: "bad", glyph: "✕", word: "Failed", reason: REASONS[r.outcome_detail] || (r.outcome_code ? why(r.outcome_code) : ""), code };
    }
    if (r.outcome) return { cls: "good", glyph: "✓", word: r.outcome[0].toUpperCase() + r.outcome.slice(1), reason: "", code: "" };
    // The worker's sandbox stops before its work is checked and delivered. Until the claim's lease ends, a run
    // with no outcome yet is still in hand: say what is happening to it, not that it stopped.
    if (inHand(r)) return { cls: "live", glyph: "●", word: r.delivery === "writing" ? "Delivering" : "Checking", reason: "", code: "" };
    return { cls: "idle", glyph: "○", word: "Stopped", reason: "", code: "" };
  }
  const inHand = (r) => !r.pr && !r.outcome && !r.outcome_code && (r.checking === 1 || r.delivery === "writing") &&
    Number.isFinite(r.expires_at) && Date.now() < r.expires_at;

  // ---- the run list ------------------------------------------------------------------------------------
  async function loadRuns() {
    try {
      const { runs, visibility, review, legacy_unassigned } = await get("/ui/api/runs");
      if (!admitted) return;
      showViewer(); link(display ? "Following" : "connected", true);
      const vis = $("visibility"); vis.hidden = false;
      vis.textContent = visibility === "per-initiator"
        ? (review ? "Admin review: all runs. " + num(legacy_unassigned ?? 0) + " legacy runs have no assigned initiator." : "Your runs. Symphony admins can review all run history.")
        : "Shared runs. All admitted viewers can see this history.";
      listed = new Map(runs.map((r) => [r.name, r]));
      if (display) follow();
      else renderRuns();
      // A phone lands on the run, as before; the library is one tap back, with the mini-player under it.
      if (!display && !current && runs.length) { if (!document.body.dataset.view) document.body.dataset.view = "run"; open(runs[0].name); }
    } catch (e) {
      if (e.message !== "auth") {
        link("unavailable", false);
        if (display) {
          listed.clear();
          resetRun(null, "Run list unavailable.");
        }
      }
    }
    if (admitted) runsTimer = setTimeout(loadRuns, 10000);
  }
  // undefined = initial view; null = the viewer explicitly collapsed every ticket.
  const FILTERS = [["all", "All"], ["live", "Running"], ["good", "Delivered"], ["bad", "Failed"]];
  let only = "all", query = "";
  // The chips and the search field are built once, so a poll never takes the cursor out of the field.
  function libraryBox() {
    let body = $("lib-body");
    if (body) return body;
    const top = el("div", "lib-top"), chips = el("div", "lib-chips");
    chips.setAttribute("role", "group"); chips.setAttribute("aria-label", "Show runs");
    for (const [key, label] of FILTERS) {
      const b = el("button", "lib-chip", label); b.type = "button"; b.dataset.only = key; b.setAttribute("aria-pressed", String(only === key));
      b.addEventListener("click", () => {
        only = key;
        for (const x of chips.children) x.setAttribute("aria-pressed", String(x.dataset.only === only));
        renderRuns();
      });
      chips.append(b);
    }
    const search = el("input", "search"); search.type = "search"; search.id = "search"; search.value = query;
    search.placeholder = "Which run are you looking for?"; search.setAttribute("aria-label", "Search runs");
    search.addEventListener("input", () => { query = search.value; renderRuns(); });
    top.append(el("h2", "rail-title", "Your Library"), chips, search);
    body = el("div", "lib-body"); body.id = "lib-body";
    $("runs").replaceChildren(top, body);
    return body;
  }
  function renderRuns() {
    const nav = $("runs"), runs = [...listed.values()];
    const scroll = nav.scrollTop;
    const body = libraryBox();
    const focus = body.contains(document.activeElement) ? document.activeElement.dataset : null;
    body.replaceChildren();
    const words = query.trim().toLowerCase(), filtering = only !== "all" || words !== "";
    const matches = (r) => {
      const v = verdict(r);
      return (only === "all" || v.cls === only) && (!words || ("ticket #" + r.ticket_id + " revision " + r.revision + " " + v.word + " " + v.reason).toLowerCase().includes(words));
    };
    if (!runs.length) body.append(el("p", "empty", "No runs yet."));
    const groups = new Map();
    for (const r of runs) { if (!groups.has(r.ticket_id)) groups.set(r.ticket_id, []); groups.get(r.ticket_id).push(r); }
    for (const rs of groups.values()) rs.sort((a, b) => b.updated_at - a.updated_at);
    if (expanded === undefined && runs.length) expanded = runs[0].ticket_id;
    // The tickets last worked on, one tap from playing.
    if (!filtering && runs.length) {
      const tiles = el("div", "tiles");
      for (const [ticket, rs] of [...groups].slice(0, 6)) {
        const r = rs[0], v = verdict(r), tile = el("button", "tile"); tile.type = "button"; tile.dataset.tile = r.name;
        tile.setAttribute("aria-label", "Play ticket " + ticket + ", revision " + r.revision + ", " + v.word);
        tile.append(art(ticket, "art-tile"), el("span", "tile-title", "Ticket #" + ticket), el("span", "tile-dot " + v.cls, v.glyph));
        tile.addEventListener("click", () => open(r.name, true));
        tiles.append(tile);
      }
      body.append(tiles, el("h3", "shelf-title", "Tickets"));
    }
    let shown = 0;
    for (const [ticket, rs] of groups) {
      const found = rs.filter(matches);
      if (!found.length) continue;
      shown++;
      const open_ = filtering || ticket === expanded, live = rs.some((r) => ACTIVE.includes(r.state) || inHand(r));
      const group = el("section", "group" + (open_ ? " open" : ""));
      const head = el("button", "group-head"); head.type = "button"; head.dataset.ticket = String(ticket);
      head.setAttribute("aria-expanded", String(open_)); head.setAttribute("aria-controls", "runs-ticket-" + ticket);
      head.append(art(ticket, "art-row"), el("span", "g-title", "Ticket #" + ticket), el("span", "g-sub", rs.length + (rs.length === 1 ? " run" : " runs") + " · " + usd(rs.reduce((n, r) => n + Number(r.charged_microdollars ?? 0), 0))));
      if (live) head.append(el("span", "glyph live", "●"));
      head.addEventListener("click", () => { if (filtering) return; expanded = open_ ? null : ticket; renderRuns(); });
      group.append(head);
      const list = el("ol", "run-list"); list.id = "runs-ticket-" + ticket; list.hidden = !open_;
      if (open_) {
        for (const r of found) {
          const v = verdict(r), li = el("li"), b = el("button", "run-item" + (r.name === current ? " active" : "")); b.type = "button"; b.dataset.name = r.name;
          if (r.name === current) b.setAttribute("aria-current", "true");
          b.append(el("span", "glyph " + v.cls, v.glyph), el("span", "ri-title", "Revision " + r.revision), el("span", "ri-verdict " + v.cls, v.word));
          if (v.reason) b.append(el("span", "ri-why", "Stopped: " + v.reason + "."));
          b.append(el("span", "ri-meta", ago(r.updated_at) + " · " + usd(r.charged_microdollars ?? 0) + " · " + num(r.model_calls) + " calls"));
          b.addEventListener("click", () => open(r.name, true));
          li.append(b); list.append(li);
        }
      }
      group.append(list); body.append(group);
    }
    if (runs.length && !shown) body.append(el("p", "empty", "No runs match."));
    // Replacing the live list must not steal keyboard focus or reset the history scroll.
    if (focus) {
      const target = [...body.querySelectorAll("button")].find((b) =>
        ["ticket", "name", "tile"].some((key) => focus[key] !== undefined && b.dataset[key] === focus[key]));
      if (target) target.focus({ preventScroll: true });
    }
    nav.scrollTop = scroll;
    drawMini();
  }
  // The phone's bottom bar: the library, its search, and the run that is playing.
  function drawTabs() {
    if (display) return;
    let bar = $("tabs");
    if (!bar) {
      bar = el("nav", "tabs"); bar.id = "tabs"; bar.setAttribute("aria-label", "Sections");
      for (const [key, label] of [["home", "Home"], ["search", "Search"], ["playing", "Now playing"]]) {
        const b = el("button", "tab"); b.type = "button"; b.dataset.tab = key; b.append(icon(key), el("span", "", label));
        b.addEventListener("click", () => {
          if (key === "playing") return show("run");
          show("runs");
          if (key === "search") $("search")?.focus(); else $("runs").scrollTop = 0;
        });
        bar.append(b);
      }
      document.body.append(bar);
    }
    bar.hidden = $("viewer").hidden;
    const on = document.body.dataset.view === "run" ? "playing" : "home";
    for (const b of bar.children) { if (b.dataset.tab === on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current"); }
  }
  // The mini-player: the run in hand (or the one last opened), pinned under the library on a phone.
  function drawMini() {
    if (display) return;
    drawTabs();
    let bar = $("mini");
    if (!bar) {
      bar = el("button", "mini"); bar.id = "mini"; bar.type = "button";
      bar.append(art(0, "art-mini"), el("span", "mini-title"), el("span", "mini-sub"), el("span", "mini-glyph"));
      bar.addEventListener("click", () => { const name = bar.dataset.run; if (name === current) show("run"); else open(name, true); });
      document.body.append(bar);
    }
    const runs = [...listed.values()];
    const r = runs.find((x) => ACTIVE.includes(x.state) || inHand(x)) || listed.get(current);
    bar.hidden = !r || document.body.dataset.view === "run" || $("viewer").hidden;
    if (!r) return;
    const v = verdict(r), mine = r.name === current && meta ? nowLine() : null;
    bar.dataset.run = r.name; bar.className = "mini " + v.cls;
    bar.style.setProperty("--h", hue(r.ticket_id));
    bar.style.setProperty("--p", mine ? ((mine.done ? PHASES.length : mine.step + 1) / PHASES.length) * 100 + "%" : "0%");
    const part = (cls) => bar.querySelector("." + cls);
    part("art-mini").textContent = "#" + r.ticket_id;
    part("art-mini").style.setProperty("--h", hue(r.ticket_id));
    part("mini-title").textContent = "#" + r.ticket_id + " · " + (mine ? mine.text : v.word + (v.reason ? ": " + v.reason : ""));
    part("mini-sub").textContent = "revision " + r.revision + " · " + (v.cls === "live" ? "live" : ago(r.updated_at)) + " · " + usd(r.charged_microdollars ?? 0);
    part("mini-glyph").textContent = v.cls === "live" ? "❙❙" : "▶";
    bar.setAttribute("aria-label", "Open run: ticket " + r.ticket_id + " revision " + r.revision + ", " + v.word);
  }

  // ---- one run -------------------------------------------------------------------------------------------
  function resetRun(name, message) {
    generation++;
    pausePlayback(); playhead = null; playable = []; recorded = null; timelineScale = null; historyLoading = true;
    current = name; last = 0; trace = []; meta = null; usage = null; selected = null; range = 0; announced = "";
    clearTimeout(timer); clearInterval(tick);
    $("announce").textContent = "";
    $("run").replaceChildren(el("p", "empty", message));
    publish?.(null, null, null, 0, false);
  }

  async function open(name, byTap) {
    resetRun(name, "Loading…");
    const version = generation, pane = $("run");
    for (const b of document.querySelectorAll(".run-item")) {
      const active = b.dataset.name === name;
      b.classList.toggle("active", active);
      if (active) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
    }
    await refresh(true);
    if (version !== generation || $("viewer").hidden) return;
    tick = setInterval(() => { ticks++; drawLive(); if (ticks % 5 === 0 && meta && ACTIVE.includes(meta.run.state)) drawTimeline(); }, 1000);
    if (byTap) show("run");
    if (byTap && !phone() && window.matchMedia && window.matchMedia("(max-width:1099px)").matches) pane.scrollIntoView({ block: "start" });
  }

  function skeleton(name) {
    const pane = $("run");
    const head = el("header", "run-head");
    const title = el("div", "rh-title"); title.append(el("h2", "", ""), el("span", "pill", ""), el("span", "code", ""));
    const sub = el("p", "rh-sub", ""); sub.id = "rh-sub";
    const side = el("div", "rh-actions"); side.append(replayButton());
    const back = el("button", "rh-back"); back.type = "button"; back.setAttribute("aria-label", "Back to the list of runs");
    back.append(icon("down"));
    back.addEventListener("click", () => show("runs"));
    // What the run is doing, in one sentence, and where that sits in the work.
    const now = el("p", "now"); now.id = "now"; now.append(el("span", "now-label", "Now"), el("strong"), el("span", "now-tail"));
    const phases = el("ol", "phases"); phases.id = "phases"; phases.setAttribute("aria-label", "Where the run is");
    for (const name of PHASES) phases.append(el("li", "", name));
    const ticket = meta.run.ticket;
    pane.style.setProperty("--h", hue(ticket));
    document.body.style.setProperty("--h", hue(ticket)); // the top bar shares the wash on a phone
    const cover = art(ticket, "cover"), from = el("span", "rh-from", "Playing from your library");
    head.append(back, from, cover, title, now, phases, sub, side);
    const metrics = el("div", "metrics"); metrics.id = "metrics";
    // Left: the timeline and whatever is selected on it. Right: the events, newest first, scrolling on their own.
    const left = el("div", "left");
    const liner = el("h3", "sec liner", "Liner notes"), note = el("p", "liner-note"); note.id = "liner-note"; note.hidden = true;
    left.append(el("h3", "sec sec-timeline", "Run timeline"), timelineBox(), inspectorBox(), checksBox(), liner, note, authorityBox(), qualityBox());
    const calls = el("details", "calls-box"); calls.append(el("summary", "", "Calls and cost"), el("div", "", "")); calls.querySelector("div").id = "usage";
    left.append(calls);
    const feed = el("section", "feed");
    const fh = el("div", "feed-head"); const heading = el("h3", "", "Events, newest first"); heading.id = "event-heading"; fh.append(heading, filters());
    feed.append(fh, el("ol", "events hide-reads"));
    const work = el("div", "work"); work.append(left, feed);
    // The transport belongs to the whole run, not to the timeline: a player bar under the page.
    pane.replaceChildren(head, metrics, work, playbackBox());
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
      setTimeout(() => { if (box.isConnected) paint(); }, 0);
      box.append(b);
    }
    return box;
  }

  async function refresh(first) {
    if (!current) return;
    const name = current, version = generation;
    try {
      const [m, u, ev] = await Promise.all([get(`/ui/api/runs/${name}`), get(`/ui/api/runs/${name}/usage`), get(`/ui/api/runs/${name}/events?after=${first ? 0 : last}&limit=200`)]);
      if (version !== generation) return;
      if (display && (m.run.name !== requested.name || m.run.revision !== requested.revision)) {
        resetRun(null, "This run is unavailable.");
        return;
      }
      meta = m; usage = u;
      if (first) skeleton(name);
      const list = $("run").querySelector("ol.events");
      // Polling remains active while browsing history. Preserve existing event nodes and filter state.
      const seen = new Set(trace.map((e) => e.seq));
      for (const e of ev.events) {
        if (seen.has(e.seq)) continue;
        seen.add(e.seq); trace.push(e); const li = drawEvent(e);
        if (playhead === null) { if (!first) li.classList.add("fresh"); list.prepend(li); }
        else list.append(li);
      }
      last = Math.max(last, ev.last); historyLoading = ev.events.length === 200;
      updateRecorded(); drawHead(); drawMetrics(); drawUsage($("usage"), u); drawAuthority(); drawQuality(); drawTimeline(); paintPlayback();
      if (display) applyPosition();
      const checking = $("live-checks").dataset.running === "true";
      timer = setTimeout(() => refresh(false), ev.events.length === 200 ? 300 : ACTIVE.includes(m.run.state) || checking ? 2500 : 8000);
    } catch (e) {
      if (version !== generation || e.message === "auth") return;
      link("unavailable", false);
      if (display) resetRun(null, "This run is unavailable.");
      else timer = setTimeout(() => refresh(!$("timeline")), 8000);
    }
  }

  function drawHead() {
    const r = meta.run, row = listed.get(r.name) || {};
    const outcome = [...trace].reverse().find((e) => e.kind === "run.outcome"), od = outcome ? parse(outcome.data) : {};
    const v = verdict({ ...row, state: r.state, outcome: od.outcome ?? row.outcome, outcome_code: od.code ?? row.outcome_code, outcome_detail: od.detail ?? row.outcome_detail, outcome_status: od.status ?? row.outcome_status });
    const pane = $("run");
    pane.querySelector(".rh-title h2").textContent = "Ticket #" + r.ticket + " · revision " + r.revision;
    const pill = pane.querySelector(".pill"); pill.className = "pill " + v.cls; pill.textContent = v.glyph + " " + v.word + (v.reason ? ": " + v.reason : "");
    pane.querySelector(".rh-title .code").textContent = v.code;
    announce(v.word + (v.reason ? ": " + v.reason : "") + ". Ticket " + r.ticket + " revision " + r.revision + ".");
    drawNow(v);
    drawLive();
  }
  // Where a run is, read from its events: the plan, the edits, the failing tests, the checks, the pull request.
  const PHASES = ["Read", "Plan", "Red", "Fix", "Checks", "PR"];
  function nowLine(v) {
    const r = meta.run, row = listed.get(r.name) || {};
    v = v || verdict({ ...row, state: r.state });
    let plan = null, edits = 0, red = false, checking = false, asked = null;
    for (const e of [...trace].sort((a, b) => a.seq - b.seq)) {
      const d = parse(e.data);
      if (e.kind === "model.response") for (const c of d.toolCalls || []) {
        if (c.name === "submit_plan" && c.plan) plan = c.plan;
        else if (c.name === "propose_edit" || c.name === "propose_new_file") edits++;
        else if (c.name === "request_scope") asked = c;
      }
      else if (e.kind === "checks.started") checking = true;
      else if (e.kind === "checks.finished") { checking = false; if (d.red === "recorded") red = true; }
    }
    const step = row.pr ? 5 : checking && red ? 4 : red ? 3 : edits ? 2 : plan ? 1 : 0;
    const files = (n) => num(n) + (n === 1 ? " file" : " files");
    if (v.cls === "bad") return { step, stopped: true, text: asked && Array.isArray(asked.paths) ? "Stopped to ask for " + files(asked.paths.length) + " more." : "Stopped: " + (v.reason || "the run failed") + ".", tail: "Nothing was delivered." };
    if (row.pr) return { step, done: true, text: "Pull request opened.", tail: "It waits for your review." };
    if (v.cls !== "live") return { step, stopped: v.cls === "idle", text: v.word + ".", tail: "" };
    if (v.word !== "Running") return { step: Math.max(step, 4), text: v.word === "Delivering" ? "Opening the pull request." : "Checking the finished work.", tail: "The agent's sandbox has stopped." };
    const said = [
      ["Reading the code.", "No plan yet, no edits."],
      ["Planned: " + files(plan ? plan.files.length : 0) + ", " + num(plan ? plan.steps.length : 0) + " steps.", "No edits yet."],
      [checking ? "Checking that the new tests fail." : "Writing the failing tests.", num(edits) + (edits === 1 ? " edit so far." : " edits so far.")],
      ["Writing the fix.", "The failing tests are recorded."],
      ["Running the checks.", "Tests on the exact candidate."],
    ][step];
    return { step, text: said[0], tail: said[1] };
  }
  function drawNow(v) {
    const box = $("now"), strip = $("phases"); if (!box || !meta) return;
    const n = nowLine(v), live = ACTIVE.includes(meta.run.state);
    box.querySelector("strong").textContent = n.text; box.querySelector(".now-tail").textContent = n.tail ? " " + n.tail : "";
    box.className = "now" + (n.stopped ? " stopped" : "");
    box.querySelector(".now-label").textContent = live || verdict({ ...(listed.get(meta.run.name) || {}), state: meta.run.state }).cls === "live" ? "Now" : "Ended";
    [...strip.children].forEach((li, i) => {
      li.className = n.done || i < n.step ? "done" : i === n.step ? (n.stopped ? "stop" : "on") : "";
      if (i === n.step && !n.done) li.setAttribute("aria-current", "step"); else li.removeAttribute("aria-current");
    });
    // While a run is going, the records below are simply not written yet. Say so once, plainly.
    const note = $("liner-note");
    if (note) { note.hidden = !live; note.textContent = "These fill in as the run goes. Nothing below is a failure while it is still running."; }
    $("run").classList.toggle("pending", live);
    drawMini();
  }
  // What changes every second without a request: elapsed time, how long it has been quiet.
  function drawLive() {
    const sub = $("rh-sub"); if (!sub || !meta || !recorded) return;
    if (playhead === null) tickCheck();
    const r = meta.run, live = ACTIVE.includes(r.state), first = recorded.start, lastAt = recorded.end;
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

  // Playback is a read-only view over the event log. Inference, tools and delivery are never replayed.
  function replayButton() {
    const b = el("button", "replay", "Replay run"); b.type = "button"; b.id = "replay-run"; b.disabled = true;
    b.addEventListener("click", () => playPlayback(true));
    return b;
  }

  function updateRecorded() {
    playable = trace.filter((e) => typeof e.at === "number" && Number.isFinite(e.at)).slice().sort((a, b) => Number(a.at) - Number(b.at) || a.seq - b.seq);
    if (!playable.length) { recorded = null; return; }
    let start = Number(playable[0].at);
    for (const e of playable) {
      const latency = e.kind === "model.response" ? Number(parse(e.data)?.latencyMs || 0) : 0;
      start = Math.min(start, Number(e.at) - (Number.isFinite(latency) ? Math.max(0, latency) : 0));
    }
    recorded = { start, end: Number(playable[playable.length - 1].at) };
  }

  function playbackBox() {
    const box = el("div", "playback"); box.setAttribute("aria-label", "Recorded playback"); box.setAttribute("role", "group");
    const times = el("div", "pb-times"), elapsed = el("span", "", "0s"); elapsed.id = "pb-elapsed";
    const status = el("span", "pb-status", "Waiting for events"); status.id = "pb-status";
    const total = el("span", "", "0s"); total.id = "pb-total"; times.append(elapsed, status, total);
    const slider = el("input", "pb-slider"); slider.type = "range"; slider.min = "0"; slider.max = "0"; slider.step = "1"; slider.value = "0";
    slider.id = "pb-slider"; slider.disabled = true; slider.setAttribute("aria-label", "Seek recorded execution");
    slider.addEventListener("input", () => { if (recorded) { pausePlayback(); seek(recorded.start + Number(slider.value)); } });
    slider.addEventListener("keydown", (ev) => {
      if (!recorded || !["ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End"].includes(ev.key)) return;
      ev.preventDefault(); pausePlayback();
      const base = playhead ?? recorded.end;
      const next = ev.key === "Home" ? recorded.start : ev.key === "End" ? recorded.end :
        base + (["ArrowLeft", "ArrowDown", "PageDown"].includes(ev.key) ? -1 : 1) * (ev.key.startsWith("Page") ? 30000 : 5000);
      seek(next);
    });
    const controls = el("div", "pb-controls");
    const btn = (id, label, aria, action) => { const b = el("button", "pb-btn", label); b.id = id; b.type = "button"; b.disabled = true; b.setAttribute("aria-label", aria); b.addEventListener("click", action); return b; };
    const prev = btn("pb-prev", "⏮", "Previous recorded event", () => step(selected, -1));
    const play = btn("pb-play", "▶ Play", "Play recorded history", () => playbackTimer === null ? playPlayback(false) : (pausePlayback(), paintPlayback()));
    const next = btn("pb-next", "⏭", "Next recorded event", () => step(selected, 1));
    const speed = el("select", "pb-speed"); speed.id = "pb-speed"; speed.setAttribute("aria-label", "Playback speed");
    for (const n of [1, 4, 8, 16, 64]) { const option = el("option", "", n + "×"); option.value = String(n); speed.append(option); }
    speed.value = String(playbackSpeed); speed.addEventListener("change", () => { playbackSpeed = Number(speed.value); });
    const live = btn("pb-live", "Latest", "Return to latest events", goLatest);
    controls.append(prev, play, next, speed, live);
    const track = el("div", "pb-track"), names = el("div", "pb-names");
    names.append(el("strong", "", "Ticket #" + meta.run.ticket), el("span", "", "revision " + meta.run.revision));
    track.append(art(meta.run.ticket, "art-row"), names);
    box.append(track, times, slider, controls);
    return box;
  }

  function setAnalysis(on) {
    const list = $("run").querySelector("ol.events"), h = $("event-heading");
    if (!list || list.classList.contains("analysis") === on) return;
    list.classList.toggle("analysis", on);
    // Preserve the existing nodes (including expanded event details) rather than rerendering.
    list.append(...Array.from(list.children).reverse());
    if (h) h.textContent = on ? "Execution transcript" : "Events, newest first";
  }

  function eventAt(time) {
    let lo = 0, hi = playable.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (Number(playable[mid].at) <= time) lo = mid + 1; else hi = mid; }
    return playable[lo - 1];
  }

  function seek(time, seq) {
    if (!recorded) return;
    playhead = Math.max(recorded.start, Math.min(recorded.end, time));
    setAnalysis(true);
    const event = seq === undefined ? eventAt(playhead) : trace.find((e) => e.seq === seq);
    setSelected(event?.seq ?? null, true);
    if (!timelineScale || playhead < timelineScale.t0 || playhead > timelineScale.t1) drawTimeline();
    paintPlayback();
  }

  function pausePlayback() {
    if (playbackTimer !== null) clearInterval(playbackTimer);
    playbackTimer = null;
  }

  function playPlayback(restart) {
    if (!recorded) return;
    pausePlayback();
    if (restart || playhead === null || playhead >= recorded.end) seek(recorded.start);
    let previous = performance.now();
    playbackTimer = setInterval(() => {
      const now = performance.now(), next = (playhead ?? recorded.start) + (now - previous) * playbackSpeed;
      previous = now;
      seek(next);
      if (next >= recorded.end) { pausePlayback(); paintPlayback(); }
    }, 100);
    paintPlayback();
  }

  function goLatest() {
    pausePlayback(); playhead = null; setAnalysis(false); setSelected(null, false); drawTimeline(); paintPlayback();
    const feed = $("run").querySelector(".feed"); if (feed) feed.scrollTop = 0;
  }

  function paintPlayback() {
    const slider = $("pb-slider"); if (!slider) return;
    publish?.(meta.run, playhead, selected, range, playbackTimer !== null);
    drawCheckProgress();
    const active = recorded !== null, live = !!meta && ACTIVE.includes(meta.run.state);
    const duration = active ? Math.max(0, recorded.end - recorded.start) : 0;
    const position = active ? Math.max(0, Math.min(duration, (playhead ?? recorded.end) - recorded.start)) : 0;
    slider.max = String(Math.ceil(duration)); slider.value = String(Math.round(position)); slider.disabled = !active;
    slider.setAttribute("aria-valuetext", span(position) + " of " + span(duration));
    $("pb-elapsed").textContent = span(position); $("pb-total").textContent = span(duration);
    $("pb-status").textContent = historyLoading ? "Loading recorded history…" : trace.some((e) => e.kind === "trace.truncated") ? "Recording truncated" : !active ? "Waiting for events" : playhead === null ? (live ? "Live" : "Latest recorded event") : "Viewing recorded history";
    const playing = playbackTimer !== null, play = $("pb-play");
    play.textContent = playing ? "Ⅱ Pause" : "▶ Play"; play.setAttribute("aria-label", playing ? "Pause recorded history" : "Play recorded history");
    for (const id of ["pb-play", "pb-prev", "pb-next", "replay-run"]) $(id).disabled = !active;
    const latest = $("pb-live"); latest.textContent = live ? "Go live" : "Latest"; latest.disabled = playhead === null;
    const line = $("playhead-line"), knob = $("playhead-knob");
    if (line && knob && timelineScale) {
      const visible = playhead !== null && playhead >= timelineScale.t0 && playhead <= timelineScale.t1;
      line.setAttribute("visibility", visible ? "visible" : "hidden"); knob.setAttribute("visibility", visible ? "visible" : "hidden");
      if (visible) { const px = timelineScale.x(playhead); line.setAttribute("x1", px); line.setAttribute("x2", px); knob.setAttribute("cx", px); }
    }
  }

  // The live view and event inspector share the same bounded, content-free projection.
  const checkStages = {provisioning: "Starting sandbox", checkout: "Checking out baseline", candidate: "Preparing candidate",
    cleanup: "Stopping sandbox", check: "Checking", complete: "Checks ended", incomplete: "Incomplete"};
  const checkOutcomes = {running: "Running", passed: "Passed", failed: "Failed", timeout: "Timed out", output_limit: "Output limit", error: "Error"};
  const specIds = ids => Array.isArray(ids) ? ids.filter(id => typeof id === "string" && /^B[1-9]\d{0,3}$/.test(id)).slice(0, 32).join(", ") : "";
  const checkReasons = {
    contract: "Technical spec requirements unmet", proposal: "Could not prepare edits", validation: "Validation interrupted", receipt: "Could not record receipt",
    create: "Sandbox startup failed", create_auth: "Sandbox authentication failed", create_limit: "Sandbox limit reached",
    create_rejected: "Sandbox request rejected", create_upstream: "Sandbox service unavailable",
    verify_base: "Baseline verification failed", verify_head: "Commit verification failed", verify_tree: "Tree verification failed",
    verify_diff: "Working tree verification failed", base_checks: "Baseline checks interrupted", clean: "Could not clean working tree",
    write_files: "Could not write candidate", git_add: "Could not stage changes", tree: "Could not verify candidate tree",
    commit: "Could not create candidate commit", checkout: "Candidate checkout failed", candidate_checks: "Candidate checks interrupted",
    cleanup: "Sandbox shutdown unconfirmed",
  };
  const reasonText = d => typeof d.reason === "string" && Object.hasOwn(checkReasons, d.reason) ? checkReasons[d.reason] : "";
  const roundText = d => Number.isSafeInteger(d.round) && d.round > 0 ? "Round " + d.round : d.round === 0 ? "Final validation" : "Validation";
  function checkProgress(d) {
    if (!Number.isSafeInteger(d?.round) || d.round < 0 || !Number.isSafeInteger(d.total) || d.total < 2 || d.total > 16 || d.total % 2 ||
        !(d.round === 0 ? d.phase === "delivery" : ["before", "red", "green", "validation"].includes(d.phase)) ||
        typeof d.stage !== "string" || !Object.hasOwn(checkStages, d.stage)) return null;
    const step = {round: d.round, phase: d.phase, total: d.total, stage: d.stage, text: checkStages[d.stage], detail: reasonText(d), bad: d.stage === "incomplete"};
    if (d.stage !== "check") return step;
    if (!Number.isSafeInteger(d.index) || d.index < 1 || d.index > d.total || d.on !== (d.index <= d.total / 2 ? "base" : "candidate") ||
        typeof d.check !== "string" || !/^[a-z0-9-]{1,32}$/.test(d.check) || typeof d.outcome !== "string" || !Object.hasOwn(checkOutcomes, d.outcome)) return null;
    const counters = [];
    for (const key of ["tests", "passed", "failed", "errors", "skipped", "packages"]) {
      const value = d.stats?.[key];
      if (Number.isSafeInteger(value) && value >= 0 && value <= 9999999) counters.push(num(value) + " " + (value === 1 ? key.replace(/s$/, "") : key));
    }
    const ids = specIds(d.specs);
    if (ids) counters.push("Failed scenarios " + ids);
    const duration = Number.isSafeInteger(d.durationMs) && d.durationMs >= 0 && d.durationMs <= 930000 ? d.durationMs : 0;
    const target = d.on === "base" ? "Baseline" : "Candidate", result = checkOutcomes[d.outcome];
    return {...step, index: d.index, target, name: d.check, result, duration, running: d.outcome === "running",
      bad: !["passed", "running"].includes(d.outcome), detail: counters.join(" · "),
      text: [d.index + " of " + d.total, target, d.check, result, span(duration)].join(" · ")};
  }

  // What a test-only round showed: BEFORE, that an edited behavior's test passes on today's code; RED, that every test fails there.
  function proofFeedback(d) {
    if (d.phase === "before" && ["recorded", "missing"].includes(d.before))
      return {recorded: d.before === "recorded", status: "BEFORE " + d.before, detail: d.before === "recorded" ? "Today's behavior shown · Tests of the change next" : "Implementation locked"};
    if (d.phase !== "red" || !["recorded", "missing"].includes(d.red)) return null;
    const matched = specIds(d.matched), missing = specIds(d.missing);
    const detail = [d.red === "recorded" ? "Implementation unlocked" : "Implementation locked",
      matched && "Matched " + matched, missing && "Missing " + missing].filter(Boolean).join(" · ");
    return {recorded: d.red === "recorded", status: d.red === "recorded" ? "RED recorded" : "RED missing", detail};
  }

  function checksBox() {
    const box = el("section", "qa-box"); box.id = "live-checks"; box.hidden = true; box.setAttribute("aria-label", "Check progress");
    const head = el("div", "qa-head"), status = el("span"), bar = el("progress"), details = el("details");
    status.setAttribute("role", "status"); bar.setAttribute("aria-label", "Checks finished");
    head.append(el("h3", "", "Check progress"), status);
    details.open = true;
    details.append(el("summary", "", "Reported checks"), el("ol"));
    box.append(head, el("div", "check-step"), bar, el("div", "qa-muted"), details);
    return box;
  }
  function tickCheck() {
    const elapsed = document.querySelector("#live-checks .check-elapsed");
    if (elapsed) elapsed.textContent = span((playhead ?? Date.now()) - Number(elapsed.dataset.start));
  }

  // Progress follows the cursor, including event order when timestamps tie. The
  // worker can already be stopped while the controller validates for delivery.
  function drawCheckProgress() {
    const box = $("live-checks"), replay = playhead !== null;
    const rows = new Map();
    let latest, finish, ended = false;
    for (let i = playable.length - 1; i >= 0; i--) {
      const e = playable[i];
      if (replay && (e.at > playhead || (e.at === playhead && selected !== null && e.seq > selected))) continue;
      if (e.kind === "run.outcome" || e.kind === "trace.truncated") ended = true;
      if (e.kind === "checks.started") break;
      if (e.kind === "checks.finished") {
        if (latest || finish) break;
        finish = parse(e.data);
      }
      if (e.kind !== "checks.progress") continue;
      const step = checkProgress(parse(e.data));
      if (!step) continue;
      if (step.round !== (latest?.round ?? finish?.round ?? step.round)) break;
      latest ??= {...step, at: e.at, seq: e.seq};
      if (step.index && !rows.has(step.index)) rows.set(step.index, step);
    }
    if (!latest || (historyLoading && !replay)) {
      if (!box.hidden) {
        const reset = checksBox();
        reset.querySelector("details").open = box.querySelector("details").open;
        box.replaceWith(reset);
      }
      return;
    }
    box.hidden = false;
    // A repair receipt belongs to exactly one round. Final validation may
    // reuse it, but the converse must never be inferred from a final receipt.
    const final = latest.round === 0;
    const receipt = replay ? null : final ? meta.validation : meta.rounds?.find(r => r.round === latest.round);
    ended ||= !replay && (listed.get(meta.run.name)?.outcome || (!final && !ACTIVE.includes(meta.run.state)));
    const done = finish || ["complete", "incomplete"].includes(latest.stage) || ended || receipt?.id;
    box.dataset.running = String(!replay && !done);
    const key = [latest.seq, !!finish, !!ended, replay, receipt?.status, receipt?.id].join("/");
    if (box.dataset.snapshot === key) { tickCheck(); return; }
    box.dataset.snapshot = key;
    const checks = [...rows.values()].sort((a, b) => a.index - b.index);
    const failed = checks.find(c => c.bad), red = finish && proofFeedback(finish);
    const receiptNote = receipt?.id ? "Receipt recorded" : receipt?.status === "unavailable" ? "Receipt unavailable" : ended ? "No receipt" : "Awaiting receipt";
    let status = latest.index ? latest.running ? "Running" : "Check " + latest.index + " · " + latest.result : latest.text;
    let tone = latest.bad ? "bad" : "live";
    if (red) {
      status = red.status;
      tone = red.recorded ? "live" : "bad";
    } else if (done) {
      const incomplete = latest.bad || finish?.incomplete || receipt?.status === "incomplete" || (latest.stage !== "complete" && !finish && !receipt?.id);
      const failure = failed?.result || (incomplete ? "Incomplete" : finish?.passed === false || receipt?.status === "failed" ? "Failed" : "");
      status = failure || receiptNote;
      tone = failure ? "bad" : "idle";
    }
    const badge = box.querySelector("[role=status]");
    badge.className = "pill " + tone;
    const phase = ["before", "red", "green"].includes(latest.phase) ? latest.phase.toUpperCase() : "";
    const title = [roundText(latest), !red && phase, status].filter(Boolean).join(" · ");
    if (badge.textContent !== title) badge.textContent = title;
    const completed = checks.filter(c => !c.running).length;
    const step = latest.index && !done
      ? [latest.index + " of " + latest.total, latest.target, latest.name]
      : [completed + " of " + latest.total + " finished", red?.detail, (finish && reasonText(finish)) || latest.detail];
    box.querySelector(".check-step").textContent = step.filter(Boolean).join(" · ");
    const bar = box.querySelector("progress"); bar.max = latest.total; bar.value = completed;
    box.querySelector(".qa-muted").textContent = (replay ? "Replay" : "Provisional counts") + " · Only QA receipts verify results.";
    const details = box.querySelector("details"), list = box.querySelector("ol");
    details.hidden = !checks.length;
    list.replaceChildren();
    for (const c of checks) {
      const row = el("li"), active = c.running && !done && c.index === latest.index;
      const time = el("span", active ? "check-elapsed" : "", span(c.duration));
      if (active) time.dataset.start = String(latest.at - c.duration);
      row.append(el("span", "", c.target), el("strong", "", c.name),
        el("span", c.bad ? "qa-fail" : active ? "live" : "qa-unknown", c.running && !active ? "Unconfirmed" : c.result), time);
      if (c.detail) row.append(el("div", "check-stats", c.detail));
      list.append(row);
    }
    tickCheck();
  }

  // QA describes the entire recorded candidate, never the playback cursor.
  function qualityBox() {
    const box = el("section", "qa-box"); box.id = "quality"; box.setAttribute("aria-label", "Quality assurance and code review");
    return box;
  }
  function authorityBox() {
    const box = el("section", "qa-box authority-box"); box.id = "authority";
    box.setAttribute("aria-label", "Approval and execution");
    return box;
  }
  // Historical record linkage, independent of the playback cursor. A matching
  // chain is evidence of recorded scope continuity, never a new permission.
  function drawAuthority() {
    const box = $("authority"), a = meta.authority || {status: "unrecorded"};
    const state = {matched: ["good", "Recorded scope matches"], reported: ["good", "Report delivery recorded"], partial: ["idle", "Evidence incomplete"],
      inconsistent: ["bad", "Records disagree"], unavailable: ["idle", "Evidence unavailable"],
      unrecorded: ["idle", "No continuity record"]}[a.status] || ["idle", "Evidence unavailable"];
    const head = el("div", "qa-head");
    head.append(el("h3", "", "Approval and execution"), el("span", "pill " + state[0], state[1]));
    const content = [head, el("p", "qa-muted", "Historical records for ticket #" + meta.run.ticket + " · revision " + meta.run.revision)];
    if (!["matched", "reported", "partial"].includes(a.status)) {
      content.push(el("p", "qa-muted", a.status === "inconsistent"
        ? "Stored bindings disagree. This view cannot establish continuity for this run."
        : "This run has no readable continuity projection. Missing evidence remains unknown."));
      box.replaceChildren(...content); return;
    }
    const words = {recorded: "Recorded", matched: "Matched", unrecorded: "Not recorded", unavailable: "Unavailable",
      passed: "Checks passed", failed: "Checks failed", incomplete: "Incomplete", writing: "Delivery started",
      pr_recorded: "PR recorded", submitted: "Submitted to Sesh", not_required: "Not required",
      pending: "Report pending", accepted: "Report accepted by Sesh", refused: "Report refused"};
    const list = el("ol", "authority-stages");
    const add = (label, section, detail) => {
      const status = section?.status || "unrecorded", row = el("li", "authority-stage");
      const top = el("div", "authority-stage-head");
      top.append(el("strong", "", label), el("span", ["matched", "passed", "submitted", "accepted"].includes(status) ? "good" : ["failed", "refused"].includes(status) ? "bad" : "idle", words[status] || "Unavailable"));
      row.append(top);
      if (detail) row.append(el("p", "qa-muted", detail));
      list.append(row);
    };
    const approval = a.approval || {}, claim = a.claim || {}, scope = a.scope || {}, delivery = a.delivery || {};
    const reportRun = scope.effect === "report" || delivery.kind === "report";
    const seshReport = scope.effect === "report" && approval.method === "sesh_owner_ready";
    add(seshReport ? "Sesh owner-ready approval" : "Sesh work snapshot", approval, approval.status === "recorded"
      ? "Ticket #" + approval.ticketId + " · revision " + approval.revision + (seshReport ? " · owner-ready read-only research" : "")
      : "The approved revision snapshot is not available.");
    add(seshReport ? "Hades admission" : "Admission context", a.admission, seshReport && a.admission?.status === "not_required"
      ? "Sesh owner-ready approval authorized this read-only report; no Hades admission was required."
      : a.admission?.status === "recorded" ? "The controller retained the admission context digest." : "Admission context was not retained.");
    add("Symphony claim", claim, claim.status === "recorded" ? claim.repo + " · base " + short(claim.base, 12) : null);
    const counts = Number.isSafeInteger(scope.files) && Number.isSafeInteger(scope.newFiles)
      ? scope.files + " existing " + (scope.files === 1 ? "path" : "paths") + " · " + scope.newFiles + " new " + (scope.newFiles === 1 ? "path" : "paths") : "Path counts not recorded";
    add("Execution scope", scope, ["matched", "recorded"].includes(scope.status)
      ? counts + " · " + (scope.readMode === "repository" ? "repository discovery reads" : "scoped reads") : null);
    add("Candidate validation", a.validation, reportRun && a.validation?.status === "not_required"
      ? "Read-only research does not create or validate a code candidate."
      : a.validation?.head ? "Candidate " + short(a.validation.head, 12) : null);
    const reportDelivery = delivery.kind === "report";
    const reportState = {accepted: "The controller recorded Sesh accepting this report. This run cannot change code and has no pull request.",
      pending: "The report is saved; Sesh acceptance is still unconfirmed. This run cannot change code and has no pull request.",
      refused: "Sesh did not accept the saved report. This run cannot change code and has no pull request."}[delivery.status];
    add("Return to Sesh", delivery, reportDelivery && reportState ? reportState
      : reportRun ? "Read-only research has no pull request. Report delivery acceptance is not recorded."
      : delivery.status === "submitted" ? "The controller recorded submission of the pull request." : "Delivery is not recorded as submitted.");
    content.push(list);
    const details = el("details", "authority-binding");
    details.open = box.querySelector(".authority-binding")?.open ?? false;
    details.append(el("summary", "", "Exact references"));
    for (const [label, value] of [["Approved text hash", approval.textHash], ["Sesh approval context digest", seshReport ? approval.evidenceDigest : undefined], ["Admission context digest", a.admission?.evidenceDigest],
      ["Run identifier", claim.run], ["Claim identifier", claim.id], ["Repository", claim.repo], ["Base commit", claim.base], ["Scope hash", scope.hash],
      ["Validation receipt", a.validation?.id], ["Candidate commit", a.validation?.head], ["Candidate tree", a.validation?.tree]]) {
      if (typeof value !== "string" && !Number.isSafeInteger(value)) continue;
      const row = el("div", "qa-hash"); row.append(el("span", "", label), el("code", "", value)); details.append(row);
    }
    if (typeof delivery.pr === "string" && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/.test(delivery.pr)) {
      const row = el("div", "qa-hash"), anchor = el("a", "", "Open recorded pull request");
      anchor.href = delivery.pr; anchor.rel = "noreferrer noopener"; anchor.target = "_blank";
      row.append(el("span", "", "Delivery"), anchor); details.append(row);
    }
    content.push(details, el("p", "qa-muted", seshReport
      ? "This trace records Sesh owner-ready approval for read-only research. No Hades admission was required. The stored context digest is not a signature receipt. These historical records do not establish current permission, merge, deployment, or finding closure."
      : "Approval ceremony and signature profile are not recorded in this trace. Admission context is not a signature receipt. These records do not establish current permission, merge, or deployment."));
    box.replaceChildren(...content);
  }
  function checkTable(v) {
    const wrap = el("div", "table-wrap"), table = el("table", "calls qa-checks"), header = el("tr");
    for (const h of ["Check", "Target", "Result", "Time"]) header.append(el("th", "", h));
    table.append(header);
    for (const c of v.checks) {
      const row = el("tr");
      row.append(el("td", "", c.name), el("td", "", c.on === "base" ? "Baseline" : "Candidate"),
        el("td", "qa-" + (c.outcome === "passed" ? "pass" : c.outcome === "not_run" ? "unknown" : "fail"),
          ({passed: "Passed", failed: "Failed", timeout: "Timed out", output_limit: "Output limit", error: "Error", not_run: "Not run"})[c.outcome] || "Unknown"),
        el("td", "", c.outcome === "not_run" ? "—" : span(c.durationMs)));
      table.append(row);
    }
    wrap.append(table);
    return wrap;
  }
  // The checks the agent asked for during the run, one receipt per round, each describing only the candidate it ran on.
  // What a round showed. A test-only round is meant to end with the tests failing (or, for an edit's first step, passing), and a
  // round after the first runs only the change, because an earlier one proved the old code. Neither is a failure or a gap.
  function roundState(rd) {
    const done = parse(trace.find(e => e.kind === "checks.finished" && parse(e.data)?.round === rd.round)?.data) || {};
    if (done.phase === "red" && done.red === "recorded" && rd.status === "failed") return {mark: "pass", word: "tests failed on the old code, as they must"};
    if (done.phase === "before" && done.before === "recorded" && ["passed", "incomplete"].includes(rd.status)) return {mark: "pass", word: "tests of today's behavior passed on the old code"};
    const side = on => (rd.checks || []).filter(c => c.on === on);
    if (rd.status === "incomplete" && rd.cleanup === "stopped" && side("candidate").length && side("candidate").every(c => c.outcome === "passed") &&
        side("base").every(c => c.outcome === "not_run")) return {mark: "pass", word: "passed on the change; the old code was not run again"};
    return {mark: {passed: "pass", failed: "fail"}[rd.status] || "unknown", word: {passed: "passed", failed: "failed", incomplete: "incomplete"}[rd.status] || "unavailable"};
  }
  function roundsSection(rounds) {
    const sec = el("div", "qa-sub");
    sec.append(el("h4", "", "Validation rounds"),
      el("p", "qa-muted", "Each round validated the agent's edits as they stood, in the trusted check sandbox. A round describes that candidate only, not the final one."));
    rounds.forEach((rd, i) => {
      const bad = Array.isArray(rd.checks) ? rd.checks.find(c => !["passed", "not_run"].includes(c.outcome)) : undefined;
      const {word, mark} = roundState(rd);
      const details = el("details", "qa-round qa-round-" + mark);
      details.dataset.round = String(rd.round);
      const previous = [...$("quality").querySelectorAll(".qa-round")].find(node => node.dataset.round === details.dataset.round);
      details.open = previous?.open ?? (i === rounds.length - 1);
      details.append(el("summary", "", "Round " + rd.round + " · " + word + (bad ? " · " + bad.name + " on the " + (bad.on === "base" ? "baseline" : "candidate") : "") +
        (Number.isSafeInteger(rd.at) ? " · " + new Date(rd.at).toISOString() : "")));
      if (Array.isArray(rd.checks)) details.append(checkTable(rd));
      if (rd.cleanup === "unconfirmed") details.append(el("p", "qa-fail", "Validation environment cleanup unconfirmed."));
      for (const [label, value] of [["Candidate commit", rd.head], ["Receipt", rd.id]]) {
        if (!value) continue;
        const line = el("div", "qa-hash"); line.append(el("span", "", label), el("code", "", value)); details.append(line);
      }
      sec.append(details);
    });
    return sec;
  }
  // Progress is a trace observation. Only the controller's receipt can establish a pass.
  function pendingRound(run, validation) {
    if (validation.status !== "unrecorded" || run.state !== "running" || historyLoading ||
        listed.get(run.name)?.outcome || trace.some(e => e.kind === "run.outcome" || e.kind === "trace.truncated")) return null;
    const latest = [...trace].reverse().find(e => e.kind === "checks.started" || e.kind === "checks.finished");
    if (latest?.kind !== "checks.started") return null;
    const round = parse(latest.data)?.round;
    if (!Number.isSafeInteger(round) || round < 1 || meta.rounds?.some(r => r.round >= round)) return null;
    return round;
  }

  // A retry can inherit edits from a different run than the test-only evidence.
  // The phase describes where work resumes, never a passing validation.
  function carriedRed(run, round) {
    const origin = Number.isSafeInteger(round) && round > 0 ? "round " + round + " of " : "";
    return "Carried RED from " + origin + short(run, 19);
  }
  function resumedPhase(d) {
    if (d?.phase === "red") return "RED phase" + (d.implementationWithheld ? " · Implementation withheld until RED is verified" : "");
    if (d?.phase === "green" && d.redRun && d.redRun === meta?.run?.name)
      return "GREEN phase · RED verified in this run, round " + d.redRound;
    if (d?.phase === "green") return "GREEN phase · " + (d.redRun ? carriedRed(d.redRun, d.redRound) : "RED source unavailable");
    return "";
  }

  // The rows of the technical contract are the ticket's acceptance criteria. One is proven when its own test was seen to fail on the
  // old code and that same test file then passed in the final checks of this candidate. The controller records both; no reviewer can.
  function acceptance(matrix, v) {
    const contract = matrix?.contract;
    if (!contract?.cases?.length) return null;
    const green = v.status === "passed" && !!v.id && v.id === contract.green;
    return contract.cases.map((c, i) => ({...c, row: "L" + (5 + i), proven: green && c.failed === true && !!matrix.files[c.test]?.test}));
  }

  function reviewSections(q, v, proposed) {
    const parity = el("div", "qa-sub"), review = el("div", "qa-sub"), matrix = q.matrix;
    parity.append(el("h4", "", "Business requirements & edge cases"));
    review.append(el("h4", "", "Independent code review"));
    const reviews = q.status === "matched" ? q.reviews : undefined;
    if (!matrix) {
      parity.append(el("p", "qa-muted", "Criterion-to-test mapping not recorded. Functional parity and edge-case coverage remain unverified."));
    } else {
      const contract = matrix.contract, criteria = acceptance(matrix, v);
      if (contract) {
        const red = contract.redRun ? carriedRed(contract.redRun, contract.round) : "Test-only round " + contract.round + " reproduced the failures";
        const green = v.status === "passed" && v.id && v.id === contract.green;
        parity.append(el("h4", "", "PRD → Design spec → Technical contract"),
          el("p", "qa-muted", (contract.pr ? "PR #" + contract.pr + " · parent " + contract.head.slice(0, 12) + " · " : "") +
            "Ariadne at " + contract.base.slice(0, 12) + " · " + contract.cases.length + " behaviors"),
          el("p", "", red + ". " + (green ? "The final suite passed with the same tests." : "No matching GREEN receipt for this run.")));
        if (contract.corrections) parity.append(el("p", "", "The tests were corrected " + (contract.corrections === 1 ? "once" : num(contract.corrections) + " times") +
          " after they first failed. Check that they were not weakened."));
        for (const [index,item] of contract.cases.entries()) {
          const line = el("div", "qa-criterion");
          line.append(el("strong", "", item.id + " · L" + (5 + index) + (criteria[index].proven ? " · proven" : "") + (item.edit ? " · edit, passed on the old code first" : "") +
            (item.failed ? " · failure observed" + (item.check ? " in " + item.check : "") : " · test mapped, failure unconfirmed")),
            el("div", "qa-muted", matrix.files[item.source].path + " → " + matrix.files[item.test].path));
          parity.append(line);
        }
        const chain = el("details", "qa-binding qa-contract");
        chain.open = $("quality").querySelector(".qa-contract")?.open ?? false;
        chain.append(el("summary", "", "Contract and evidence identifiers"));
        for (const [key,label] of [["spec","Technical contract"],["parent","Parent run"],["graph","Ariadne evidence"],["redRun","RED source run"],
          ["red","Failing receipt"],["tests","Regression tests"],["green",green ? "Passing receipt" : "Unmatched GREEN receipt"]]) {
          if (!contract[key]) continue;
          const line = el("div", "qa-hash");
          line.append(el("span", "", label),el("code", "", contract[key]));
          chain.append(line);
        }
        parity.append(chain);
      }
      const links = (reviews || []).flatMap(r => r.links.map(link => ({...link, review: r.id})));
      const details = el("details", "qa-matrix");
      details.open = $("quality").querySelector(".qa-matrix")?.open ?? (matrix.criteria.length <= 5);
      const linked = matrix.criteria.filter(c => links.some(l => l.criterion === c.id && l.spec >= 0)).length;
      const byRow = new Map((criteria || []).map(c => [c.row, c]));
      const context = matrix.criteria.filter(c => !byRow.has(c.id)).length;
      details.append(el("summary", "", criteria
        ? criteria.filter(c => c.proven).length + " of " + criteria.length + " acceptance criteria proven by their tests · " + context + " context lines for a person"
        : linked + " of " + matrix.criteria.length + " source rows linked to tests · coverage unverified"));
      details.append(el("p", "qa-muted", "T is the approved title. L numbers refer to description lines. Topic labels are inferred. " + (criteria
        ? "Proven means the criterion's own test failed on the old code and passed in the final checks. Whether the test sets up a realistic case, and whether the criteria cover every case, is for a person to judge."
        : "A suite result cannot prove an individual requirement.")));
      const gated = matrix.criteria.filter(c => c.gate).length;
      if (gated || !criteria) details.append(el("p", gated ? "qa-muted" : "note", gated
        ? "A gate is an approved line tagged [machine] or [person]. Machine gates stand on the final checks as a whole. A person gate waits for a person; nothing here settles it."
        : "This ticket states no gates. Nothing was refused for it; the run stands on its checks alone."));
      const hash = el("div", "qa-hash");
      hash.append(el("span", "", matrix.repo + " · Approved text hash"), el("code", "", matrix.textHash));
      details.append(hash);
      const fileLabel = i => {
        const f = matrix.files[i];
        const kind = f.test ? (f.added ? "New test" : "Existing test") : (f.added ? "New file" : "Existing file");
        const state = f.blob ? (f.added ? "created" : "changed") : proposed.has(f.path) ? "proposed" : "in scope";
        return kind + " · " + f.path + " · " + state;
      };
      const renderRow = (id, label, refs) => {
        const row = el("div", "qa-criterion");
        row.append(el("strong", "", label));
        for (const i of refs) row.append(el("div", "qa-muted", "Mentioned · " + fileLabel(i)));
        const findings = links.filter(l => l.criterion === id);
        const own = byRow.get(id);
        if (own) row.append(el("div", own.proven ? "qa-pass" : "qa-fail", own.id + (own.proven
          ? " · proven · failed on the old code, passed in the final checks" : " · not proven for this candidate")), el("div", "", fileLabel(own.test)));
        else if (!findings.length) row.append(el("div", "qa-muted", criteria ? "Context · for a person to read" : "No review mapping"));
        for (const l of findings) {
          const result = v.checks[l.step];
          const line = el("div", "qa-finding");
          line.append(el("strong", l.state === "open" || l.state === "blocked" ? "qa-fail" : "",
            "Review #" + l.review + " · " + l.severity + " · " + l.state),
            el("div", "", fileLabel(l.file)),
            el("div", "", l.spec >= 0 ? fileLabel(l.spec) : "No test linked"),
            el("div", "", result ? "Candidate suite · " + result.name + " · " + result.outcome.replace("_", " ") : "No check linked"));
          row.append(line);
        }
        details.append(row);
      };
      for (const c of matrix.criteria) renderRow(c.id, c.id + " · " + (c.gate ? c.gate + " gate · " : "") + (c.topics.join(", ") || "Approved text"), c.refs);
      if (matrix.truncated) details.append(el("p", "qa-fail", "Only the first 64 nonempty rows are shown."));
      parity.append(details);
      const extras = new Set(links.map(l => l.criterion).filter(id => /^(edge|inferred)-/.test(id)));
      if (extras.size) {
        details.append(el("h4", "", "Outside approved requirements"),
          el("p", "qa-muted", "These suggestions require human approval before they change the ticket’s intent."));
        for (const id of extras) renderRow(id, (id.startsWith("edge-") ? "Proposed edge case" : "Inferred requirement") + " · " + id.split("-")[1], []);
      }
      if (matrix.hasCandidate) {
        const files = el("details", "qa-files");
        files.open = $("quality").querySelector(".qa-files")?.open ?? false;
        const changed = matrix.files.filter(f => f.blob);
        files.append(el("summary", "", "Candidate files · " + changed.length + " changed · " + changed.filter(f => f.test).length + " test-like"));
        files.append(el("p", "qa-muted", "File types are inferred from paths. Test-only scope and individual test execution require independent verification."));
        matrix.files.forEach((f, i) => {
          if (!f.blob) return;
          const line = el("div", "qa-hash");
          line.append(el("span", "", fileLabel(i)), el("code", "", f.blob));
          files.append(line);
        });
        parity.append(files);
      }
    }
    if (reviews?.length) {
      if (q.conflict) review.append(el("p", "qa-fail", "Conflicting review evidence · human review required"));
      review.append(el("p", "qa-muted", "GitHub submissions on the recorded head from repository collaborators other than the PR author."));
      for (const r of reviews) {
        const state = {APPROVED: "Approved", CHANGES_REQUESTED: "Changes requested", COMMENTED: "Commented"}[r.state];
        review.append(el("div", "qa-review", "Review #" + r.id + " · GitHub user #" + r.reviewer + " · " + state + " · " + new Date(r.at).toISOString()));
      }
    } else if (q.status === "matched" && !reviews) {
      review.append(el("p", "qa-muted", "Review history unavailable or incomplete."));
    } else {
      review.append(el("p", "qa-muted", "No independent reviewer findings verified for the current head." +
        (q.status === "matched" ? " A review by the pull request's own author does not count." : "")));
    }
    review.append(el("p", "qa-muted", "No owner decision recorded. Checks and review submissions do not authorize delivery."));
    return [parity, review];
  }

  // The section at a glance: one mark per check and per round, so the state reads before the text.
  // It restates what the rows below record and adds no claim of its own.
  function qaSummary(v, rounds, q) {
    const strip = el("div", "qa-summary");
    const tile = (label, value, marks, meter) => {
      const t = el("div", "qa-tile");
      t.append(el("span", "qa-tile-k", label), el("strong", "", value));
      if (marks?.length) {
        const row = el("span", "qa-marks");
        row.setAttribute("aria-hidden", "true");
        for (const m of marks.slice(0, 24)) row.append(el("span", "qa-mark qa-mark-" + m));
        t.append(row);
      }
      if (meter) {
        const bar = el("progress", "qa-meter");
        bar.max = meter[1]; bar.value = meter[0];
        bar.setAttribute("aria-label", label + ": " + value);
        t.append(bar);
      }
      strip.append(t);
    };
    const mark = o => o === "passed" ? "pass" : o === "not_run" || o === "incomplete" ? "unknown" : "fail";
    const checks = ["passed", "failed", "incomplete"].includes(v.status) && Array.isArray(v.checks) ? v.checks : null;
    tile("Final checks", checks ? checks.filter(c => c.outcome === "passed").length + " of " + checks.length : "Not recorded",
      checks?.map(c => mark(c.outcome)));
    const list = Array.isArray(rounds) ? rounds : [];
    tile("Rounds", list.length ? String(list.length) : "None", list.map(r => roundState(r).mark));
    const matrix = q.matrix, reviews = q.status === "matched" && Array.isArray(q.reviews) ? q.reviews : null;
    const criteria = acceptance(matrix, v);
    if (criteria) {
      const n = criteria.filter(c => c.proven).length;
      tile("Requirements", n + " of " + criteria.length + " proven", criteria.map(c => c.proven ? "pass" : "unknown"));
    } else if (matrix) {
      const linked = new Set((reviews || []).flatMap(r => r.links.filter(l => l.spec >= 0).map(l => l.criterion)));
      const n = matrix.criteria.filter(c => linked.has(c.id)).length;
      tile("Requirements", n + " of " + matrix.criteria.length + " linked", null, [n, Math.max(1, matrix.criteria.length)]);
    } else tile("Requirements", "Not mapped");
    if (matrix) {
      // Gates are the approved lines tagged [machine] or [person]. A machine gate stands on the final checks
      // as a whole; a person gate is never settled here.
      const machine = matrix.criteria.filter(c => c.gate === "machine").length;
      const person = matrix.criteria.filter(c => c.gate === "person").length;
      const state = checks ? (v.status === "passed" ? "pass" : v.status === "failed" ? "fail" : "unknown") : "unknown";
      tile("Gates", machine + person ? machine + " machine · " + person + " person" : "None stated",
        [...Array(machine).fill(state), ...Array(person).fill("unknown")]);
    }
    const open = (reviews || []).flatMap(r => r.links).filter(l => l.state === "open" || l.state === "blocked").length;
    tile("Review", reviews?.length ? reviews.length + (open ? " · " + open + " open" : "") : "None verified",
      reviews?.map(r => r.state === "APPROVED" ? "pass" : r.state === "CHANGES_REQUESTED" ? "fail" : "unknown"));
    return strip;
  }

  function drawQuality() {
    const box = $("quality"), r = meta.run, v = meta.validation || {status: "unrecorded"};
    const pending = pendingRound(r, v), q = meta.quality || {};
    const historical = ["delivery_unconfirmed", "stale", "policy_changed", "closed", "unavailable"].includes(q.status);
    const status = pending ? ["live", "Round " + pending + " · awaiting results"] : {passed: ["good", "Recorded checks passed"], failed: ["bad", "Recorded checks failed"],
      incomplete: ["idle", "Validation incomplete"], unrecorded: ["idle", "No validation receipt"], unavailable: ["bad", "Validation evidence unavailable"]}[v.status] || ["idle", "Validation evidence unavailable"];
    if (historical && v.status === "passed") status.splice(0, 2, "idle", q.status === "delivery_unconfirmed" ? "Checks passed · delivery pending verification" : "Historical checks only");
    const head = el("div", "qa-head");
    head.append(el("h3", "", "Quality Assurance & Code Review"), el("span", "pill " + status[0], status[1]));
    const note = el("p", "qa-muted", "Run-level evidence · Ticket #" + r.ticket + " · revision " + r.revision);
    const content = [head, note, qaSummary(v, meta.rounds, q)];
    const resume = parse(trace.find(e => e.kind === "proposal.resumed")?.data);
    const phase = resumedPhase(resume);
    if (phase) {
      const source = "Resumed refinement from " + short(resume.sourceRun, 19);
      content.push(el("p", "qa-muted", source + (q.matrix?.contract ? "" : " in the " + phase)));
    }
    const freshness = {delivery_unconfirmed: "PR delivery unconfirmed", matched: "PR head, base and check configuration matched", stale: "PR changed · fresh validation required",
      policy_changed: "Check configuration changed · fresh validation required", closed: "PR closed · historical evidence only",
      unavailable: "Current evidence unavailable", no_pr: "No recorded pull request", unverified: "Current PR head and policy not verified"}[q.status];
    const refusal = {github_refused: "GitHub refused Symphony's read of the pull request. Its read token needs Pull requests: read on this repository.",
      github_failed: "Symphony could not read the pull request from GitHub this time."}[q.reason];
    if (q.status === "unavailable" && refusal && v.id) content.push(el("p", "qa-fail", refusal));
    if (freshness && v.id) content.push(el("p", historical ? "qa-fail" : "qa-muted", freshness + (q.at ? " · " + new Date(q.at).toISOString() : "")));
    if (q.status === "delivery_unconfirmed") {
      const row = listed.get(r.name) || {};
      const outcome = parse([...trace].reverse().find(e => e.kind === "run.outcome")?.data);
      const code = outcome?.code ?? row.outcome_code, detail = outcome?.detail ?? row.outcome_detail;
      if (["delivery_github_refused", "delivery_github_unavailable"].includes(code)) {
        const stage = /^(read|write)_(blob|tree|commit|ref|pr|repo)_(auth|forbidden|missing|conflict|invalid|limited|server|network|other)$/.test(detail)
          ? " · " + detail.replaceAll("_", " ") : "";
        content.push(el("p", "qa-fail", (code === "delivery_github_refused" ? "GitHub refused a request" : "GitHub unavailable") + stage +
          (outcome?.retained === true ? " · dispatch lock retained" : "")));
      }
    }
    if (["passed", "failed", "incomplete"].includes(v.status) && Array.isArray(v.checks)) {
      content.push(checkTable(v));
      if (v.cleanup !== "stopped") content.push(el("p", "qa-fail", "Validation environment cleanup unconfirmed."));
      const details = el("details", "qa-binding"); details.open = box.querySelector(".qa-binding")?.open ?? false; details.append(el("summary", "", "Receipt and exact Git objects"));
      for (const [label, value] of [["Receipt", v.id], ["Base commit", v.base], ["Base tree", v.baseTree], ["Candidate commit", v.head], ["Candidate tree", v.tree], ["Check configuration", v.configHash]]) {
        const line = el("div", "qa-hash"); line.append(el("span", "", label), el("code", "", value)); details.append(line);
      }
      details.append(el("p", "qa-muted", "Finished " + new Date(v.finishedAt).toISOString() + " · Checks apply to the recorded candidate only." + (freshness ? "" : " Current PR head and policy not verified.")));
      content.push(details);
    } else {
      const outcome = [...trace].reverse().find(e => e.kind === "run.outcome");
      const od = outcome ? parse(outcome.data) : {}, row = listed.get(r.name) || {};
      const code = od?.code ?? row.outcome_code, detail = od?.detail ?? row.outcome_detail;
      if (pending) content.push(el("p", "qa-muted", "The controller started a check round. No result has been recorded for this round yet."));
      else if (["validation_failed", "validation_check_failed", "validation_commit_mismatch"].includes(code) &&
               ["verify_root", "verify_base", "verify_head", "verify_tree", "verify_diff"].includes(detail))
        content.push(el("p", "qa-fail", "Validation stopped while verifying the pinned baseline (" + detail + ")."));
      else content.push(el("p", "qa-muted", Array.isArray(meta.rounds) && meta.rounds.length
        ? "No final validation receipt is recorded for this run. The rounds below ran while it was live."
        : "No independently recorded check results are available. Test execution and outcomes are unverified."));
    }
    if (Array.isArray(meta.rounds) && meta.rounds.length) content.push(roundsSection(meta.rounds));
    const proposed = new Set();
    const admitted = q.matrix && new Set(q.matrix.files.map(f => f.path));
    for (const event of trace) {
      if (event.kind !== "model.response") continue;
      const calls = parse(event.data)?.toolCalls;
      if (!Array.isArray(calls)) continue;
      for (const c of calls) {
        if (!["propose_edit", "propose_new_file"].includes(c?.name) || typeof c.path !== "string") continue;
        // A model can put arbitrary prose into a path. Prefer the signed scope.
        if (admitted ? !admitted.has(c.path) : c.path.length > 512 ||
            !c.path.split("/").every(part => /^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/.test(part) && !/\.(key|pem)$/i.test(part))) continue;
        if (/(^|\/)(tests?|specs?|__tests__)(\/|$)|(^|\/)test_[^/]+|[._-](test|spec)\.[^/]+$/i.test(c.path)) proposed.add(c.path);
      }
    }
    const tests = el("div", "qa-sub"); tests.append(el("h4", "", "Proposed test changes"),
      el("p", "qa-muted", proposed.size ? "Test-like paths requested by the agent; not proof of accepted changes or execution." : "No test-like proposals found in the available history."));
    if (proposed.size) {
      const items = el("ul", "qa-proposals");
      for (const path of [...proposed].slice(0, 30)) items.append(el("li", "", path));
      tests.append(items);
      if (proposed.size > 30) tests.append(el("p", "qa-muted", (proposed.size - 30) + " more paths"));
    }
    if (historyLoading || trace.some(e => e.kind === "trace.truncated")) tests.append(el("p", "qa-muted", "Recording incomplete; additional proposals may exist."));
    content.push(tests);
    content.push(...reviewSections(q, v, proposed));
    box.replaceChildren(...content);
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
    // The agent's plan and its request for more scope, each file set beside what Ariadne predicted for this run.
    const files = c.plan ? c.plan.files : c.name === "request_scope" && Array.isArray(c.paths) ? c.paths : null;
    if (!files) return row;
    const rings = predictedRings(), box = el("div", "tc-plan"), list = el("ul", "tc-files");
    row.append(el("span", "tc-note", c.plan ? "plan · " + num(files.length) + " files · " + num(c.plan.steps.length) + " steps" : "asks for " + num(files.length) + " more files"));
    for (const path of files) {
      const li = el("li"), ring = rings?.get(path);
      li.append(el("span", "tc-path", path), el("span", ring ? "tc-ring tc-ring-in" : "tc-ring",
        !rings ? "" : ring ? "Ariadne predicted it (" + ring + ")" : "not in Ariadne's prediction"));
      list.append(li);
    }
    box.append(list);
    if (c.plan?.steps.length) { const ol = el("ol", "tc-steps"); for (const step of c.plan.steps) ol.append(el("li", "", step)); box.append(ol); }
    if (c.reason) box.append(el("div", "ev-sub", c.reason));
    if (!c.plan) { const amend = amendment(files); if (amend) box.append(amend); }
    const wrap = el("div", "tc-wrap"); wrap.append(row, box);
    return wrap;
  }
  // The one Sesh sentence that grants a scope request: the approved files plus the ones asked for, at the revision
  // and text this run was approved with. The owner runs it, marks the ticket ready and approves again; nothing here does.
  function amendment(asked) {
    const r = meta?.run, m = meta?.quality?.matrix;
    if (!r || !m || !Array.isArray(m.files) || !/^sha256:[0-9a-f]{64}$/.test(m.textHash || "")) return null;
    const plain = p => typeof p === "string" && /^[A-Za-z0-9._@+\/-]+$/.test(p);
    const added = m.files.filter(f => f.added).map(f => f.path);
    const files = [...new Set([...m.files.filter(f => !f.added).map(f => f.path), ...asked])].filter(p => !added.includes(p));
    if (![...files, ...added].every(plain) || files.length + added.length > 16) return null;
    const sentence = "edit ticket #" + r.ticket + " revision " + r.revision + " hash " + m.textHash + ' files "' + files.join(", ") + '"' + (added.length ? ' new "' + added.join(", ") + '"' : "");
    const wrap = el("div", "tc-amend"), code = el("code", "", sentence), copy = el("button", "copy", "Copy");
    copy.type = "button";
    copy.onclick = async () => { try { await navigator.clipboard.writeText(sentence); copy.textContent = "Copied"; } catch { copy.textContent = "Select and copy"; } };
    wrap.append(el("div", "ev-sub", "To grant it, run this in Sesh, then mark the ticket ready and approve again. A file that does not exist yet belongs under new."), code, copy);
    return wrap;
  }
  // Path -> ring for the run's predicted scope, or null when Ariadne gave none. A prediction, never a limit.
  function predictedRings() {
    for (let i = trace.length - 1; i >= 0; i--) {
      if (trace[i].kind !== "scope.predicted") continue;
      const d = parse(trace[i].data);
      return d?.status === "available" && Array.isArray(d.files) ? new Map(d.files.map(f => [f.path, f.ring])) : null;
    }
    return null;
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
    else if (kind === "checks.started") { label = "checks started"; text = roundText(d); }
    else if (kind === "checks.progress") {
      const step = checkProgress(d);
      label = "checks";
      bad = !!step?.bad;
      text = step ? [roundText(step), step.text, step.detail].filter(Boolean).join(" · ") : "Progress unavailable";
    }
    else if (kind === "checks.finished") {
      label = "checks ended";
      const red = proofFeedback(d);
      bad = red ? !red.recorded : d.passed === false;
      text = [roundText(d), red?.status || (d.incomplete ? "incomplete" : bad ? "failed" : "see QA for recorded evidence"), red?.detail, reasonText(d)].filter(Boolean).join(" · ");
    }
    else if (kind === "context.request" || kind === "context.read" || kind === "context.failed") {
      bad = kind === "context.failed";
      label = bad ? "graph error" : kind === "context.request" ? "graph query" : "graph result";
      text = "Ariadne · " + d.verb + " · " + d.name + (kind === "context.read" ? " · " + num(d.bytes) + " bytes" + (d.clipped ? " · clipped" : "") : "");
    }
    else if (kind === "proposal.saved") { label = "proposal saved"; text = "Durable proposal #" + d.seq + " · " + short(d.head, 12); }
    else if (kind === "proposal.resumed") {
      const phase = resumedPhase(d);
      label = phase ? "resumed refinement" : "resumed proposals";
      text = num(d.inherited) + " inherited · " + num(d.dropped) + " conflicting edits dropped · from " + short(d.sourceRun, 19);
      if (phase) text += " · " + phase + (d.phase === "green" ? " · fresh GREEN validation required" : " · reproduce the failures before implementation");
    }
    else if (kind === "delivery.recovered") { label = "delivery recovered"; text = "Draft PR opened after the interruption · " + short(d.pr, 70); }
    else if (kind === "checkpoint.reused") { label = "checkpoint reused"; text = "Candidate " + short(d.id, 12) + " · fresh validation required · from " + short(d.sourceRun, 19); }
    else if (kind === "check.crashed") {
      label = "test runner crashed"; bad = true;
      text = "Round " + num(d.round) + " · the runner died before it could report a failing test (" + short(String(d.cause ?? "unknown").replaceAll("_", " "), 40) + ") · not the agent's assertion";
    }
    else if (kind === "scope.predicted") {
      label = "predicted scope";
      if (d.status !== "available") text = "Ariadne · no prediction for this run";
      else {
        const files = Array.isArray(d.files) ? d.files : [], a = d.admitted || {}, more = Array.isArray(d.unadmitted) ? d.unadmitted : [];
        text = "Ariadne · " + num(files.length) + " files predicted · " + num(a.predicted) + " of " + num(a.count) + " admitted files among them · a prediction, not a limit";
        if (more.length) body.append(el("div", "note", "Predicted but not admitted: " + more.map(p => fileName(p)).join(", ")));
        if (Array.isArray(a.unpredicted) && a.unpredicted.length) body.append(el("div", "ev-sub", "Admitted but not predicted: " + a.unpredicted.map(p => fileName(p)).join(", ")));
      }
    }
    else if (kind === "scope.compared") {
      const outside = (Array.isArray(d.changed) ? d.changed : []).filter(c => c.ring === "outside");
      label = "scope compared";
      text = num(d.inside) + " changed files inside the prediction · " + num(d.outside) + " outside · nothing was refused for it";
      if (outside.length) body.append(el("div", "ev-sub", "Outside: " + outside.map(c => fileName(c.path)).join(", ")));
    }
    else if (kind === "checkpoint.saved") { label = "checkpoint saved"; text = "Candidate-only · " + short(d.id, 12); }
    else if (kind === "checkpoint.unavailable") { label = "checkpoint unavailable"; text = "Candidate was not preserved."; bad = true; }
    else if (kind === "run.outcome") {
      label = "result"; bad = d.outcome === "failed";
      text = (bad ? "Failed" : d.outcome || "Ended") + (d.code ? ": " + why(d.code) + "." : ".") + (d.detail ? " Stopped at: " + d.detail + "." : "") + (d.retained ? " The dispatch lock was kept." : "") + (d.released ? " The claim was given back." : "");
      if (d.code) body.append(el("div", "note", d.code + (d.detail ? " (" + d.detail + ")" : "")));
    } else if (kind === "trace.truncated") { label = "trace"; text = "The trace reached its size limit; later events are not kept."; bad = true; }
    return { label, text, body, bad };
  }

  function drawEvent(e, inspector) {
    const kind = String(e.kind ?? ""), d = parse(e.data ?? e.detail ?? e.payload ?? {}), timestamp = e.at ?? e.ts, at = typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : null;
    const check = kind.startsWith("checks.");
    const x = typeof d === "object" && d !== null ? describe(kind, d, e.seq) : { label: kind, text: check ? "Progress unavailable" : String(d), body: el("div", "ev-body"), bad: false };
    const li = el(inspector ? "div" : "li", "ev ev-" + kind.replace(/[^a-z]/g, "") + (x.bad ? " is-bad" : "") + (!inspector && selected === e.seq ? " sel" : ""));
    li.dataset.seq = String(e.seq ?? "");
    const w = el("span", "when", at === null ? "Unknown time" : clock(at)); if (at !== null) { li.dataset.at = String(at); w.dataset.at = String(at); }
    const head = el(inspector ? "div" : "button", "ev-line"); if (!inspector) { head.type = "button"; head.setAttribute("aria-label", "Show details: " + x.label + " " + x.text); head.addEventListener("click", () => select(e.seq)); }
    head.append(w, el("span", "kind", (x.bad ? "✕ " : "") + x.label), el("span", "ev-text", x.text));
    li.append(head);
    if (inspector) {
      if (x.body.childNodes.length) li.append(x.body);
      if (check) return li;
      const raw = el("details", "raw"); raw.append(el("summary", "", "Raw data"), el("pre", "", typeof d === "string" ? d : JSON.stringify(d, null, 2)));
      li.append(raw);
    } else if (x.body.childNodes.length && ["run.outcome", "model.response", "model.request"].includes(kind)) li.append(x.body);
    return li;
  }

  // ---- the timeline ------------------------------------------------------------------------------------------
  // A time axis along the top with its labels, one named lane for each kind of thing (the model, files read, edits,
  // problems), the stretch between calls shaded when it is long, a "now" line while the run is live, and range
  // presets. Selecting a mark shows that event in the inspector beside it; the page does not move.
  function timelineBox() {
    const box = el("div", "timeline"); box.id = "timeline";
    const bar = el("div", "tl-bar");
    const rg = el("div", "seg"); rg.setAttribute("role", "group"); rg.setAttribute("aria-label", "Range");
    for (const [ms, label] of [[0, "Whole run"], [300000, "5 min window"], [60000, "1 min window"]]) {
      const b = el("button", "tz" + (range === ms ? " on" : ""), label); b.type = "button"; b.dataset.range = String(ms); b.setAttribute("aria-pressed", String(range === ms));
      b.addEventListener("click", () => { range = ms; for (const x of box.querySelectorAll("button[data-range]")) { const on = Number(x.dataset.range) === range; x.classList.toggle("on", on); x.setAttribute("aria-pressed", String(on)); } drawTimeline(); });
      rg.append(b);
    }
    const tzg = el("div", "seg"); tzg.setAttribute("role", "group"); tzg.setAttribute("aria-label", "Times shown in");
    tzg.append(el("span", "seg-label", "Times:"));
    for (const [v, label] of [["utc", "UTC"], ["local", "Local"]]) {
      const b = el("button", "tz" + (tz === v ? " on" : ""), label); b.type = "button"; b.dataset.tz = v; b.setAttribute("aria-pressed", String(tz === v));
      b.addEventListener("click", () => { tz = v; try { localStorage.setItem("symphony.tz", v); } catch {} for (const x of document.querySelectorAll("button[data-tz]")) { x.classList.toggle("on", x.dataset.tz === tz); x.setAttribute("aria-pressed", String(x.dataset.tz === tz)); } for (const w of document.querySelectorAll(".ev .when[data-at]")) w.textContent = clock(Number(w.dataset.at)); drawTimeline(); drawLive(); });
      tzg.append(b);
    }
    bar.append(rg, tzg);
    box.append(bar, el("div", "tl-svg"), el("p", "tl-sum", ""));
    if (typeof ResizeObserver === "function") new ResizeObserver(() => { if (box === $("timeline")) drawTimeline(); }).observe(box);
    return box;
  }

  function drawTimeline() {
    const box = $("timeline"); if (!box || !recorded) return;
    const NS = "http://www.w3.org/2000/svg", wrap = box.querySelector(".tl-svg");
    const W = Math.max(360, Math.floor(wrap.clientWidth || 1000)), GUT = W < 520 ? 66 : 96, H = 214, L = GUT + 4, R = W - 10;
    const first = recorded.start, running = !!meta && ACTIVE.includes(meta.run.state), now = Date.now();
    const end = Math.max(running ? now : 0, recorded.end);
    const t1 = range && playhead !== null ? Math.min(end, Math.max(first + range, playhead + range / 2)) : end;
    const t0 = range ? Math.max(first, t1 - range) : first;
    const x = (t) => L + ((Math.min(Math.max(t, t0), t1) - t0) / Math.max(1, t1 - t0)) * (R - L);
    timelineScale = { t0, t1, x };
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
    const spans = playable.filter((e) => e.kind === "model.response").map((e) => [Number(e.at) - (parse(e.data).latencyMs || 0), Number(e.at)]).sort((a, b) => a[0] - b[0]);
    let cursor = first;
    for (const [a, b] of spans) { if (a - cursor > 5000 && a > t0 && cursor < t1) svg.append(tip(mk("rect", { x: x(cursor), y: lanes.model[0], width: Math.max(1, x(a) - x(cursor)), height: lanes.model[1] - lanes.model[0], class: "gap" }), "No model call for " + span(a - cursor))); cursor = Math.max(cursor, b); }
    if (running && now - cursor > 5000 && cursor < t1 && now > t0) svg.append(tip(mk("rect", { x: x(cursor), y: lanes.model[0], width: Math.max(1, x(now) - x(cursor)), height: lanes.model[1] - lanes.model[0], class: "gap" }), "No model call for " + span(now - cursor)));
    const marks = [], mark = (node, e, name) => { node.setAttribute("tabindex", "0"); node.setAttribute("role", "button"); node.setAttribute("aria-label", name); node.dataset.seq = String(e.seq); if (selected === e.seq) node.classList.add("sel"); node.addEventListener("click", () => select(e.seq)); node.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); select(e.seq); } else if (ev.key === "ArrowRight") { ev.preventDefault(); step(e.seq, 1); } else if (ev.key === "ArrowLeft") { ev.preventDefault(); step(e.seq, -1); } }); svg.append(node); marks.push(node); };
    let modelMs = 0;
    for (const e of playable) {
      const d = parse(e.data), at = Number(e.at);
      if (e.kind === "model.response") {
        const lat = d.latencyMs || 0, a = x(at - lat), b = x(at); modelMs += lat;
        if (at < t0 || at - lat > t1) continue;
        const w = Math.max(2, b - a - 1), slow = lat > 60000;
        const name = `Call ${d.call}, replied in ${span(lat)}, ${num(d.usage?.completion ?? 0)} tokens`;
        const r = tip(mk("rect", { x: a, y: lanes.model[0] + 2, width: w, height: lanes.model[1] - lanes.model[0] - 4, class: "mcall" + (slow ? " slow" : "") }), name + (d.usage?.reasoning != null ? ` (${num(d.usage.reasoning)} reasoning)` : ""));
        mark(r, e, name);
        if (w > 86) svg.append(mk("text", { x: a + 6, y: (lanes.model[0] + lanes.model[1]) / 2 + 4, class: "bar-label" }, `#${d.call} · ${span(lat)}`));
        else if (w > 30) svg.append(mk("text", { x: a + 4, y: (lanes.model[0] + lanes.model[1]) / 2 + 4, class: "bar-label" }, `#${d.call}`));
        for (const c of d.toolCalls || []) if (c.name === "propose_edit" || c.name === "propose_new_file") { const cy = (lanes.edit[0] + lanes.edit[1]) / 2, m = tip(mk("path", { d: `M${b} ${cy - 8} l7 8 l-7 8 l-7 -8 z`, class: "prop" }), `${c.name} ${c.path ?? ""}`); mark(m, e, `${c.name === "propose_edit" ? "Edit" : "New file"}: ${fileName(c.path)}, in call ${d.call}`); }
      } else if (e.kind === "repo.read") {
        if (at >= t0 && at <= t1) svg.append(tip(mk("line", { x1: x(at), x2: x(at), y1: lanes.read[0] + 3, y2: lanes.read[1] - 3, class: "read" }), `Read ${d.path ?? ""}`));
      } else if (e.kind === "model.error" || e.kind === "repo.error" || e.kind === "run.outcome") {
        // A result is a problem only when the run failed: one that was submitted, or ended another way, gets a tick.
        const fine = e.kind === "run.outcome" && d.outcome !== "failed" && !d.code;
        if (at >= t0 && at <= t1) mark(tip(mk("text", { x: x(at), y: (lanes.bad[0] + lanes.bad[1]) / 2 + 6, class: fine ? "x ok" : "x", "text-anchor": "middle" }, fine ? "✓" : "✕"), e.kind + (d.code ? " " + d.code : "")), e, e.kind === "run.outcome" ? "Result: " + (d.outcome || "ended") : "Error: " + e.kind);
      } else if (e.kind === "model.request") {
        for (const m of d.new || []) if (problem(m) && at >= t0 && at <= t1) svg.append(tip(mk("text", { x: x(at), y: (lanes.bad[0] + lanes.bad[1]) / 2 + 6, class: "x", "text-anchor": "middle" }, "✕"), "Refused: " + String(m.preview).slice(0, 90)));
      }
    }
    if (running && now <= t1) svg.append(mk("line", { x1: x(now), x2: x(now), y1: 34, y2: 190, class: "now" }), mk("text", { x: Math.min(x(now), R - 4), y: 205, class: "now-label", "text-anchor": "end" }, "now"));
    const line = mk("line", { id: "playhead-line", x1: L, x2: L, y1: 34, y2: 190, class: "playhead", "aria-hidden": "true" });
    const knob = mk("circle", { id: "playhead-knob", cx: L, cy: 34, r: 4, class: "playhead-knob", "aria-hidden": "true" });
    svg.append(line, knob);
    svg.addEventListener("click", (ev) => {
      if (ev.target.closest("[role=button]")) return;
      const rect = svg.getBoundingClientRect(), px = (ev.clientX - rect.left) * W / rect.width;
      if (px < L || px > R) return;
      pausePlayback(); seek(t0 + (px - L) / (R - L) * (t1 - t0));
    });
    wrap.replaceChildren(svg); paintPlayback();
    const busy = Math.min(modelMs, end - first), pct = Math.round((busy / Math.max(1, end - first)) * 100);
    box.querySelector(".tl-sum").textContent = `${zoneName()} · ${span(end - first)} in all · the model was working for ${span(busy)} (${pct}%) · ${trace.length} events${running ? " · live" : ""}`;
  }

  // ---- what is selected --------------------------------------------------------------------------------------
  function inspectorBox() {
    const box = el("section", "inspector"); box.id = "inspector"; box.hidden = true; box.setAttribute("aria-label", "Selected event");
    return box;
  }
  function select(seq) {
    const e = trace.find((x) => x.seq === seq);
    if (!e) return;
    pausePlayback();
    if (recorded && typeof e.at === "number" && Number.isFinite(e.at)) seek(Number(e.at), seq);
    else { setSelected(seq, true); paintPlayback(); }
  }
  function setSelected(seq, scroll) {
    const box = $("inspector"); if (!box || selected === seq) return;
    selected = seq;
    const e = trace.find((x) => x.seq === seq);
    if (e) {
      const bar = el("div", "insp-bar"), title = el("h3", "", "Selected event");
      const btn = (label, aria, fn) => { const b = el("button", "insp-btn", label); b.type = "button"; b.setAttribute("aria-label", aria); b.addEventListener("click", fn); return b; };
      bar.append(title, btn("◀", "Previous event", () => step(seq, -1)), btn("▶", "Next event", () => step(seq, 1)), btn("Close", "Close the selected event", () => deselect()));
      box.replaceChildren(bar, drawEvent(e, true)); box.hidden = false;
    } else { box.hidden = true; box.replaceChildren(); }
    for (const n of document.querySelectorAll("#run .sel")) n.classList.remove("sel");
    if (!e) return;
    for (const n of document.querySelectorAll(".tl [data-seq]")) if (n.dataset.seq === String(seq)) n.classList.add("sel");
    const feed = $("run").querySelector(".feed"), li = feed?.querySelector(`.ev[data-seq="${seq}"]`);
    if (!li) return;
    li.classList.add("sel");
    // Scroll the transcript, not the page or playback controls.
    if (scroll && feed.scrollHeight > feed.clientHeight) {
      const fr = feed.getBoundingClientRect(), lr = li.getBoundingClientRect();
      if (lr.top < fr.top || lr.top > fr.bottom - 40) feed.scrollTop += lr.top - fr.top;
    }
  }
  function deselect() { pausePlayback(); setSelected(null, false); paintPlayback(); }
  function step(seq, dir) {
    if (!playable.length) return;
    const i = playable.findIndex((e) => e.seq === seq);
    const index = i >= 0 ? i + dir : playhead === null ? (dir < 0 ? playable.length - 1 : 0) : playable.findIndex((e) => Number(e.at) >= playhead);
    const next = playable[Math.min(playable.length - 1, Math.max(0, index))]; if (next) select(next.seq);
  }
  document.addEventListener("keydown", (ev) => { if (!display && ev.key === "Escape" && selected !== null) deselect(); });

  (async () => {
    try {
      const me = await (await fetch("/api/auth/me", { credentials: "same-origin" })).json();
      if (!me.can_sign_in) return showGate("Sign-in is not available yet. Try again in a minute.");
      if (!me.signed_in) return showGate(null);
      admitted = true;
      if (!display) {
        import("./profile-seal.js").then(({ setScreenPlace }) => {
          if (!admitted) return;
          publish = publisher(setScreenPlace);
          publish(meta?.run, playhead, selected, range, false);
          if (me.seal) $("me").setAttribute("seal", `${me.seal.form}-${me.seal.colour}-${me.seal.mark}`);
          $("me").hidden = false;
        }).catch(() => { /* A missing seal must not block the authenticated viewer. */ });
      }
      loadRuns();
    } catch { showGate("Sign-in is not available yet. Try again in a minute."); }
  })();
})();
