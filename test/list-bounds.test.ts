// No list grows without end (#3110; Cara, 2026-12-29: "I want us to be in a place where the app never becomes
// unresponsive"). A database with 400 or more of everything that grows with time, a new table's rows included, then: every
// GET route is asked, and every page is opened in a real browser. One that sends, asks for or draws more than 250 of anything fails.
// Send a page of the rows (src/list-page.ts), draw them with public/growlist.js or look.js's showFirst.
//
// What it can't see: a list split into many short groups, unless the page passes NODES; a list behind a click, a filter or
// a kind of row the filler's plain values don't make; one huge row; how long anything takes; a route that refuses the ids
// used here (UNSEEN), which a new one must be added to by hand; tables people fill by hand (FEW), kept small here.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { plainKinds } from '../public/settings-pages.js';
import { Store } from '../src/db.ts';
import { chromium, launch, openSignedIn, skipMessage, type Browser } from './browser.ts';
import { agentToken, askAgain, bootServer, tempRoot, until, type Booted } from './helpers.ts';
import { mountedRoutes } from './mounted-routes.ts';

const ROWS = 400;
const HEAP = 0.75; // the share of them under one minion, app, machine or reviewer
const MOST = 250; // PAGE_MAX and room for a few rows of its own
const NODES = 6000;

/** Tables that hold what people set up by hand, or (claims) what is held right now: a few of each however long Citadel runs. */
const FEW = new Set(
  `users projects project_members project_hides project_minimizes repo_collaborators credentials stored_secrets property_keys review_entries person_notes personal_instructions
  list_orders push_subscriptions shared_pins contraptions contraption_users contraption_push_devices machines machine_projects machine_roles machine_role_projects machine_joins machine_job_kinds
  property_values review_versions review_verdicts claims`.split(/\s+/),
);
/** Columns the filler's plain value would break: `table.column`, or a column's name in every table. */
const VALUES: Record<string, (i: number) => string | number | null> = {
  'runner_load.data': () => '{"host":"pc","os":"linux","runners":[],"restarts":[]}',
  'artifacts.pinned_at': () => null,
  'schedules.next_run_at': () => Date.now() + 86_400_000, // none due, or the test's server starts them all
  'went_live.target': (i) => ['citadel-server', 'main', 'app:cx'][i % 3],
  'contraptions.name': (i) => ['cx', 'cy', 'cz'][i],
  'contraption_deploys.name': (i) => (i % 8 < 6 ? 'cx' : 'cy'),
  service: (i) => ['OpenRouter', 'fal'][i % 2], // paid services: a new one is code
  day: (i) => new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10),
  ...Object.fromEntries(['keys', 'changes', 'args', 'tickets'].map((c) => [c, () => '[]'])),
  ...Object.fromEntries(['data', 'picks', 'snapshot'].map((c) => [c, () => '{}'])),
};

/** Where a route needs more than an id. */
const PATHS: Record<string, string> = {
  '/api/projects/:project/memory': '/api/projects/:project/memory?q=ship',
  '/api/projects/:project/reviews/:slug/versions': '/api/projects/:project/reviews/x0/versions',
  '/api/tickets/:ticket/events': '/api/tickets/:oneTurn/events',
};

/** Lists known to pass MOST, as `<route> <where in the answer>`, each with why it may. */
const KNOWN: Record<string, string> = {
  '/api/admin/usage .items': "a row for each page, route and setting Citadel's code has: grows with the code, not with use",
  '/api/projects/:project/memory-files .folders[].notes': '58 notes in 63 days, so about 400 in a year; the page draws 25 of a kind at a time and searches them all',
  '/api/projects/:project/instructions/sources .sources': 'the same notes, for the import picker behind a click',
  '/api/projects/:project/schedules .schedules': 'people set them up: 32 in 63 days, and 218 opened in 0.2 s on a CPU slowed 6x',
  '/api/projects/:project/artifacts (whole)': 'files a reply linked, 88 in 63 days: 600 opened in 0.3 s on a CPU slowed 6x',
  '/api/projects/:project/shared (whole)': 'stops at MAX_SHARED_FILES (src/artifacts.ts), and Files draws a piece at a time: that many opened in 0.2 s on a CPU slowed 6x',
  '/api/projects/:project/flow .safeguards': "each time one of Claude's safeguards fired in the days asked for: none in 63 days; drawn by showFirst",
  '/api/ci .pcs[].series': 'a day in 5-minute steps: always 288',
  '/api/ci-desktop .pcs[].series': 'a day in 5-minute steps: always 288',
  '/api/sched/jobs .waiting': 'jobs in line right now, 46 at the worst sampled in 63 days; the server stops at 2,000',
  '/api/tickets/:ticket .picks': 'a row each time a minion was given a model: 3 at most in 63 days',
  '/api/tickets/:ticket/events .events': 'one turn whole, up to TURN_EVENTS (src/history.ts); the chat draws the last of them',
};
/** The same, for reads only a minion's tool makes whole: a page that sends one is a failure. */
const AGENTS_ONLY: Record<string, string> = {
  '/api/projects/:project .tickets': 'pages ask for the open ones (?tickets=open) and a page of the closed',
  '/api/projects/:project/ideas .ideas': 'the ideas tool; the page sends ?limit=',
  '/api/projects/:project/decisions .decisions': 'the search tool; the page sends ?limit=',
  '/api/projects/:project/ci-files .files': 'the CI file tools; its rules delete old builds (src/ci-store.ts)',
};
/** Elements known to draw more than MOST children, or pages with more than NODES elements: `<page> <element>` or `<page> elements`. */
const KNOWN_DRAWN: Record<string, string> = {
  '#/p/n/unused elements': 'its table, a row for each of the names above: 0.1 s on a CPU slowed 6x',
  '#/p/n/unused tbody': 'the same table',
  '#/p/n/schedules elements': 'its list and its side list, a row each; see KNOWN',
  '#/p/n/schedules div.schedule-items': 'the same lists',
  '#/p/n/schedules/n div.schedule-items': 'the side list',
  '#/p/n/schedules/n elements': 'the same, with one schedule open',
  '#/p/n/jobs div.sj-lane': 'the jobs in line right now; see KNOWN',
};
/** Routes that answer no JSON to the ids used here, a person's sign-in or a minion's. */
const UNSEEN = new Set(
  `/api/artifacts/:artifact/raw /api/ci-store /api/ci-store/:file/:name /api/ci/pool/room /api/connection/:name/fix /api/connection/:name/setup
  /api/contraption-media/mcp /api/contraptions/:name/deploy /api/contraptions/:name/service /api/contraptions/:name/service/logs
  /api/contraptions/asks /api/contraptions/disk /api/contraptions/home /api/contraptions/jobs/:job /api/contraptions/media
  /api/contraptions/media/*path /api/contraptions/minions /api/contraptions/minions/:number /api/contraptions/openrouter
  /api/contraptions/relay/:to/*rest /api/contraptions/requests /api/contraptions/secrets/:name /api/contraptions/sessions
  /api/desktop/:project/:app/:file /api/emulator-lease /api/files/:token/*path /api/github/callback /api/github/installed /api/github/link
  /api/github/refused /api/heavy/held /api/invite/:token /api/machines/:machine/config /api/machines/:machine/folders/suggest
  /api/machines/:machine/roles/screen/shot /api/machines/:machine/token /api/machines/:machineId/contraption-session /api/machines/:machineId/session
  /api/machines/connect /api/machines/job-input /api/machines/state/*rest /api/machines/tool-perigee-godot/session /api/machines/turn-call/*rest
  /api/machines/turn-folder /api/machines/windows/session /api/machines/worker/blob /api/machines/worker/scratch /api/people/:person/avatar
  /api/projects/:project/ci-files/:file/:name /api/projects/:project/ci-files/latest /api/projects/:project/flake-brief /api/projects/:project/icon
  /api/projects/:project/machines /api/projects/:project/memory /api/projects/:project/people/:person/instructions /api/projects/:project/shared/file
  /api/projects/:project/shared/uploads/:upload /api/projects/:project/skills/detail /api/stream /api/tickets/:ticket/cloud-sweep/picks
  /api/tickets/:ticket/doc-preview /api/tickets/:ticket/events/:event /api/tickets/:ticket/file /api/tickets/:ticket/heavy-builds/:job
  /api/tickets/:ticket/heavy-builds/:job/file /api/tickets/:ticket/images/:name /api/tickets/:ticket/land /api/tickets/:ticket/peer
  /api/tickets/:ticket/ultrareview /api/tickets/:ticket/uploads/:name /api/tickets/:ticket/youtube/:video /lend/:code /lend/admin.ps1 /lend/pc/:name
  /lend/pc/:name/resume /lend/ping /lend/test-box/:file`.split(/\s+/),
);

const bin = chromium();
const tmp = tempRoot('list-bounds-');
let srv: Booted;
let browser: Browser | undefined;
let scheme = 0;
let ticket = 0;
let oneTurn = 0;
let chats: Record<string, string> = {};
const unfilled: string[] = [];

/** ROWS rows in each table the year's seed left with fewer, FEW ones 3: made from the table's own columns, so a new table is filled too. */
function fillRest(store: Store) {
  const all = <T>(sql: string, ...args: number[]) => store.db.prepare(sql).all(...args) as T[];
  const count = (t: string) => all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`)[0].n;
  const tables = all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%\\_index\\_%' ESCAPE '\\' AND name != 'settings' ORDER BY rowid");
  const tickets = all<{ id: number }>('SELECT id FROM tickets WHERE project_id = ? ORDER BY id DESC LIMIT ?', scheme, ROWS).map((t) => t.id);
  const me = store.listUsers()[0].id;
  // A table's rows need their parents' first: the FEW ones hold those.
  for (const { name } of tables.sort((a, b) => Number(FEW.has(b.name)) - Number(FEW.has(a.name)))) {
    const cols = all<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>(`PRAGMA table_info(${name})`);
    // Every second row is still open (answered_at, closed_at and the like empty), so there are twice as many: enough of both.
    const open = (c: (typeof cols)[number]) => /(^|_)at$/.test(c.name) && !c.notnull && !c.pk;
    const want = FEW.has(name) ? 3 : name === 'went_live' ? 3 * ROWS : cols.some(open) ? 2 * ROWS : ROWS;
    // A chat's own rows are the seed's; every other table with a minion in it gets a heap for the one asked about.
    if (count(name) >= want && (name === 'events' || !cols.some((c) => c.name === 'ticket_id'))) continue;
    const parents = new Map(
      all<{ from: string; to: string | null; table: string }>(`PRAGMA foreign_key_list(${name})`)
        .filter((f) => f.table !== 'tickets' && f.table !== 'projects')
        .map((f) => [f.from, all<{ v: number }>(`SELECT ${f.to ?? 'id'} AS v FROM ${f.table} LIMIT ${ROWS}`).map((r) => r.v)]),
    );
    // Most rows under one parent, the one the routes below ask about; a table that takes one row a parent gets them spread.
    const of = <T>(xs: T[], i: number, heap: boolean) => (heap && i < want * HEAP ? xs[0] : xs[i % xs.length]);
    const value = (c: (typeof cols)[number], i: number, heap: boolean) => {
      const own = VALUES[`${name}.${c.name}`] ?? VALUES[c.name];
      const parent = parents.get(c.name);
      if (own) return own(i);
      if (parent) return of(parent, i, heap) ?? null;
      if (c.name === 'project_id') return scheme;
      if (/^(ticket_id|minion_id|lead_id)$/.test(c.name)) return of([ticket, ...tickets], i, heap);
      if (/^(user_id|person_id|payer|owner_id)$/.test(c.name)) return me;
      if (/^(machine_id|contraption_id)$/.test(c.name)) return of([1, 2, 3], i, heap);
      if (open(c) && i % 2) return null;
      if (/(^|_)at$/.test(c.name)) return Date.now() - i * 60_000;
      return /INT|REAL|NUM/.test(c.type) ? i + 1 : `x${i}`;
    };
    const used = cols.filter((c) => !(c.pk && c.name === 'id') && (c.pk || (c.notnull && c.dflt_value === null) || parents.get(c.name)?.length || VALUES[`${name}.${c.name}`] || /^(project_id|ticket_id|number)$|(^|_)at$/.test(c.name)));
    try {
      const add = store.db.prepare(`INSERT OR IGNORE INTO ${name} (${used.map((c) => c.name).join(', ')}) VALUES (${used.map(() => '?').join(', ')})`);
      for (const heap of [true, false]) for (let i = 0; i < want && (heap || count(name) < want); i++) add.run(...used.map((c) => value(c, i, heap)));
      if (!FEW.has(name) && count(name) <= MOST) unfilled.push(`${name}: only ${count(name)} rows went in`);
    } catch (e) {
      unfilled.push(`${name}: ${(e as Error).message}`);
    }
  }
}

before(async () => {
  process.env.SEED_SCALE = '0.001';
  process.env.SEED_FLOOR = String(ROWS);
  const { SCENARIOS, seedScheme } = await import('../tools/dev-seeds.ts');
  const data = tmp.path('data');
  mkdirSync(join(data, 'claude'), { recursive: true });
  symlinkSync(join(data, 'claude'), tmp.path('claude')); // the seed's memory notes, where the server looks
  const store = new Store(join(data, 'coordinator.db'));
  store.createUser({ name: 'Cara', login: 'cara', admin: true, server_login: true });
  const ctx = seedScheme(store, data, 'cara');
  scheme = ctx.project.id;
  const said = await SCENARIOS.year.seed(ctx);
  chats = JSON.parse(said.slice(said.indexOf('{'), -1));
  const chat = (name: string) => store.listTickets(scheme).find((t) => chats[name].endsWith(`/t/${t.number}`))!.id;
  ticket = chat('long');
  oneTurn = chat('oneTurn');
  store.db.exec('BEGIN');
  fillRest(store);
  store.db.exec('COMMIT');
  store.db.close();
  srv = await bootServer({ root: tmp.dir });
});

after(async () => {
  await browser?.close();
  await srv?.stop();
  await tmp.teardown();
});

/** Where in `value` more than MOST things sit in one array or object, with how many. */
function tooMany(value: unknown, at = '', found = new Map<string, number>()) {
  if (!value || typeof value !== 'object') return found;
  const kids = Object.entries(value);
  if (kids.length > MOST) found.set(at || '(whole)', Math.max(kids.length, found.get(at || '(whole)') ?? 0));
  for (const [k, v] of kids) tooMany(v, Array.isArray(value) ? `${at}[]` : kids.length > MOST ? `${at}{}` : `${at}.${k}`, found);
  return found;
}

/** The JSON a GET answers, or undefined for a refusal, a stream or a file. */
async function read(path: string, headers: Record<string, string>): Promise<unknown> {
  const res = await askAgain(() => fetch(srv.base + path, { headers }));
  if (!res.ok || !/json/.test(res.headers.get('content-type') ?? '')) return void (await res.body?.cancel());
  return res.json();
}

test('every table that grows was filled', () => {
  assert.deepEqual(unfilled, [], 'give the column a value the table takes (VALUES), or name the table in FEW if people fill it by hand');
});

let routes: string[] = [];
test('no route sends a list without a bound', async () => {
  routes = [...new Set((await mountedRoutes()).filter((r) => [r.method].flat().includes('GET')).map((r) => r.path))];
  const ids: Record<string, string> = { oneTurn: String(oneTurn), ticket: String(ticket), project: String(scheme), number: chats.long.split('/').at(-1)! };
  const over: string[] = [];
  const used = new Set<string>();
  const unseen: string[] = [];
  for (const route of routes) {
    const path = (PATHS[route] ?? route).replace(/[:*](\w+)/g, (_, name) => ids[name] ?? '1');
    const answer = (await read(path, { Cookie: srv.cookie })) ?? (await read(path, { Authorization: `Bearer ${agentToken(join(tmp.dir, 'data'), ticket)}` }));
    if (answer === undefined) unseen.push(route);
    for (const [at, n] of tooMany(answer)) {
      const key = `${route} ${at}`;
      used.add(key);
      if (!KNOWN[key] && !AGENTS_ONLY[key]) over.push(`${key}: ${n}`);
    }
  }
  assert.deepEqual(over, [], 'send a page of the rows (src/list-page.ts), or say in KNOWN why this one stays small');
  assert.deepEqual(
    unseen.filter((r) => !UNSEEN.has(r)),
    [],
    'this test never saw what these routes send: check it by hand, then add the route to UNSEEN',
  );
  assert.deepEqual(
    [...UNSEEN].filter((r) => !unseen.includes(r)),
    [],
    'answers now, or is no route any more: drop it from UNSEEN',
  );
  assert.deepEqual(
    [...Object.keys(KNOWN), ...Object.keys(AGENTS_ONLY)].filter((x) => !used.has(x)),
    [],
    'has a bound now: drop it',
  );
});

test('no page asks for or draws a list without a bound', { skip: !bin && skipMessage, timeout: 300_000 }, async () => {
  const p = `#/p/${scheme}`;
  const pages = [
    p,
    ...plainKinds().map((k) => `${p}/${k}`),
    ...'artifacts settings orders machines/x1 schedules schedules/1 jobs chains cabal/1 status status/all ci shared look-book releases releases/all'.split(' ').map((k) => `${p}/${k}`),
    ...'overview history health numbers code flow status'.split(' ').map((k) => `${p}/releases/${scheme}/${k}`),
    '#/home',
    '#/home/broken',
    `#/home/p/${scheme}`,
    ...Object.values(chats),
    `#/t/${ticket}`,
    '#/a/1',
    `#/s/${scheme}/handoffs/handoffs-1.md`,
    `#/f/${ticket}/none.md`,
  ];
  // Each address public/core.js's route() knows, but an app's window and a share, which hold no list of Citadel's.
  const source = readFileSync(join(import.meta.dirname, '..', 'public', 'core.js'), 'utf8');
  const known = [...source.matchAll(/hash\.match\(\/(\^#.+?\$)\/\)/g)].map((m) => m[1]).filter((r) => !/^\^#\\\/(apps|share)/.test(r));
  assert.ok(known.length > 15, 'the addresses are read from route() in public/core.js');
  assert.deepEqual(
    known.filter((r) => !pages.some((hash) => new RegExp(r).test(hash))),
    [],
    'a page this test never opens: add its address to `pages`',
  );

  browser = await launch(bin!);
  const page = await openSignedIn(browser, srv, p);
  // What the page asks for, and how many answers it still waits on (a stream never ends, so it isn't waited on).
  await page.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.asked = [], window.pending = 0;
      const ask = window.fetch;
      window.fetch = async (...a) => {
        asked.push(new URL(a[0].url ?? a[0], document.baseURI).href);
        pending++;
        try {
          const res = await ask(...a);
          if (/json/.test(res.headers.get('content-type'))) await res.clone().text();
          return res;
        } finally {
          pending--;
        }
      };`,
  });
  await page.send('Page.reload');
  const pattern = routes.map((r) => ({ route: r, re: new RegExp(`^${r.replace(/[:*]\w+/g, '[^/]+')}$`) }));
  const over: string[] = [];
  const asked = new Set<string>();
  const used = new Set<string>();
  for (const hash of pages) {
    const name = hash.replace(/\d+/g, 'n');
    // The first page keeps what the app asked for as it started.
    if (hash !== p) await page.eval(`asked = [], location.hash = ${JSON.stringify(hash)}, 1`).catch(() => {});
    let last = '';
    let same = 0;
    // Settled: twenty looks in a row with nothing drawn and no answer on its way.
    await until(`${hash} to settle`, async () => {
      const now = await page.eval<string>("document.querySelector('#app *') && window.pending === 0 && !document.querySelector('body.navigating, .where-slot.loading') ? String(document.querySelectorAll('*').length) : ''").catch(() => '');
      same = now && now === last ? same + 1 : 0;
      last = now;
      return same >= 20;
    }).catch(async (e) => {
      throw new Error(`${e.message}: ${same} looks alike, ${await page.eval<string>("[window.pending, document.querySelectorAll('*').length, document.body.className, document.querySelectorAll('.where-slot.loading').length, asked.slice(-12).join(' ')].join(' | ')")}`);
    });
    const drawn = await page.eval<[string, number][]>(`[['elements', document.querySelectorAll('*').length], ...[...document.querySelectorAll('body *')].filter((e) => e.childElementCount > ${MOST} && !e.closest('svg')).map((e) => [e.localName + (e.classList[0] ? '.' + e.classList[0] : ''), e.childElementCount])]`);
    if (await page.eval("!!document.querySelector('.route-error')")) over.push(`${name}: opened on an error, so nothing of it was seen`);
    for (const [what, n] of drawn) {
      const key = `${name} ${what}`;
      if (n <= (what === 'elements' ? NODES : MOST)) continue;
      used.add(key);
      if (!KNOWN_DRAWN[key]) over.push(`${key}: ${n} drawn`);
    }
    for (const url of await page.eval<string[]>("asked.map((u) => u.replace(location.origin, '').replace(/^\\/c\\//, '/')).filter((u) => u.startsWith('/api/'))")) {
      if (asked.has(url) || url.startsWith('/api/stream')) continue;
      asked.add(url);
      const route = pattern.find((r) => r.re.test(url.split('?')[0]))?.route ?? url;
      for (const [at, n] of tooMany(await read(url, { Cookie: srv.cookie }))) {
        if (!KNOWN[`${route} ${at}`]) over.push(`${name} asked ${url}: ${n} in ${at}`);
      }
    }
  }
  assert.deepEqual(over, [], 'ask for a page of the rows and draw them a piece at a time (public/growlist.js, showFirst in public/look.js)');
  assert.deepEqual(
    Object.keys(KNOWN_DRAWN).filter((k) => !used.has(k)),
    [],
    'these are drawn a piece at a time now: take them out of KNOWN_DRAWN',
  );
});
