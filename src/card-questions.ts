// The checks on what a minion asks with: a question card's questions, a secret card's ask and a choices card's page (#2875).
// No server, so a table test reaches them. The answer side is src/card-answer.ts.
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { choicesPage, optionImageProblem, pageTitle } from './artifacts.ts';
import { handoffSetWarning } from './brief-lint.ts';
import { openMinion, shippedWarning } from './brief-names.ts';
import { cleanStart, resolveAfters, type CardStart } from './card-starts.ts';
import type { Ticket } from './db.ts';
import { HttpError, oneOf, str, type App, type TicketView } from './http.ts';
import { judgedFirst, pageCheck, picturesCheck } from './judge-gate.ts';
import { execFile } from './program-thread.ts';
import { resolveTicketFile, ticketRoots } from './routes/files.ts';
import { secretName, type SecretScope } from './secrets.ts';
import { pageLacksWhyNot, whyNotProblem } from './why-not.ts';

// A label Claude ended with "(Recommended)" (or "(rec.)") itself; the card adds those words to the flagged option.
const SAYS_RECOMMENDED = /\s*\((recommended|rec\.?)\)\s*$/i;
// A description that opens with "Recommended." flags its option when none is flagged (#481); the words go, the card shows them.
const DESCRIBED_RECOMMENDED = /^\s*recommended(?:\s*[.:;,!\u2013\u2014-]+\s*|\s*$)/i;

export interface SecretAsk {
  name: string;
  scope: SecretScope;
  why?: string;
}

/** A question card's option as stored, once cleanQuestions has checked it. */
interface CardOption {
  label: string;
  description?: string;
  image?: string;
  recommended?: true;
  /** Why it isn't recommended (#2879): on every other option (src/why-not.ts); cards from before have none. */
  why_not?: string;
  /** A pick starts this minion with no turn (#2050, src/card-starts.ts). */
  start?: CardStart;
}
/** A question card's question as stored. */
export interface CardQuestion {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: CardOption[];
}
/** An option or a question as the ask sends it, before the checks. */
interface RawOption {
  label?: unknown;
  description?: unknown;
  image?: unknown;
  recommended?: unknown;
  why_not?: unknown;
  start?: unknown;
}
interface RawQuestion {
  question?: unknown;
  header?: unknown;
  multiSelect?: unknown;
  options?: unknown;
}

/** A secret card's ask (#838): the name it saves under, whose it is (the answerer's own unless "scheme"), and why. */
export function secretAsk(v: unknown): SecretAsk {
  if (!v || typeof v !== 'object') throw new HttpError(400, 'secret must be an object with a name');
  const raw: { scope?: unknown; name?: unknown; why?: unknown } = v;
  const scope = oneOf(raw.scope ?? 'person', ['person', 'scheme'], 'secret.scope') as SecretScope;
  return { name: secretName(raw.name), scope, ...(raw.why ? { why: str(raw.why, 'secret.why', 300) } : {}) };
}

/** The shells a command block on a card (or in a reply) is tagged with: the Citadel-wide "Commands people run" rule. */
const SHELL_TAGS = ['powershell', 'powershell-admin', 'wsl', 'fish', 'bash', 'cmd'];
/** Whether a card's text opens a fenced block with no tag. A block closes on a bare fence at least as long as its opener, so fences inside a longer one (````md around ```bash) are its text. */
export function untaggedFence(text: string): boolean {
  let open = 0;
  for (const line of text.split('\n')) {
    const m = /^\s*(`{3,})(.*)$/.exec(line);
    if (!m) continue;
    if (!open) {
      if (!m[2].trim()) return true;
      open = m[1].length;
    } else if (m[1].length >= open && !m[2].trim()) open = 0;
  }
  return false;
}

/**
 * A question card from Claude: 1 to 4 questions, each with 2 to 6 options, one of them recommended
 * (any number on a pick-any question), so people always see what Claude would pick. An option's
 * image must be a picture or video the ticket may show, so a card can't reach files outside its folders.
 */
export async function cleanQuestions(app: App, ticket: Ticket | TicketView, raw: unknown) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 4) throw new HttpError(400, 'questions must be a list of 1 to 4 questions');
  const questions = raw.map((q: RawQuestion, i: number) => {
    const n = `Question ${i + 1}`;
    if (!q || typeof q !== 'object') throw new HttpError(400, `${n} must be an object`);
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 6) throw new HttpError(400, `${n} needs 2 to 6 options`);
    const flagged = q.options.some((o: RawOption | null | undefined) => o?.recommended === true || o?.recommended === 'true');
    const options = q.options.map((o: RawOption | null | undefined, j: number): CardOption => {
      const says = typeof o?.label === 'string' && SAYS_RECOMMENDED.test(o.label);
      const described = !flagged && typeof o?.description === 'string' && DESCRIBED_RECOMMENDED.test(o.description);
      const description = described ? (o!.description as string).replace(DESCRIBED_RECOMMENDED, '') : o?.description;
      return {
        label: str(says ? (o!.label as string).replace(SAYS_RECOMMENDED, '') : o?.label, `${n} option ${j + 1} label`, 80),
        ...(description ? { description: str(description, `${n} option ${j + 1} description`, 300) } : {}),
        ...(o?.image ? { image: str(o.image, `${n} option ${j + 1} image`, 1000) } : {}),
        ...(o?.recommended === true || o?.recommended === 'true' || says || described ? { recommended: true } : typeof o?.why_not === 'string' && o.why_not.trim() ? { why_not: o.why_not.trim() } : {}),
        ...(o?.start != null ? { start: o.start as CardStart } : {}),
      };
    });
    if (new Set(options.map((o) => o.label)).size !== options.length) throw new HttpError(400, `${n} has duplicate option labels`);
    const recommended = options.filter((o) => o.recommended).length;
    if (!recommended) throw new HttpError(400, `${n} needs a recommended option: set "recommended": true on the one you would pick (exactly one; any number on a multiSelect question)`);
    if (recommended > 1 && q.multiSelect !== true) throw new HttpError(400, `${n} recommends ${recommended} options; mark just one`);
    const question = str(q.question, n, 2000);
    const untagged = [question, ...options.flatMap((o) => [o.description ?? '', o.why_not ?? ''])].some(untaggedFence);
    if (untagged)
      throw new HttpError(
        400,
        `${n} has a code block with no tag. A command people run goes in a fenced block tagged with where it runs (${SHELL_TAGS.map((t) => '```' + t).join(', ')}): the card draws it with that header and a Copy button, as a reply does, and every value in it is filled in, no <placeholder> but a secret. Tag anything else \`\`\`text`,
      );
    return {
      question,
      ...(q.header ? { header: str(q.header, `${n} header`, 24) } : {}),
      multiSelect: q.multiSelect === true,
      options,
    };
  });
  const noReason = whyNotProblem(questions);
  if (noReason) throw new HttpError(400, noReason);
  for (const [i, q] of questions.entries()) {
    for (const [j, o] of q.options.entries()) {
      // Checked here, not in the map above: it reads the file system (#2050).
      if (o.start) o.start = await cleanStart(app, ticket.project_id, o.start, `Question ${i + 1} option ${j + 1}`);
      const problem = o.image && (await optionImageProblem(o.image, ticket.cwd, ticketRoots(app, ticket)));
      if (problem) throw new HttpError(400, `Question ${i + 1} option ${j + 1} image ${problem}`);
    }
  }
  resolveAfters(questions);
  if (questions.some((q) => q.options.some((o) => o.image))) judgedFirst(app, ticket, await picturesCheck(app.store, ticket));
  return questions;
}

const OVERLAP = join(import.meta.dirname, '..', 'tools', 'handoff-overlap');

/** What tools/handoff-overlap prints for a card's handoffs, run in the scheme's repo; null when they share no file unordered, or the check fails or takes over 10 s. */
function sharedFiles(questions: { multiSelect?: boolean; options: { start?: CardStart }[] }[], repo: string | null): Promise<string | null> {
  const asked = questions.filter((q) => q.options.some((o) => o.start));
  // Options of one pick-one question are either/or: only one of them starts.
  // shortcut: a card that also starts work from another question compares them all; compare pair by pair if such cards come up.
  if (asked.length === 1 && !asked[0].multiSelect) return Promise.resolve(null);
  const starts = asked.flatMap((q) => q.options.flatMap((o) => o.start ?? []));
  const files = [...new Set(starts.map((s) => s.handoff))];
  if (!repo || files.length < 2) return Promise.resolve(null);
  // A handoff also offered unchained can start with nothing before it.
  const chained = starts.flatMap((s) => (s.after && starts.every((x) => x.handoff !== s.handoff || x.after) ? ['--after', s.handoff, s.after] : []));
  return new Promise((done) =>
    execFile(process.execPath, [OVERLAP, ...files, ...chained], { cwd: repo, timeout: 10_000 }, (err, out) =>
      // Exit 1 with a report is a find; a crash exits 1 too, and prints nothing here.
      done(err?.code === 1 && out ? `Handoff check (citadel:briefing): some of this card's handoffs name the same file, and nothing says which ships second. The card was still posted: fix the files before you end the turn; a start reads its handoff when it is picked.\n${out.trimEnd()}` : null),
    ),
  );
}

/**
 * The checks on a card's start options, their handoffs read once cleanStart has placed them in the shared folder: the
 * set check (src/brief-lint.ts), the files two of them share (sharedFiles), and a handoff calling an open minion's work
 * shipped (src/brief-names.ts).
 */
export async function setWarning(app: App, projectId: number, questions: { multiSelect?: boolean; options: { start?: CardStart }[] }[]): Promise<string | null> {
  const starts = questions.flatMap((q) => q.options.flatMap((o) => (o.start ? [o.start] : [])));
  if (!starts.length) return null;
  const read = new Map<string, Promise<string>>();
  for (const { handoff } of starts)
    if (!read.has(handoff))
      read.set(
        handoff,
        readFile(handoff, 'utf8').catch(() => ''),
      );
  const files = await Promise.all([...read].map(async ([path, text]) => ({ path, text: await text })));
  // A start chained `after` a sibling option starts after whatever that chain starts after.
  const leaders = (s?: CardStart): number[] => (!s ? [] : s.start_after != null ? [s.start_after] : leaders(starts.find((x) => x.handoff === s.after)));
  const claims = await Promise.all(starts.map(async (s) => ({ text: await read.get(s.handoff)!, after: leaders(s), build: s.build })));
  const repo = app.store.getProject(projectId)?.repo_dir ?? null;
  const shared = sharedFiles(questions, repo);
  const shipped = await shippedWarning(claims, { repo, open: openMinion(app.store, projectId), advice: (list) => `The card was still posted: add \`start_after\` ${list} to that start, or say in that section the work isn't on main yet.` });
  return [handoffSetWarning(files), await shared, shipped].filter(Boolean).join('\n') || null;
}

/** The page a choices card opens (#804): a mock kit page with pick bars in the minion's folders, whose Send dock answers the card. */
export async function choicesDoc(app: App, ticket: Ticket | TicketView, raw: unknown): Promise<{ path: string; title: string }> {
  const found = await resolveTicketFile(app, ticket, str(raw, 'doc', 1000));
  if (found?.type.kind !== 'html') throw new HttpError(400, 'doc must be an HTML page in your working directory or shared folder');
  const html = await readFile(found.file, 'utf8');
  if (!choicesPage(html)) throw new HttpError(400, 'doc must be a mock kit page with pick bars (it loads mockkit.js and calls mock.picks or mock.boards): its Send dock is what answers the card (citadel:docs-and-mocks skill)');
  if (pageLacksWhyNot(html)) throw new HttpError(400, "doc marks a recommended take but not why the others aren't: give each other take its reason, why_not: '…' on a mock.boards board or data-why-not=\"…\" on an mk-option (copy the kit's current mockkit.js and mockkit.css beside the page: they draw it)");
  // A page beside a kit copy from before reasons would hold them and show none.
  const kit = /\bwhy[-_]not\b/.test(html) ? await readFile(join(dirname(found.file), 'mockkit.js'), 'utf8').catch(() => null) : null;
  if (kit != null && !kit.includes('mk-why-not')) throw new HttpError(400, "the mockkit.js beside doc is too old to show its reasons: copy the kit's current mockkit.js and mockkit.css over it (citadel:docs-and-mocks skill)");
  // A fresh judge reads it before a person decides from it (#3000).
  judgedFirst(app, ticket, await pageCheck(app.store, ticket, found.abs));
  return { path: found.abs, title: pageTitle(html, found.abs) };
}
