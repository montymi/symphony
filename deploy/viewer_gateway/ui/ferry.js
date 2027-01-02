// One crossing, shared by two pages. Opening an app from the Styx homepage puts its key on the ferry;
// the app's own page then carries the same ferry on, from where it was, until the app is ready.
// So the animation runs while the app loads, not before it.
//
// The homepage calls styxFerry.leave(). An app loads this file first thing in its <head>:
//   <script src="/ferry.js" data-icon="/favicon.svg" data-ready="#root > *"></script>
// data-icon is the picture on the app's key; data-ready is a selector that matches once the app has
// something to show. Without a fresh note from the homepage the file does nothing, so a direct visit is
// unchanged. The note holds a time, a place and at most two letters. It says nothing about the person.
//
// Source: assets/ferry.js in montymi/styx. Change it there: the apps hold copies.
(() => {
  'use strict';
  const NOTE = 'styx_ferry';
  const BOARD_MS = 380; // the key's hop from the dial into the ferry
  const CROSS_MS = 1100; // from the click until the ferry has left the page
  const AGAIN_MS = 1350; // an app still loading then sees the ferry come round again
  const LAP_MS = 2400;
  const STALE_MS = 10000; // a note older than this is from another time: a sign-in page came between
  const GIVE_UP_MS = 8000; // whatever happens, the app is never hidden for longer
  const SVG = 'http://www.w3.org/2000/svg';
  const LIGHT = {
    paper: '#f2eee5',
    ink: '#161814',
    green: '#1e4a36',
    ember: '#b83a22',
    rule: '#cfc8b8',
  };
  const DARK = {
    paper: '#151b17',
    ink: '#f2eee5',
    green: '#a3d4b5',
    ember: '#e8765c',
    rule: '#485249',
  };
  const script = document.currentScript;
  const domain = location.hostname.replace(/^[^.]+\./, '');

  const ease = (t) => t * t * (3 - 2 * t);
  const px = (n) => n.toFixed(2) + 'px';
  const shift = (x, y) => 'translate(' + px(x) + ',' + px(y) + ')';
  const steps = (count, frame) => Array.from({ length: count + 1 }, (_, i) => frame(i / count));
  // Set one by one: a page whose policy refuses style attributes still allows this.
  const dress = (node, style) => {
    for (const [name, value] of Object.entries(style)) node.style.setProperty(name, value);
    return node;
  };
  const box = (style) =>
    dress(document.createElement('div'), { position: 'absolute', top: '0', left: '0', ...style });

  function boat(ink, scale) {
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '149 0 100 84');
    const draw = (d, width, alpha) => {
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', width ? 'none' : ink.ember);
      path.setAttribute('stroke-linecap', 'round');
      if (width) {
        path.setAttribute('stroke', ink.ember);
        path.setAttribute('stroke-width', width);
      }
      if (alpha) path.setAttribute('opacity', alpha);
      svg.append(path);
    };
    draw('M158 46l82-3-17 12h-49z');
    draw('M196 19a4 4 0 1 0 8 0a4 4 0 1 0-8 0');
    draw('M195 46l4-20 9 7 9-4M199 26l-9 11', 4);
    draw('M207 9l25 52', 2);
    draw('M167 65h64', 1.7, 0.6);
    draw('M175 71h46', 1.7, 0.4);
    draw('M185 77h28', 1.7, 0.25);
    return dress(svg, {
      position: 'absolute',
      left: px(-50 * scale),
      top: px(-50 * scale),
      width: px(100 * scale),
      height: px(84 * scale),
      'transform-origin': '50% 50%',
      overflow: 'visible',
    });
  }

  // Lines of current, drawn once and then only slid along. The pattern repeats every `tile` pixels.
  function river(ink, width) {
    const tile = 360,
      height = 110;
    const ratio = Math.min(devicePixelRatio || 1, 2);
    const canvas = document.createElement('canvas');
    canvas.width = (width + tile) * ratio;
    canvas.height = height * ratio;
    const pen = canvas.getContext('2d');
    pen.scale(ratio, ratio);
    pen.strokeStyle = ink.green;
    pen.lineCap = 'round';
    for (let row = 0; row < 8; row++) {
      const y = 2 + 6 * row ** 1.4;
      pen.lineWidth = 1.1 + row * 0.12;
      pen.globalAlpha = 0.7 * (1 - row / 9);
      for (let n = 0; n < (row ? 3 : 1); n++) {
        const seed = Math.abs(Math.sin(row * 12.9 + n * 78.2) * 43758.5) % 1;
        const from = row ? ((n + seed * 0.6) * tile) / 3 : 0;
        const long = row ? 24 + seed * 60 : tile;
        for (let x = from - tile; x < width + tile; x += tile) {
          pen.beginPath();
          pen.moveTo(x, y);
          pen.lineTo(x + long, y);
          pen.stroke();
        }
      }
    }
    return {
      canvas: dress(canvas, {
        width: px(width + tile),
        height: px(height),
        position: 'absolute',
        left: '0',
        top: '0',
      }),
      tile,
    };
  }

  // trip: start (ms since 1970), x, y and size of the key on the dial, left, top and scale of the ferry, mark.
  function cross(trip, { icon, fresh }) {
    const { start, x, y, size, left, top, scale, mark } = trip;
    const ink = matchMedia('(prefers-color-scheme: dark)').matches ? DARK : LIGHT;
    const width = innerWidth;
    const heading = left < width / 2 ? -1 : 1; // out by the nearer bank
    const way = (heading < 0 ? left : width - left) + 60 * scale;
    // Every part moves by the one clock, so the second page finds the ferry where the first left it.
    const run = (node, frames, options) => {
      const motion = node.animate(frames, { fill: 'both', ...options });
      motion.currentTime = Math.max(0, Date.now() - start);
    };

    const scene = dress(document.createElement('div'), {
      position: 'fixed',
      top: '0',
      left: '0',
      right: '0',
      bottom: '0',
      'z-index': '2147483647',
      overflow: 'hidden',
      display: 'block',
      margin: '0',
    });
    scene.id = 'styx-ferry';
    scene.setAttribute('aria-hidden', 'true');

    const back = box({ right: '0', bottom: '0', background: ink.paper });
    const water = river(ink, width);
    const stream = box({ top: px(top - 30 * scale - 6) });
    stream.append(water.canvas);
    back.append(stream);
    run(stream, [{ transform: shift(0, 0) }, { transform: shift(-water.tile, 0) }], {
      duration: 16000,
      iterations: Infinity,
    });
    if (fresh) run(back, [{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: 'ease-out' });

    const vessel = box({ 'will-change': 'transform' });
    run(
      vessel,
      steps(24, (t) => ({ transform: shift(left + heading * way * t ** 1.8, top) })),
      { delay: BOARD_MS, duration: CROSS_MS - BOARD_MS },
    );
    const near = -60 * scale,
      far = width + 60 * scale;
    run(
      vessel,
      [
        { transform: shift(heading < 0 ? far : near, top) },
        { transform: shift(heading < 0 ? near : far, top) },
      ],
      { delay: AGAIN_MS, duration: LAP_MS, iterations: Infinity, fill: 'none' },
    );

    const deck = box({});
    run(
      deck,
      [
        { transform: shift(0, 0) },
        { transform: shift(0, 5 * scale) },
        { transform: shift(0, -2 * scale) },
        { transform: shift(0, 0) },
      ],
      { delay: BOARD_MS, duration: 420, easing: 'ease-out' },
    );
    const sway = box({});
    run(
      sway,
      [
        { transform: shift(0, -1.4) + ' rotate(-1.1deg)' },
        { transform: shift(0, 1.4) + ' rotate(1.1deg)' },
      ],
      { duration: 1100, iterations: Infinity, direction: 'alternate', easing: 'ease-in-out' },
    );
    const hull = boat(ink, scale);
    if (heading < 0)
      run(
        hull,
        steps(8, (t) => ({ transform: 'scaleX(' + Math.cos(Math.PI * ease(t)).toFixed(3) + ')' })),
        { duration: BOARD_MS },
      );

    const key = box({
      width: px(size),
      height: px(size),
      margin: px(-size / 2),
      display: 'grid',
      'place-items': 'center',
      'box-sizing': 'border-box',
      overflow: 'hidden',
      border: '1px solid ' + ink.rule,
      'border-radius': '50%',
      background: ink.paper,
      color: ink.ink,
      font: '500 ' + px(size * 0.3) + '/1 Newsreader, Georgia, serif',
    });
    if (mark || !icon) key.textContent = mark;
    else {
      const image = new Image();
      image.alt = '';
      image.src = icon;
      key.append(dress(image, { width: '58%', height: '58%', 'object-fit': 'contain' }));
    }
    const seat = { x: -27 * scale * heading, y: -18 * scale };
    run(
      key,
      steps(14, (t) => {
        const at = ease(t);
        return {
          transform:
            shift(
              (x - left) * (1 - at) + seat.x * at,
              (y - top) * (1 - at) + seat.y * at - Math.sin(Math.PI * at) * 26,
            ) +
            ' scale(' +
            (1 + ((27 * scale) / size - 1) * at).toFixed(3) +
            ')',
        };
      }),
      { duration: BOARD_MS },
    );

    sway.append(hull, key);
    deck.append(sway);
    vessel.append(deck);
    scene.append(back, vessel);
    document.documentElement.append(scene);
    return scene;
  }

  function write(value, seconds) {
    document.cookie =
      NOTE +
      '=' +
      value +
      '; Max-Age=' +
      seconds +
      '; Path=/; Domain=' +
      domain +
      '; Secure; SameSite=Lax';
  }

  function read() {
    const found = document.cookie.match(new RegExp('(?:^|; )' + NOTE + '=([^;]*)'));
    if (!found) return null;
    write('', 0); // once only: a reload of the app is not a crossing
    const [start, x, y, size, left, top, scale, mark = ''] = found[1].split('_');
    const trip = {};
    for (const [name, value] of Object.entries({ start, x, y, size, left, top, scale })) {
      trip[name] = Number(value);
      if (!value || !Number.isFinite(trip[name])) return null;
    }
    const age = Date.now() - trip.start;
    if (
      age < 0 ||
      age > STALE_MS ||
      trip.size < 8 ||
      trip.size > 400 ||
      trip.scale < 0.2 ||
      trip.scale > 3
    )
      return null;
    trip.mark = Array.from(decodeURIComponent(mark)).slice(0, 2).join('');
    return trip;
  }

  function arrive({ ready, icon }) {
    const trip = read();
    if (
      !trip ||
      !document.documentElement.animate ||
      matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return;
    const scene = cross(trip, { icon });
    const since = Date.now();
    const wait = setInterval(() => {
      const done =
        Date.now() - trip.start >= CROSS_MS &&
        document.readyState !== 'loading' &&
        document.querySelector(ready);
      if (!done && Date.now() - since < GIVE_UP_MS) return;
      clearInterval(wait);
      scene.style.setProperty('pointer-events', 'none');
      const fade = scene.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: 240,
        easing: 'ease-in',
        fill: 'both',
      });
      fade.onfinish = () => scene.remove();
    }, 40);
  }

  // The homepage's half: shows the crossing there and, for an app that carries it on, leaves the note.
  // Returns what ends it. An app without this file has to be opened after CROSS_MS instead.
  function leave(trip, icon, carriedOn) {
    const start = Date.now();
    const scene = cross({ ...trip, start }, { icon, fresh: true });
    if (!carriedOn) return () => scene.remove();
    const places = [trip.x, trip.y, trip.size, trip.left, trip.top, trip.scale].map((n) =>
      Number(n.toFixed(3)),
    );
    write([start, ...places, encodeURIComponent(trip.mark)].join('_'), STALE_MS / 1000);
    return () => {
      scene.remove();
      write('', 0);
    };
  }

  if (script?.dataset.ready) {
    try {
      arrive(script.dataset);
    } catch {
      document.querySelector('#styx-ferry')?.remove();
    }
  } else window.styxFerry = { leave, CROSS_MS };
})();
