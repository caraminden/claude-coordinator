// A minion's chat as text: the wording of notes, durations, recaps and who sent a message, without the page,
// so node tests can import it (thread.js builds the nodes).
import { taskmasterName } from './base.js';

/**
 * The thread a coordinator tool call created or messaged, from its result ("Created #15 …",
 * "Sent. #12 …"), as { verb, number }; null for other calls and failures.
 */
/** @param {{ block: { name: string }, result: { content: unknown, is_error?: boolean } | null }} a */
export function ticketActionRef({ block, result }) {
  if (!result || result.is_error || !block.name.startsWith('mcp__coordinator__')) return null;
  const text = Array.isArray(result.content) ? result.content.map((/** @type {{ text?: string } | null} */ c) => c?.text ?? '').join('\n') : String(result.content ?? '');
  // message_ticket with start_now says how the start went first (src/mcp.ts).
  // A held message (loop guard, or held mail for a cold minion) names the minion on the next line; one held for a sealed minion, first.
  const m = /^(?:Started early, its brief first\. |Not started early: [^\n]*?\. )?(?:(Created|Sent\.|Updated\.) |(?:Held, not delivered|Left as held mail): [^\n]*\n|Held for (?=#))#(\d+)\b/.exec(text);
  return m ? { verb: { Created: 'Created', 'Sent.': 'Messaged', 'Updated.': 'Updated' }[m[1]] ?? 'Held for', number: Number(m[2]) } : null;
}

/** @param {unknown} text @param {number} [max] */
export function firstSentence(text, max = 200) {
  // Heading and quote marks only at a line's start, so "#473" and "a > b" keep theirs.
  const flat = String(text ?? '')
    .replace(/^[ \t]*(#+(?=[ \t]|$)|>)[ \t]*/gm, '')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sentence = flat.match(/^.*?[.!?](\s|$)/)?.[0].trim() ?? flat;
  return sentence.length > max ? `${sentence.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : sentence;
}

/** Links, pictures and list marks as the words they show; firstSentence drops the rest. @param {string} text */
const markdownWords = (text) =>
  text
    .replace(/!?\[([^\]\n]*)\]\((?:<[^>\n]*>|(?:[^()\n]|\([^()\n]*\))*)\)/g, '$1')
    .replace(/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+/gm, '')
    .replace(/~~/g, '');

/**
 * What a turn was asked, for its "Working on" line: one message quoted, the rest only counted. A person's own message
 * wins, then the first ask that woke the turn, then a held ask; with only notes (held mail, need: fyi), the first note.
 * What was left while the minion was sealed or on its start card (parked) is an ask, held or not: it beats the click that
 * let it go, which carries a person's name but not `typed`.
 * The count sits before the quote, so the line's row cap cuts the quote and never the count.
 * @param {{ author: string, text: string, mail?: boolean, need?: string, parked?: boolean, typed?: boolean }[]} messages at least one
 * @returns {{ lead: string, quote: string }}
 */
export function turnRequestLine(messages) {
  const isNote = (/** @type {typeof messages[number]} */ m) => m.need === 'fyi' || (!!m.mail && !m.need && !m.parked);
  const isPerson = (/** @type {typeof messages[number]} */ m) => (!m.mail || !!m.parked) && !machineAuthor(m.author) && m.author !== 'System';
  const asks = messages.filter((m) => !isNote(m));
  const left = asks.find((m) => m.parked);
  const main = asks.find((m) => isPerson(m) && (!left || m.parked || m.typed)) ?? left ?? asks.find((m) => !m.mail) ?? asks[0] ?? messages[0];
  const who = main.author.length > 40 ? `${main.author.slice(0, 39).trimEnd()}…` : main.author;
  const noted = isNote(main);
  const more = asks.length - (noted ? 0 : 1);
  const notes = messages.length - asks.length - (noted ? 1 : 0);
  const rest = [more && `${more} more message${more === 1 ? '' : 's'}`, notes && `${notes} ${noted ? 'more ' : ''}note${notes === 1 ? '' : 's'}`].filter(Boolean).join(' and ');
  const what = noted ? `a note from ${who}` : isPerson(main) ? `${who}'s request` : `a request from ${who}`;
  return { lead: what + (rest && `, with ${rest}`), quote: firstSentence(markdownWords(main.text.slice(0, 5000)), 160) };
}

/** "45s", "1m 47s", "12m", "1h 5m". */
/** @param {number} ms */
export function shortDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 600) return `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ''}`;
  // Round to minutes first, so 59m 50s reads "1h 0m", not "60m".
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Short wording for the notes the server writes often (null hides one); anything else stays as it is. */
/** @param {string} text */
export function shortNote(text) {
  /** @type {RegExpMatchArray | null} */
  let m;
  // Older threads stored a note on every session restore; restores are silent now.
  if (/^Restored this thread's Claude session from the app's database/.test(text)) return null;
  // A restart that couldn't resume the turn says why after it (src/runner.ts); the reason stays.
  if ((m = text.match(/^The server restarted during this turn, so it was interrupted\.( .+)?$/s))) return `⚠ Interrupted by a server restart${m[1] ? `.${m[1]}` : ''}`;
  // The build migration's rename (src/db.ts) gives its reason after a colon.
  if ((m = text.match(/^(.+?) renamed this (?:ticket|minion) from ".*" to "(.*)"(?:: (its build shows in the minions list), so the title no longer carries it)?\.$/s))) return `✎ ${m[1] === 'Claude' ? 'Renamed' : `${m[1]} renamed it`} “${m[2]}”${m[3] ? ' (its build is in the list now)' : ''}`;
  if ((m = text.match(/^(.+?) set this (?:thread|minion) to (.+?) (from the next turn|from now on)\.$/))) return `⚙ ${m[1]}: ${m[2]}${m[3] === 'from the next turn' ? ' next turn' : ''}`;
  if ((m = text.match(/^(.+?) (updated|cleared) the (?:project|scheme) instructions; they apply from each (?:thread|minion)'s next turn\.$/))) return `📋 ${m[1]} ${m[2]} the scheme instructions`;
  if ((m = text.match(/^(.+?) (updated|cleared) the (\S+)-wide instructions; they apply from each minion's next turn in every scheme\.$/))) return `📋 ${m[1]} ${m[2]} the ${m[3]}-wide instructions`;
  if ((m = text.match(/^(.+?) set the (approval rules|plugin folders) to: (.*)\. They apply from each (?:thread|minion)'s next turn\.$/s))) return `🔒 ${m[1]} set the ${m[2]}: ${m[3]}`;
  if ((m = text.match(/^(.+?) reopened this (?:ticket|minion)\.$/))) return `↻ ${m[1]} reopened it`;
  return text;
}

// Messages the app sends a thread about its pull request (see src/github.ts).
export const GITHUB_NAME = 'GitHub';
export const COORDINATOR_NAME = 'Coordinator';
// APP_NAME in src/appname.ts: wake-ups and chained-minion notices.
export const APP_AUTHOR = 'Citadel';

/** The colour class a message sent by another agent takes (#693): a Taskmaster's (this scheme's or another's) 'from-tm', a minion's 'from-minion', the app's own (APP_AUTHOR: schedule briefs, wake-ups, chained-minion notices) grey 'from-app'; '' for anyone else, GitHub included. */
/** @param {string | null | undefined} author */
export function senderTone(author) {
  author ??= '';
  return /^(Taskmaster|Coordinator)$|^Taskmaster of /.test(author) ? 'from-tm' : /^#\d+ /.test(author) ? 'from-minion' : author === APP_AUTHOR ? 'from-app' : '';
}

/**
 * Who sent a message that isn't from a person (authors from server.ts), as the collapsed row shows them:
 * the Taskmaster, another scheme's ("Taskmaster of Delve"), a minion ("#12 Title"), the app or
 * GitHub. null for a person.
 */
/** @param {string | null | undefined} author */
export function machineAuthor(author) {
  author ??= '';
  if (author === COORDINATOR_NAME || author === 'Taskmaster') return taskmasterName();
  // Citadel's Taskmaster also hears whose ask it is: "Taskmaster of Delve, for Josh, a Citadel member".
  const [, scheme, whose = ''] = author.match(/^Taskmaster of (.+?)(, for .+)?$/) ?? [];
  if (scheme) return `${scheme} Taskmaster${whose}`;
  // A contraption's ask from before #316 carried no summary: it collapses like the rest.
  return author === APP_AUTHOR || author === GITHUB_NAME || /^#\d+ /.test(author) || /^Contraption .+, for .+ member$/.test(author) ? author : null;
}

/**
 * A push note (src/runner.ts notePushes) as its parts, or null for any other note: pull request notes and
 * the "Couldn't push" warning aren't push notes, so they never collapse.
 */
/** @param {string | null | undefined} text */
export function pushNote(text) {
  const m = /^Pushed as @(\S+) \((.+)'s GitHub\)$/s.exec(text ?? '');
  return m ? { login: m[1], who: m[2] } : null;
}

/**
 * A note that says this chat sent a message (#2846), as who got it: a Taskmaster (by its scheme, '' for this one's) or a
 * minion ("#12"). `held`: it reached nobody yet (the loop guard, a sealed minion), so it never folds. null for other notes.
 */
/** @param {string | null | undefined} text */
export function sentNote(text) {
  const m = /^(Sent(?: the message to)?|Left held mail for|Unsealed and sent to|Left for|Held by the loop guard: the message to) (?:the Taskmaster(?: of ([^:]+?))?(?: \([^)]*'s\))?:|(#\d+) )/.exec(text ?? '');
  if (!m) return null;
  return { who: m[3] ? 'minion' : 'taskmaster', name: m[3] ?? m[2] ?? '', held: m[1] === 'Left for' || m[1].startsWith('Held') };
}

/**
 * A sent note's text in two parts: the message, and the file that went with it. A note to a Taskmaster saved before
 * #2895 holds 200 characters and "…", so it loses its last part-word (often half a path) here.
 */
/** @param {string} text */
export function sentText(text) {
  const [, body = text, file = null] = /^([\s\S]*?)\nWith a file, copied to (.+)$/.exec(text) ?? [];
  // Notes to a minion were always whole; only an old cut one is exactly 201 after its "…the Taskmaster…: " lead.
  const [, message = ''] = /^(?:Sent(?: the message to)?|Left held mail for|Held by the loop guard: the message to) the Taskmaster[^:]*: ([\s\S]*)$/.exec(body) ?? [];
  const cut = message.length === 201;
  return { body: cut ? body.replace(/(\s)\S*…$/, '$1…') : body, file };
}

/**
 * Text with its server paths and markdown links picked out, each to show by name: strings, and { name, path } for a
 * file or { name, href } for a page.
 */
/** @param {string} text @returns {(string | { name: string, path?: string, href?: string })[]} */
export function noteParts(text) {
  const parts = [];
  let at = 0;
  for (const m of text.matchAll(/\[([^[\]\n]+)\]\(([^)\s]+)\)|(?<![\w.:/~=-])\/(?:home|Users|tmp)\/[^\s"'`()<>[\]]*[^\s"'`()<>[\].,:;!?…*]/g)) {
    const [all, label, target] = m;
    // Not a line number: the file opens without it.
    const to = target ?? all.replace(/(:\d+)+$/, '');
    // A web address is left as written: the chat links it itself, and shows where it goes.
    if (label && !/^[#/]/.test(to)) continue;
    parts.push(text.slice(at, m.index), to.startsWith('#') ? { name: label, href: to } : { name: label ?? /** @type {string} */ (to.split('/').filter(Boolean).pop()), path: to });
    at = m.index + (target ? all.length : to.length);
  }
  parts.push(text.slice(at));
  return parts.filter((p) => p !== '');
}

/** The one line over sent notes in a row: how many, and to whom. */
/** @param {{ who: string, name: string }[]} sent */
export function sentFoldLabel(sent) {
  const to = [...new Set(sent.map((s) => (s.who === 'minion' ? s.name : s.name || 'this scheme')))];
  const kinds = new Set(sent.map((s) => s.who));
  const one = (/** @type {string} */ name) => (kinds.has('minion') ? name : name === 'this scheme' ? 'the Taskmaster' : `the Taskmaster of ${name}`);
  if (kinds.size > 1) return `Sent ${sent.length} messages: ${[...new Set(sent.map((s) => (s.who === 'minion' ? s.name : s.name ? `the Taskmaster of ${s.name}` : 'the Taskmaster')))].join(', ')}`;
  if (to.length === 1) return `Sent ${one(to[0])} ${sent.length} messages`;
  const what = sent.length > to.length ? `${sent.length} messages` : 'a message';
  return `Sent ${to.length} ${kinds.has('minion') ? 'minions' : 'Taskmasters'} ${what}: ${to.join(', ')}`;
}

/**
 * Back-to-back push notes show as one line with a count (#996). `run` is the line so far ({ text, count }) or null;
 * `text` is the next note. Returns the run after it and whether the note joined the line (true) or starts one (false).
 * Anything that isn't a push note (a message, the minion's words, another note) ends the run: pass `null` text.
 */
/** @param {{ text: string, count: number } | null} run @param {string | null} text */
export function pushRun(run, text) {
  if (pushNote(text) == null) return { run: null, joined: false };
  if (run?.text === text) return { run: { text, count: run.count + 1 }, joined: true };
  return { run: { text, count: 1 }, joined: false };
}

/** The line for a run: the note as stored for one push, "Pushed 13 times as @login (Name's GitHub)" for more. */
/** @param {{ text: string, count: number }} run */
export function pushRunParts(run) {
  const { login, who } = /** @type {{ login: string, who: string }} */ (pushNote(run.text));
  return run.count === 1 ? [run.text] : ['Pushed ', { count: run.count }, ` times as @${login} (${who}'s GitHub)`];
}
