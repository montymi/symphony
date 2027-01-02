// The viewer's theme configurator, after montymi/kits designkit: palettes, mode, display font and corner radius,
// kept in this browser, exported as the kit's JSON. Only CSS custom properties change, set through the CSSOM
// (the page's CSP forbids inline style attributes, and this needs none).
(() => {
  const KEY = "symphony.theme.v1";
  const ROOT = document.documentElement;
  const PALETTES = window.SYMPHONY_PALETTES || [];
  const FONTS = [
    { name: "Serif", css: 'Newsreader, Georgia, "Times New Roman", serif' },
    { name: "Sans", css: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' },
    { name: "Mono", css: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace' },
    // A geometric sans from what the device already has: the page loads no fonts from anywhere.
    { name: "Player", css: 'Figtree, "Avenir Next", Avenir, "Nunito Sans", "Segoe UI", system-ui, -apple-system, Roboto, sans-serif' },
  ];
  const GREEN_ROOM = Math.max(0, PALETTES.findIndex((p) => p.name === "Green Room"));
  const DEFAULT = { palette: GREEN_ROOM, mode: "dark", font: 3, radius: 8 };
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  let state = { ...DEFAULT };

  function load() {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || "null");
      if (raw && typeof raw === "object") {
        const p = Number(raw.palette), f = Number(raw.font), r = Number(raw.radius);
        state = {
          palette: Number.isInteger(p) && p >= 0 && p < PALETTES.length ? p : DEFAULT.palette,
          mode: raw.mode === "light" || raw.mode === "dark" ? raw.mode : DEFAULT.mode,
          font: Number.isInteger(f) && f >= 0 && f < FONTS.length ? f : DEFAULT.font,
          radius: Number.isFinite(r) ? Math.min(24, Math.max(0, Math.round(r))) : DEFAULT.radius,
        };
      }
    } catch { state = { ...DEFAULT }; }
  }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* private mode: the choice lasts until the page closes */ } }

  function apply() {
    const pal = PALETTES[state.palette];
    if (!pal) return;
    const c = pal[state.mode];
    const set = (k, v) => ROOT.style.setProperty(k, v);
    set("--bg", c.background); set("--panel", c.surface); set("--raised", c.surfaceAlt); set("--line", c.border);
    set("--text", c.text); set("--dim", c.muted); set("--focus", c.ring);
    set("--pr", c.primary); set("--prt", c.primaryText); set("--ac", c.accent); set("--acs", c.accentSurface);
    set("--good", state.mode === "dark" ? "#7ee2a8" : "#2f7a4f");
    set("--bad", state.mode === "dark" ? "#f2a07b" : "#a8442a");
    set("--warn", state.mode === "dark" ? "#e0b25a" : "#8a5d0b");
    set("--r", state.radius + "px");
    set("--display", FONTS[state.font].css);
    ROOT.dataset.mode = state.mode;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", c.background);
  }

  function exported() {
    const pal = PALETTES[state.palette];
    return { name: pal.name, inspiration: pal.inspiration, fonts: { body: FONTS[1].css, display: FONTS[state.font].css },
      spacing: { 1: 4, 2: 8, 3: 12, 4: 16, 5: 24, 6: 32, 7: 48, 8: 64, 9: 96 },
      radii: { small: Math.round(state.radius / 2), medium: state.radius, large: state.radius * 2 }, light: pal.light, dark: pal.dark };
  }

  function row(label, control) { const r = el("label", "cfg-row"); r.append(el("span", "cfg-k", label), control); return r; }
  function select(options, value, onchange) {
    const s = el("select", "cfg-in");
    options.forEach((o, i) => { const opt = el("option", "", o); opt.value = String(i); s.append(opt); });
    s.value = String(value);
    s.addEventListener("change", () => onchange(Number(s.value)));
    return s;
  }
  function build() {
    const panel = document.getElementById("cfg");
    const btn = document.getElementById("theme-btn");
    if (!panel || !btn) return;
    const redraw = () => { apply(); save(); };
    const pal = select(PALETTES.map((p) => p.name), state.palette, (v) => { state.palette = v; redraw(); });
    const mode = select(["Dark", "Light"], state.mode === "dark" ? 0 : 1, (v) => { state.mode = v === 0 ? "dark" : "light"; redraw(); });
    const font = select(FONTS.map((f) => f.name), state.font, (v) => { state.font = v; redraw(); });
    const radius = el("input", "cfg-in"); radius.type = "range"; radius.min = "0"; radius.max = "24"; radius.step = "1"; radius.value = String(state.radius);
    const out = el("output", "cfg-out", state.radius + "px");
    radius.addEventListener("input", () => { state.radius = Number(radius.value); out.textContent = state.radius + "px"; redraw(); });
    const copy = el("button", "", "Copy JSON"); copy.type = "button";
    copy.addEventListener("click", async () => {
      const text = JSON.stringify(exported(), null, 2);
      try { await navigator.clipboard.writeText(text); copy.textContent = "Copied"; } catch { copy.textContent = "Copy failed"; }
      setTimeout(() => { copy.textContent = "Copy JSON"; }, 1500);
    });
    const reset = el("button", "", "Reset"); reset.type = "button";
    reset.addEventListener("click", () => {
      state = { ...DEFAULT }; pal.value = String(DEFAULT.palette); mode.value = "0"; font.value = String(DEFAULT.font); radius.value = String(DEFAULT.radius); out.textContent = DEFAULT.radius + "px"; redraw();
    });
    const rr = el("div", "cfg-slider"); rr.append(radius, out);
    const actions = el("div", "cfg-actions"); actions.append(copy, reset);
    panel.append(row("Palette", pal), row("Mode", mode), row("Display font", font), row("Corner radius", rr), actions);
    btn.addEventListener("click", () => { panel.hidden = !panel.hidden; btn.setAttribute("aria-expanded", String(!panel.hidden)); });
  }

  load();
  apply();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build); else build();
})();
