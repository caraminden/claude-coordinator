/**
 * Telling a person that one of their Claude sign-ins stopped working or is about to (#3020; Cara, 2026-12-28, "we should
 * surface the login expiry better"): one card to them per expiry, in Needs you and on their devices, naming the account,
 * the computer and how to sign in, and gone by itself once they have. src/claude-link.ts finds the ones on this server;
 * a connected computer's own sign-in is told of here too, with `machine` set.
 */
import { userInfo } from 'node:os';
import type { SignInLost } from './claude-link.ts';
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
  /** What to run there, in a terminal of that computer; null when they sign in on the Account page, or from a connected computer's row on the Machines page. */
  command: { shell: string; line: string } | null;
  /** It still works, and runs out then; absent once it has stopped working. */
  endsAt?: number;
  /** Turns went on, or can, on another of their accounts. */
  covered: boolean;
  /** ... no account here among them, only one on a computer of theirs. */
  elsewhere?: boolean;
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
  /** Post a notice card to the person `to`, which pings their devices (a tap opens `url`, else the card); returns the card's id. */
  post: (ticket: Ticket, to: string, notice: string, url?: string) => string;
  settle: (ticket: number, card: string) => void;
  /** Ping a person who has no Taskmaster chat to put the card in. */
  push: (name: string, title: string, body: string, url?: string) => void;
}

/** Where a person's computers' problems are kept (src/machine-problems.ts). */
export const problemsKey = (uid: number) => `machine-problems:${uid}`;
/** The notice cards for a sign-in that a computer's own entry in Needs you already asks for, by id: one problem shows once (#3106). */
export function toldAsProblem(store: Pick<Store, 'getSetting' | 'settingsWithPrefix'>, uid: number): Set<string> {
  const open = store.getSetting<Record<string, { shown: boolean; gone?: number; quiet?: boolean }>>(problemsKey(uid)) ?? {};
  const cards = new Set<string>();
  for (const [id, k] of Object.entries(open)) {
    const machine = k.shown && !k.quiet && k.gone === undefined ? /^m:(\d+):signin$/.exec(id)?.[1] : undefined;
    if (!machine) continue;
    for (const r of store.settingsWithPrefix<Told>(`login_notice:${uid}:`)) {
      if (r.key.endsWith(`:${machine}`) && r.value.state === 'expired' && r.value.card) cards.add(r.value.card);
    }
  }
  return cards;
}

export const loginNoticeKey = (l: LoginAt) => `login_notice:${l.uid}:${l.n}:${l.machine?.id ?? 0}`;

/** A notice as a ping's plain text: a command block becomes its bare line. */
export const plainNotice = (words: string) => words.replace(/\n```\S*\n([\s\S]*?)\n```/g, ' $1');

/** The card's words: what happened, what it means for their turns, and how to sign in. public/signin-card.js reads the account, the computer and the page to link from them (test/login-notices.test.ts). */
export function loginWords(l: LoginTrouble): string {
  const who = `Account ${l.n}${l.label === `account ${l.n}` ? '' : ` (${l.label})`} on ${l.computer}`;
  const what = l.endsAt === undefined ? `Claude sign-in expired: ${who}.` : `Claude sign-in runs out ${pacificStamp(l.endsAt)}: ${who}.`;
  const turns =
    l.endsAt !== undefined
      ? l.covered
        ? 'After that your turns use your other accounts.'
        : 'After that your turns stop.'
      : l.covered
        ? l.machine || l.elsewhere
          ? 'Your turns carry on where a sign-in still works.'
          : 'Your turns carry on with another account.'
        : 'No other account of yours can take over, so your turns stop until you sign in.';
  const how = l.command ? `To sign in again, run this in a terminal on ${l.computer} as ${userInfo().username}:\n\`\`\`${l.command.shell}\n${l.command.line}\n\`\`\`` : `To sign in again: ${l.machine ? `its row on the Machines page` : 'Settings → Your account → Claude'}.`;
  return `${what} ${turns} ${how}`;
}

/** What the chat says of a turn whose sign-in stopped working. */
export interface LostTurn {
  who: string;
  /** Its API key, not a sign-in. */
  key: boolean;
  /** The connected computer whose own sign-in it was (#3022). */
  at: { name: string } | null;
  lost: SignInLost | null;
}

/** ... and that goes on: on `next`, or, `waits`, once it is signed in to again on the computer its minion is set to run on. */
export function movedWords(t: LostTurn, reason: string, next: { n: number; label: string } | null, waits: boolean): string {
  const why = t.key ? `Your API key stopped working (${reason}): it's off until you add it again in Settings → Your account → Claude.` : `This account's Claude sign-in${t.at ? ` on ${t.at.name}` : ''} expired: ${t.lost!.fix}.`;
  if (waits) return `${why}\nThis minion is set to run on ${t.at!.name}, so it waits until then, or until its Runs on is changed.`;
  return `${why}\nCarrying on ${t.at || !next ? 'where a sign-in still works' : `with ${next.label} (account ${next.n})`}: this turn picks up where it stopped.`;
}

/** ... and that stops here. */
export function stoppedWords({ who, key, at, lost }: LostTurn): string {
  const what = `${who}'s ${key ? 'API key stopped working' : `Claude sign-in${at ? ` on ${at.name}` : ''} expired`}`;
  if (lost?.pastCeiling) return `${what}, and their ${key ? '' : 'other '}Claude accounts are past the usage ceiling they set, so this turn stops here. Send a message to carry on: it starts once one has room under the ceiling, or once you ${key ? 'add the key again in Settings → Your account → Claude' : lost.fix}.`;
  return `${what}${at ? ', and no other sign-in of theirs works now' : ''}. To carry on, ${lost?.fix ?? 'link Claude again in Settings → Your account → Claude'}, then send a message.`;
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
    // A connected computer's notification opens its sign-in (#3037), in the card's scheme or else one of theirs.
    const scheme = chat?.project_id ?? [...store.memberSchemes(l.uid)][0];
    const url = l.machine && scheme !== undefined ? `/c/#/p/${scheme}/machines/${l.machine.name}/signin/${l.n}` : undefined;
    if (!chat) this.d.push(name, state === 'soon' ? 'A Claude sign-in runs out soon' : 'A Claude sign-in expired', plainNotice(words), url);
    store.setSetting(key, { state, ...(chat ? { ticket: chat.id, card: this.d.post(chat, name, words, url) } : {}) } satisfies Told);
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
