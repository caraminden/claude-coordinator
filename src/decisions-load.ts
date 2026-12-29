// The Decisions page's sources for one scheme (#1064): reads every place a decision is written, live, and hands the
// texts to src/decisions.ts. Also the held note to the scheme's Taskmaster when a new reversal leaves copies behind
// (Josh, 2026-11-19, picked "Tell the Taskmaster").
import { createHash } from 'node:crypto';
import { access, lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { adrDir, assembleOff, gitEdits, githubHref, logAt, memTitle, type Doc, type DecisionList, type Edit, type SourceKind } from './decisions.ts';
import { gitOut } from './git.ts';
import { mdFilesA } from './rule-overlap.ts';
import { memoryFoldersA, type MemoryLogin } from './memory-files.ts';
import { GLOBAL_OWNER } from './properties.ts';
import { noteAside, type App } from './http.ts';
import type { Project } from './db.ts';
import { pacificDay } from './pacific.ts';

/** The server's own checkout, whose kit/ every scheme loads. */
const ROOT = join(import.meta.dirname, '..');
const HISTORY = 2000;

/** Every Claude login's config dir, labelled: the one list the Memory page and this page read memory folders from. */
export function memoryLogins(app: Pick<App, 'store' | 'claude'>): MemoryLogin[] {
  return app.store.listUsers().flatMap((u) =>
    u.server_login
      ? (app.claude.accounts(u.id)?.accounts ?? []).flatMap((a) => {
          const configDir = app.claude.configDir(u.id, a.n);
          return configDir ? [{ label: a.n === 1 ? "The server's own login" : `${u.name}'s account ${a.n}`, configDir }] : [];
        })
      : [],
  );
}

// Every file here is read off the server's thread (#1980): a busy disk holds one call for seconds.
const read = async (path: string): Promise<string> => {
  try {
    return (await lstat(path)).isFile() ? await readFile(path, 'utf8') : '';
  } catch {
    return '';
  }
};
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/** A repo's files as Docs, with their git history and links to GitHub when the repo is there. */
async function repoDocs(repo: string, repoUrl: string | null, groups: { kind: SourceKind; files: string[]; paths: string[]; adr?: (f: string) => boolean }[], got: { historyFailed: boolean }): Promise<Doc[]> {
  const branch = (await gitOut(['rev-parse', '--abbrev-ref', 'HEAD'], repo))?.trim() || 'main';
  const edits = await gitEdits(
    repo,
    groups.flatMap((g) => g.paths),
    (file, sha) => githubHref(repoUrl, sha, file),
  );
  if (edits.failed) got.historyFailed = true;
  return Promise.all(
    groups.flatMap((g) =>
      g.files.map(async (file) => ({
        kind: g.kind,
        place: { label: file, file, href: githubHref(repoUrl, branch, file) },
        text: await read(join(repo, file)),
        adr: g.adr?.(file),
        edits: edits.get(file),
      })),
    ),
  );
}

/** Instruction history rows (newest first, as the store keeps them) as edits in order. */
const historyEdits = (rows: { by: string; at: number; old_text: string; new_text: string }[], href: string): Edit[] =>
  rows
    .slice()
    .reverse()
    .map((r) => ({ before: r.old_text ?? '', after: r.new_text ?? '', at: r.at, by: r.by, href }));

/** Each scheme's last list, kept from the moment its worker starts, so loads that overlap share one. */
const cache = new Map<number, { hash: string; list: Promise<DecisionList> }>();

/** Every decision this scheme can see: its own sources and the Citadel-wide ones, with reversals across them. */
export async function loadDecisions(app: App, project: Project): Promise<DecisionList> {
  const { store } = app;
  const pid = project.id;
  const names = store.listUsers().map((u) => u.name);
  const app_ = store.appInstructions();
  const docs: Doc[] = [
    { kind: 'citadel', place: { label: 'Citadel-wide instructions', href: `#/p/${pid}/app-instructions` }, text: app_.text, edits: historyEdits(store.appInstructionHistory(HISTORY), `#/p/${pid}/app-instructions`) },
    { kind: 'scheme', place: { label: 'Scheme instructions', href: `#/p/${pid}/instructions` }, text: project.instructions ?? '', edits: historyEdits(store.instructionHistory(pid, HISTORY), `#/p/${pid}/instructions`) },
  ];
  const got = { historyFailed: false };
  const repo = project.repo_dir && (await exists(project.repo_dir)) ? project.repo_dir : null;
  if (repo) {
    const facts = await read(join(repo, 'CLAUDE.md'));
    const adr = adrDir(facts);
    const rules: string[] = [];
    for (const f of ['CLAUDE.md', 'AGENTS.md']) if (await exists(join(repo, f))) rules.push(f);
    rules.push(...(await mdFilesA(repo, '.claude/rules')));
    // A README in the ADR folder is its index, not a decision.
    const adrs = (await mdFilesA(repo, adr.replace(/\/$/, ''), 0)).filter((f) => !/readme|template/i.test(f));
    docs.push(
      ...(await repoDocs(
        repo,
        project.repo_url,
        [
          { kind: 'repo', files: rules, paths: ['CLAUDE.md', 'AGENTS.md', '.claude/rules'] },
          { kind: 'adr', files: adrs, paths: [adr], adr: () => true },
        ],
        got,
      )),
    );
    // Its git history stays unread: entries are only ever added, and hundreds of copies of a long file would be parsed.
    const log = logAt(facts);
    const text = log && (await read(join(repo, log.file)));
    if (text) {
      const branch = (await gitOut(['rev-parse', '--abbrev-ref', 'HEAD'], repo))?.trim() || 'main';
      docs.push({ kind: 'log', place: { label: 'Decisions log', file: log.file, href: githubHref(project.repo_url, branch, log.file) }, text, log: { section: log.section } });
    }
  }
  const citadelUrl = store.getProject(GLOBAL_OWNER)?.repo_url ?? null;
  docs.push(...(await repoDocs(ROOT, citadelUrl, [{ kind: 'kit', files: await mdFilesA(ROOT, 'kit'), paths: ['kit'] }], got)));
  const seen = new Set<string>();
  for (const f of await memoryFoldersA(project.repo_dir, memoryLogins(app))) {
    let files: string[] = [];
    try {
      files = (await readdir(f.dir)).filter((n) => /\.md$/.test(n) && n !== 'MEMORY.md').sort();
    } catch {
      continue;
    }
    const texts = await Promise.all(files.map((file) => read(join(f.dir, file))));
    for (const [i, file] of files.entries()) {
      const text = texts[i];
      // Two logins can hold the same note; list it once.
      const key = `${file}|${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      docs.push({ kind: 'memory', place: { label: f.label, file, href: `#/p/${pid}/memory` }, text, title: memTitle(text) });
    }
  }
  // A pick someone wrote a note on is a decision too (#1150, Josh 2026-11-20: "Two pages; noted picks feed it").
  const day = pacificDay;
  for (const r of pid === GLOBAL_OWNER ? [] : store.ideas.list(pid)) {
    if (!r.words || !r.decided_by || !r.decided_at) continue;
    const text = `- ${r.title}: ${r.pick_label ?? r.pick ?? r.status} (${r.decided_by}, ${day(r.decided_at)}: "${r.words.replace(/"/g, "'")}")`;
    docs.push({ kind: 'ideas', place: { label: 'Ideas ledger', file: r.card, href: `#/p/${pid}/ideas` }, text, title: r.title });
  }
  const staleKinds: SourceKind[] = ['scheme', 'repo', 'memory', ...(pid === GLOBAL_OWNER ? (['kit', 'citadel'] as SourceKind[]) : [])];
  const h = createHash('sha1');
  for (const d of names) h.update(d + '\0');
  for (const d of docs) h.update(`${d.kind}|${d.place.file ?? d.place.label}|${d.text}|${d.edits?.length ?? 0}|${d.edits?.at(-1)?.at ?? 0}\0`);
  const hash = h.digest('hex');
  const hit = cache.get(pid);
  if (hit?.hash === hash) return hit.list;
  const made = { hash, list: assembleOff(docs, names, staleKinds) };
  cache.set(pid, made);
  const list = await made.list.catch((err) => {
    if (cache.get(pid) === made) cache.delete(pid); // the next load tries again
    throw err;
  });
  // A newer text was read while this one was parsed: its own load tells, not this one.
  if (cache.get(pid) === made) tellStale(app, project, list, got.historyFailed);
  return list;
}

/**
 * Leave the scheme's Taskmaster a held note for each new reversal that still has copies written in this scheme.
 * The first look at a scheme only records what is there, so turning this on does not mail every old reversal.
 */
export function tellStale(app: App, project: Project, list: DecisionList, historyFailed = false) {
  const key = `decisions_told:${project.id}`;
  const told = app.store.getSetting<string[]>(key);
  const now = list.decisions.filter((d) => d.reversed?.stale.length);
  const ids = now.map((d) => d.id);
  // A history that couldn't be read leaves its reversals out of this look: record nothing, or the next load mails them all as new (2ME8).
  if (!told) return historyFailed ? undefined : void noteAside(() => app.store.setSetting(key, ids));
  const fresh = now.filter((d) => !told.includes(d.id));
  if (!fresh.length) return;
  noteAside(() => app.store.setSetting(key, [...new Set([...told, ...ids])].slice(-500)));
  const tm = app.store.getOverlord(project.id);
  if (!tm) return;
  const lines = fresh.map((d) => {
    const by = list.decisions.find((x) => x.id === d.reversed!.by);
    const now = by ? `${by.rule}${by.quote ? `: "${by.quote}"` : ''} (${by.who ? `${by.who}, ` : ''}${by.date})` : d.reversed!.byText;
    const where = d.reversed!.stale.map((p) => `${p.label}${p.file && p.file !== p.label ? ` ${p.file}` : ''}${p.line ? `:${p.line}` : ''}`).join(', ');
    return `- ${d.rule}${d.quote ? `: "${d.quote}"` : ''} (${d.who}, ${d.date}) was reversed by ${now}. Still written in: ${where}.`;
  });
  app.runner.leaveMail(
    tm.id,
    'Decisions',
    `(nothing to do unless you choose to) A newer decision reversed ${fresh.length === 1 ? 'one' : fresh.length} that ${fresh.length === 1 ? 'is' : 'are'} still written elsewhere in this scheme. Offer the members a card to clean up the old copies, or start a chore minion for it; the Decisions page (Orders → Decisions) has a Clean up button too.\n${lines.join('\n')}`,
  );
}

const due = new Map<number, Project>();
let rechecking = false;
/**
 * After an instructions save: re-read in the background, so a reversal it made reaches the Taskmaster. One scheme at a
 * time, each on its newest save: every read starts a worker with its own copy of the edit history.
 */
export async function recheckDecisions(app: App, projects: Project[]) {
  for (const p of projects) due.set(p.id, p);
  if (rechecking) return;
  rechecking = true;
  // A scheme saved again meanwhile joins the end of the map, and this loop reaches it.
  for (const [id, p] of due) {
    due.delete(id);
    await loadDecisions(app, p).catch(() => {});
  }
  rechecking = false;
}
