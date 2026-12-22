// The scan behind one-until.test.ts's sync-spawn guard (#2800): a test that serves something from its own process and
// then runs a child with spawnSync/execFileSync against it freezes, because the server can't answer while this thread
// waits for the child. `// sync-ok: <why>` on the row or the row above lets one through.

export const SYNC_OK = /\/\/\s*sync-ok:\s*\S/;

// Comments, string and regex bodies blanked (same length, newlines kept); `${}` code in templates stays.
function code(t: string) {
  const out = t.split('');
  const blank = (a: number, b: number) => {
    for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  const stack: number[] = []; // brace depth inside each open `${`
  let i = 0,
    last = '';
  const template = () => {
    const from = i;
    for (; i < t.length; i++) {
      if (t[i] === '\\') i++;
      else if (t[i] === '`') {
        blank(from, i);
        i++;
        return;
      } else if (t[i] === '$' && t[i + 1] === '{') {
        blank(from, i);
        i += 2;
        stack.push(0);
        return;
      }
    }
  };
  while (i < t.length) {
    const c = t[i];
    if (c === '/' && t[i + 1] === '/') {
      const e = t.indexOf('\n', i);
      blank(i, e < 0 ? t.length : e);
      i = e < 0 ? t.length : e;
      continue;
    }
    if (c === '/' && t[i + 1] === '*') {
      const close = t.indexOf('*/', i + 2);
      const e = close < 0 ? t.length : close + 2;
      blank(i, e);
      i = e;
      continue;
    }
    if (c === "'" || c === '"') {
      let e = i + 1;
      while (e < t.length && t[e] !== c && t[e] !== '\n') e += t[e] === '\\' ? 2 : 1;
      blank(i + 1, e);
      i = e + 1;
      last = c;
      continue;
    }
    if (c === '/' && (last === '' || '(,=:[!&|?{};+-*%<>^~'.includes(last) || /\breturn\s*$/.test(t.slice(Math.max(0, i - 8), i)))) {
      let e = i + 1,
        set = false;
      while (e < t.length && t[e] !== '\n' && (set || t[e] !== '/')) {
        if (t[e] === '\\') e++;
        else if (t[e] === '[') set = true;
        else if (t[e] === ']') set = false;
        e++;
      }
      blank(i + 1, e);
      i = e + 1;
      last = 'x';
      continue;
    }
    if (c === '`') {
      i++;
      template();
      last = '`';
      continue;
    }
    if (stack.length && c === '{') stack[stack.length - 1]++;
    if (stack.length && c === '}') {
      if (stack[stack.length - 1] === 0) {
        stack.pop();
        i++;
        template();
        continue;
      }
      stack[stack.length - 1]--;
    }
    if (!/\s/.test(c)) last = c;
    i++;
  }
  return out.join('');
}
function span(s: string, i: number, stopComma = true) {
  let d = 0;
  for (; i < s.length; i++) {
    const c = s[i];
    if ('([{'.includes(c)) d++;
    else if (')]}'.includes(c)) {
      if (d-- === 0) return i;
    } else if (d === 0 && (c === ';' || (stopComma && c === ',') || (c === '\n' && !/[=(+?:&|]\s*$/.test(s.slice(Math.max(0, i - 40), i)) && !/^\s*[?:.+&|]/.test(s.slice(i + 1, i + 40))))) return i;
  }
  return s.length;
}
// The end of the block that holds offset i.
const blockEnd = (s: string, i: number) => {
  let d = 0;
  for (; i < s.length; i++) {
    if (s[i] === '{') d++;
    else if (s[i] === '}' && d-- === 0) return i;
  }
  return s.length;
};
/** `{ a, b: c }` as [key, name] pairs. */
const pairs = (pattern: string) => [...pattern.matchAll(/(\w+)(?:\s*:\s*(\w+))?/g)].map((m) => [m[1], m[2] ?? m[1]] as const);
/** Each named function and arrow in `t` (code already blanked), with its body. */
function functions(t: string): [string, string][] {
  return [...t.matchAll(/\b(?:const\s+(\w+)\s*=\s*(?:async\s*)?\([^)]*\)[^=\n]*=>|function\s+(\w+)\s*\([^)]*\)[^{\n]*(?=\{))\s*/g)].map((m) => {
    const at = m.index + m[0].length;
    return [m[1] ?? m[2], t.slice(at, t[at] === '{' ? blockEnd(t, at + 1) : span(t, at))];
  });
}

/**
 * The lines of `text` where a sync child is handed the address of a server this same process runs. It reads names, not
 * types, so it misses an address passed through process.env, through a helper call that builds the env, one a
 * factory returns as a bare string, or a server imported from a fixture it doesn't know.
 */
export function syncSpawns(text: string): number[] {
  const t = code(text);
  // A file's own `function serve` is not ours; its own helpers that open a server are factories too.
  const factories = ['createServer', 'serveUi', 'serveApp', 'serve', 'standInMandate'].filter((f) => !new RegExp(`\\bfunction ${f}\\b|\\bconst ${f}\\s*=`).test(t));
  for (const [name, body] of functions(t)) if (/\bcreateServer\(/.test(body)) factories.push(name);
  for (const m of t.matchAll(/\bcreate\w*Server\s+as\s+(\w+)/g)) factories.push(m[1]);
  type B = { name: string; from: number; to: number; server: boolean };
  const tainted: B[] = [];
  const scopeOf = (name: string, at: number) => {
    // the block that declares `name`, seen from `at`
    let best = -1;
    for (const d of t.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(?:${name}\\b|[^;=\\n]*,\\s*${name}\\b|\\{[^}=]*\\b${name}\\b)`, 'g'))) if (d.index <= at && blockEnd(t, d.index) >= at && d.index > best) best = d.index;
    return best < 0 ? { from: 0, to: t.length } : { from: best, to: blockEnd(t, best) };
  };
  const taint = (name: string, at: number, server: boolean) => {
    const s = scopeOf(name, at);
    if (tainted.some((b) => b.name === name && b.from === s.from && b.server === server)) return false;
    tainted.push({ name, ...s, server });
    return true;
  };
  for (const m of t.matchAll(new RegExp(`(?<![.\\w])(\\{[^{}=]*\\}|\\w+)\\s*(?::\\s*[\\w.<>]+)?\\s*=(?![=>])\\s*(?:await\\s+)?(?:${factories.join('|')})\\s*(?:<[^>\\n]*>)?\\(`, 'g'))) {
    if (m[1][0] !== '{') taint(m[1], m.index + m[0].length, true);
    // `{ base }`, `{ server: mandate }`: an address, or a server under its own name or another
    else for (const [key, name] of pairs(m[1])) if (/^(base|url|port|origin|server)$/.test(key)) taint(name, m.index + m[0].length, key === 'server');
  }
  for (const m of t.matchAll(new RegExp(`(\\w+)\\s*=\\s*\\(\\s*await\\s+(?:${factories.join('|')})\\b`, 'g'))) {
    const rhs = t.slice(m.index, span(t, m.index + m[0].indexOf('(')));
    if (/\)\s*\.\s*(base|url|port|origin)\b/.test(rhs)) taint(m[1], m.index, false);
  }
  // the temp root's `tmp.serve(server)` resolves to the port it listens on
  for (const m of t.matchAll(/(\w+)\s*=\s*await\s+\w+\.serve\(/g)) taint(m[1], m.index, false);
  if (!tainted.length) return [];
  const uses = (from: number, to: number) => {
    const s = t.slice(from, to);
    return (
      tainted.filter((b) => {
        // a plain name, but not an object key (`{ base: 1 }`); a server only through its address
        const re = b.server ? `(?<![.\\w])${b.name}(?:\\.server)?!?\\s*(?:\\.\\s*(?:base|url|port|origin)\\b|\\.address\\(\\))` : `(?<!\\w|(?<!\\.\\.)\\.)(?!(?<=[{,]\\s*)${b.name}\\s*:)${b.name}\\b`;
        return [...s.matchAll(new RegExp(re, 'g'))].some((u) => from + u.index >= b.from && from + u.index <= b.to);
      }).length > 0
    );
  };
  for (let grew = true; grew; ) {
    grew = false;
    // `x =`, `x.URL =` and `const { port } =`
    for (const m of t.matchAll(/(?<![.\w])(?:(\w+)(?:\.\w+|\[[^\]\n]*\])?\s*(?::\s*[\w.<>[\] |]+)?|(?:const|let)\s+(\{[^{}=]*\})\s*)=(?![=>])\s*/g)) {
      const at = m.index + m[0].length,
        end = span(t, at),
        rhs = t.slice(at, end);
      if (m[1] === 'process' || /^(?!String\()\w+\(|^await\b|\b(spawn|spawnSync|bootServer|exec\w*)\(|=>/.test(rhs) || !uses(at, end)) continue;
      for (const name of m[1] ? [m[1]] : pairs(m[2]).map((p) => p[1])) if (taint(name, m.index + m[0].indexOf(name), false)) grew = true;
    }
  }
  const SYNC = 'spawnSync|execFileSync|execSync';
  const runners = new Set(SYNC.split('|'));
  for (const [name, fn] of functions(t)) if (new RegExp(`\\b(${SYNC})\\(`).test(fn)) runners.add(name);
  const rows = text.split('\n');
  const out: number[] = [];
  for (const m of t.matchAll(new RegExp(`(?<!\\w)(?<!function )(?:(?:${SYNC})|(?<!\\.)(?:${[...runners].join('|')}))\\s*\\(`, 'g'))) {
    const at = m.index + m[0].length;
    let e = at,
      d = 0;
    for (; e < t.length; e++) {
      if ('([{'.includes(t[e])) d++;
      else if (')]}'.includes(t[e]) && d-- === 0) break;
    }
    const line = t.slice(0, m.index).split('\n').length;
    if (uses(at, e) && !SYNC_OK.test(rows[line - 1]) && !SYNC_OK.test(rows[line - 2] ?? '')) out.push(line);
  }
  return out;
}
