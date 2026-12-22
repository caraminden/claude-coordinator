// The join checklist (#2802): what a member still needs before they can work in one scheme, over their Taskmaster chat
// there (public/join-check.js). Only the scheme's own checks: the account steps are src/welcome.ts's. Added members get
// it by themselves, anyone else opens it from Members (Cara, 2026-12-21, "New joiners, plus on demand"). A blocker only
// the scheme's owner can fix is listed for the owner, and tells the member who it waits on ("Owner fixes, joiner
// waits"). Kept in one setting per person and scheme, so the database's shape doesn't change.
import type { Project, Store, User } from './db.ts';
import type { DesktopFeeds } from './desktop-feed.ts';
import type { GithubLink } from './github-link.ts';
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
}

/** lines: your own; waiting: what members wait on you for, as the scheme's owner. */
export interface JoinView {
  lines: JoinLine[];
  waiting: JoinLine[];
  done: boolean;
}

/** open: the panel is showing. got: apps downloaded from it. quiet: the owner dismissed the waiting list. */
type Saved = { open: boolean; got?: string[]; quiet?: boolean };

const key = (pid: number, uid: number) => `join:${pid}:${uid}`;
const saved = (app: JoinDeps, pid: number, uid: number) => app.store.getSetting<Saved>(key(pid, uid));

/** Someone was just added: their checklist opens, and the owner's waiting list comes back if it was dismissed. */
export function joinStart(app: JoinDeps, project: Project, uid: number) {
  const owner = project.owner_id;
  app.store.setSetting(key(project.id, uid), { ...saved(app, project.id, uid), open: true });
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

async function reaches(app: JoinDeps, user: User, slug: string): Promise<boolean> {
  const token = app.github.token(user);
  if (!token?.limited) return true;
  let hit = reached.get(token.secret);
  if (!hit || Date.now() - hit.at > AGAIN_MS) reached.set(token.secret, (hit = { at: Date.now(), repos: await app.github.reach(token.secret) }));
  // GitHub not saying is no blocker.
  return !hit.repos || hit.repos.some((r) => r.toLowerCase() === slug);
}

/** Try the invite again (at most every 30 s), so a fixed problem ticks by itself. */
async function retry(app: JoinDeps, pid: number, uid: number) {
  const state = app.store.getRepoCollaborator(pid, uid)?.state;
  if (state === 'added' || state === 'existing') return;
  const k = key(pid, uid);
  if (Date.now() - (synced.get(k) ?? 0) < AGAIN_MS) return;
  synced.set(k, Date.now());
  await app.repoAccess.sync(pid, uid).catch((err) => console.error('join check invite', err));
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
  if (project.owner_id === user.id) return { line: line({ done: true, sub: `Linked as @${link.login}.` }) };
  if (check) await retry(app, pid, user.id);
  const row = app.store.getRepoCollaborator(pid, user.id);
  const who = owner?.name ?? "the scheme's owner";
  const waits = (why: string, fix: Pick<JoinLine, 'href' | 'button' | 'sub'>) => ({
    line: line({ done: false, sub: `Waiting on ${who}: ${why}` }),
    problem: { key: `github:${user.id}`, title: `${user.name} can't use ${slug} yet`, done: false, ...fix },
  });
  if (row?.state === 'invited') return { line: line({ done: false, sub: 'Citadel invited you. Accept it on GitHub.', href: `https://github.com/${slug}/invitations`, button: 'Accept the invite' }) };
  if (row?.state === 'failed' || row?.error) {
    const ownerLinked = owner && app.github.token(owner);
    return waits("Citadel couldn't invite you.", ownerLinked ? { sub: row.error ?? 'The invite failed.', href: `https://github.com/${slug}/settings/access`, button: 'Open repository access' } : { sub: 'Link your GitHub so Citadel can invite them.', href: own, button: 'Link GitHub' });
  }
  if (row?.state !== 'added' && row?.state !== 'existing') return { line: line({ done: false, sub: 'Citadel is inviting you.' }) };
  if (check && !(await reaches(app, user, slug))) {
    const install = app.github.installUrl ?? `https://github.com/${slug}/settings/installations`;
    return waits("Citadel's GitHub app isn't installed on the repository.", { sub: "Install Citadel's GitHub app on the repository.", href: install, button: 'Install the app' });
  }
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
    out.push({ key: 'pc', title: 'Connect your PC', sub: pc ? 'Your PC is connected.' : 'So minions can try the app on it.', done: pc, href: `#/p/${project.id}/machines`, button: 'Connect' });
  }
  return { lines: out, problem: gh?.problem };
}

/** How many of a member's own lines are left, from what's stored; 0 with no open checklist. Never says which. */
export async function joinLeft(app: JoinDeps, project: Project, user: User): Promise<number> {
  if (!saved(app, project.id, user.id)?.open) return 0;
  return (await lines(app, project, user, false)).lines.filter((l) => !l.done).length;
}

/**
 * What `user` sees over their Taskmaster chat, or null. The look that finds every line done closes the checklist: that
 * answer still comes once, with done set, so the panel can say so.
 */
export async function joinView(app: JoinDeps, project: Project, user: User): Promise<JoinView | null> {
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
  if (done) app.store.setSetting(key(project.id, user.id), { ...saved(app, project.id, user.id), open: false });
  if (!s?.open && !waiting.length) return null;
  return { lines: mine, waiting, done: done && !waiting.length };
}
