// A Taskmaster's approval cards (#2762): how long its turn holds for one, the cards it carried on without, and the
// commands people chose to always allow it.
import { lines, type Approvals, type Decision } from './approvals.ts';
import { chatHref } from './card-links.ts';
import { callOf, CARD_HOLD_MS, sameCall, type CardCall, type KeptCard } from './card-wait.ts';
import type { WaitStore } from './resumes.ts';
import type { QueuedMessage } from './turn-messages.ts';

// Programs that run what they are given, so a kind of theirs would allow anything, and ones that only delete.
const NO_KIND = new Set('sudo doas env xargs parallel timeout nohup nice ionice setsid ssh npx pnpx bunx uvx uv eval exec command builtin source time watch find perl ruby awk systemd-run citadel-heavy citadel-job citadel-cloud rm rmdir shred dd unlink truncate'.split(' '));
const INTERPRETERS = /^(?:ba|z|fi|da)?sh$|^python[\d.]*$|^node$|^bun$|^deno$|^pwsh$/;
/** Tools whose command is two words after their name, as in `gh run rerun`. */
const TWO_DEEP = new Set(['gh', 'npm', 'pnpm', 'yarn']);
const WORD = /^[a-z][a-z-]*$/;

/** What an approval rule for Bash asks about, up to its first wildcard: '' asks about every command, null about none. */
const rulePrefix = (rule: string) => (rule === 'Bash' ? '' : /^Bash\((.*)\)$/s.test(rule) ? rule.slice(5, -1).split(/:?\*/)[0].trim() : null);

/**
 * The kind of command "Allow always" covers, as its first words (`gh run rerun`), or null when it has none: more than one
 * plain command, a program that runs another, or one the scheme's approval rules say a person OKs each time.
 * Saved kinds are compared with this whole, never as a prefix, so nothing chained onto a command rides along.
 */
export function kindOf(command: unknown, approvalRules: string): string | null {
  if (typeof command !== 'string') return null;
  // Quoted text that the shell leaves alone counts as one plain word.
  const plain = command.trim().replace(/'[^']*'|"[^"$`\\]*"/g, "''");
  if (/[;&|<>`$()\\"\r\n{}]/.test(plain) || (plain.match(/'/g) ?? []).length % 2) return null;
  const [program, ...args] = plain.split(/\s+/);
  if (!/^[\w./-]+$/.test(program) || program.startsWith('-') || program.endsWith('/')) return null;
  const name = program.slice(program.lastIndexOf('/') + 1);
  if (NO_KIND.has(name)) return null;
  let words = [program];
  if (INTERPRETERS.test(name)) {
    if (!/^[\w./-]+\.(?:py|[cm]?[jt]s|sh|ps1)$/.test(args[0] ?? '') || args[0].startsWith('-')) return null;
    words = [program, args[0]];
  } else if (TWO_DEEP.has(name)) {
    if (!WORD.test(args[0] ?? '') || !WORD.test(args[1] ?? '')) return null;
    words = [program, args[0], args[1]];
  } else if (WORD.test(args[0] ?? '')) words = [program, args[0]];
  // A flag first can hide which command it is (`git -C <dir> push`); a script by its path does one job.
  else if (args[0]?.startsWith('-') && !program.includes('/')) return null;
  const kind = words.join(' ');
  // What reaches main is a person's OK each time.
  if (kind === 'gh pr merge' || kind === 'git push') return null;
  const asks = lines(approvalRules).map(rulePrefix);
  return asks.some((p) => p !== null && (!p || `${kind} `.startsWith(`${p} `) || p.startsWith(`${kind} `))) ? null : kind;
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

  /** Why a call gets no second card: the same one waits in the chat already. */
  waiting(ticket: { id: number; project_id: number; kind: string; number: number | null }, call: CardCall | null): string | null {
    const same = call && this.late(ticket.id).find((k) => !k.answer && sameCall(k.call, call));
    return same ? `This exact call already waits on a person, on its card in this chat: ${this.href(ticket, same.id)}. It was not run. Carry on with anything that does not need it; an Approve wakes you to run it.` : null;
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
    return { state: 'late', href: this.href(ticket, id) };
  }

  /** A late card's answer: an Approve wakes the Taskmaster to run the call, a Deny is mail for its next turn. */
  answered(ticketId: number, id: string, allow: boolean, by: string) {
    const list = this.late(ticketId);
    const kept = list.find((k) => k.id === id && !k.answer);
    if (!kept) return;
    const input = JSON.stringify(kept.call.input);
    const msg = (text: string): QueuedMessage => ({ author: 'System', text, images: [], asker: kept.person, card: id });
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

  /** Spend a late card's Approve on this call, or null when none covers exactly it. */
  usePass(ticketId: number, call: CardCall): { id: string; by: string } | null {
    const kept = this.late(ticketId).find((k) => k.answer?.allow && sameCall(k.call, call));
    if (!kept) return null;
    this.forget(ticketId, kept.id);
    return { id: kept.id, by: kept.answer!.by };
  }

  /** An Approve lasts for the turn that was told of it. shortcut: a turn cut off and resumed asks again; save it with the retry if that happens often. */
  turnEnded(ticketId: number) {
    const told = new Set(this.d.queue.msgs(ticketId).map((m) => m.card));
    for (const k of this.late(ticketId)) if (k.answer && !told.has(k.id)) this.forget(ticketId, k.id);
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
