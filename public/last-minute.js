// The last minute of what this page did, for the right-click menu's "That was wrong" (#3143): what was pressed, page
// changes, requests, live-update drops, errors and frozen moments, oldest first. It stays in the page's memory, and goes
// out only with a message the person sends (last-minute-note.js). Citadel's page loads it (pick.js) and so does every
// app's (app-menu.js), so it stands alone: no imports. What it never keeps: typed text, message text, request or answer
// bodies, a query's values, or an address part that could be a token.

/** @typedef {{ at: number, what: string }} Moment `at`: Date.now() time */
/** @typedef {{ start: number, end: number, by?: string[] }} Frozen in performance.now() time */

const KEEP_MS = 60_000;
const KEEP = 400; // a page that floods it keeps the newest

/** @type {{ at: number, end: number, what: string }[]} */
const kept = [];
/** Requests still out. @type {Set<{ at: number, what: string }>} */
const waiting = new Set();

/** @param {string} what @param {number} [at] when it began */
function add(what, at = Date.now()) {
  const end = Date.now();
  kept.push({ at, end, what: what.slice(0, 300) });
  while (kept.length > KEEP || (kept.length && kept[0].end < end - KEEP_MS)) kept.shift();
}

/** What the recorder does must never break the page it watches. @template {unknown[]} A @param {(...a: A) => void} f @returns {(...a: A) => void} */
const safely =
  (f) =>
  (...a) => {
    try {
      f(...a);
    } catch {}
  };

/** @param {number} ms */
const took = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

/** The box last typed in, and its line. @type {{ el: EventTarget | null, entry: { end: number } | undefined }} */
let typing = { el: null, entry: undefined };
/** What that box holds now, only to cut it out of what's kept. */
const typedNow = () => {
  const { el } = typing;
  return (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : el instanceof HTMLElement ? el.textContent : '').trim();
};
/** @param {string} s */
const slug = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-');

// A part of an address is cut out when it's long (a token, a title) and not a script's name, has escapes in it
// (somebody's words), or is what was just typed (a search an app puts in its path).
/** @param {string} path */
const cleanPath = (path) => {
  const words = slug(typedNow());
  return path
    .split('/')
    .map((s) => (s.includes('%') || (s.length >= 20 && !/^[a-z]+([-_.][a-z]+)*\.m?js$/i.test(s)) || (words && slug(s) === words) ? '…' : s))
    .join('/');
};
/** @param {string} query */
const cleanQuery = (query) => {
  const names = [...new Set(new URLSearchParams(query).keys())].filter((k) => /^[\w-]{1,20}$/.test(k));
  return names.length ? `?${names.map((k) => `${k}=…`).join('&')}` : '';
};
/** An address with nothing private in it: its path, and the names (not the values) of what it asks. @param {unknown} url */
export function cleanUrl(url) {
  try {
    const u = new URL(String(url), document.baseURI);
    if (!/^(https?|wss?):$/.test(u.protocol)) return u.protocol;
    const [route, query = ''] = u.hash.split('?');
    return (u.host === location.host ? '' : u.host) + cleanPath(u.pathname) + cleanQuery(u.search) + cleanPath(route) + cleanQuery(query);
  } catch {
    return 'an address';
  }
}

// ---------- what was pressed ----------

const CONTROL = 'button, a[href], input, select, textarea, summary, label, [role=button], [role=tab], [role=menuitem], [role=option], [role=switch], [contenteditable]:not([contenteditable=false]), [data-part]';
// Words inside these are somebody's, not the page's own.
const WORDS = '.log, .msg, .replies, .cui-chat, .cui-md, pre, a[href], [role=option], [contenteditable]:not([contenteditable=false])';
/** @type {Record<string, string>} */
const KIND = { a: 'link', input: 'field', textarea: 'text box', select: 'dropdown', summary: 'section toggle' };

/** The control pressed, by its label and where to find it in the code; never what's typed in it. @param {EventTarget | null} target */
function control(target) {
  if (!(target instanceof Element)) return 'the page';
  const el = target.closest(CONTROL) ?? target;
  const tag = el.tagName.toLowerCase();
  const own = el.matches('button, [role=button], [role=tab], [role=menuitem], [role=switch], summary, label') && !el.closest(WORDS) ? el.textContent : el instanceof HTMLInputElement && /^(button|submit|reset)$/.test(el.type) ? el.value : '';
  // What follows a colon is what the control is about ("Answer: Ship it"), often somebody's words.
  const name = (el.getAttribute('aria-label') || own || '').replace(/\s+/g, ' ').trim().replace(/: .+/, ': …');
  const part = el.closest('[data-part]')?.getAttribute('data-part');
  const link = el instanceof HTMLAnchorElement ? ` to ${cleanUrl(el.href)}` : '';
  const classes = [...el.classList].slice(0, 2).map((c) => `.${c}`);
  // A long name is likelier content than a label, so it's left out rather than cut short.
  return `${el.getAttribute('role') ?? KIND[tag] ?? tag}${name && name.length <= 60 ? ` "${name}"` : ''}${link} (${tag}${classes.join('')}${part ? `, part ${part}` : ''})`;
}

/** One line for a run of typing in one box. @param {Event} e */
function typed(e) {
  const el = e.composedPath()[0] ?? null;
  if (el instanceof HTMLInputElement && /^(checkbox|radio|button|submit|reset)$/.test(el.type)) return; // its click says it
  if (typing.el === el && typing.entry && typing.entry === kept.at(-1)) {
    typing.entry.end = Date.now();
    return;
  }
  add(`${el instanceof HTMLSelectElement ? 'picked in' : 'typed in'} ${control(el)}`);
  typing = { el, entry: kept.at(-1) };
}

/** @param {KeyboardEvent} e */
function key(e) {
  if (e.repeat || e.isComposing) return;
  // Only keys that do something: a letter counts with Ctrl or Cmd (AltGr, which types, is Ctrl+Alt on Windows).
  const combo = (e.ctrlKey || e.metaKey) && !e.altKey && /^[a-z0-9]$/i.test(e.key);
  if (combo || /^(Enter|Escape|F\d+|ContextMenu)$/.test(e.key)) add(`pressed ${combo ? `${e.metaKey ? 'Cmd' : 'Ctrl'}+${e.key.toUpperCase()}` : e.key} in ${control(e.composedPath()[0])}`);
}

// ---------- requests and live updates ----------

/** A request's start; call what it returns with how it ended. @param {string} method @param {unknown} url */
function asked(method, url) {
  const r = { at: Date.now(), what: `${method.toUpperCase()} ${cleanUrl(url)}` };
  waiting.add(r);
  return (/** @type {string | number} */ end) => {
    if (waiting.delete(r)) add(`${r.what} → ${end} in ${took(Date.now() - r.at)}`, r.at);
  };
}

function watchRequests() {
  globalThis.fetch = new Proxy(globalThis.fetch, {
    apply(fetch, self, args) {
      /** @type {ReturnType<typeof asked>} */
      let done = () => {};
      safely(() => {
        const [input, init] = args;
        done = asked(String(init?.method ?? (input instanceof Request ? input.method : 'GET')), input instanceof Request ? input.url : input);
      })();
      // The caller gets this promise, so a failure nobody catches still counts as uncaught.
      return Reflect.apply(fetch, self, args).then(
        (/** @type {Response} */ res) => {
          done(res.status);
          return res;
        },
        (/** @type {unknown} */ err) => {
          done(err instanceof DOMException && /Abort|Timeout/.test(err.name) ? `given up (${err.name})` : 'failed, no answer');
          throw err;
        },
      );
    },
  });
  // Uploads with a progress bar.
  const open = XMLHttpRequest.prototype.open;
  /** @type {WeakMap<XMLHttpRequest, [string, unknown]>} */
  const opened = new WeakMap();
  XMLHttpRequest.prototype.open = new Proxy(open, {
    apply(fn, self, args) {
      opened.set(self, [String(args[0]), args[1]]);
      return Reflect.apply(fn, self, args);
    },
  });
  XMLHttpRequest.prototype.send = new Proxy(XMLHttpRequest.prototype.send, {
    apply(fn, self, args) {
      safely(() => {
        const done = asked(.../** @type {[string, unknown]} */ (opened.get(self)));
        self.addEventListener('loadend', () => done(self.status || 'failed, no answer'), { once: true });
      })();
      return Reflect.apply(fn, self, args);
    },
  });
  /** @param {EventTarget} live @param {unknown} url @param {string} drop the event a drop fires */
  const watch = (live, url, drop) => {
    const name = `live updates (${cleanUrl(url)})`;
    live.addEventListener('open', () => add(`${name} connected`));
    live.addEventListener(drop, (e) => add(`${name} ${e instanceof CloseEvent ? `closed, code ${e.code}` : 'dropped'}`));
  };
  const watched = safely(watch);
  globalThis.EventSource = new Proxy(globalThis.EventSource, {
    construct(Made, args, target) {
      const live = Reflect.construct(Made, args, target);
      watched(live, args[0], 'error');
      return live;
    },
  });
  globalThis.WebSocket = new Proxy(globalThis.WebSocket, {
    construct(Made, args, target) {
      const live = Reflect.construct(Made, args, target);
      watched(live, args[0], 'close');
      return live;
    },
  });
}

// ---------- page changes, errors, frozen moments ----------

let here = '';
function moved() {
  const now = cleanUrl(location.href);
  if (now === here) return;
  if (here) add(`went to ${now}`);
  here = now;
}

// The browser's own errors, whole: these name code (Chrome's words, and Safari's for the common ones). Any other error's words can hold anything (a box's
// text, a server's answer), so it gives its kind only, and its place says which it was.
const NATIVE =
  /^(Uncaught )?(\w+: )?(Cannot (read|set) properties of (null|undefined) \((reading|setting) '[\w$]+'\)|[\w$.]+ is not (a function|defined|iterable|a constructor)|Cannot access '[\w$]+' before initialization|Assignment to constant variable\.|Maximum call stack size exceeded|Failed to fetch|Load failed|(undefined|null) is not an object \(evaluating '[\w$.]+'\)|Can't find variable: [\w$]+|ResizeObserver loop .*|Script error\.)$/;
/** @param {unknown} err @param {unknown} message */
function errorText(err, message) {
  const words = typedNow();
  // A name in them can still be what was typed: rows[box.value].
  if (NATIVE.test(String(message))) return words ? String(message).replaceAll(`'${words}'`, "'…'") : String(message);
  return `${err instanceof DOMException || err instanceof Error ? String(err.name).replace(/\W.*/s, '') : 'something'} (its words are left out)`;
}
/** @param {string} kind @param {unknown} err @param {unknown} message @param {string} [place] */
function failed(kind, err, message, place) {
  const at =
    place ??
    /(https?:\/\/[^\s)]+?):(\d+):\d+/
      .exec(String(/** @type {{ stack?: unknown } | null} */ (err)?.stack ?? ''))
      ?.slice(1)
      .join(':');
  const [, file = '', line = ''] = /^(.*?):(\d+)$/.exec(at ?? '') ?? [];
  add(`${kind}: ${errorText(err, message)}${file ? ` at ${cleanUrl(file)}:${line}` : ''}`);
}

/** Citadel's page measures its own pauses (slow-moments.js); an app's page has this heartbeat. @type {Frozen[]} */
const late = [];
const slow = /** @type {{ citadelSlow?: { frozen?: () => Frozen[] } }} */ (globalThis).citadelSlow;
function heartbeat() {
  const TICK = 250;
  let last = performance.now();
  setInterval(() => {
    const now = performance.now(),
      ms = now - last - TICK;
    last = now;
    // A hidden tab's timers are slowed on purpose, and a gap over two minutes is a sleeping computer.
    if (!document.hidden && ms >= FROZEN_MS && ms < 120_000) late.push({ start: now - ms, end: now });
    while (late.length && late[0].end < now - KEEP_MS) late.shift();
  }, TICK);
  document.addEventListener('visibilitychange', () => {
    last = performance.now();
  });
}
const FROZEN_MS = 200;

/** The last minute, oldest first. @returns {Moment[]} */
export function lastMinute() {
  const now = Date.now();
  /** @type {Moment[]} */
  const frozen = [];
  safely(() => {
    const epoch = now - performance.now();
    for (const f of slow?.frozen?.() ?? late) {
      if (f.end - f.start >= FROZEN_MS && epoch + f.end >= now - KEEP_MS) frozen.push({ at: Math.round(epoch + f.start), what: `page frozen for ${took(f.end - f.start)}${f.by?.length ? ` (${f.by.join(', ')})` : ''}` });
    }
  })();
  return [...kept.filter((k) => k.end >= now - KEEP_MS).map(({ at, what }) => ({ at, what })), ...[...waiting].map((r) => ({ at: r.at, what: `${r.what} → still no answer after ${took(now - r.at)}` })), ...frozen].sort((a, b) => a.at - b.at);
}

if (typeof document !== 'undefined') {
  const quiet = { capture: true, passive: true };
  addEventListener(
    'click',
    safely((e) => add(`pressed ${control(e.composedPath()[0])}`)),
    quiet,
  );
  addEventListener(
    'contextmenu',
    safely((e) => add(`right-clicked or held ${control(e.composedPath()[0])}`)),
    quiet,
  );
  addEventListener('input', safely(typed), quiet);
  addEventListener('keydown', safely(key), quiet);
  addEventListener(
    'error',
    safely((e) => e instanceof ErrorEvent && failed('error', e.error, e.message, `${e.filename}:${e.lineno}`)),
  );
  addEventListener(
    'unhandledrejection',
    safely((e) => failed('uncaught rejection', e.reason, e.reason?.message ?? e.reason)),
  );
  addEventListener('online', () => add('the device came back online'));
  addEventListener('offline', () => add('the device went offline'));
  document.addEventListener('visibilitychange', () => add(document.hidden ? 'the page was hidden' : 'the page was shown again'));
  const opened = Math.round(performance.timeOrigin);
  if (opened > Date.now() - KEEP_MS) add('the page was opened', opened);
  moved();
  addEventListener('hashchange', moved);
  addEventListener('popstate', moved);
  // An app that changes its address with pushState fires neither.
  /** @type {{ navigation?: EventTarget }} */ (globalThis).navigation?.addEventListener('currententrychange', moved);
  safely(watchRequests)();
  if (!slow?.frozen) heartbeat();
}
