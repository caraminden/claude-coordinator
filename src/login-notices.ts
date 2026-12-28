/**
 * Telling a person that one of their Claude sign-ins stopped working or is about to (#3020; Cara, 2026-12-28, "we should
 * surface the login expiry better"): one card to them per expiry, in Needs you and on their devices, naming the account,
 * the computer and how to sign in, and gone by itself once they have. src/claude-link.ts finds the ones on this server;
 * a connected computer's own sign-in is told of here too, with `machine` set.
 */
import { userInfo } from 'node:os';
import type { Ticket } from './db-rows.ts';
import type { Store } from './db.ts';
import { pacificStamp } from './pacific.ts';

/** Whose sign-in, which account, and the computer that holds it. */
export interface LoginAt {
  uid: number;
  n: number;
  /** The connected computer whose own sign-in it is; null for this server's, a person's container included. */
  machine: { id: number; name: string } | null;
}

export interface LoginTrouble extends LoginAt {
  /** The account as the chat names it: its email, or "the server's own login". */
  label: string;
  /** The computer as people call it. */
  computer: string;
  /** What to run there, in a terminal of that computer; null when they sign in on the Account page. */
  command: { shell: string; line: string } | null;
  /** It still works, and runs out then; absent once it has stopped working. */
  endsAt?: number;
  /** Turns went on, or can, on another of their accounts. */
  covered: boolean;
  /** The scheme whose turn met it: its card goes in the person's Taskmaster chat there. */
  project?: number | null;
}

interface Told {
  state: 'soon' | 'expired';
  ticket?: number;
  card?: string;
}

interface Deps {
  store: Store;
  /** Post a notice card to the person `to`, which pings their devices; returns the card's id. */
  post: (ticket: Ticket, to: string, notice: string) => string;
  settle: (ticket: number, card: string) => void;
  /** Ping a person who has no Taskmaster chat to put the card in. */
  push: (name: string, title: string, body: string) => void;
}

export const loginNoticeKey = (l: LoginAt) => `login_notice:${l.uid}:${l.n}:${l.machine?.id ?? 0}`;

/** A notice as a ping's plain text: a command block becomes its bare line. */
export const plainNotice = (words: string) => words.replace(/\n```\S*\n([\s\S]*?)\n```/g, ' $1');

/** The card's words: what happened, what it means for their turns, and how to sign in. */
export function loginWords(l: LoginTrouble): string {
  const who = `Account ${l.n}${l.label === `account ${l.n}` ? '' : ` (${l.label})`} on ${l.computer}`;
  const what = l.endsAt === undefined ? `Claude sign-in expired: ${who}.` : `Claude sign-in runs out ${pacificStamp(l.endsAt)}: ${who}.`;
  const turns = l.endsAt !== undefined ? (l.covered ? 'After that your turns use your other accounts.' : 'After that your turns stop.') : l.covered ? 'Your turns carry on with another account.' : 'No other account of yours can take over, so your turns stop until you sign in.';
  const how = l.command ? `To sign in again, run this in a terminal on ${l.computer} as ${userInfo().username}:\n\`\`\`${l.command.shell}\n${l.command.line}\n\`\`\`` : 'To sign in again: Settings → Your account → Claude.';
  return `${what} ${turns} ${how}`;
}

export class LoginNotices {
  private d: Deps;
  constructor(d: Deps) {
    this.d = d;
  }

  /** Tell the person once: again only when a sign-in they were warned about has stopped working, or after clear(). */
  tell(l: LoginTrouble) {
    const { store } = this.d;
    const key = loginNoticeKey(l);
    const state = l.endsAt === undefined ? 'expired' : 'soon';
    const told = store.getSetting<Told>(key);
    if (told?.state === state || told?.state === 'expired') return;
    const name = store.getUser(l.uid)?.name;
    if (!name) return;
    this.settle(told);
    const chat = (l.project == null ? undefined : store.coordinatorFor(l.project, l.uid)) ?? store.ownTaskmaster(l.uid) ?? this.soleChat(l.uid);
    const words = loginWords(l);
    if (!chat) this.d.push(name, state === 'soon' ? 'A Claude sign-in runs out soon' : 'A Claude sign-in expired', plainNotice(words));
    store.setSetting(key, { state, ...(chat ? { ticket: chat.id, card: this.d.post(chat, name, words) } : {}) } satisfies Told);
  }

  /** It works again (or was unlinked): the card goes, and the next expiry tells them anew. */
  clear(l: LoginAt) {
    const told = this.d.store.getSetting<Told>(loginNoticeKey(l));
    if (!told) return;
    this.settle(told);
    this.d.store.deleteSetting(loginNoticeKey(l));
  }

  /** The Taskmaster of a scheme they own that nobody else has written in: it is theirs, though not marked so. */
  private soleChat(uid: number) {
    const own = this.d.store.listProjects().find((p) => p.owner_id === uid);
    return own && this.d.store.coordinatorFor(own.id, uid);
  }

  private settle(told: Told | null | undefined) {
    if (told?.ticket !== undefined && told.card) this.d.settle(told.ticket, told.card);
  }
}
