// The join checklist (#2802): what a member still needs before they can work in one scheme, over their Taskmaster chat
// there (public/join-check.js). Only the scheme's own checks: the account steps are src/welcome.ts's. Added members get
// it by themselves, anyone else opens it from Members (Cara, 2026-12-21, "New joiners, plus on demand"). A blocker only
// the scheme's owner can fix is listed for the owner, and tells the member who it waits on ("Owner fixes, joiner
// waits"). Kept in one setting per person and scheme, so the database's shape doesn't change.
import type { Project, Store, User } from './db.ts';
import type { DesktopFeeds } from './desktop-feed.ts';
import type { GithubLink } from './github-link.ts';
import { ownWrites } from './http.ts';
import { repoSlug } from './prlinks.ts';
import type { RepoAccess } from './repo-access.ts';

/** The parts of the app this reads (App has them all). */
export interface JoinDeps {
  store: Store;
  github: Pick<GithubLink, 'configured' | 'login' | 'token' | 'reach' | 'installUrl'>;
  repoAccess: Pick<RepoAccess, 'sync'>;
  desktop?: { feeds: Pick<DesktopFeeds, 'apps'> };
}

export interface JoinLine {
  key: string;
  title: string;
  sub: string;
  done: boolean;
  /** The one fix; a `download` also tells the server, which is what ticks it. */
  href?: string;
  button?: string;
  download?: string;
  /** The owner's name, on a line only they can fix: shown as a chip where the fix would be. */
  waits?: string;
}

/** lines: your own; waiting: what members wait on you for, as the scheme's owner. */
export interface JoinView {
  lines: JoinLine[];
  waiting: JoinLine[];
  done: boolean;
}

/** open: the panel is showing. got: apps downloaded from it. quiet: the owner dismissed the waiting list. left: lines left at the last look. */
type Saved = { open: boolean; got?: string[]; quiet?: boolean; left?: number };

const key = (pid: number, uid: number) => `join:${pid}:${uid}`;
const saved = (app: JoinDeps, pid: number, uid: number) => app.store.getSetting<Saved>(key(pid, uid));

/** Someone was just added: their checklist opens, and the owner's waiting list comes back if it was dismissed. */
export async function joinStart(app: JoinDeps, project: Project, user: User) {
  const owner = project.owner_id;
  const uid = user.id;
  // Counted now, from what's stored, for the Members page: it reads only the database (src/front.ts's reader threads).
  const left = (await lines(app, project, user, false)).lines.filter((l) => !l.done).length;
  app.store.setSetting(key(project.id, uid), { ...saved(app, project.id, uid), open: true, left });
  if (owner != null && owner !== uid) {
    const o = saved(app, project.id, owner);
    if (o?.quiet) app.store.setSetting(key(project.id, owner), { ...o, quiet: false });
  }
}

export function joinAct(app: JoinDeps, pid: number, uid: number, act: { open: true } | { dismiss: true } | { got: string }) {
  const s = saved(app, pid, uid) ?? { open: false };
  const next: Saved = 'open' in act ? { ...s, open: true, quiet: false } : 'dismiss' in act ? { ...s, open: false, quiet: true } : { ...s, got: [...new Set([...(s.got ?? []), act.got])] };
  app.store.setSetting(key(pid, uid), next);
}

/** The repos each limited link reaches, as GitHub last said, so a redraw doesn't ask again. */
const reached = new Map<string, { at: number; repos: string[] | null }>();
const synced = new Map<string, number>();
const AGAIN_MS = 30_000;

/** Whether a limited link reaches the repo (the App is installed); null when GitHub doesn't say. */
async function reaches(app: JoinDeps, user: User, slug: string): Promise<boolean | null> {
  const token = app.github.token(user);
  if (!token?.limited) return true;
  let hit = reached.get(token.secret);
  if (!hit || Date.now() - hit.at > AGAIN_MS) reached.set(token.secret, (hit = { at: Date.now(), repos: await app.github.reach(token.secret) }));
  return hit.repos && hit.repos.some((r) => r.toLowerCase() === slug.toLowerCase());
}

/** Try the invite again (at most every 30 s), so a fixed problem ticks by itself; sync itself skips a settled one. */
async function retry(app: JoinDeps, pid: number, uid: number) {
  const k = key(pid, uid);
  if (Date.now() - (synced.get(k) ?? 0) < AGAIN_MS) return;
  synced.set(k, Date.now());
  await app.repoAccess.sync(pid, uid).catch((err) => console.error('join check invite', err));
  await ownWrites(); // the row is read back below
}

/**
 * The member's GitHub line. `problem` is set when only the owner can fix it, as the line the owner is shown.
 * `check` false reads only what's stored (the Members page's count).
 */
async function githubLine(app: JoinDeps, project: Project, slug: string, user: User, check: boolean): Promise<{ line: JoinLine; problem?: JoinLine }> {
  const pid = project.id;
  const line = (rest: Omit<JoinLine, 'key' | 'title'>): JoinLine => ({ key: 'github', title: `GitHub access to ${slug}`, ...rest });
  const link = app.github.login(user.id);
  const own = `#/p/${pid}/account?show=github-login`;
  if (!link || link.failed) return { line: line({ done: false, sub: link ? 'Your GitHub link stopped working.' : 'Link GitHub and Citadel gets you in.', href: own, button: link ? 'Link again' : 'Link GitHub' }) };
  const owner = app.store.getUser(project.owner_id ?? -1);
  const install = app.github.installUrl ?? `https://github.com/${slug}/settings/installations`;
  const installFix = { sub: "Install Citadel's GitHub app on the repository.", href: install, button: 'Install the app' };
  const unsure = { line: line({ done: false, sub: "GitHub isn't answering. It's checked again on your next visit." }) };
  if (project.owner_id === user.id) {
    const ok = check ? await reaches(app, user, slug) : true;
    if (ok === null) return unsure;
    return { line: line(ok ? { done: true, sub: `Linked as @${link.login}.` } : { done: false, ...installFix }) };
  }
  if (check) await retry(app, pid, user.id);
  const stored = app.store.getRepoCollaborator(pid, user.id);
  // A row for the scheme's old repository says nothing about this one.
  const row = stored?.slug.toLowerCase() === slug.toLowerCase() ? stored : undefined;
  const who = owner?.name ?? "the scheme's owner";
  const waits = (why: string, fix: Pick<JoinLine, 'href' | 'button' | 'sub'>) => ({
    line: line({ done: false, sub: why, waits: who }),
    problem: { key: `github:${user.id}`, title: `${user.name} can't use ${slug} yet`, done: false, ...fix },
  });
  if (row?.state === 'invited') return { line: line({ done: false, sub: 'Citadel invited you. Accept it on GitHub.', href: `https://github.com/${slug}/invitations`, button: 'Accept the invite' }) };
  if (row?.state === 'failed' || row?.error) {
    if (!owner || !app.github.token(owner)) return waits("Citadel couldn't invite you.", { sub: 'Link your GitHub so Citadel can invite them.', href: own, button: 'Link GitHub' });
    if (check && (await reaches(app, owner, slug)) === false) return waits("Citadel's GitHub app isn't installed on the repository.", installFix);
    return waits("Citadel couldn't invite you.", { sub: row.error ?? 'The invite failed.', href: `https://github.com/${slug}/settings/access`, button: 'Open repository access' });
  }
  if (row?.state !== 'added' && row?.state !== 'existing') return { line: line({ done: false, sub: 'Citadel is inviting you.' }) };
  const ok = check ? await reaches(app, user, slug) : true;
  if (ok === null) return unsure;
  if (!ok) return waits("Citadel's GitHub app isn't installed on the repository.", installFix);
  return { line: line({ done: true, sub: 'You can push to it.' }) };
}

async function lines(app: JoinDeps, project: Project, user: User, check: boolean): Promise<{ lines: JoinLine[]; problem?: JoinLine }> {
  const out: JoinLine[] = [];
  const slug = app.github.configured ? repoSlug(project.repo_url) : null;
  const gh = slug ? await githubLine(app, project, slug, user, check) : null;
  if (gh) out.push(gh.line);
  const apps = (await app.desktop?.feeds.apps(project.id)) ?? [];
  if (apps.length) {
    const got = saved(app, project.id, user.id)?.got ?? [];
    for (const a of apps) out.push({ key: `app:${a.app}`, title: `Download ${a.title ?? a.app}`, sub: 'Ticks when you download it here.', done: got.includes(a.app), href: `api/desktop/${project.id}/${a.app}/install.zip`, button: 'Download', download: a.app });
    const pc = app.store.listMachines().some((m) => m.owner_id === user.id && m.last_seen_at !== null);
    out.push({ key: 'pc', title: 'Connect your PC', sub: pc ? "You've connected a PC to Citadel." : 'So minions can try the app on it.', done: pc, href: `#/p/${project.id}/machines`, button: 'Connect' });
  }
  return { lines: out, problem: gh?.problem };
}

/** How many of a member's own lines were left at the last look; 0 with no open checklist. Never says which. Database only. */
export function joinLeft(store: Store, pid: number, uid: number): number {
  const s = store.getSetting<Saved>(key(pid, uid));
  return s?.open ? (s.left ?? 0) : 0;
}

/**
 * What `user` sees over their Taskmaster chat, or null. The look that finds every line done closes the checklist: that
 * answer still comes once, with done set, so the panel can say so.
 */
export async function joinView(app: JoinDeps, project: Project, user: User, close = true): Promise<JoinView | null> {
  const members = app.store.listMembers(project.id);
  if (!members.some((m) => m.id === user.id)) return null;
  const s = saved(app, project.id, user.id);
  const mine = s?.open ? (await lines(app, project, user, true)).lines : [];
  const waiting: JoinLine[] = [];
  const slug = app.github.configured ? repoSlug(project.repo_url) : null;
  if (slug && project.owner_id === user.id && !s?.quiet) {
    for (const m of members) {
      const other = !m.owner && saved(app, project.id, m.id) ? app.store.getUser(m.id) : null;
      const problem = other && !other.disabled_at ? (await githubLine(app, project, slug, other, true)).problem : undefined;
      if (problem) waiting.push(problem);
    }
  }
  const done = !!s?.open && mine.every((l) => l.done);
  if (s?.open) {
    const left = mine.filter((l) => !l.done).length;
    // Reopening isn't the look that closes it: the chat's own look says "You're set" once.
    app.store.setSetting(key(project.id, user.id), { ...saved(app, project.id, user.id), left, open: !(done && close) });
  }
  if (!s?.open && !waiting.length) return null;
  return { lines: mine, waiting, done: done && !waiting.length };
}
