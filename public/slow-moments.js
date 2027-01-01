// The slow-load recorder (#1752): any request, page opening or frozen tab on this page that waits over 2 s is noted
// with where the time went: the server (its Server-Timing stamp, src/front.ts stampServerTime), the tab (the main
// thread blocked, from a heartbeat timer running late), a busy server's refusals (the tries it answered "busy, try again"
// and the waits between them, #3220) and the network (the rest). A classic script before app.js, so
// it hears the page open; base.js api() reports each request to it, and core.js's route() dims the page (body
// .navigating) while it opens one. The report goes out a moment after the pause ends, kept on this device until it's
// taken, so a tab that froze or was offline sends it later or on its next load. It never throws and never holds up the page.
// Each moment also says what held the tab (#3108), from Chrome's Long Animation Frames: https://developer.chrome.com/docs/web-platform/long-animation-frames
(() => {
  // Tests turn the times down (test/slow-recorder-browser.test.ts sets this before the script runs); a page never does.
  /** @type {{ slow?: number, sendAfterLoad?: number }} */
  const knob = /** @type {{ citadelSlowKnobs?: { slow?: number, sendAfterLoad?: number } }} */ (globalThis).citadelSlowKnobs ?? {};
  const SLOW = knob.slow ?? 2000,
    TICK = 250,
    KEY = 'cc-slow-moments',
    KEEP = 20,
    KEPT_MS = 120_000;
  // A gap this long is a sleeping computer, not a frozen tab. shortcut: a real freeze longer than this goes unrecorded; raise it if one ever does.
  const ASLEEP = 120_000;
  const tab = Math.random().toString(36).slice(2, 6);
  const ua = navigator.userAgent;
  const device =
    [/Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone' : /Mac/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Other', /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'browser'].join(
      ' · ',
    ) + (matchMedia('(display-mode: standalone), (display-mode: window-controls-overlay)').matches ? ' · installed app' : '');

  /**
   * @typedef {{ kind: string, what: string, start: number, end: number, server: number | null, refused: [number, number][], page: string }} Moment
   * @typedef {[number, number, number | null, string, number | null]} Request
   */
  /**
   * @param {[number, number, ...unknown[]][]} list
   * @param {number} now
   */
  const trim = (list, now) => {
    while (list.length && list[0][1] < now - KEPT_MS) list.shift();
  };
  // The heartbeat: each time it runs late by over 100 ms, the tab was blocked for that long. Kept two minutes.
  /** @type {[number, number][]} */
  const blocked = []; // [start, end] in performance.now() time
  let last = performance.now();
  setInterval(() => {
    const now = performance.now(),
      late = now - last - TICK;
    last = now;
    if (document.hidden || late < 100 || late > ASLEEP) return; // a hidden tab's timers are slowed on purpose
    blocked.push([now - late, now]);
    trim(blocked, now);
    if (late > SLOW) noteMoment('freeze', '', now - late, now, null);
  }, TICK);
  document.addEventListener('visibilitychange', () => {
    last = performance.now();
  });

  // What held the tab: every frame over 50 ms with the scripts of ours in it over 5 ms (Chrome and Edge 123+; elsewhere none).
  /** @typedef {{ name: string, startTime: number, duration: number, renderStart: number, scripts: { startTime: number, duration: number, forcedStyleAndLayoutDuration: number, invoker: string, sourceURL: string, sourceFunctionName: string }[] }} Frame */
  /** @type {[number, number, Frame][]} */
  const frames = [];
  /** @type {PerformanceObserver | null} */
  let framesSeen = null;
  /** @param {PerformanceEntryList} list */
  const keepFrames = (list) => {
    for (const e of list) frames.push([e.startTime, e.startTime + e.duration, /** @type {Frame} */ (/** @type {unknown} */ (e))]);
    trim(frames, performance.now());
  };
  try {
    if (PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
      framesSeen = new PerformanceObserver((l) => keepFrames(l.getEntries()));
      framesSeen.observe({ type: 'long-animation-frame', buffered: true });
    }
  } catch {}
  /** A script's file, or its host when it isn't Citadel's. The page asks for its own under /c/ (index.html). @param {string} url */
  const fileOf = (url) => {
    try {
      const u = new URL(url);
      return u.origin === location.origin ? u.pathname.replace(/^\/(c\/)?/, '') || 'the page' : u.host || u.protocol;
    } catch {
      return '';
    }
  };
  /** "renderHistory in thread.js", or what called it when the function has no name. @param {Frame['scripts'][number]} s */
  const scriptName = (s) => {
    // last-minute.js wraps every request (#3143), so Chrome names it for whatever ran after one: say only that.
    const file = fileOf(s.sourceURL).replace(/^last-minute\.js$/, '');
    return `${s.sourceFunctionName || s.invoker || 'a script'}${file ? ` in ${file}` : ''}`.split('?')[0].slice(0, 100);
  };

  // Those frames name what started each script, and after an await that is the request helper whoever asked. So Chrome's
  // own sampler (a page needs the Document-Policy header, server.ts) notes the functions running ten times a second while
  // the tab is seen: https://developer.mozilla.org/en-US/docs/Web/API/JS_Self-Profiling_API
  const SAMPLE_MS = 100;
  /** @typedef {{ resources: string[], frames: { name: string, resourceId?: number }[], stacks: { frameId: number, parentId?: number }[], samples: { timestamp: number, stackId?: number }[] }} Trace */
  /** @typedef {EventTarget & { sampleInterval: number, stop(): Promise<Trace> }} Sampler */
  /** @type {Sampler | null} */
  let sampler = null;
  let every = SAMPLE_MS; // what the browser made of it
  /** @type {Trace[]} */
  let traces = []; // every one that reaches into the last two minutes
  /** Start sampling afresh, and keep what was sampled so far. */
  async function sampleAfresh() {
    const was = sampler;
    sampler = null;
    try {
      const Made = /** @type {{ Profiler?: new (o: { sampleInterval: number, maxBufferSize: number }) => Sampler }} */ (globalThis).Profiler;
      if (Made && !document.hidden) {
        sampler = new Made({ sampleInterval: SAMPLE_MS, maxBufferSize: KEPT_MS / SAMPLE_MS });
        every = sampler.sampleInterval || SAMPLE_MS;
        sampler.addEventListener('samplebufferfull', () => void sampleAfresh(), { once: true });
      }
    } catch {} // no header (an older server), or a browser without it
    try {
      const trace = await was?.stop();
      if (trace) traces = [...traces, trace].filter((t) => (t.samples.at(-1)?.timestamp ?? 0) > performance.now() - KEPT_MS);
    } catch {}
  }
  void sampleAfresh();
  document.addEventListener('visibilitychange', () => void sampleAfresh());
  /** The stretches from `a` to `b` the tab was blocked. What held it is measured in these only, so its parts add up to tab_ms. */
  /** @param {number} a @param {number} b @returns {[number, number][]} */
  const stuck = (a, b) => blocked.map(([x, y]) => /** @type {[number, number]} */ ([Math.max(x, a), Math.min(y, b)])).filter(([x, y]) => y > x);
  /**
   * The functions most of our scripts' time from `a` to `b` went into while the tab was blocked, down to where it splits up, and the ms in the last:
   * ["mountChat › renderHistory › drawEvent in thread.js", 1900].
   * @param {number} a @param {number} b @returns {[string, number] | null}
   */
  function mostlyIn(a, b) {
    const spans = stuck(a, b);
    /** @typedef {{ n: number, name: string, file: string, next: Map<string, Node> }} Node */
    /** @type {Node} */
    const root = { n: 0, name: '', file: '', next: new Map() };
    for (const t of traces)
      for (const s of t.samples) {
        if (s.stackId == null || !spans.some(([x, y]) => s.timestamp >= x && s.timestamp <= y)) continue;
        const stack = [];
        for (let at = /** @type {number | undefined} */ (s.stackId); at != null; at = t.stacks[at].parentId) stack.unshift(t.frames[t.stacks[at].frameId]);
        root.n++;
        let node = root;
        for (const f of stack) {
          const file = fileOf(f.resourceId == null ? '' : t.resources[f.resourceId]);
          const key = `${f.name} ${file}`;
          const next = node.next.get(key) ?? { n: 0, name: f.name, file, next: new Map() };
          node.next.set(key, next);
          next.n++;
          node = next;
        }
      }
    const path = [];
    for (let node = root; ; ) {
      const best = [...node.next.values()].sort((x, y) => y.n - x.n)[0];
      if (!best || best.n < root.n / 2) break;
      if (best.name && best.file) path.push(best);
      node = best;
    }
    const last = path.at(-1);
    return last
      ? [
          `${path
            .slice(-3)
            .map((p) => p.name)
            .join(' › ')} in ${last.file}`.slice(0, 160),
          Math.round(last.n * every),
        ]
      : null;
  }
  // Chat items drawn (messages, tool steps, notes), those within a moment of each other as one: [first, last, how many, the Taskmaster chat's view].
  /** @type {[number, number, number, string | undefined][]} */
  const drawn = [];
  /**
   * What held the tab from `a` to `b`, in ms: our scripts by name, drawing, the rest of those frames (`busy`: restyling between scripts, or an extension, whose scripts Chrome doesn't list), and none of these (`other`:
   * the browser, the computer or an extension, none of which a page can see).
   * @param {number} a @param {number} b @param {number} tabMs
   */
  function heldBy(a, b, tabMs) {
    if (framesSeen) keepFrames(framesSeen.takeRecords());
    const spans = stuck(a, b);
    /** @param {number} x @param {number} y */
    const within = (x, y) => spans.reduce((n, [p, q]) => n + Math.max(0, Math.min(y, q) - Math.max(x, p)), 0);
    /** @type {Map<string, [number, number]>} */
    const by = new Map();
    let script = 0,
      render = 0,
      busy = 0;
    for (const [start, end, f] of frames) {
      let ours = 0,
        late = 0; // scripts inside the frame's drawing (requestAnimationFrame and the like)
      for (const s of f.scripts) {
        const ms = within(s.startTime, s.startTime + s.duration);
        if (!ms) continue;
        ours += ms;
        if (f.renderStart && s.startTime >= f.renderStart) late += ms;
        const was = by.get(scriptName(s)) ?? [0, 0];
        by.set(scriptName(s), [was[0] + ms, was[1] + Math.min(ms, s.forcedStyleAndLayoutDuration)]);
      }
      script += ours;
      const drew = f.renderStart ? Math.max(0, within(f.renderStart, end) - late) : 0;
      render += drew;
      busy += Math.max(0, within(start, end) - ours - drew);
    }
    const log = drawn.filter(([x, y]) => y >= a - TICK && x <= b);
    return {
      ...(framesSeen && tabMs >= 100
        ? {
            by: [...by]
              .sort((x, y) => y[1][0] - x[1][0])
              .slice(0, 4)
              .map(([name, [ms, layout]]) => [name, Math.round(ms), Math.round(layout)]),
            script: Math.round(script),
            render: Math.round(render),
            busy: Math.round(busy),
            other: Math.round(Math.max(0, tabMs - script - render - busy)),
          }
        : {}),
      ...(log.length ? { drawn: log.reduce((n, d) => n + d[2], 0), view: log.at(-1)?.[3] } : {}),
    };
  }

  // Every request in the last two minutes, fast ones too: a page opening is often several of them.
  /** @type {Request[]} */
  const requests = []; // [start, end, server ms or null, what, when it was last asked again or null]
  // The page's address over time, so a wait is put on the page it started on.
  /** @type {[number, string][]} */
  const pages = [[-Infinity, location.hash || '#/']];
  addEventListener('hashchange', () => {
    pages.push([performance.now(), location.hash || '#/']);
    if (pages.length > 50) {
      pages.shift();
      pages[0][0] = -Infinity;
    }
  });
  /** @param {number} t */
  const pageAt = (t) => /** @type {[number, string]} */ (pages.findLast(([at]) => at <= t))[1];

  /**
   * @param {number} start
   * @param {number} end
   */
  const tabTime = (start, end) => blocked.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, end) - Math.max(a, start)), 0);
  /** How long a read was being refused, requests refused at the same time counted once and the tab's own time left out. @param {[number, number][]} spans */
  const refusedTime = (spans) => {
    let sum = 0,
      upTo = -Infinity;
    for (const [a, b] of spans.sort((x, y) => x[0] - y[0])) {
      const from = Math.max(a, upTo);
      if (b <= from) continue;
      sum += b - from - tabTime(from, b);
      upTo = b;
    }
    return sum;
  };
  /** @param {string | null | undefined} h */
  const serverMs = (h) => {
    const m = /(?:^|,)\s*app;dur=([\d.]+)/.exec(h || '');
    return m ? Number(m[1]) : null;
  };

  /** @type {Moment[]} */
  const note = []; // moments waiting for the heartbeat to catch up, so their tab time is whole
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /**
   * @param {string} kind
   * @param {string} what
   * @param {number} start
   * @param {number} end
   * @param {number | null} server
   * @param {number | null} [askedAgain] when a read refused as busy was last asked again
   */
  function noteMoment(kind, what, start, end, server, askedAgain = null) {
    if (end - start <= SLOW) return;
    note.push({ kind, what, start, end, server, refused: askedAgain == null ? [] : [[start, askedAgain]], page: pageAt(start) });
    clearTimeout(/** @type {ReturnType<typeof setTimeout>} */ (timer));
    timer = setTimeout(settle, 1000); // after the heartbeat has measured the pause
  }

  // Each moment's split, then kept and sent. A page opening takes the requests inside it (the slowest names it and
  // gives its server time), and a freeze inside any other moment is already in that moment's tab time.
  async function settle() {
    const moments = note.splice(0);
    try {
      const opens = moments.filter((m) => m.kind === 'open');
      /**
       * @param {Moment} m
       * @param {Moment} w
       */
      const inside = (m, w) => w !== m && w.start <= m.start + TICK && w.end >= m.end - TICK;
      for (const o of opens) {
        const within = requests.filter(([a, b]) => a >= o.start - TICK && b <= o.end + TICK);
        const slowest = within.reduce((/** @type {Request | null} */ s, r) => (!s || r[1] - r[0] > s[1] - s[0] ? r : s), null);
        if (slowest) {
          o.what = slowest[3];
          o.server = within.reduce((/** @type {number | null} */ s, r) => (r[2] == null ? s : Math.max(s ?? 0, r[2])), null);
          o.refused = within.flatMap(([a, , , , again]) => (again == null ? [] : [[Math.max(a, o.start), again]]));
        }
      }
      const rows = moments
        .filter((m) => !(m.kind === 'freeze' && moments.some((w) => w.kind !== 'freeze' && inside(m, w))) && !(m.kind === 'request' && opens.some((o) => inside(m, o))))
        .map((m) => {
          const total = m.end - m.start,
            tabMs = Math.min(total, tabTime(m.start, m.end)),
            server = m.server == null ? null : Math.min(m.server, total - tabMs),
            // After the server's: in a page opening, a read refused beside one the server was slow on didn't hold it up.
            refused = m.refused.length ? Math.min(total - tabMs - (server ?? 0), refusedTime(m.refused)) : null;
          return { kind: m.kind, what: m.what, page: m.page, at: Math.round(performance.timeOrigin + m.start), tab: tab, total, server, refused, held: heldBy(m.start, m.end, tabMs), tab_ms: tabMs, network: Math.max(0, total - tabMs - (refused ?? 0) - (server ?? 0)) };
        });
      if (rows.length) localStorage.setItem(KEY, JSON.stringify([...kept(), ...rows].slice(-KEEP)));
      // Kept first, named after: a reload while the sampler answers (2 s at most) loses only the names.
      if (sampler && rows.some((r) => r.tab_ms >= 100)) {
        naming++;
        await Promise.race([sampleAfresh(), new Promise((r) => setTimeout(r, 2000))]).finally(() => naming--);
        const named = kept().map((k) => {
          const r = rows.find((x) => x.tab_ms >= 100 && JSON.stringify(x) === JSON.stringify(k));
          if (!r) return k;
          const start = r.at - performance.timeOrigin,
            mostly = mostlyIn(start, start + r.total);
          if (!mostly) return k;
          const held = { ...r.held, mostly };
          if (held.script != null && held.busy != null) {
            // Samples are 0.1 s apart, so never more than was measured. Frames leave out scripts under 5 ms: the sampler saw those.
            mostly[1] = Math.min(mostly[1], held.script + held.busy);
            const unlisted = Math.max(0, mostly[1] - held.script);
            held.script += unlisted;
            held.busy -= unlisted;
          }
          return { ...r, held };
        });
        if (named.length) localStorage.setItem(KEY, JSON.stringify(named));
      }
    } catch {}
    send();
  }
  /** @returns {{ at: number, kind: string, what: string }[]} */
  const kept = () => {
    try {
      return JSON.parse(localStorage.getItem(KEY) || '[]');
    } catch {
      return [];
    }
  };

  let sending = false;
  let naming = 0; // moments kept and waiting for their names: settle() sends once they have them
  function send() {
    const moments = kept();
    if (sending || naming || !moments.length) return;
    sending = true;
    fetch('api/slow-moments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device, tab, moments }), keepalive: true })
      .then(
        (res) => {
          // Taken, or refused as it is (signed out, malformed): either way not sent again. Offline or restarting: kept.
          if (res.ok || (res.status >= 400 && res.status < 500)) {
            const left = kept().filter((m) => !moments.some((s) => s.at === m.at && s.kind === m.kind && s.what === m.what));
            if (left.length) localStorage.setItem(KEY, JSON.stringify(left));
            else localStorage.removeItem(KEY);
          }
        },
        () => {},
      )
      .finally(() => {
        sending = false;
      });
  }

  /** @type {{ citadelSlow?: unknown }} */ (globalThis).citadelSlow = {
    /** Each time the tab was blocked lately, in performance.now() time, with the scripts that held it longest (last-minute.js). */
    frozen: () =>
      blocked.map(([start, end]) => ({
        start,
        end,
        by: heldBy(start, end, end - start)
          .by?.slice(0, 2)
          .map(([name, ms]) => `${name} ${ms} ms`),
      })),
    /**
     * One request from api(): `start` from performance.now() as it was sent, `res` its answer or null if it failed.
     * @param {string | undefined} method
     * @param {unknown} path
     * @param {number} start
     * @param {Response | null} res
     * @param {number | null} [askedAgain] when it was last asked again after the server said it was busy
     */
    request(method, path, start, res, askedAgain = null) {
      try {
        const end = performance.now(),
          what = `${method || 'GET'} ${String(path).split('?')[0].slice(0, 140)}`,
          // Given up on while still refused: that last refusal's own time is in the busy time already.
          server = askedAgain != null && res?.status === 503 ? null : serverMs(res?.headers.get('server-timing'));
        requests.push([start, end, server, what, askedAgain]);
        trim(requests, end);
        noteMoment('request', what, start, end, server, askedAgain);
      } catch {}
    },
    /** A chat item (a message, a tool step, a note) was drawn, in which view of a Taskmaster's chat (thread.js appendEvent). @param {string} [view] */
    drew(view) {
      const now = performance.now(),
        l = drawn.at(-1);
      if (l && now - l[1] < 50 && l[3] === view) {
        l[1] = now;
        l[2]++;
      } else {
        drawn.push([now, now, 1, view]);
        trim(drawn, now);
      }
    },
  };

  // Opening a page inside Citadel (a scheme, a minion, the Status page): from route() dimming the page to drawing it.
  let loaded = false,
    /** @type {number | null} */
    opening = null;
  const watch = () =>
    new MutationObserver(() => {
      const dim = document.body.classList.contains('navigating');
      if (dim && opening == null) opening = performance.now();
      else if (!dim && opening != null) {
        if (loaded) noteMoment('open', '', opening, performance.now(), null);
        opening = null;
      }
    }).observe(document.body, { attributeFilter: ['class'] });
  if (document.body) watch();
  else document.addEventListener('DOMContentLoaded', watch);

  // Opening Citadel: from the navigation to the page's load event, the HTML's own server time included.
  addEventListener('load', () =>
    setTimeout(() => {
      loaded = true;
      try {
        const nav = /** @type {PerformanceNavigationTiming | undefined} */ (performance.getEntriesByType('navigation')[0]);
        // Served from the service worker's copy (no bytes came over the network), its Server-Timing is an old visit's.
        const server = nav?.transferSize === 0 ? 0 : (nav?.serverTiming?.find((t) => t.name === 'app')?.duration ?? null);
        if (nav) noteMoment('load', '', 0, nav.loadEventStart, server);
      } catch {}
      // What an earlier page kept (it froze, closed or was offline), a while after this one opened.
      setTimeout(send, knob.sendAfterLoad ?? 5000);
    }),
  );
  addEventListener('online', send);
})();
