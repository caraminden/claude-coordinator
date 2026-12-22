// The names check on a new minion's brief (#2790; Cara, 2026-12-21: "adds a warning, never a refusal, when a brief names a
// repo file, function or tool that is not there"). Beside briefWarning (src/brief-lint.ts): it only ever warns.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { gitOut } from './git.ts';

/** A sentence that says the named thing is made by this work, or is already known to be gone. */
const MADE = /\b(writes?|writing|written|creates?|creating|created|adds?|adding|added|new|builds?|generates?|renamed?|removed?|deleted?|doesn['’]t exist|does not exist|no such|missing|isn['’]t there)\b/i;
/** A code span that is a repo path under one of the usual folders, with an optional `:line` or `#anchor` tail. */
const PATH = /^(?:src|tools|test|kit|public|docs|deploy)\/[\w./@-]+?(?::\d+(?:[-:,]\d+)*|#[\w-]+)?$/;
/** A code span that is a call: `name()` or `name(a, b)`. */
const CALL = /^([A-Za-z_$][\w$]*)\([^()]*\)$/;
const SNAKE = /^(?:mcp__\w+?__)?([a-z]+(?:_[a-z]+)+)$/;

/** Every flag on: the widest list a turn of one role can get, so a tool is only "missing" when no setting gives it. */
const ALL = {
  COORDINATOR_APPROVALS: '1',
  COORDINATOR_DEPLOYS: '1',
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
  const [mine, theirs] = await Promise.all([toolNames({ COORDINATOR_ROLE: 'thread', COORDINATOR_CABAL: ctx.lead ? 'lead' : '1' }), toolNames({ COORDINATOR_ROLE: 'coordinator' })]);
  const words = [...mine, ...theirs].map((n) => n.split('_'));
  const verbs = new Set(words.filter((w) => w.length > 1).map((w) => w[0]));
  const nouns = new Set(words.filter((w) => w.length > 1).map((w) => w.at(-1)));

  // The repo's files and folders, or null when there is no repo to check against.
  let ref = '';
  let files: Set<string> | null = null;
  if (ctx.repo) {
    for (const r of ctx.refs ?? ['main']) {
      const out = await gitOut(['ls-tree', '-r', '--name-only', r, '--'], ctx.repo);
      if (out == null) continue;
      ref ||= r;
      files ??= new Set();
      // Every file and folder, and each path's tails, so `tools/x.rs` finds crates/link/src/tools/x.rs.
      for (const file of out.split('\n')) for (let p = file; p; p = p.slice(0, Math.max(0, p.lastIndexOf('/')))) for (let t = p; t; t = t.includes('/') ? t.slice(t.indexOf('/') + 1) : '') files.add(t);
    }
  }
  const inRepo = async (name: string, paths: string[] = []) => !ctx.repo || !ref || (await gitOut(['grep', '-qwF', '-e', name, ref, '--', ...paths], ctx.repo)) != null;

  const missing = new Set<string>();
  const made = new Set<string>();
  // Code fences hold commands and examples, not claims about what exists.
  for (const sentence of text.replace(/^\s*```[\s\S]*?^\s*```/gm, '').split(/(?<=[.!?])\s+|\n+/)) {
    const spans = [...sentence.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
    if (MADE.test(sentence)) {
      for (const span of spans) made.add(span);
      continue;
    }
    const paths = spans.filter((s) => PATH.test(s)).map((s) => s.replace(/[:#].*$/, '').replace(/[./]+$/, ''));
    const there = paths.filter((p) => files?.has(p));
    for (const span of spans) {
      if (PATH.test(span)) {
        const path = span.replace(/[:#].*$/, '').replace(/[./]+$/, '');
        if (files && !files.has(path)) missing.add(span);
        continue;
      }
      const call = CALL.exec(span);
      // A function, only beside a file that is there: it is in none of the sentence's files, nor anywhere in the repo.
      if (
        call &&
        there.length &&
        !(await inRepo(
          call[1],
          there.map((p) => `:(glob)**/${p}`),
        )) &&
        !(await inRepo(call[1]))
      )
        missing.add(span);
      const tool = SNAKE.exec(span)?.[1];
      if (!tool || mine.has(tool)) continue;
      const parts = tool.split('_');
      const beside = new RegExp(`\`${tool}\`\\s+tool\\b|\\btool\\s+\`${tool}\``, 'i').test(sentence);
      // A tool only another role has is often the code a brief is about: flag it only where the minion is told to use it.
      const told = new RegExp(`(?:^\\W*|\\b(?:then|and|please|you)\\s+)(?:use|call|ask|send|tell|report)\\b[^\`.]{0,30}\`${tool}\``, 'i').test(sentence);
      if (theirs.has(tool)) {
        if (beside || told) missing.add(span);
      } else if ((beside || (verbs.has(parts[0]) && nouns.has(parts.at(-1)!))) && !(await inRepo(tool))) missing.add(span);
    }
  }
  for (const span of made) missing.delete(span);
  if (!missing.size) return null;
  const list = [...missing].slice(0, 8).map((s) => `\`${s}\``);
  return `Names check (citadel:briefing): it names ${list.join(', ')}${missing.size > list.length ? ` and ${missing.size - list.length} more` : ''}, which ${missing.size === 1 ? "isn't" : "aren't"} there (the repo's main, or the minion's tools). The minion was still created: send it the right name with message_ticket, or ignore this if its work makes it.`;
}
