// The names check on a new minion's brief (#2790; Cara, 2026-12-21: "adds a warning, never a refusal, when a brief names a
// repo file, function or tool that is not there"). Beside briefWarning (src/brief-lint.ts): it only ever warns.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { NEXT_PART } from './brief-lint.ts';
import type { Store } from './db.ts';
import { subjectTicket } from './deploy-watch.ts';
import { gitOut } from './git.ts';

/** A sentence that says the named thing is made by this work, or is already known to be gone. */
const MADE = /\b(writes?|writing|written|creates?|creating|created|new|exists|builds?|generates?|doesn['’]t exist|does not exist|no such|isn['’]t there)\b|\b(?:add(?:s|ed|ing)?|renamed?(?: it)? to|removed?|deleted?)\s+(?:an?\s+|the\s+)?(?:[\w-]+:\s+)?`/i;
/** A code span that is a repo path (its first folder is checked against the repo's own), with an optional `:line` or `#anchor` tail. */
const PATH = /^\.?[\w@-]+\/[\w./@-]*?(?::\d+(?:[-:,]\d+)*|#[\w-]+)?$/;
/** Folders a path is checked under even when the repo has none of that name; any top folder of the repo counts too. */
const USUAL = ['src', 'tools', 'test', 'kit', 'public', 'docs', 'deploy'];
/** A code span that is a call: `name()` or `name(a, b)`. */
const CALL = /^([A-Za-z_$][\w$]*)\([^()]*\)$/;
const SNAKE = /^(?:mcp__\w+?__)?([a-z]+(?:_[a-z]+)+)$/;

/** Every flag on: the widest list a turn of one role can get, so a tool is only "missing" when no setting gives it. */
const ALL = {
  COORDINATOR_APPROVALS: '1',
  COORDINATOR_DEPLOYS: '1',
  COORDINATOR_PR_SHIPS: '1',
  COORDINATOR_CONTAINER: '1',
  COORDINATOR_MACHINE_TURN: '1',
  COORDINATOR_APP_INSTRUCTIONS: '1',
  COORDINATOR_HOME_CONTRAPTIONS: 'x',
  COORDINATOR_JOB_MACHINES: 'x',
  COORDINATOR_HOST_REACH: 'x',
  COORDINATOR_MEMORY: '1',
  COORDINATOR_APP_TURNS_RUN: '1',
  COORDINATOR_MEDIA_TOOLS: '1',
};

/** True when git found it, or couldn't say; only a clean "no match" (exit 1) is false, so an unsure answer never warns. */
const found = (args: string[], cwd: string) => new Promise<boolean>((done) => execFile('git', args, { cwd, timeout: 15_000 }, (err) => done(err?.code !== 1)));

const lists = new Map<string, Promise<Set<string>>>();
/**
 * The Citadel tools a turn lists, as the tool server itself answers tools/list. In a child process: importing src/mcp.ts
 * would put every tool's code on the server's thread. Kept for the life of the server, as the code is.
 */
function toolNames(env: Record<string, string>): Promise<Set<string>> {
  const key = JSON.stringify(env);
  let list = lists.get(key);
  if (list) return list;
  list = new Promise<Set<string>>((done, fail) => {
    const child = execFile(process.execPath, [join(import.meta.dirname, 'mcp.ts')], { env: { PATH: process.env.PATH, ...ALL, ...env }, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
      try {
        if (err) throw err;
        const res = JSON.parse(out) as { result: { tools: { name: string }[] } };
        done(new Set(res.result.tools.map((t) => t.name)));
      } catch (e) {
        lists.delete(key);
        fail(e);
      }
    });
    child.stdin?.on('error', () => {}); // it died first: its exit says why
    child.stdin?.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  });
  lists.set(key, list);
  return list;
}

export interface NamesContext {
  /** The scheme's repo, or null for a scheme with none. */
  repo: string | null;
  /** The new minion leads a Plot, so it gets the Overseer's tools. */
  lead?: boolean;
  /** Refs a named file may be on: main, and the minion's build branch. */
  refs?: string[];
}

/** What the brief (with the files it names) names that isn't there, as one warning line, or null. */
export async function namesWarning(text: string, ctx: NamesContext): Promise<string | null> {
  const [mine, overseer, taskmaster] = await Promise.all([toolNames({ COORDINATOR_ROLE: 'thread', COORDINATOR_CABAL: ctx.lead ? 'lead' : '1' }), toolNames({ COORDINATOR_ROLE: 'thread', COORDINATOR_CABAL: 'lead' }), toolNames({ COORDINATOR_ROLE: 'coordinator' })]);
  /** Tools some other kind of turn has. */
  const theirs = new Set([...taskmaster, ...overseer]);
  const words = [...mine, ...theirs].map((n) => n.split('_'));
  const verbs = new Set(words.filter((w) => w.length > 1).map((w) => w[0]));
  const nouns = new Set(words.filter((w) => w.length > 1).map((w) => w.at(-1)));

  // The repo's files and folders, or null when there is no repo to check against.
  const refs: string[] = [];
  const tops = new Set(USUAL);
  let files: Set<string> | null = null;
  if (ctx.repo) {
    for (const r of ctx.refs ?? ['main']) {
      const out = await gitOut(['ls-tree', '-r', '--name-only', r, '--'], ctx.repo);
      if (out == null) continue;
      refs.push(r);
      files ??= new Set();
      for (const file of out.split('\n')) {
        if (file.includes('/')) tops.add(file.slice(0, file.indexOf('/')));
        // Every file and folder, and each path's tails, so `tools/x.rs` finds crates/link/src/tools/x.rs.
        for (let p = file; p; p = p.slice(0, Math.max(0, p.lastIndexOf('/')))) for (let t = p; t; t = t.includes('/') ? t.slice(t.indexOf('/') + 1) : '') files.add(t);
      }
    }
  }
  /** Whether any ref has the word. */
  const inRepo = async (name: string, ...spec: string[]) => {
    if (!ctx.repo || !refs.length) return true;
    for (const r of refs) if (await found(['grep', '-qwF', '-e', name, r, '--', ...spec], ctx.repo)) return true;
    return false;
  };
  const isPath = (s: string) => PATH.test(s) && tops.has(s.split('/')[0]);
  const bare = (s: string) => s.replace(/[:#].*$/, '').replace(/[./]+$/, '');

  const missing = new Set<string>();
  const made = new Set<string>();
  // Code fences hold commands and examples, not claims about what exists. A line ending in ":" runs on into the next.
  const prose = text.replace(/^\s*```[\s\S]*?^\s*```/gm, '').replace(/:[ \t]*\n\s*/g, ': ');
  for (const sentence of prose.split(/(?<=[.!?])\s+|\n+/)) {
    const spans = [...sentence.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
    if (MADE.test(sentence)) {
      for (const span of spans) made.add(span);
      continue;
    }
    const besideFile = spans.some((s) => isPath(s) && files?.has(bare(s)));
    for (const span of spans) {
      if (isPath(span)) {
        // "`x` in the Peek repo" or "in owner/name" is another repo's file.
        const elsewhere = sentence.split(`\`${span}\``)[1]?.match(/^\s+in\s+(?:the\s+[\w' -]+?\s+repo\b|[\w-]+\/[\w-]+)/);
        if (files && !files.has(bare(span)) && !elsewhere) missing.add(span);
        continue;
      }
      // A function, only beside a file that is there, and only when nothing in the repo has the name.
      const call = CALL.exec(span);
      if (call && besideFile && !(await inRepo(call[1]))) missing.add(span);
      const tool = SNAKE.exec(span)?.[1];
      if (!tool || mine.has(tool)) continue;
      const parts = tool.split('_');
      if (theirs.has(tool)) missing.add(span);
      else {
        const called = new RegExp(`\`${tool}\`\\s+tool\\b|\\btool\\s+\`${tool}\``, 'i').test(sentence);
        if ((called || (verbs.has(parts[0]) && nouns.has(parts.at(-1)!))) && !(await inRepo(tool, ':(exclude)test'))) missing.add(span);
      }
    }
  }
  for (const span of made) missing.delete(span);
  if (!missing.size) return null;
  const list = [...missing].slice(0, 8).map((s) => `\`${s}\``);
  return `Names check (citadel:briefing): it names ${list.join(', ')}${missing.size > list.length ? ` and ${missing.size - list.length} more` : ''}, which ${missing.size === 1 ? "isn't" : "aren't"} there (the repo's main, or the minion's tools). The minion was still created: send it the right name with message_ticket, or ignore this if its work makes it.`;
}

/** The next part's label on the same line as an "Already shipped" written without a heading. */
const NEXT_LABEL = /\b(?:done[\s-]*when|leave[\s-]*alone|ruled out|read first|expected cost)\b/i;
/** Words that say a named minion's work isn't on main, or that the new one starts after it. */
const NOT_YET =
  /(?:\bnot|n['’]t|\bnever)\s+(?:(?:yet|already|been|reached)\s+)*(?:(?:on|in)\s+main|main\b|shipped|landed|merged|live)\b|\b(?:not|n['’]t)\s+(?:\w+\s+)?there\s+yet\b|\bunshipped\b|\bstill\s+(?:being\s+)?(?:built|building|to ship)\b|\bnothing\b[^.]{0,40}(?:\bon main\b|#\d+\s+(?:was\s+)?found\b|\bfound (?:for|of) #\d)|\bbranch only\b|\bonly on\b[^.]{0,30}\bbranch\b|#\d+['’]s\s+branch\b|\b(?:start[\s_-]?after|waits? (?:for|on))\s+#\d/i;
/** A sentence naming no minion that still speaks of the one before it: "It hasn't shipped." */
const CARRIES = /^\W*(?:(?:but|and)\s+)?(?:it|its|that|this|not|nothing|which|still|isn['’]t|hasn['’]t|unshipped)\b/i;
/** The label, not the words in passing: at a line's start, or "Already shipped on this" or "Already shipped:" within one. */
const LABEL = /(?<=^\W*(?:\d+[.)]\W*)?)already[\s-]*shipped|already[\s-]*shipped(?=\s+on\s+this|\s*:)/i;

/** A minion's number: not a pull request's. */
const MINION = /(?<![\w/#]|\bPRs? )#(\d+)\b/g;

/** Every "Already shipped" section: a heading's whole section, else from the label to a blank line or the next part. */
function shippedParts(text: string): string[] {
  const lines = text.split('\n');
  return lines.flatMap((line, i) => {
    const at = line.search(LABEL);
    if (at < 0) return [];
    const heading = /^#+\s/.test(line);
    // A bare label's list may start after blank lines.
    let from = i + 1;
    if (/:\**\s*$/.test(line)) while (lines[from]?.trim() === '') from++;
    const end = lines.findIndex((l, j) => j >= from && (/^#+\s/.test(l) || (!heading && (!l.trim() || NEXT_PART.test(l)))));
    const part = [line.slice(at), ...lines.slice(i + 1, end < 0 ? undefined : end)].join('\n');
    return [heading ? part : part.split(NEXT_LABEL)[0]];
  });
}

/** The minions the text's "Already shipped" sections name, less those they say aren't on main yet. */
function calledShipped(text: string): number[] {
  const named = new Set<number>();
  const notYet = new Set<number>();
  for (const part of shippedParts(text)) {
    let before: number[] = [];
    for (const sentence of part.split(/(?<=[.!?;])\s+|\n\s*\n|\n(?=\s*(?:[-*]|\d+\.)\s)/)) {
      const here = [...sentence.matchAll(MINION)].map((m) => Number(m[1]));
      for (const n of here) named.add(n);
      // "#12 adds it. Not on main yet." speaks of the sentence before.
      if (NOT_YET.test(sentence.replaceAll('`', ''))) for (const n of here.length ? here : CARRIES.test(sentence) ? before : []) notYet.add(n);
      before = here;
    }
  }
  return [...named].filter((n) => !notYet.has(n));
}

/** Whether the scheme's minion #n is still open, so its work may not be done. */
export const openMinion = (store: Store, projectId: number) => (n: number) => {
  const t = store.getTicketByNumber(projectId, n);
  return !!t && t.kind !== 'coordinator' && t.status !== 'closed';
};

/** A brief or handoff to check: `after` are the minions it starts after, directly or down a chain, `build` its Plot branch. */
export interface ShippedClaim {
  text: string;
  after?: number[];
  build?: number | null;
}

/**
 * A handoff or brief that says an open minion already shipped something when no commit on main is that minion's (#3222),
 * as one warning line, or null. A git that can't say warns of nothing. `advice` says what the caller can still do.
 */
export async function shippedWarning(claims: ShippedClaim[], { repo, open, advice }: { repo: string | null; open: (n: number) => boolean; advice: (list: string) => string }): Promise<string | null> {
  if (!repo) return null;
  const missing = new Set<number>();
  for (const claim of claims) {
    const asked = calledShipped(claim.text).filter((n) => !claim.after?.includes(n) && open(n));
    if (!asked.length) continue;
    const there = new Set<number>();
    let read = false;
    for (const ref of ['main', 'origin/main', 'HEAD', ...(claim.build ? [`build/${claim.build}`] : [])]) {
      const out = await gitOut(['log', ref, '--format=%s', '-E', `--grep=#(${asked.join('|')})([^0-9]|$)`, '--'], repo);
      if (out == null) continue;
      read = true;
      for (const title of out.split('\n')) there.add(Number(subjectTicket(title)));
    }
    if (read) for (const n of asked) if (!there.has(n)) missing.add(n);
  }
  if (!missing.size) return null;
  const list = [...missing].map((n) => `#${n}`).join(', ');
  return `Shipped check (citadel:briefing): "Already shipped" names ${list}, still open with no commit on main. ${advice(list)}`;
}
