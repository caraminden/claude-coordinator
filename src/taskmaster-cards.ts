// A Taskmaster's approval cards (#2762): how long its turn holds for one, the cards it carried on without, and the
// commands people chose to always allow it.
import { lines, type Approvals, type Decision } from './approvals.ts';
import { chatHref } from './card-links.ts';
import { callOf, CARD_HOLD_MS, sameCall, type CardCall, type KeptCard } from './card-wait.ts';
import type { WaitStore } from './resumes.ts';
import type { QueuedMessage } from './turn-messages.ts';

// Programs that run what they or a project's file are given, so a kind of theirs would allow anything, and ones that only delete.
const NO_KIND = new Set(
  (
    'sudo doas su runuser setpriv sg env xargs parallel timeout nohup nice ionice setsid stdbuf flock ssh eval exec command builtin source time watch at batch crontab ' +
    'npm npx pnpm pnpx yarn bunx uv uvx make just mise direnv nix find perl ruby php lua awk sed sqlite3 systemd-run podman docker busybox tmux screen script strace ltrace gdb unshare nsenter chroot ' +
    'citadel-heavy citadel-job citadel-cloud citadel-wait rm rmdir shred dd unlink truncate'
  ).split(' '),
);
const INTERPRETERS = /^(?:ba|z|fi|da)?sh$|^python[\d.]*$|^node$|^bun$|^deno$|^pwsh$/;
const WORD = /^[a-z][a-z-]*$/;
/**
 * The git subcommands with a kind (the rest can delete, rewrite, push or run what they are given), each with the flags that
 * keep it. A list of the safe ones, as git takes a flag that runs a program shortened too (`--upload-p`): any other flag asks.
 */
const GIT = new Map([
  ['fetch', /^(?:-[aptnqv]+|-j\d*|--(?:all|append|depth|deepen|dry-run|jobs|multiple|no-tags|progress|prune|prune-tags|quiet|shallow-since|tags|unshallow|verbose)(?:=.*)?)$/s],
  ['pull', /^(?:-[aptqv]+|-j\d*|--(?:all|autostash|depth|ff|ff-only|jobs|no-autostash|no-edit|no-ff|no-rebase|no-tags|progress|prune|quiet|tags|unshallow|verbose)(?:=.*)?|--rebase(?:=(?:true|false|merges))?)$/s],
  ['clone', /^(?:-[nqv]+|-[bjo].*|--(?:bare|branch|depth|filter|jobs|mirror|no-checkout|no-single-branch|no-tags|origin|progress|quiet|recurse-submodules|shallow-since|shallow-submodules|single-branch|sparse|verbose)(?:=.*)?)$/s],
  ['add', /^(?:-[ANnuv]+|--(?:all|dry-run|intent-to-add|renormalize|update|verbose))$/],
  ['commit', /^(?:-[aqsv]*(?:[mF].*)?|--(?:all|allow-empty|amend|author|date|dry-run|file|message|no-edit|quiet|signoff|verbose)(?:=.*)?)$/s],
]);
/** Subcommands with no kind: what reaches main and deletes are a person's OK each time, and the rest run commands they are given. */
const NO_KIND_SUB = /^gh pr merge$|^gh (?:api|alias|extension) |[ -](?:delete|remove|rm|prune|purge)(?:-|$)/;

/** What an approval rule for Bash asks about, up to its first wildcard: '' asks about every command, null about none. */
const rulePrefix = (rule: string) => (rule === 'Bash' ? '' : /^Bash\((.*)\)$/s.test(rule) ? rule.slice(5, -1).split(/:?\*/)[0].trim() : null);

/**
 * The kind of command "Allow always" covers, as its first words (`gh run rerun`), or null when it has none: more than one
 * plain command, a program that runs another, a flag that could make it run one, a script outside the scheme's repo (the Taskmaster could rewrite it), or one
 * the scheme's approval rules say a person OKs each time.
 * Saved kinds are compared with this whole, never as a prefix, so nothing chained onto a command rides along.
 */
export function kindOf(command: unknown, approvalRules: string, repoDir: string | null): string | null {
  if (typeof command !== 'string') return null;
  // Quoted text that the shell leaves alone counts as one plain word.
  const plain = command.trim().replace(/'[^']*'|"[^"$`\\]*"/g, "''");
  if (/[;&|<>`$()\\"\r\n{}]/.test(plain) || (plain.match(/'/g) ?? []).length % 2) return null;
  const [typed, ...args] = plain.split(/\s+/);
  const program = typed.replace(/^\/(?:usr\/)?bin\//, '');
  const inRepo = (path: string) => !!repoDir && path.startsWith(`${repoDir}/`) && /^[\w./-]+[\w-]$/.test(path) && !path.split('/').includes('..');
  if (program.includes('/') ? !inRepo(program) : !/^\w[\w.-]*$/.test(program)) return null;
  const name = program.slice(program.lastIndexOf('/') + 1);
  if (NO_KIND.has(name)) return null;
  // Each argument as the program gets it, quotes gone: a quoted flag is still a flag, and `- text` is not one.
  const given = (command.trim().match(/(?:'[^']*'|"[^"]*"|[^\s'"])+/g) ?? []).slice(1).map((w) => w.replace(/'([^']*)'|"([^"]*)"/g, '$1$2'));
  const flags = given.filter((w) => /^-(?!\s|$)/.test(w));
  // A wildcard that can find a file named like a flag (`*`, `-[-]`).
  const hidden = args.some((a) => /^[-']*[*?[]/.test(a));
  const [first = '', second = ''] = args;
  let words = [program];
  if (INTERPRETERS.test(name)) {
    if (!inRepo(first)) return null;
    words = [program, first];
  } else if (name === 'gh') {
    // What follows `--` goes to the program gh runs (`gh repo clone a/b -- -u x`).
    if (!WORD.test(first) || !WORD.test(second) || hidden || flags.includes('--')) return null;
    words = [program, first, second];
  } else if (name === 'git') {
    const safe = GIT.get(first);
    if (!safe || hidden || !flags.every((f) => f === '--' || safe.test(f))) return null;
    words = [program, first];
  } else if (!program.includes('/') && (hidden || flags.length || (name === 'tar' && !WORD.test(first)))) {
    // Any other program's flags are unknown here, and many can name a program to run; tar takes its own with no dash (`tar xIf sh`).
    return null;
  } else if (WORD.test(first)) words = [program, first];
  // A flag, a quote or a wildcard first can hide which command it is (`git -C <dir> push`); a script by its path does one job.
  else if (!program.includes('/') && first && !/^[\w./][\w./:@=-]*$/.test(first)) return null;
  const kind = words.join(' ');
  if (NO_KIND_SUB.test(kind)) return null;
  // A rule may name a repo's script by its path in the repo.
  const named = [kind, kind.replaceAll(`${repoDir}/`, '')];
  const asks = lines(approvalRules).map(rulePrefix);
  return asks.some((p) => p !== null && (!p || named.some((k) => `${k} `.startsWith(`${p} `) || p.startsWith(`${k} `)))) ? null : kind;
}

export interface AllowedKind {
  kind: string;
  by: string;
  at: number;
}

interface Deps {
  store: WaitStore & { settingsWithPrefix(prefix: string): { key: string }[]; eventsOfKinds(id: number, kinds: string[]): { kind: string; data: string; created_at: number }[]; cardEventId(ticketId: number, kind: string, id: string): number | null };
  approvals: Approvals;
  queue: { put(id: number, msg: QueuedMessage, first?: boolean): void; hold(id: number, msg: QueuedMessage): void; msgs(id: number): QueuedMessage[] };
  now: () => number;
  /** Whose turn runs there now. */
  personOf: (ticketId: number) => number | null;
  /** Start a turn with what waits, unless one runs. */
  wake: (ticketId: number) => void;
  /** Its row changed: a card stopped holding its turn. */
  changed: (ticketId: number) => void;
}

const LATE = 'taskmaster_cards:';
const allowsKey = (projectId: number) => `taskmaster_allows:${projectId}`;

export class TaskmasterCards {
  private d: Deps;
  constructor(d: Deps) {
    this.d = d;
  }

  /** The cards a Taskmaster carried on without: waiting still, or approved and not run yet. */
  private late(ticketId: number): KeptCard[] {
    return this.d.store.getSetting<KeptCard[]>(LATE + ticketId) ?? [];
  }

  private save(ticketId: number, list: KeptCard[]) {
    if (list.length) this.d.store.setSetting(LATE + ticketId, list);
    else this.d.store.deleteSetting(LATE + ticketId);
  }

  private href(ticket: { id: number; project_id: number; kind: string; number: number | null }, card: string) {
    const event = this.d.store.cardEventId(ticket.id, 'approval', card);
    return `${chatHref(ticket)}${event == null ? '' : `?e=${event}`}`;
  }

  /** How many of its cards wait on a person without holding its turn. */
  carriedOn(ticketId: number): number {
    return this.late(ticketId).filter((k) => !k.answer).length;
  }

  /** Whether an approved card's message still waits for the turn it starts. */
  private untold(ticketId: number, card: string) {
    return this.d.queue.msgs(ticketId).some((m) => m.card === card);
  }

  /** Why a call gets no second card: the same one waits in the chat already, or its Approve is on its way. */
  private waiting(ticket: { id: number; project_id: number; kind: string; number: number | null }, call: CardCall | null): string | null {
    const same = call && this.late(ticket.id).find((k) => sameCall(k.call, call) && (!k.answer || this.untold(ticket.id, k.id)));
    if (!same) return null;
    if (same.answer) return `${same.answer.by} approved this exact call already, and the message that says so starts your next turn. It was not run. Make it again then, not in this turn.`;
    return `This exact call already waits on a person, on its card in this chat: ${this.href(ticket, same.id)}. It was not run. Carry on with anything that does not need it; an Approve wakes you to run it.`;
  }

  /**
   * A call's answer without a new card. A card of its own comes before the saved kinds: an Allow always on a late card has
   * a message on its way that runs the call, so allowing it here too would run it twice.
   */
  settled(ticket: { id: number; project_id: number; kind: string; number: number | null }, call: CardCall | null, kind: string | null): { refused: string } | { allowed: true } | null {
    const refused = this.waiting(ticket, call);
    if (refused) return { refused };
    return kind && this.allows(ticket.project_id).some((a) => a.kind === kind) ? { allowed: true } : null;
  }

  /**
   * The card's outcome for the turn that asked. Cara, 2026-12-21, picked "Hold 2 min, then carry on": after that, or at
   * once while an earlier card is still unanswered, the turn goes on without it (`late`) and the card stays open.
   */
  async wait(ticket: { id: number; project_id: number; kind: string; number: number | null; cwd: string }, id: string, ms: number): Promise<Decision | { state: 'late'; href: string }> {
    const { approvals } = this.d;
    const late = this.late(ticket.id);
    // An answer to a late card goes to the turn it wakes, never to this one too.
    if (late.some((k) => k.id === id)) return { state: 'late', href: this.href(ticket, id) };
    const card = approvals.cards(ticket.id).find((c) => c.id === id);
    if (!card) return approvals.get(ticket.id, id);
    const left = late.some((k) => !k.answer) ? 0 : card.at + CARD_HOLD_MS - this.d.now();
    if (left > 0) return approvals.wait(ticket.id, id, Math.min(ms, left));
    const call = callOf(card, ticket.cwd);
    if (!call) {
      approvals.expire(id, 'Nobody answered within 2 minutes, and the card shows too little of this call to run it later.');
      return approvals.get(ticket.id, id);
    }
    this.save(ticket.id, [...late, { ticket: ticket.id, id, call, person: this.d.personOf(ticket.id), at: card.at }]);
    approvals.keep(id);
    this.d.changed(ticket.id);
    return { state: 'late', href: this.href(ticket, id) };
  }

  /** A late card's answer: an Approve wakes the Taskmaster to run the call, a Deny is mail for its next turn. */
  answered(ticketId: number, id: string, allow: boolean, by: string) {
    const list = this.late(ticketId);
    const kept = list.find((k) => k.id === id && !k.answer);
    if (!kept) return;
    const input = JSON.stringify(kept.call.input);
    const msg = (text: string): QueuedMessage => ({ author: 'System', text, images: [], asker: kept.person, card: id, go: true });
    // Queued before the list is saved, as Runner.cardAnswered: a crash between the two tells it twice, never not at all.
    if (allow) {
      this.d.queue.put(ticketId, msg(`${by} approved the ${kept.call.tool} call you carried on without. It has not run yet. If it is still wanted, make exactly that call again in this turn: it runs without another card, once. A changed input asks again. Its input, as JSON:\n${input}`), true);
      this.save(
        ticketId,
        list.map((k) => (k === kept ? { ...k, answer: { allow, by } } : k)),
      );
      this.d.wake(ticketId);
    } else {
      this.d.queue.hold(ticketId, msg(`${by} denied the ${kept.call.tool} call you carried on without. It was not run. Do not retry it or work around it. Its input, as JSON:\n${input}`));
      this.forget(ticketId, id);
    }
  }

  private forget(ticketId: number, id: string) {
    this.save(
      ticketId,
      this.late(ticketId).filter((k) => k.id !== id),
    );
    // Only takes a settled card out of memory, keeping its outcome.
    this.d.approvals.expire(id, 'This request is no longer waiting.');
  }

  /** Spend a late card's Approve on this call, or null when none covers exactly it. The turn it was told to has it, so the call never runs twice. */
  usePass(ticketId: number, call: CardCall): { id: string; by: string } | null {
    const kept = this.late(ticketId).find((k) => k.answer?.allow && sameCall(k.call, call) && !this.untold(ticketId, k.id));
    if (!kept) return null;
    this.forget(ticketId, kept.id);
    return { id: kept.id, by: kept.answer!.by };
  }

  /** An Approve lasts for the turn that was told of it. shortcut: a turn cut off and resumed asks again; save it with the retry if that happens often. */
  turnEnded(ticketId: number) {
    for (const k of this.late(ticketId)) if (k.answer && !this.untold(ticketId, k.id)) this.forget(ticketId, k.id);
  }

  /** After a server restart: late cards wait on, and one answered as the last server died has its answer. */
  restore() {
    for (const { key } of this.d.store.settingsWithPrefix(LATE)) {
      const ticketId = Number(key.slice(LATE.length));
      for (const kept of this.late(ticketId)) {
        if (kept.answer) continue;
        const events = this.d.store.eventsOfKinds(ticketId, ['approval', 'approval_result']).filter((e) => JSON.parse(e.data).id === kept.id);
        const result = events.find((e) => e.kind === 'approval_result');
        this.d.approvals.restore(ticketId, events);
        this.d.approvals.keep(kept.id);
        const { state, by } = result ? JSON.parse(result.data) : { state: 'pending' };
        if (state === 'allowed' || state === 'denied') this.answered(ticketId, kept.id, state === 'allowed', by);
        else if (state !== 'pending' || !events.length) this.forget(ticketId, kept.id);
      }
    }
  }

  // ---------- Allow always ----------

  /** The kinds of command a scheme's Taskmasters run without a card. */
  allows(projectId: number): AllowedKind[] {
    return this.d.store.getSetting<AllowedKind[]>(allowsKey(projectId)) ?? [];
  }

  allow(projectId: number, kind: string, by: string) {
    this.d.store.setSetting(allowsKey(projectId), [...this.allows(projectId).filter((a) => a.kind !== kind), { kind, by, at: this.d.now() }]);
  }

  disallow(projectId: number, kind: string) {
    this.d.store.setSetting(
      allowsKey(projectId),
      this.allows(projectId).filter((a) => a.kind !== kind),
    );
  }
}
