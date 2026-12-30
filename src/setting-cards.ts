// propose_setting's card (#3111; Cara, 2026-12-29: "a button to just do it"): the setting itself, what it is now and what
// was asked for, and Approve, which presses the page's own save as the person approving, so who may change what stays the page's.
import type { App } from './http.ts';
import { HttpError } from './http.ts';
import type { Session } from './auth.ts';
import type { Project } from './db.ts';
import { findSetting, hasButton, parseValue, same, spotHref, tryValue, valueText, type ButtonSetting, type Setting, type Value } from './settings-registry.ts';

/** What the card carries for public/setting-card.js, kept in the plan event. */
export interface SettingCard {
  key: string;
  label: string;
  project: { id: number; name: string };
  /** "Citadel-wide", "Yours" or the scheme's name. */
  scope: string;
  affects: string;
  why: string;
  page: string;
  target?: string;
  /** Only an admin saves it. */
  admin?: true;
  /** No button, and why; `asked` is then in words. */
  link?: string;
  asked?: string;
  /** Set with `link`: what it is now, in words, where that can be shown. */
  now?: string;
  kind?: ButtonSetting['kind'];
  options?: [string | boolean, string][];
  min?: number;
  max?: number;
  unit?: string;
  none?: string;
  was?: Value;
  value?: Value;
  /** By an option's value, or '*' for a list or text as asked, and for any number that loosens it. */
  warn?: Record<string, string>;
  /** What else an option changes, by its value. */
  also?: Record<string, string>;
  /** Options its page refuses here, by value, with why. */
  off?: Record<string, string>;
  /** Drawn again because something moved while it waited: what. */
  moved?: string;
}

const WHY_MAX = 500;

function targetOf(s: ButtonSetting, raw: unknown, app: App, project: Project): string {
  if (!s.targets) return '';
  const all = s.targets.list({ app, project });
  const t = String(raw ?? '').trim();
  if (all.includes(t)) return t;
  if (!t && all.length === 1) return all[0];
  throw new HttpError(400, all.length ? `Pass target, the ${s.targets.what}: ${all.join(', ')}` : `This scheme has no ${s.targets.what} that has it`);
}

/** The card's data for `s` as it is now, asked to be `value` (already parsed). */
async function describe(app: App, session: Session, project: Project, s: ButtonSetting, target: string, value: Value, why: string): Promise<SettingCard> {
  const w = { app, project, target };
  const was = s.read(w);
  const warn: Record<string, string> = {};
  const also: Record<string, string> = {};
  const off: Record<string, string> = {};
  for (const [v] of s.kind === 'choice' ? s.options! : []) {
    if (same(v, was)) continue;
    const loose = s.loosens?.(was, v);
    if (loose) warn[String(v)] = loose;
    try {
      const more = (await tryValue(s, v, w, session)).also;
      if (more) also[String(v)] = more;
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      off[String(v)] = err.message;
    }
  }
  if (s.kind !== 'choice') {
    const loose = s.loosens?.(was, s.kind === 'number' ? s.max! : value) ?? (s.kind === 'number' && s.none ? s.loosens?.(was, null) : null);
    if (loose) warn['*'] = loose;
    const less = s.kind === 'number' && s.loosens?.(was, s.min!);
    if (less) warn['-'] = less;
  }
  return {
    key: s.key,
    label: target ? `${s.label}: ${target}` : s.label,
    project: { id: project.id, name: project.name },
    scope: s.scope === 'citadel' ? 'Citadel-wide' : project.name,
    affects: s.affects,
    why,
    page: spotHref(s, project.id),
    ...(target ? { target } : {}),
    ...(s.admin ? { admin: true as const } : {}),
    kind: s.kind,
    ...(s.options ? { options: s.options } : {}),
    ...(s.kind === 'number' ? { min: s.min, max: s.max, unit: s.unit } : {}),
    ...(s.none ? { none: s.none } : {}),
    was,
    value,
    ...(Object.keys(warn).length ? { warn } : {}),
    ...(Object.keys(also).length ? { also } : {}),
    ...(Object.keys(off).length ? { off } : {}),
  };
}

/** A list's change in a few words: "remove 1, add 2". */
function moves(was: Value | undefined, value: string[]): string {
  const old = Array.isArray(was) ? was : [];
  const out = old.filter((v) => !value.includes(v)).length;
  const put = value.filter((v) => !old.includes(v)).length;
  return [out && `remove ${out}`, put && `add ${put}`].filter(Boolean).join(', ') || 'reorder';
}

/** What a setting with no button here is now, or undefined for a login, a person's own or a page of many. */
function nowText(s: Setting, app: App, project: Project): string | undefined {
  return hasButton(s) ? valueText(s, s.read({ app, project, target: '' })) : s.now?.(project);
}

/** The card for a call of propose_setting, or a 400 saying what to send instead. */
export async function askCard(app: App, session: Session, project: Project, body: Record<string, unknown>): Promise<{ summary: string; plan: string; setting: SettingCard }> {
  const s = findSetting(body.setting);
  if (!s) throw new HttpError(400, `No setting called ${String(body.setting)}: list_settings has their keys`);
  const why = typeof body.why === 'string' ? body.why.trim() : '';
  if (!why || why.length > WHY_MAX) throw new HttpError(400, `Say why, for the person deciding, in at most ${WHY_MAX} characters`);
  await app.store.allWritten();
  project = app.store.getProject(project.id)!;
  const closed = hasButton(s) ? s.locked?.(project) : s.link;
  if (closed || !hasButton(s)) {
    if (!hasButton(s) && s.secret && body.value != null) throw new HttpError(400, `${s.label} is a login or a key: leave value out, and never put one in a chat. Say what is needed in why`);
    const asked = body.value == null ? '' : String(Array.isArray(body.value) ? body.value.join(', ') : body.value).slice(0, 300);
    const page = spotHref(s, project.id);
    const now = nowText(s, app, project);
    const scope = s.scope === 'citadel' ? 'Citadel-wide' : s.scope === 'you' ? 'Your own' : project.name;
    return {
      summary: `Change "${s.label}"`,
      plan: `${now ? `Now: ${now}\n\n` : ''}${asked ? `Asked for: ${asked}\n\n` : ''}Why: ${why}\n\n[${s.label}](${page})`,
      setting: { key: s.key, label: s.label, project: { id: project.id, name: project.name }, scope, affects: s.affects, why, page, link: closed!, ...(now ? { now } : {}), ...(asked ? { asked } : {}) },
    };
  }
  if (body.value === undefined) throw new HttpError(400, 'Pass value: what you want it to be');
  const target = targetOf(s, body.target, app, project);
  const { value } = await tryValue(s, parseValue(s, body.value), { app, project, target }, session);
  const card = await describe(app, session, project, s, target, value, why);
  if (same(card.was!, value)) throw new HttpError(400, `${card.label} is already ${valueText(s, value)}: nothing to ask`);
  return {
    summary: (Array.isArray(value) ? `Change "${card.label}": ${moves(card.was, value)}` : `Change "${card.label}" to ${valueText(s, value)}`).slice(0, 200),
    plan: `Now: ${valueText(s, card.was!)}\n\nAsked for: ${valueText(s, value)}\n\nWhy: ${why}\n\n[${card.label}](${card.page})`,
    setting: card,
  };
}

export type Approved = { said: string; saved?: Value } | { newer: SettingCard; now: string | null };

/**
 * Approve: save `raw` (the value left on the card's control, else the one asked for) through the setting's own page route
 * as `session`, which refuses anyone who couldn't save it there. Changed since the card showed it (`seen`, what the presser's screen said it was): nothing is saved, and
 * `newer` is the card to show instead.
 */
export async function approveSetting(app: App, session: Session, card: SettingCard, raw: unknown, seen: unknown = card.was): Promise<Approved> {
  if (card.link) return { said: `${session.name} says ${card.label} is done on its page. Check it if what you do next depends on it.` };
  const s: Setting | undefined = findSetting(card.key);
  if (!s || !hasButton(s)) throw new HttpError(409, `${card.label} can't be changed from a card any more: use its page`);
  if (s.admin && !session.admin) throw new HttpError(403, `Only an admin can change ${card.label}`);
  await app.store.allWritten(); // a save on the page a moment ago counts
  const project = app.store.getProject(card.project.id);
  if (!project) throw new HttpError(409, `${card.project.name} was removed`);
  const w = { app, project, target: card.target ?? '' };
  if (s.targets && !s.targets.list(w).includes(w.target)) throw new HttpError(409, `${card.label} is gone`);
  const { value, also } = await tryValue(s, parseValue(s, raw === undefined ? card.value : raw), w, session);
  const now = s.read(w);
  const asked = same(value, card.value!) ? '' : ` That is not what you asked for (${valueText(s, card.value!)}): ${session.name} picked it on the card.`;
  if (same(now, value)) return { saved: value, said: `Approved: ${card.label} is ${valueText(s, value)}.${same(now, card.was!) ? ` ${session.name} kept it as it was.` : ' It was already saved that way on its page.'}${asked}` };
  if (!same(now, seen as Value) || !same(now, card.was!)) return { newer: { ...(await describe(app, session, project, s, w.target, card.value!, card.why)), moved: `Changed to ${valueText(s, now)} while this waited.` }, now: valueText(s, now) };
  // What else it moves changed since: said on the card before it is saved.
  if (s.kind === 'choice' && (also ?? undefined) !== card.also?.[String(value)]) return { newer: { ...(await describe(app, session, project, s, w.target, card.value!, card.why)), moved: 'What else this changes is different now.' }, now: null };
  const save = s.save(value, w);
  const { status, body } = await app.pageCall(session, save.method, save.path, save.body);
  if (status >= 400) throw new HttpError(status, String((body as { error?: unknown } | null)?.error ?? `Its page refused the change (${status})`));
  return { saved: value, said: `Approved: ${card.label} is now ${valueText(s, value)} (it was ${valueText(s, now)}).${asked}` };
}

/** list_settings: each setting's key, name, value now, what it takes and who changes it; `q` narrows it by words. */
export function settingLines(app: App, project: Project, all: readonly Setting[], q: string): string[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = (s: Setting) => `${s.key.replace(/_/g, ' ')} ${s.key} ${s.label} ${s.affects} ${s.scope}`.toLowerCase();
  return all
    .filter((s) => words.every((w) => hay(s).includes(w)))
    .flatMap((s) => {
      const at = `[${s.label}](${spotHref(s, project.id)})`;
      const who = s.scope === 'you' ? 'only the person it belongs to' : hasButton(s) && s.admin ? 'admins' : s.scope === 'citadel' ? 'admins' : 'any member';
      if (!hasButton(s)) return [`${s.key}: ${at}${s.now ? `, now ${s.now(project)}` : ''}. Link only: ${s.link}. Changed by ${who}.`];
      const locked = s.locked?.(project);
      if (locked) return [`${s.key}: ${at}, now ${nowText(s, app, project)}. Link only: ${locked}.`];
      const takes = s.kind === 'choice' ? s.options!.map(([v, l]) => `${JSON.stringify(v)} (${l})`).join(', ') : s.kind === 'number' ? `${s.min} to ${s.max} ${s.unit}${s.none ? `, or null (${s.none})` : ''}` : s.kind === 'list' ? 'the whole list, an array' : 'text';
      const targets = s.targets ? s.targets.list({ app, project }) : [''];
      return targets.map((target) => `${s.key}${target ? `, target ${target}` : ''}: ${at}, now ${valueText(s, s.read({ app, project, target }))}. Takes ${takes}. Changed by ${who}.`);
    });
}
