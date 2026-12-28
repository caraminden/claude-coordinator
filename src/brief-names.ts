// The names check on a new minion's brief (#2790; Cara, 2026-12-21: "adds a warning, never a refusal, when a brief names a
// repo file, function or tool that is not there"). Beside briefWarning (src/brief-lint.ts): it only ever warns.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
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
