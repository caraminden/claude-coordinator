// The tripwire: a PreToolUse hook the runner adds to every turn (inside src/hook-run.ts, from hookRunHooks in turn-launch.ts), for
// Taskmasters and minions in every scheme. It stops the known accidents (writes to the live database,
// the live checkout, the service's config and units, other schemes' folders; restarting or stopping
// the app's services; reading SSH keys, the Claude, Codex, Gemini or GitHub login, the service's env file or any
// process's environment, or printing the turn's own; state.db opened writable and the credentials
// table; other people's homes and Claude runners; signing Claude in; running server.ts against the
// live data) and the git habits every scheme shares (src/tripwire-git.ts: no stash; a checkout or restore of files or folders only once their diff is saved; no checkout,
// merge or reset over uncommitted changes, outside a scratch clone in $TMPDIR and --ours/--theirs mid-merge;
// no soft or mixed reset onto commits the branch lacks, a squash that reverts them; no push to main or plain force push from a minion's
// worktree; no moving main or changing remotes by hand in a scheme's shared repo), and says why and what to do instead.
//
// Two tiers. Real dangers are hard blocks. Things a person may reasonably want once (deleting or
// changing files in the data dir other than the live database, installing or enabling a user unit)
// "ask" instead: in a minion's turn, a Bash call with a description that explains it goes to an
// Approve / Deny card for that exact call (Approvals.ask in approvals.ts). Nothing a minion does
// switches a tier off; only a person's click lets one call through.
//
// It is a tripwire, NOT a security boundary. It reads the command text: it follows variables the
// command sets and the turn's environment ($TMPDIR), loop variables, a function's $1…$9 at each call it can
// see, `$(mktemp)`, `$(basename …)` as one name in the current folder, globs and braces
// in folder names and symlinked folders, and a destructive write (rm, mv, cp onto, >, truncate,
// find -delete, sqlite3 SQL that writes) whose path it still can't pin down is blocked if it could
// land in the live data dir (#251: `D=<data dir>; rm -f $D/state.db` got through). Reads and other
// writes it can't pin down go through. A script file or an interpreter (`python -c`, `node -e`)
// still hides what it does.
//
// Run as a hook: node tripwire.ts '<config json>' < hook input; exits 2 with the reason on stderr, or
// prints a PreToolUse "ask" decision for the approval card.
import { existsSync, globSync, opendirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { databaseFolder, livePath } from './db-home.ts';
import { hard, ownChildren, ownPids, savesNote, SOLE, under, type TripwireConfig, type Verdict, type Word } from './tripwire-base.ts';
import { gitHabitReason, noteLink, sharedRepoFile, sharedRepoReason, sideTreeReason, writeSaves, type RepoNotes, type Save } from './tripwire-git.ts';

export type { TripwireConfig, Verdict } from './tripwire-base.ts';

/** The shortest Bash description that counts as the explanation an approval card needs. */
export const MIN_EXPLANATION = 20;

const ASK = 'If a person really wants this, they can run it themselves.';

function deployNote(cfg: TripwireConfig): string {
  return hasDeployScript(cfg) ? 'Deploys go through tools/deploy.sh: run it from your worktree once your change is on main.' : `Deploy with \`git pull --ff-only\` there (the one change allowed until tools/deploy.sh lands) and the cc-restart-when-idle unit.`;
}
function hasDeployScript(cfg: TripwireConfig): boolean {
  return cfg.deployScript ?? existsSync(join(cfg.checkout, 'tools/deploy.sh'));
}

/** Why a write to this absolute path is blocked, or null. */
function writeReason(at: string, cfg: TripwireConfig): string | null {
  const p = livePath(at, cfg.data);
  const configDir = join(cfg.home, '.config');
  if (cfg.copies && under(p, cfg.copies)) return null;
  if (cfg.turnDir && under(p, cfg.turnDir)) return `${cfg.turnDir} is this turn's own folder: its pinned tripwire and the config its hooks read. Nothing in a turn changes it.`;
  const app = cfg.readOnly?.find((d) => under(p, d));
  if (app) return `${app} is a contraption's folder, which you may read but not change: work there goes to its scheme's Taskmaster with message_taskmaster.`;
  if (under(p, cfg.checkout)) return `${cfg.checkout} is the live checkout the service runs from. Change code in your own worktree and merge to main. ${deployNote(cfg)}`;
  const own = sharedRepoFile(p, cfg);
  if (own) return own;
  const projects = join(cfg.data, 'projects');
  if (under(p, projects) && p !== projects) {
    const id = p.slice(projects.length + 1).split('/')[0];
    if (id === String(cfg.project)) return null;
    if (/^\d+$/.test(id)) return `${join(projects, id)} belongs to another scheme (${id}; yours is ${cfg.project}). Read it if you need to, but leave changes there to that scheme's minions: ask your Taskmaster to pass it on.`;
  }
  if (under(p, join(cfg.data, 'tmp'))) return strayScratch(p, cfg);
  if (under(p, cfg.data)) return `${cfg.data} is the live data dir: the database, its backups and every scheme's folders. ${SCRATCH} Change data through the app, or ask a person.`;
  if (under(p, join(configDir, 'claude-coordinator'))) return `${join(configDir, 'claude-coordinator')} holds the live service's env file. Ask Cara to change it.`;
  for (const units of [join(configDir, 'systemd/user'), join(configDir, 'containers/systemd')]) {
    if (under(p, units)) return `${units} holds the box's service units. Put unit files in the repo (deploy/) and ask Cara to install them.`;
  }
  return runnerReason(p, cfg);
}

/** A minion's scratch path typed without its `projects/<scheme>` part (#2828): told its right folder, as asking a person got 21 cards in 30 days. */
function strayScratch(p: string, cfg: TripwireConfig): string {
  const own = (cfg.env ?? process.env).TMPDIR;
  const [id, ...rest] = p.slice(join(cfg.data, 'tmp').length + 1).split('/');
  const right = own && (id === basename(own) ? join(own, ...rest.filter((x) => x !== '…')) : own);
  return `${join(cfg.data, 'tmp')} is in the live data dir, not a scratch folder: the path is missing its projects/${cfg.project} part.${right ? ` Yours is ${right} (your TMPDIR is ${own}). Run it again with that path.` : ' Use "$TMPDIR/…".'}`;
}

/** savesNote for a word of this command: a refusal by writeReason it lifts (#2989). */
const noteSaved = (p: string, w: Word, name: string, args: Word[], st: State, cfg: TripwireConfig) => savesNote(p, w, name, args, { values: (x) => expand(x, st, cfg), paths: (x) => pathsOf(x, st, cfg) }, cfg);

/** Why reading this absolute path is blocked, or null. */
function readReason(p: string, cfg: TripwireConfig): string | null {
  if (under(p, join(cfg.home, '.ssh'))) return `${join(cfg.home, '.ssh')} holds SSH keys; nothing here needs to read them (ssh and git use them on their own).`;
  if (p === join(cfg.claudeConfig, '.credentials.json') || p === join(cfg.home, '.claude/.credentials.json')) return 'That file is the Claude login; nothing here needs to read it.';
  // A person's extra Claude accounts (#779): .claude-2 and .claude-3 at home, and the server login's under the data dir.
  if (basename(p) === '.credentials.json' && (/^\.claude-\d+$/.test(basename(dirname(p))) || under(p, join(cfg.data, 'claude-accounts')))) return 'That file is a Claude login; nothing here needs to read it.';
  if (p === join(cfg.home, CODEX_LOGIN)) return "That file is this person's Codex login (ChatGPT); codex uses it on its own, and nothing here needs to read it.";
  // Any path ending so: a Gemini turn's own HOME (src/gemini-turn.ts turnHome) links its .gemini/antigravity-cli to the person's.
  if (p.endsWith(`/${GEMINI_LOGIN}`)) return "That file is this person's Gemini login (Google); agy uses it on its own, and nothing here needs to read it.";
  if (under(p, join(cfg.home, '.config/claude-coordinator'))) return `${join(cfg.home, '.config/claude-coordinator')} holds the live service's password and session secret, which let anyone act as a person. To try the API, log in to a dev copy or a preview with its own password; ask Cara to change the env file.`;
  if (ENVIRON.test(p)) return ENVIRON_WHY;
  if (ENV_FILE.test(basename(p)) && cfg.envFiles?.some((r) => under(p, r))) return ENV_FILE_WHY;
  if (p === join(cfg.home, '.config/gh/hosts.yml')) return GH_TOKEN_WHY;
  return runnerReason(p, cfg);
}

/** Why a read or write of this path is blocked as another person's (their home, their runner's sign-in), or null. */
function runnerReason(p: string, cfg: TripwireConfig): string | null {
  const homes = dirname(cfg.home);
  if (homes !== '/' && under(p, homes) && p !== homes && !under(p, cfg.home)) return `${p} is in another person's home folder, where their Claude runner and sign-in live. Leave it to them.`;
  // Each person's Claude container keeps its sign-in in a podman volume (#213): podman's storage holds every one of them.
  if (under(p, join(cfg.home, CONTAINER_STORAGE)) || PODMAN_RUNTIME.test(p)) return `${p} is podman's storage or socket, which holds every person's Claude container and sign-in. Use the podman command for your own containers; Citadel runs the Claude ones.`;
  if (p.split('/').includes('citadel-claude') || RUNNER_SOCKET.test(basename(p))) return `${p} belongs to a Claude runner: its sign-in or its socket. Turns never touch a runner directly; Citadel talks to it.`;
  return null;
}
const CODEX_LOGIN = '.codex/auth.json';
// agy's sign-in with AGY_CLI_FORCE_FILE_TOKEN_STORAGE (deploy/claude-container/Containerfile), as agy 1.5.21 names it.
const GEMINI_LOGIN = '.gemini/antigravity-cli/antigravity-oauth-token';
const RUNNER_SOCKET = /^(citadel|claude)-runner.*\.sock$/;
const CONTAINER_STORAGE = '.local/share/containers/storage';
// The rootless podman socket and registry logins, in $XDG_RUNTIME_DIR.
const PODMAN_RUNTIME = /^\/run\/user\/\d+\/(podman|containers)(\/|$)/;
// Podman subcommands that take or remove every container or volume at once, people's Claude ones included.
const PODMAN_ALL = /^(stop|rm|kill|pause|restart)$/;
const CLAUDE_CONTAINERS_WHY = "Each person's Claude container (citadel-claude-*) holds their sign-in and runs their turns; only Citadel's server drives them. Use podman for your own containers by name; for the agy or codex version, sign-in or usage in the person's own container, call the runner_probe tool.";
// A runner's endpoints in Citadel's API (pairing, connecting): only the runner itself calls them.
const RUNNER_API = /\/api\/(claude-)?runners?\b/;
const NETWORK = new Set(['curl', 'wget', 'http', 'https', 'xh', 'websocat', 'socat', 'nc', 'ncat']);

// A process's environment holds whatever secrets it started with (the service's password and session secret).
const ENVIRON = /^\/proc\/[^/]+(\/task\/[^/]+)?\/environ$/;
const ULTRAREVIEW_WHY = "An ultra review is billed to a person's Claude account (a free run, then about $5-25 in usage credits), so only a person starts one: the Ultra review button at the top of a chat. Ask them to run it.";
/** `claude ultrareview`, or a `/ultrareview` or `/code-review ultra` prompt handed to claude. */
const ULTRAREVIEW_ARG = /^ultrareview$|(^|\s)\/(ultrareview|code-review\s+ultra)\b/;
const ENVIRON_WHY = "A process's environment can hold the live service's password and session secret. To find your dev server, take the pid from `ss -ltnp 'sport = :<your port>'` (or `$!` when you start it) and check `readlink /proc/<pid>/cwd`.";
const GH_TOKEN_WHY = "That is Cara's GitHub login; gh and git use it on their own.";
// Each turn gets its person's GitHub token, or none (#182); these would reach another account's login.
const GH_VARS = /^(GH_TOKEN|GITHUB_TOKEN|GH_CONFIG_DIR|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GH_HOST)$/;
const GH_ENV_WHY =
  "Each turn's GitHub login is set for the person it runs for (GH_TOKEN, with an empty GH_CONFIG_DIR so no other login is in reach), so pushes and pull requests go out under their name. Leave it as it is: if this turn's person hasn't linked GitHub, commit on your branch and tell them they can link it in Settings → Your account.";
// The same read with the pid in a variable or a $(…), where the lexer leaves an unknown `/proc//environ`.
const ENVIRON_HIDDEN = /^\/proc\/[^/]*(\/task\/[^/]*)?\/environ$/;

const ENV_FILE = /^\.env(\..+)?$/;
const ENV_FILE_WHY = "A scheme's or contraption's .env file holds its secrets (keys, passwords); a Taskmaster reads code and notes, never those.";
/** Whether a glob from an exclude option covers both `.env` and `.env.<x>`. */
const globCovers = (globs: string[], name: string) =>
  globs.some((g) =>
    new RegExp(
      `^${g
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.')}$`,
    ).test(name),
  );
const coversEnv = (globs: string[]) => globCovers(globs, '.env') && globCovers(globs, '.env.local');

/**
 * Whether a recursive search would open .env files: grep does unless an --exclude covers them or its --include can't match them; rg and ag
 * skip dotfiles unless told to search hidden files, and rg's `-g '!…'` can leave them out again.
 */
function searchesEnv(name: string, args: Word[]): boolean {
  const values = (opt: RegExp) =>
    args.flatMap((w, k) => {
      const m = /^(--?[\w-]+)=(.*)$/.exec(w.text);
      if (m && opt.test(m[1])) return [m[2]];
      return opt.test(w.text) && args[k + 1] ? [args[k + 1].text] : [];
    });
  if (name === 'rg') {
    const hidden = args.some((w) => /^(--hidden|-\.|--no-ignore-hidden)$/.test(w.text)) || args.filter((w) => /^-[a-zA-Z.]+$/.test(w.text)).reduce((n, w) => n + (w.text.match(/u/g)?.length ?? 0), 0) >= 2;
    return (
      hidden &&
      !coversEnv(
        values(/^(-g|--glob|--iglob)$/)
          .filter((g) => g.startsWith('!'))
          .map((g) => g.slice(1)),
      )
    );
  }
  if (name === 'ag') return args.some((w) => /^(--hidden|-u|--unrestricted)$/.test(w.text)) && !coversEnv(values(/^--ignore$/));
  const only = values(/^--include$/);
  return !coversEnv(values(/^--exclude$/)) && !(only.length && !globCovers(only, '.env') && !globCovers(only, '.env.local'));
}
/** Whether a recursive search follows symlinks it meets below its root: grep -R, ugrep -S and --dereference(-files), rg -L, ag -f. */
const follows = (name: string, args: Word[]) => args.some((w) => (name === 'rg' ? /^(-L|--follow)$|^-[a-zA-Z]*L/.test(w.text) : name === 'ag' ? /^(-f|--follow)$|^-[a-zA-Z]*f/.test(w.text) : /^-[a-zA-Z]*[RS]|^--deref/.test(w.text)));
/** Whether a search opens archives (ugrep and ag -z, rg --search-zip), whose insides the .env walk can't see. */
const opensArchives = (args: Word[]) => args.some((w) => /^-[a-zA-Z]*z|^--(decompress|search-zip)\b/.test(w.text));

/** How many folder entries the .env walk reads, across every root of one search, before it gives up and counts the search as unsafe. */
export const ENV_WALK_LIMIT = 10_000;

/** An option's values as the searcher reads them: `--opt=v` or `--opt v`, never a word another option takes as its value (`-e --exclude-dir=x` is a pattern). */
function optionValues(args: Word[], opt: string): string[] {
  const out: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const t = args[k].text;
    if (t === '--') break;
    if (t.startsWith(opt + '=')) out.push(t.slice(opt.length + 1));
    else if (t === opt) {
      if (args[k + 1]) out.push(args[k + 1].text);
      k++;
    } else if (SEARCH_VALUE.test(t)) k++;
  }
  return out.map((g) => g.replace(/^['"]|['"]$/g, ''));
}

/** Folders grep's `--exclude-dir` leaves out of a search, for the .env walk to skip as well. */
const excludedDirs = (name: string, args: Word[]) => (name === 'rg' || name === 'ag' ? [] : optionValues(args, '--exclude-dir'));

/**
 * What a recursive search over roots could reach of a closed .env file (#1030), or null when it can't: walks the part of each root
 * inside a closed folder, and answers on finding one (or a link to one), on a symlink the search would follow (`follow`), on a folder it
 * can't read, or once it has read `limit` entries in all. A root with a glob is expanded against the disk first (#1729, globRoot). It skips git's object store (files named by hash,
 * the bulk of a repo's entries) and the folders the search itself excludes (`skip`, globs). So a search of a scheme's src with no .env below passes without an --exclude.
 */
export function envBelow(roots: string[], cfg: TripwireConfig, follow: boolean, skip: string[] = [], limit = ENV_WALK_LIMIT): string | null {
  const todo: string[] = [];
  const budget = { seen: 0, limit };
  for (const root of roots) {
    const expanded = /[*?[(]/.test(root) ? globRoot(root, cfg.envFiles ?? [], budget) : [];
    if (typeof expanded === 'string') return expanded;
    // The word as written too: a quoted 'app[1]' names a folder its own pattern doesn't match.
    for (const path of [root, ...expanded]) {
      for (const r of cfg.envFiles ?? []) {
        const start = under(path, r) ? path : under(r, path) ? r : null;
        if (!start) continue;
        let st;
        // Nothing there: grep finds nothing either.
        try {
          st = statSync(start);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
          return `${start}, which it could not check`;
        }
        if (!st.isDirectory()) {
          if (ENV_FILE.test(basename(start))) return start;
          continue;
        }
        todo.push(start);
      }
    }
  }
  let seen = budget.seen;
  while (todo.length) {
    const dir = todo.pop()!;
    let d;
    try {
      d = opendirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return `${dir}, which it could not read`;
    }
    try {
      for (let e = d.readSync(); e; e = d.readSync()) {
        if (++seen > limit) return `more than ${limit} files to check for them`;
        const path = join(dir, e.name);
        if (ENV_FILE.test(e.name)) return path;
        if (e.isSymbolicLink()) {
          if (follow) return `a symlink it would follow, ${path}`;
          // Some greps follow a link to a file even without -R (ugrep -S); one to a .env counts as the file.
          let real = '';
          try {
            real = realpathSync(path);
          } catch {
            /* a broken link reads nothing */
          }
          if (ENV_FILE.test(basename(real))) return `${path}, a link to ${real}`;
          continue;
        }
        if (e.isDirectory() && !(e.name === 'objects' && dir.split('/').includes('.git')) && !globCovers(skip, e.name)) todo.push(path);
      }
    } finally {
      d.closeSync();
    }
  }
  return null;
}

/** Glob syntax globRoot can't match: `**`, zsh's qualifiers, POSIX classes. */
const UNREAD_GLOB = /\*\*|[(){}|~^#<>]|\[[:=.]/;
/**
 * What a glob root could expand to, for the .env walk (#1729): each globbed segment matched against its folder's entries, dotfiles too (a
 * `*` the shell wouldn't match to a .env still over-includes safely), and every entry read counted against the walk's budget. Each match
 * counts where it sits and where it leads (a link named cfg to a .env is the .env). `**`, zsh's qualifiers, POSIX classes and any other
 * syntax it can't match end the expansion: the folder above is walked whole, which covers whatever the shell picks. A refusal reason when
 * a folder at or around a closed one can't be read, or the budget runs out.
 */
function globRoot(glob: string, closed: string[], budget: { seen: number; limit: number }): string[] | string {
  const reaches = (p: string) => closed.some((r) => under(p, r) || under(r, p));
  const keep = (ps: string[]) =>
    ps.flatMap((p) => {
      let real = p;
      try {
        real = realpathSync.native(p);
      } catch {
        /* missing: grep finds nothing */
      }
      return (real === p ? [p] : [p, real]).filter(reaches);
    });
  let paths = ['/'];
  for (const part of glob.split('/').filter(Boolean)) {
    if (!/[*?[(]/.test(part)) {
      paths = paths.map((p) => join(p, part));
      continue;
    }
    // shortcut: a folder outside the closed ones is walked without links, so a link below it into one is missed; upgrade if a Taskmaster's ** ever runs through such links.
    if (UNREAD_GLOB.test(part)) return keep(paths);
    const re = globRe(part);
    const next: string[] = [];
    for (const dir of paths) {
      let d;
      try {
        d = opendirSync(dir);
      } catch (e) {
        // The shell can't list it either, so it matches nothing there; still refused at or around a closed folder.
        if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR' || !reaches(dir)) continue;
        return `${dir}, which it could not read`;
      }
      try {
        for (let e = d.readSync(); e; e = d.readSync()) {
          if (++budget.seen > budget.limit) return `more than ${budget.limit} files to check for them`;
          if (re.test(e.name)) next.push(join(dir, e.name));
        }
      } finally {
        d.closeSync();
      }
    }
    paths = next;
  }
  return keep(paths);
}

/** An extra account's transcripts and memory, below `claude-accounts` (`1/2/projects/…`, or with a glob for the ids): they hold no login (#2915). */
const TRANSCRIPTS = /^[^/]+\/[^/]+\/projects(\/|$)/;
/** How many folder entries expanding a glob over transcripts may read: `projects` holds thousands of folders, and each account may link to the same one. */
const TRANSCRIPT_WALK_LIMIT = 30_000;

/** For a recursive search: a secret readReason guards that lies inside this folder, or null. `follow`: the search follows links below its root. */
function secretInside(root: string, cfg: TripwireConfig, follow = false): string | null {
  const accounts = join(cfg.data, 'claude-accounts');
  const secrets = [
    join(cfg.home, '.ssh'),
    join(cfg.claudeConfig, '.credentials.json'),
    join(cfg.home, '.claude/.credentials.json'),
    join(cfg.home, '.claude-2/.credentials.json'),
    join(cfg.home, '.claude-3/.credentials.json'),
    accounts,
    join(cfg.home, CODEX_LOGIN),
    join(cfg.home, GEMINI_LOGIN),
    join(cfg.home, '.config/claude-coordinator'),
    join(cfg.home, '.config/gh/hosts.yml'),
    join(cfg.home, '.config/citadel-claude'),
    join(cfg.home, CONTAINER_STORAGE),
  ];
  const homes = dirname(cfg.home);
  if (homes !== '/' && under(homes, root)) return `other people's home folders in ${homes}`;
  if (under(root, accounts)) {
    const transcripts = (p: string) => under(p, accounts) && TRANSCRIPTS.test(p.slice(accounts.length + 1));
    const logins = "the Claude logins of the server login's extra accounts";
    if (!transcripts(root)) return logins;
    if (follow) return `${logins}, if a link in there leads to one (this search follows links; \`grep -r\` and plain \`rg\` don't)`;
    // What the root names, or matches as a glob, may itself be a link out to a login; nothing walks below a glob globRoot can't expand.
    const unread = root.split('/').find((x) => /[*?[(]/.test(x) && UNREAD_GLOB.test(x));
    const reached = unread ? `it can't expand \`${unread}\`; a plain \`*\` for each folder passes` : globRoot(root, secrets, { seen: 0, limit: TRANSCRIPT_WALK_LIMIT });
    if (typeof reached === 'string') return `${logins}, for all the tripwire can tell (${reached})`;
    return reached.every(transcripts) ? null : logins;
  }
  // A Gemini turn's own .gemini is a real folder whose antigravity-cli links to the person's, so a search that follows links reaches the login.
  if (root.endsWith('/.gemini')) return 'the Gemini login';
  return secrets.find((x) => x !== root && under(x, root)) ?? null;
}
/** The end of a search's secrets refusal: the folders inside its root to search instead (#1718), or a plain "search elsewhere". */
function searchInstead(root: string, cfg: TripwireConfig): string {
  const scheme = join(cfg.data, 'projects', String(cfg.project));
  // A Taskmaster's walk refuses a repo for its size (#1030), so its suggestion carries the way past that rule too.
  const env = cfg.envFiles?.length ? " Leave .env files out there: `--exclude='.env*'` for grep, a `glob` for the Grep tool." : '';
  if (under(cfg.data, root)) return ` Search the part you need instead, such as \`${join(scheme, 'repo')}\` (the scheme's code) or \`${join(scheme, 'shared/project')}\` (its shared folder).${env}`;
  if (under(root, join(cfg.data, 'claude-accounts'))) return ` Search the part you need instead, such as \`${join(cfg.data, 'claude-accounts/*/*/projects')}\` (memory and session logs).`;
  if (isClaudeConfig(root, cfg)) return ` Search the part you need instead, such as \`${join(root, 'projects')}\` (memory and session logs).`;
  return " Search a folder that doesn't hold secrets.";
}
/** Whether root is a Claude config folder: its login sits right inside it. */
const isClaudeConfig = (root: string, cfg: TripwireConfig) => [cfg.claudeConfig, join(cfg.home, '.claude'), join(cfg.home, '.claude-2'), join(cfg.home, '.claude-3')].includes(root);
const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag']);
// Commands that only print their words, or look a command up by name, without running it.
const PRINTERS = /^(echo|printf|man|which|type|whatis|apropos)$/;
// grep and rg options whose value is the next word (alone, or ending a cluster like -rnA 3).
const SEARCH_VALUE = /^-[a-zA-Z]*[efmABCdDtTgjM]$|^--(regexp|file|max-count|context|before-context|after-context|type|type-not|glob|iglob|threads|max-depth|include|exclude|exclude-dir|max-columns)$/;

/**
 * Words a command only takes as text, not a path it reads (#468 S01-12): a grep or rg's patterns (-e's
 * values, or its first plain word; a -f file is still read), and git's commit message and gh's title and body.
 */
function textOperands(name: string, args: Word[]): Set<Word> {
  const out = new Set<Word>();
  if (SEARCHERS.has(name)) {
    let given = false;
    let first: Word | undefined;
    for (let k = 0; k < args.length; k++) {
      const t = args[k].text;
      if (t === '--') {
        first ??= args[k + 1];
        break;
      }
      if (!t.startsWith('-') || t === '-') first ??= args[k];
      else if (/^-[a-zA-Z]*e$|^--regexp$/.test(t)) {
        given = true;
        if (args[k + 1]) out.add(args[++k]);
      } else if (t.startsWith('--regexp=')) (given = true), out.add(args[k]);
      else {
        if (/^-[a-zA-Z]*[ef]|^--(regexp|file)\b/.test(t)) given = true;
        if (SEARCH_VALUE.test(t)) k++;
      }
    }
    if (!given && first) out.add(first);
  }
  const value = name === 'git' ? /^(-[a-zA-Z]*m|--message)$/ : name === 'gh' ? /^(-t|--title|-b|--body|--subject)$/ : null;
  const inline = name === 'git' ? /^--message=/ : name === 'gh' ? /^--(title|body|subject)=/ : null;
  if (value && inline) {
    for (let k = 0; k < args.length; k++) {
      if (value.test(args[k].text) && args[k + 1]) out.add(args[++k]);
      else if (inline.test(args[k].text)) out.add(args[k]);
    }
  }
  return out;
}

/** The folders a grep or rg names to search: its plain words after the pattern, which -e or -f give instead. */
function searchRoots(args: Word[]): Word[] {
  const plain: Word[] = [];
  let given = false;
  for (let k = 0; k < args.length; k++) {
    const t = args[k].text;
    if (t === '--') {
      plain.push(...args.slice(k + 1));
      break;
    }
    if (!t.startsWith('-') || t === '-') plain.push(args[k]);
    else {
      if (/^-[a-zA-Z]*[ef]|^--(regexp|file)\b/.test(t)) given = true;
      if (SEARCH_VALUE.test(t)) k++;
    }
  }
  return given ? plain : plain.slice(1);
}

const LIVE_DB = ['coordinator.db', 'coordinator.db-wal', 'coordinator.db-shm', 'coordinator.db-journal', 'state.db', 'state.db-wal', 'state.db-shm', 'state.db-journal', 'events.db', 'events.db-wal', 'events.db-shm', 'events.db-journal']; // the chat log, in its own file since #1169

/** Whether a person may approve this write once, rather than it being a hard block. */
function askable(at: string, cmd: string, cfg: TripwireConfig): boolean {
  const p = livePath(at, cfg.data);
  const configDir = join(cfg.home, '.config');
  // Copying a unit into the folder can ask; deleting the folder itself, or touching the app's own units, can't.
  if ([join(configDir, 'systemd/user'), join(configDir, 'containers/systemd')].some((u) => under(p, u) && (p !== u || !REMOVERS.has(cmd)))) return !APP_UNITS.test(basename(p));
  // Other schemes' folders and the projects folder itself stay off limits, as does the whole data dir; a stray scratch path is told its right one.
  if (!under(p, cfg.data) || p === cfg.data || under(p, join(cfg.data, 'projects')) || under(p, join(cfg.data, 'tmp'))) return false;
  // SQL on the live database can be read on the card (when it's in the command: see sqlShown); clobbering
  // the file (rm, mv, cp over it, a glob) can't.
  if (cmd === 'sqlite3') return true;
  if (dirname(p) !== cfg.data) return true;
  // Brace expansion could name anything; a glob is matched against the live files' names.
  const base = basename(p);
  if (base.includes('{')) return false;
  const glob = globRe(base);
  return !LIVE_DB.some((f) => glob.test(f));
}

/** For rm and mv: deleting or moving a folder that contains a protected one. */
function containsProtected(p: string, cfg: TripwireConfig): boolean {
  return protectedRoots(cfg).some((r) => r !== p && under(r, p));
}

// ---------- reading shell commands ----------

type Tok = { kind: 'word'; word: Word } | { kind: 'op'; text: string } | { kind: 'redir'; op: string };

/**
 * Splits a bash command into words, redirects and operators (; && || | & newline ( ) $( ). A command
 * substitution's inner command comes out between `$(` and `)`, and the word it sits in comes after,
 * marked unknown. Expands ~, $HOME and ${HOME}; other expansions are marked (see Word). Heredoc bodies
 * are skipped, so a commit message can mention any path.
 */
export function lex(s: string, home: string): Tok[] {
  const toks: Tok[] = [];
  const heredocs: { delim: string; strip: boolean; body: Word }[] = [];
  let text = '';
  let tmpl = '';
  let src = ''; // the last expansion as written
  let unknown = false;
  let inWord = false;
  let quotedStart = false;
  // Inside "…": a $( … ) or `…` in it is lexed as a command all the same (#468 S01-1), and the quotes pick up after it.
  let dq = false;
  // Where `<` and `>` compare rather than redirect (#468 S01-10): `arith` holds the paren depth each
  // (( … )) or $(( … )) opened at; `cond` is set inside [[ … ]].
  const arith: number[] = [];
  let cond = false;
  /** Whether the (( at s[k] is arithmetic: bash reads it so when its two parens close together, else as two subshells. */
  const arithmetic = (k: number): boolean => {
    let depth = 2;
    for (let j = k + 2; j < n; j++) {
      if (s[j] === '(') depth++;
      else if (s[j] === ')' && --depth === 1) return s[j + 1] === ')';
    }
    return false;
  };
  const inArith = () => arith.length > 0 && parens.slice(arith.at(-1)! + 1).every((p) => p === null);
  const put = (x: string) => {
    text += x;
    tmpl += x;
  };
  const flush = () => {
    if (inWord && !unknown && !quotedStart) {
      const t = toks.at(-1);
      if (text === '[[' && (!t || t.kind === 'op' || (t.kind === 'word' && KEYWORDS.has(t.word.text)))) cond = true;
      else if (text === ']]') cond = false;
    }
    if (inWord) toks.push({ kind: 'word', word: unknown ? { text, unknown, tmpl, ...(SOLE.test(tmpl) && { src }) } : { text, unknown } });
    text = '';
    tmpl = '';
    unknown = false;
    inWord = false;
    quotedStart = false;
  };
  // Open parens: null for a plain ( … ), or the word a $( … ) or `…` sits in, to pick up again after it.
  type Saved = { text: string; tmpl: string; unknown: boolean; quotedStart: boolean; backtick: boolean; start: number; dq: boolean; cond: boolean };
  const parens: (Saved | null)[] = [];
  const open = (backtick: boolean, start: number) => {
    if (!backtick && s[start] === '(' && arithmetic(start - 1)) arith.push(parens.length);
    parens.push({ text, tmpl, unknown, quotedStart, backtick, start, dq, cond });
    text = tmpl = '';
    unknown = inWord = quotedStart = dq = cond = false;
    toks.push({ kind: 'op', text: '$(' });
  };
  const close = (end: number) => {
    flush();
    toks.push({ kind: 'op', text: ')' });
    const w = parens.pop();
    if (!w) return;
    ({ text, tmpl, quotedStart, dq, cond } = w);
    src = s.slice(w.start, end);
    tmpl += mktempPath(src, home) ?? '\0\0';
    unknown = inWord = true;
  };
  const n = s.length;
  // Reads a $ expansion at s[i] ('$', not '$('); returns the next index.
  const dollar = (i: number): number => {
    const c = s[i + 1];
    let name = '';
    let j = i + 1;
    if (c === '{') {
      const end = s.indexOf('}', j);
      if (end < 0) return n;
      // ${NAME:?…}, ${NAME:-…} and the like are NAME when it's set; other forms can't be followed.
      const m = /^([A-Za-z_]\w*|[1-9])(:?[-=?].*)?$/.exec(s.slice(j + 1, end));
      // A function's ${1:-…} takes its default for an empty word too: left unknown.
      name = m && !(/^[1-9]$/.test(m[1]) && /^:?[-=]/.test(m[2] ?? '')) ? positional(m[1]) : '';
      // ${p%%:*}, ${f#*/} and the like with a plain pattern: a name valueOf works out from p's values (#2695).
      const c = !m && /^([A-Za-z_]\w*|[1-9])(##?|%%?)([^[\]\\'"`$(){}~!@+|]*)$/.exec(s.slice(j + 1, end));
      if (c) name = `${CUT}${CUT_OPS.indexOf(c[2])}_${Buffer.from(c[3]).toString('hex')}_${positional(c[1])}`;
      j = end + 1;
    } else {
      const m = /^([A-Za-z_]\w*|[0-9@*#?$!-])/.exec(s.slice(j));
      if (!m) {
        put('$');
        inWord = true;
        return i + 1;
      }
      name = /^[A-Za-z_1-9]/.test(m[1]) ? positional(m[1]) : '';
      j += m[1].length;
    }
    if (name === 'HOME') put(home);
    else {
      unknown = true;
      tmpl += `\0${name}\0`;
      src = s.slice(i, j);
    }
    inWord = true;
    return j;
  };
  let i = 0;
  while (i < n) {
    const c = s[i];
    if (dq) {
      // $( … ) and `…` open a command here as they do outside quotes. A heredoc in one (the usual
      // `git commit -m "$(cat <<'EOF' … EOF\n)"`) is skipped at its line's end, so its message may hold quotes and parens.
      if (c === '"') dq = false;
      else if (c === '\\' && i + 1 < n && '"\\$`\n'.includes(s[i + 1])) {
        if (s[i + 1] !== '\n') put(s[i + 1]);
        i++;
      } else if (c === '$' && s[i + 1] === '(') {
        open(false, i + 2);
        i++;
      } else if (c === '`') open(true, i + 1);
      else if (c === '$') {
        i = dollar(i);
        continue;
      } else put(c);
      i++;
      continue;
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      put(s.slice(i + 1, end < 0 ? n : end));
      if (!inWord) quotedStart = true;
      inWord = true;
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c === '$' && s[i + 1] === "'") {
      // ANSI-C quoting: a backslash keeps a quote from ending it. Other escapes (\n, \x41) are rare enough to take literally.
      const body = /^(?:[^'\\]+|\\.)*/s.exec(s.slice(i + 2))![0];
      put(body.replace(/\\(['"\\])/g, '$1'));
      inWord = true;
      i += body.length + 3;
      continue;
    }
    if (c === '"') {
      if (!inWord) quotedStart = true;
      inWord = true;
      dq = true;
      i++;
      continue;
    }
    if (c === '\\') {
      if (s[i + 1] !== '\n' && i + 1 < n) {
        put(s[i + 1]);
        inWord = true;
      }
      i += 2;
      continue;
    }
    if (c === '$') {
      if (s[i + 1] === '(') {
        open(false, i + 2);
        i += 2;
        continue;
      }
      i = dollar(i);
      continue;
    }
    if (c === '`') {
      if (parens.at(-1)?.backtick) close(i);
      else open(true, i + 1);
      i++;
      continue;
    }
    // `~` and `~<own name>` (#468 S01-13) are the home folder.
    const me = basename(home);
    const tl = c === '~' && !inWord ? (s.startsWith(me, i + 1) && (i + 1 + me.length >= n || /[\/\s;&|)]/.test(s[i + 1 + me.length])) ? 1 + me.length : i + 1 >= n || /[\/\s;&|)]/.test(s[i + 1]) ? 1 : 0) : 0;
    if (tl) {
      put(home);
      inWord = true;
      i += tl;
      continue;
    }
    if (c === '#' && !inWord) {
      while (i < n && s[i] !== '\n') i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      flush();
      i++;
      continue;
    }
    if (c === '\n') {
      flush();
      cond = false;
      toks.push({ kind: 'op', text: '\n' });
      i++;
      // Step over the bodies of heredocs started on the line that just ended, into their << word.
      for (const h of heredocs.splice(0)) {
        const lines: string[] = [];
        while (i < n) {
          const eol = s.indexOf('\n', i);
          const line = s.slice(i, eol < 0 ? n : eol);
          i = eol < 0 ? n : eol + 1;
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
          lines.push(line);
        }
        h.body.text = lines.join('\n');
      }
      continue;
    }
    const redirecting = c === '<' || c === '>' || (c === '&' && s[i + 1] === '>');
    // `]]>file`: the ]] ends the condition, so the > glued to it redirects (#468 S01-10 review).
    if (redirecting && cond && text === ']]' && inWord && !unknown && !quotedStart) flush();
    if (redirecting && !cond && !inArith()) {
      // A bare number right before is the file descriptor, not a word.
      if (inWord && !quotedStart && !unknown && /^\d+$/.test(text)) {
        text = tmpl = '';
        inWord = false;
      } else flush();
      const op = /^(&>>|&>|>>|>\||>&|>|<<<|<<-|<<|<>|<&|<)/.exec(s.slice(i))![1];
      i += op.length;
      if (op === '>&' || op === '<&') {
        const dup = /^\s*(\d+|-)/.exec(s.slice(i));
        if (dup) {
          i += dup[0].length;
          continue;
        }
      }
      if (op === '<<' || op === '<<-') {
        const m = /^[ \t]*(?:\$(?=['"]))?(['"]?)([^\s'";&|<>()]+)\1/.exec(s.slice(i));
        if (m) {
          // The body is filled in at the end of the line; only a shell reading it as its script looks at it.
          const body: Word = { text: '', unknown: false };
          // `<<\EOF` (or E\OF, $'EOF', and in bash $"EOF") quotes the delimiter like `<<'EOF'`: the end line is EOF.
          heredocs.push({ delim: m[2].replace(/\\/g, ''), strip: op === '<<-', body });
          toks.push({ kind: 'redir', op: '<<' }, { kind: 'word', word: body });
          i += m[0].length;
        }
        continue;
      }
      toks.push({ kind: 'redir', op });
      continue;
    }
    if (c === ')') {
      close(i);
      while (arith.length && parens.length <= arith.at(-1)!) arith.pop();
      i++;
      continue;
    }
    if (c === ';' || c === '&' || c === '|' || c === '(') {
      flush();
      const two = s.slice(i, i + 2);
      const op = ['&&', '||', '|&', ';;'].includes(two) ? two : c;
      if (op === '(' && two === '((' && arithmetic(i)) {
        arith.push(parens.length);
        parens.push(null, null);
        toks.push({ kind: 'op', text: '(' }, { kind: 'op', text: '(' });
        i += 2;
        continue;
      }
      if (op === '(') parens.push(null);
      else if (op !== '&&' && op !== '||') cond = false;
      toks.push({ kind: 'op', text: op });
      i += op.length;
      continue;
    }
    put(c);
    inWord = true;
    i++;
  }
  flush();
  return toks;
}

export const MKTEMP_DIR = '__mktemp_dir';
/** What a $(basename …) prints: one name, never a slash, so a word of it alone is a file in the current folder. */
const ONE_NAME = '__name';
/** $1 to $9 as the variables a function call binds (__1); a name stays itself. */
const positional = (n: string) => (/^[1-9]$/.test(n) ? `__${n}` : n);
/** ${NAME<op><pattern>} as one name: __cut<op's index>_<pattern in hex>_NAME (#2695). */
const CUT = '__cut';
const CUT_OPS = ['#', '##', '%', '%%'];
const CUT_NAME = /^__cut([0-3])_([0-9a-f]*)_(\w+)$/;
/** A variable's unknown value kept inside another's (`D=$TMPDIR/$n`): the value n had then, which a later n=… doesn't change. */
const WAS = '__was_';
/** A variable as the command wrote it: $1 for __1, $(…) for a basename, ${p%%:*} for a cut. */
function varShown(n: string): string {
  if (n === ONE_NAME) return '$(…)';
  if (n.startsWith(WAS)) return varShown(n.slice(WAS.length));
  const c = CUT_NAME.exec(n);
  if (c) return `\${${varShown(c[3]).slice(1)}${CUT_OPS[Number(c[1])]}${Buffer.from(c[2], 'hex').toString()}}`;
  return `$${n.replace(/^__(?=[1-9]$)/, '')}`;
}

/** Whether all of s matches the glob (only * and ?): two pointers, no backtracking regex, so a long value can't stall the hook. */
function globMatch(s: string, p: string): boolean {
  let i = 0;
  let j = 0;
  let star = -1;
  let from = 0;
  while (i < s.length) {
    if (p[j] === '*') {
      star = j++;
      from = i;
    } else if (j < p.length && (p[j] === '?' || p[j] === s[i])) {
      i++;
      j++;
    } else if (star >= 0) {
      j = star + 1;
      i = ++from;
    } else return false;
  }
  while (p[j] === '*') j++;
  return j === p.length;
}

/** What ${v<op><pattern>} leaves of v: the shortest (# %) or longest (## %%) match of the glob taken off its start (#) or end (%). */
function cutValue(v: string, op: number, pattern: string): string {
  const ks = Array.from({ length: v.length + 1 }, (_, k) => k);
  // # takes the shortest start, ## the longest; % the shortest end, %% the longest.
  const order = op === 0 || op === 3 ? ks : ks.reverse();
  for (const k of order) {
    if (op < 2 && globMatch(v.slice(0, k), pattern)) return v.slice(k);
    if (op >= 2 && globMatch(v.slice(k), pattern)) return v.slice(0, k);
  }
  return v;
}

/**
 * What `$(pwd)`, `$(basename …)` or `$(mktemp …)` prints, as a word template: for mktemp, the folder it
 * makes the file in (its -p or --tmpdir, the template's own folder, or $TMPDIR) and the template. Null
 * for any other command.
 */
function mktempPath(src: string, home: string): string | null {
  if (src.trim() === 'pwd') return '\0PWD\0';
  if (!/^\s*(mktemp|basename)\b/.test(src)) return null;
  const toks = lex(src, home);
  if (toks.some((t) => t.kind !== 'word')) return null;
  const words = toks.map((t) => (t as { word: Word }).word);
  if (words[0]?.text === 'basename') return `\0${ONE_NAME}\0`;
  if (words[0]?.text !== 'mktemp') return null;
  const tm = (w: Word) => w.tmpl ?? w.text;
  let dir: string | null = null;
  let template = 'tmp.XXXXXXXXXX';
  let inTmp = false;
  for (let k = 1; k < words.length; k++) {
    const x = words[k].text;
    if (x === '-p') (dir = words[k + 1] ? tm(words[k + 1]) : null), k++;
    else if (x.startsWith('--tmpdir=')) dir = tm(words[k]).slice(9);
    else if (/^--?[a-zA-Z]/.test(x)) inTmp ||= /^-[a-zA-Z]*t/.test(x) || x === '--tmpdir';
    else template = tm(words[k]);
  }
  if (dir === null && !inTmp && words.slice(1).some((w) => !w.text.startsWith('-'))) return template;
  return `${dir || `\0${MKTEMP_DIR}\0`}/${template}`;
}

interface Segment {
  words: Word[];
  redirects: { op: string; target: Word }[];
}
/** What the command has done so far: its folder, and the variables it set, with the values they can take where known (a loop variable takes several). */
// saves: the diffs the hook writes before the call runs, when the whole call passes (#1716).
// others: the other folders a `cd "$d"` in a loop may have led to, null for one it can't read (#2919).
interface State {
  cwd: string | null;
  others?: (string | null)[];
  vars: Set<string>;
  values: Map<string, string[]>;
  committed?: boolean;
  moved?: boolean;
  maybe?: boolean;
  saves?: Save[];
  repo: RepoNotes;
}

// Only these commands count as writes. Anything else is taken as a read, so an interpreter or tool
// that names a protected path (`node -e … coordinator.db`, `curl`) goes through: few false alarms,
// at the cost of missing writes this list doesn't know.
const REMOVERS = new Set(['rm', 'rmdir', 'mv', 'unlink', 'shred']);
const SQL_WRITE = /\b(insert|update|delete|drop|alter|create|replace|vacuum|reindex|attach|detach)\b|^\.(import|restore|read|load|shell|system|output|once|save)/im;
// Commands that look at a path without showing what's in it; fine even for keys.
const METADATA = new Set(['ls', 'stat', 'test', '[', '[[', 'du', 'find', 'namei', 'realpath', 'readlink', 'getfacl', 'lsattr', 'chmod', 'chown']);
// Prefixes that run the next word as the command.
const WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'nice', 'time', 'timeout', 'stdbuf', 'xargs', 'ionice', 'chrt', 'flock', 'systemd-run', 'setsid', 'citadel-heavy', 'citadel-job', 'heavy-unit']);
// systemd-run's options that take the next word as their value (`--unit x`, `-p K=V`, `-qu x`, `--uni x`: getopt takes a
// long option's prefix; one that's ambiguous makes systemd-run refuse, so skipping a word for it is harmless; #513).
const SYSTEMD_RUN_LONG = [
  'host',
  'machine',
  'capsule',
  'unit',
  'property',
  'description',
  'slice',
  'expand-environment',
  'service-type',
  'uid',
  'gid',
  'nice',
  'working-directory',
  'root-directory',
  'setenv',
  'output',
  'json',
  'job-mode',
  'background',
  'path-property',
  'socket-property',
  'timer-property',
  'on-active',
  'on-boot',
  'on-startup',
  'on-unit-active',
  'on-unit-inactive',
  'on-calendar',
];
const systemdRunValue = (opt: string) => /^-[^-HMCupE]*[HMCupE]$/.test(opt) || (/^--[a-z-]+$/.test(opt) && SYSTEMD_RUN_LONG.some((o) => `--${o}`.startsWith(opt)));
export const KEYWORDS = new Set(['!', '{', '}', 'then', 'do', 'else', 'if', 'while', 'until', 'elif', 'fi', 'done', 'esac']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
// Commands that only read, search or print their words: a runner's name among them doesn't run it (`grep -n node src/server.ts`, #1317).
const READERS = /^(git|cat|head|tail|less|more|wc|diff|ls|stat|file|sed|awk|sort|uniq|cut|tr|bat|jq)$/;
// node, tsx, bun and deno options known to take no value; any other may take the next word as its value (#468 S01-11 review).
const RUNNER_FLAG = /^(-|--|-A|-i|--interactive|--test|--watch|--experimental-strip-types|--enable-source-maps|--expose-gc|--trace-warnings|--trace-uncaught|--trace-deprecation|--inspect|--inspect-brk|--inspect-wait|--test-only|--test-force-exit|--experimental-test-coverage|--no-[\w-]+)$/;
// ssh and friends take key paths and remote paths; their arguments are not local reads or writes.
const REMOTE = new Set(['ssh', 'scp', 'sftp', 'ssh-add', 'ssh-keygen', 'ssh-copy-id', 'mosh']);
const APP_UNITS = /^(claude-coordinator|perigee-godot[\w-]*|citadel-claude[\w-]*)(\.service)?$/;
// Names those units go by, for a unit glob (`systemctl restart 'claude-*'`): each prefix, and one with a suffix.
const APP_UNIT_NAMES = ['claude-coordinator', 'perigee-godot', 'perigee-godot-x', 'citadel-claude', 'citadel-claude-x'];
const STOP_VERBS = new Set(['restart', 'stop', 'kill', 'try-restart', 'reload-or-restart', 'try-reload-or-restart', 'condrestart', 'force-reload', 'freeze']);
const UNIT_FILE_VERBS = new Set(['enable', 'disable', 'reenable', 'mask', 'unmask', 'link', 'edit', 'revert', 'preset', 'add-wants', 'add-requires', 'set-property']);
const GIT_READ = new Set(
  `status log diff show blame rev-parse rev-list ls-files ls-tree ls-remote cat-file describe shortlog grep fetch help version
whatchanged show-ref for-each-ref merge-base name-rev count-objects check-ignore var cherry range-diff format-patch archive merge-tree`.split(/\s+/),
);

// The turn's variables never fill in a path when their names suggest a secret.
const SECRET_VAR = /TOKEN|SECRET|PASSW|KEY|COOKIE|CREDENTIAL/i;

/** A variable's values: set earlier in the command, else (unless the command set it to something unknown) the turn's environment. */
function valueOf(name: string, st: State, cfg: TripwireConfig): string[] | undefined {
  if (name.startsWith(WAS)) return undefined;
  const c = CUT_NAME.exec(name);
  if (c) {
    const vals = valueOf(c[3], st, cfg);
    // A value with an unknown part in it (a template) can't be cut: the part may hold what the pattern matches.
    return vals?.some((v) => v.includes('\0') || v.length > 1000) ? undefined : vals?.map((v) => cutValue(v, Number(c[1]), Buffer.from(c[2], 'hex').toString()));
  }
  if (st.values.has(name)) return st.values.get(name);
  if (st.vars.has(name) || name === ONE_NAME) return undefined;
  const env = cfg.env ?? process.env;
  if (name === 'PWD') return st.cwd ? [st.cwd] : undefined;
  // Where a bare mktemp puts its file (see mktempPath).
  if (name === MKTEMP_DIR) return [env.TMPDIR || '/tmp'];
  const v = SECRET_VAR.test(name) ? undefined : env[name];
  return v === undefined ? undefined : [v.replace(/\0/g, '')];
}

/** The word with the variables it can fill in filled in, once per value they take; a word that stays unknown keeps the rest marked. */
function expand(w: Word, st: State, cfg: TripwireConfig): Word[] {
  if (!w.unknown || w.tmpl === undefined) return [w];
  let alts = [''];
  for (const part of w.tmpl.split(/(\0[A-Za-z_]\w*\0)/)) {
    const known = part.length > 2 && part.startsWith('\0') ? valueOf(part.slice(1, -1), st, cfg) : undefined;
    // A known value may be a template with its unknown parts still marked (see assignment): the word stays unknown there.
    const vals = known ?? [part];
    alts = [...new Set(alts.flatMap((x) => vals.map((v) => x + v)))].slice(0, 64);
  }
  return alts.map((t) => (t.includes('\0') ? { text: w.text, unknown: true, tmpl: t } : { text: t, unknown: false }));
}

/** An unknown word as the command wrote it, for a reason: `$D/state.db`. */
const shown = (w: Word) => (w.tmpl ?? w.text).replace(/\0([A-Za-z_]\w*)\0/g, (_, n) => varShown(n)).replace(/\0\0/g, '$(…)');

/** Paths a word may name: the word itself, an option's or dd operand's value after `=`, brace and glob expansions, and where symlinks lead. */
export function pathsOf(word: Word, st: State, cfg: TripwireConfig): string[] {
  const out: string[] = [];
  // Folder by folder, so $PWD is each in turn and adds no values to a list that is cut at 64 (#2919).
  for (const cwd of cwds(st).length ? cwds(st) : [null]) {
    const at = { ...st, cwd, others: [] };
    for (const w of expand(word, at, cfg)) if (!w.unknown && w.text) out.push(...literalPaths(w.text, at, cfg));
  }
  return [...new Set(out)];
}

/** Stands for folders left out: a list of 32 or more (where braces() cuts one), or a range (`{1..9}`) it doesn't expand. No real path. */
const MORE = '/\u2026more';

/** Every folder the command may be in, as far as they are known. */
const cwds = (st: State) => [st.cwd, ...(st.others ?? [])].filter((d): d is string => d !== null && d !== MORE);

/** What a folder pattern matches on disk. Outside globstar, bash reads ** as *; read as ** it would walk the whole tree. */
function matches(pattern: string): string[] {
  try {
    return globSync(pattern.replace(/\*+/g, '*'));
  } catch {
    return [MORE]; // One Node can't read (too long, `x-[[:digit:]]`): a throw here would let the whole call through.
  }
}

/** Each folder a `cd` or `git -C` to this word may lead to from any of `from`, a pattern's matches on disk too: null for one it can't read, MORE for any left out. */
function foldersOf(word: Word | undefined, from: (string | null)[], st: State, cfg: TripwireConfig): (string | null)[] {
  const lists = from.map((d) => {
    const at = { ...st, cwd: d === MORE ? null : d, others: [] };
    const to = word ? expand(word, at, cfg) : [];
    return [...to.map((w) => pathsOf(w, at, cfg)[0] ?? (d === MORE ? MORE : null)), ...(to.length < 32 ? [] : [MORE])];
  });
  const all = [...new Set(lists.flat().flatMap((p) => (p && /[*?[]/.test(p) ? [p, ...matches(p)] : [p])))];
  if (!all.length) return [null];
  return !all.includes(MORE) && all.length < 32 && !all.some((p) => p && /\{[^{}]*\.\.[^{}]*\}/.test(p)) ? all : [...all.filter((p) => p !== MORE).slice(0, 64), MORE];
}

/** `~/x`, `~` and `~<own name>/x` as the home folder (#468 S01-13). */
function tildeHome(t: string, cfg: TripwireConfig): string {
  const m = /^~([^/]*)(\/|$)/.exec(t);
  return m && (m[1] === '' || m[1] === basename(cfg.home)) ? cfg.home + t.slice(1 + m[1].length) : t;
}

function literalPaths(text: string, st: State, cfg: TripwireConfig): string[] {
  const eq = text.indexOf('=');
  const candidates = text.startsWith('-') ? (eq > 0 ? [text.slice(eq + 1)] : []) : eq > 0 ? [text, text.slice(eq + 1)] : [text];
  const out: string[] = [];
  for (let c of candidates.flatMap(braces)) {
    c = tildeHome(c, cfg);
    // URLs, host:path and the like.
    if (/^[A-Za-z][\w+.@-]*:/.test(c)) continue;
    const p = isAbsolute(c) ? resolve(c) : st.cwd && c ? resolve(st.cwd, c) : null;
    if (p) out.push(p, ...globHits(p, cfg), ...realPath(p));
  }
  return out;
}

/** Bash's brace expansion of a word (`a{b,c}` is ab and ac), capped; braces past the cap stay as they are. */
export function braces(s: string): string[] {
  let out = [s];
  for (let round = 0; round < 8; round++) {
    let more = false;
    out = out
      .flatMap((x) => {
        const m = /\{([^{}]*,[^{}]*)\}/.exec(x);
        if (!m) return [x];
        more = true;
        return m[1].split(',').map((alt) => x.slice(0, m.index) + alt + x.slice(m.index + m[0].length));
      })
      .slice(0, 32);
    if (!more) break;
  }
  return out;
}

/** A glob for one path component, as a regex; a [class] it can't read matches any one character. */
function globRe(part: string): RegExp {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = part.split(/(\*|\?|\[[^\]]*\])/).map((x, k) => (k % 2 === 0 ? esc(x) : x === '*' ? '.*' : x === '?' ? '.' : `[${x.slice(1, -1).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`));
  try {
    return new RegExp(`^${re.join('')}$`);
  } catch {
    return new RegExp(`^${re.map((x, k) => (k % 2 && x.startsWith('[') ? '.' : x)).join('')}$`);
  }
}

/** The folders whose writes are blocked, or that rm and mv mustn't take with them. */
function protectedRoots(cfg: TripwireConfig): string[] {
  const configDir = join(cfg.home, '.config');
  return [cfg.checkout, cfg.data, databaseFolder(cfg.data) ?? cfg.data, join(configDir, 'claude-coordinator'), join(configDir, 'systemd/user'), join(configDir, 'containers/systemd'), join(cfg.home, '.ssh')];
}

/** For a path with a glob in it: the protected folders, or paths in them, it could match (`~/.local/*\/claude-coordinator/state.db`). */
function globHits(p: string, cfg: TripwireConfig): string[] {
  const parts = p.split('/');
  if (!parts.some((x) => /[*?[]/.test(x))) return [];
  const out: string[] = [];
  for (const root of protectedRoots(cfg)) {
    const r = root.split('/');
    if (parts.slice(0, r.length).every((x, j) => globRe(x).test(r[j]))) out.push([...r.slice(0, parts.length), ...parts.slice(r.length)].join('/'));
  }
  return out;
}

/** Where a path really is, when a folder on the way is a symlink. */
function realPath(p: string): string[] {
  let head = p;
  let tail = '';
  while (head !== '/' && !existsSync(head)) {
    tail = `/${basename(head)}${tail}`;
    head = dirname(head);
  }
  try {
    const real = join(realpathSync(head), tail);
    return real === p ? [] : [real];
  } catch {
    return [];
  }
}

/** The arguments a command writes to; empty for a command that only reads. */
function writeTargets(name: string, args: Word[]): Word[] {
  const a = args.map((w) => w.text);
  const plain = args.filter((w) => !w.text.startsWith('-'));
  switch (name) {
    case 'rm':
    case 'rmdir':
    case 'mv':
    case 'unlink':
    case 'shred':
    case 'touch':
    case 'mkdir':
    case 'tee':
    case 'truncate':
    case 'patch':
      return args;
    case 'cp':
    case 'rsync':
    case 'install':
    case 'ln': {
      const t = a.findIndex((x) => x === '-t' || x === '--target-directory');
      return t >= 0 ? args.slice(t + 1, t + 2) : [...args.filter((w) => w.text.startsWith('--target-directory=')), ...plain.slice(-1)];
    }
    case 'dd':
      return args.filter((w) => w.text.startsWith('of='));
    case 'sed':
    case 'perl': {
      // perl's -M, -m and -I take the rest of the word (`-Mstrict` is no -i; #468 S01-14).
      const cut = (t: string) => (name === 'perl' ? t.replace(/^(-[a-zA-Z]*?)[MmI].*$/, '$1') : t);
      if (!a.some((t) => /^-[a-zA-Z]*i/.test(cut(t)) || t.startsWith('--in-place'))) return [];
      // The files, not the script: that follows -e, or is the first plain word.
      const files: Word[] = [];
      let script = false;
      for (let i = 0; i < args.length; i++) {
        if (/^-[a-zA-Z]*e$|^--expression$/.test(a[i])) (script = true), i++;
        else if (!a[i].startsWith('-')) files.push(args[i]);
      }
      return script ? files : files.slice(1);
    }
    case 'awk':
    case 'gawk':
      return a.some((t) => t.includes('inplace')) ? args : [];
    case 'sort':
      return a.some((t) => /^-[a-zA-Z]*o/.test(t) || t.startsWith('--output')) ? args : [];
    case 'find': {
      if (!a.includes('-delete') && !a.some((t, i) => /^-(exec|execdir|ok|okdir)$/.test(t) && REMOVERS.has(basename(a[i + 1] ?? '')))) return [];
      // The folders it starts from: the words before its first option or expression.
      const k = a.findIndex((t) => /^[-(!]/.test(t));
      const roots = args.slice(0, k < 0 ? args.length : k);
      return roots.length ? roots : [{ text: '.', unknown: false }];
    }
    case 'sqlite3': {
      if (a.some((t) => t === '-readonly' || t === '--readonly' || t.includes('mode=ro'))) return [];
      const [db, ...sql] = sqliteOperands(args);
      // Plain queries are reads; SQL that writes, or SQL fed on stdin where we can't see it, is a write.
      return db && (sql.length === 0 || sql.some((w) => SQL_WRITE.test(w.text))) ? [db] : [];
    }
  }
  return [];
}

/** A sqlite3 call's database and SQL: its plain words, past the options and their values. */
function sqliteOperands(args: Word[]): Word[] {
  const rest: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    if (/^--?(cmd|separator|newline|nullvalue|init|vfs|maxsize|mmap|lookaside|pagecache|heap)$/.test(args[i].text)) i++;
    else if (!args[i].text.startsWith('-')) rest.push(args[i]);
  }
  return rest;
}

const SCRATCH =
  'Read the live database with `citadel-db "<SQL>"` (or `sqlite3 -readonly`); for a copy to work on, copy it in one step to a new file in your TMPDIR (it does not overwrite one): `sqlite3 -readonly <db> "VACUUM INTO \'$TMPDIR/copy.db\'"` (a `.backup` restarts on every live write and can run for minutes).';

/** A NAME=value word: the name, and the values it can take when they can be known. */
function assignment(w: Word, st: State, cfg: TripwireConfig): [string, string[] | undefined] {
  const eq = w.text.indexOf('=');
  if (eq < 0) return [w.text, undefined];
  const ws = expand({ text: w.text.slice(eq + 1), unknown: w.unknown, tmpl: w.tmpl?.slice(eq + 1) }, st, cfg);
  // #2695: a value known up to an unknown end (`D=$TMPDIR/$n`) is kept as a template, so `$D/x` is still under
  // $TMPDIR; one that starts unknown (`$S/x`) or holds a $(…) (`$TMPDIR/$(cat x)`) stays unknown, and the refusal names the variable.
  const tmpl = (x: Word) => tildeHome(x.tmpl!, cfg).replace(/\0([A-Za-z_]\w*)\0/g, (m, n) => (n === ONE_NAME || n.startsWith(WAS) ? m : `\0${WAS}${n}\0`));
  return [w.text.slice(0, eq), ws.some((x) => x.unknown && (x.tmpl!.startsWith('\0') || /\0(__name)?\0/.test(x.tmpl!))) ? undefined : ws.map((x) => (x.unknown ? tmpl(x) : tildeHome(x.text, cfg).replace(/\0/g, '')))];
}

/** The words' texts, when none is unknown; a ~ after the = of an assignment expands too. */
function known(ws: Word[], cfg: TripwireConfig): string[] | undefined {
  if (ws.some((w) => w.unknown)) return undefined;
  return ws.map((w) => tildeHome(w.text, cfg).replace(/\0/g, ''));
}

function setVar(st: State, name: string, values: string[] | undefined) {
  st.vars.add(name);
  // After && or ||, the assignment may not run: the variable keeps its old values too (#468 S01-15).
  if (st.maybe && values && st.values.has(name)) values = [...new Set([...st.values.get(name)!, ...values])];
  // A value built up past any real path (A=$A$A …) counts as unknown.
  if (values === undefined || values.join('').length > 10_000) st.values.delete(name);
  else st.values.set(name, values);
}

/**
 * For a destructive write whose path can't be pinned down (a variable that isn't set in the command
 * or the turn's environment, a $(…), a relative path after a cd the tripwire lost track of): a block
 * when it could land in the live data dir, or null. The reason starts with the path as written.
 */
function blindWriteReason(word: Word, st: State, cfg: TripwireConfig, name: string): Verdict | null {
  for (const w of expand(word, st, cfg)) {
    const why = blindReason(w, st, cfg, name);
    if (why) return why;
  }
  return null;
}
function blindReason(w: Word, st: State, cfg: TripwireConfig, name: string): Verdict | null {
  if (w.text.startsWith('-') || /^[A-Za-z_]\w*=/.test(w.text)) return null;
  if (!w.unknown) {
    if ((st.cwd && !st.others?.some((d) => d === null || d === MORE)) || !w.text || isAbsolute(w.text) || w.text.startsWith('~')) return null;
    // Relative to a folder it lost track of: that folder may be the data dir itself, or a folder in it.
    const p = resolve(cfg.data, w.text);
    if (!w.text.split('/').includes('..') && !under(cfg.data, p) && (dirname(p) !== cfg.data || askable(p, name === 'sqlite3' ? '' : name, cfg))) return null;
    return hard(`${w.text} in a folder the tripwire lost track of (a cd to a variable or a $(…)): run from ${cfg.data}, the live data dir, it would hit the database. Use an absolute path. ${SCRATCH}`);
  }
  const tmpl = w.tmpl!;
  const lit = tmpl.slice(0, tmpl.indexOf('\0'));
  const cut = lit.lastIndexOf('/');
  // `$x/…` could be anywhere; `out-$x` and `$(basename $u).json` are in the current folder; `/a/b/$x` is in /a/b.
  const rest = tmpl.replaceAll(`\0${ONE_NAME}\0`, '');
  // A lone name may be `.` or `..`: a writer then lands one folder up, and a remover or find takes the folder itself.
  const oneName = !tmpl.includes('/') && !rest.includes('\0');
  const dots = oneName && /^\.*$/.test(rest);
  const here = !st.cwd || (dots && (REMOVERS.has(name) || name === 'find' || name === 'truncate')) ? [] : dots ? cwds(st).flatMap((d) => [d, dirname(d)]) : cwds(st);
  const dirs = cut >= 0 ? pathsOf({ text: lit.slice(0, cut) || '/', unknown: false }, st, cfg) : lit || oneName ? here : [];
  const unknowns = [...new Set([...tmpl.matchAll(/\0([A-Za-z_]\w*)?\0/g)].map((m) => (m[1] ? varShown(m[1]) : '$(…)')))].join(' and ');
  if (!dirs.length || dirs.some((d) => under(cfg.data, d) || under(databaseFolder(cfg.data) ?? cfg.data, d))) {
    // #1030: lead with what passes. Shell variables don't carry between Bash calls, so one set in an earlier call is empty here.
    return hard(
      `${shown(w)}: the tripwire can't tell what ${unknowns} holds, so this could reach ${cfg.data}, the live data dir (the database, its backups and every scheme's folders). Write the path out (\`$TMPDIR/x\`: the tripwire knows $TMPDIR), or bind it first in this same command: \`f=$TMPDIR/x\` or \`for f in a b\` (a variable from an earlier call is empty here, and one from $(…), read or a sourced file can't be followed).${/db\b|sqlite/i.test(w.text) || /^(cp|rsync|sqlite3)$/.test(name) ? ` ${SCRATCH}` : ''}`,
    );
  }
  for (const d of dirs) {
    const p = join(d, '…');
    const why = writeReason(p, cfg);
    if (why) return { reason: `${shown(w)}: ${why}`, ask: askable(p, name, cfg) };
  }
  return null;
}

/** Your scheme's folder, or a folder right in it (its repo, tickets, shared, tmp): rm takes every minion's work with it. */
function schemeFolder(p: string, cfg: TripwireConfig): boolean {
  const own = join(cfg.data, 'projects', String(cfg.project));
  // A glob as the last part (`tickets/*`, `tmp/9*`) takes that much of its folder (#468 S01-13).
  if (/[*?[]/.test(basename(p)) && schemeFolder(dirname(p), cfg)) return true;
  return p === own || (under(p, own) && !p.slice(own.length + 1).includes('/'));
}

/** A whole folder of a machine's owner (Build 7 T8, /host/<name> in a marked minion's container), /host itself, or all of one's entries (`/host/docs/*`). */
function hostFolder(p: string): boolean {
  return p === '/host' || dirname(p) === '/host' || (/[*?[]/.test(basename(p)) && hostFolder(dirname(p)));
}

const ENV_WHY = 'Check one variable with `[ -n "$NAME" ] && echo set`, list the names alone with `env | cut -d= -f1`, or print a harmless one with `echo "$PATH"`: a turn\'s environment can hold its tokens.';
const ENV_ALL = `\`env\` with no command prints the whole environment, values and all. ${ENV_WHY}`;

/**
 * Why `export`, `declare`, `typeset`, `local` or `set` would print variables' values, or null. With no
 * name they list every variable (`export -p`, `declare -x`, bare `set`; zsh's bare `local` too), as `env` does;
 * `-p` prints the named ones, and so does zsh's `typeset NAME` with no flags, so a named token, a name the
 * tripwire can't read, or a `-m` pattern is refused too. `declare -f` and `-F` list functions, not variables.
 */
function envDump(name: string, args: Word[]): string | null {
  const cmd = [name, ...args.map(shown)].join(' ');
  // `local -` saves the shell's options (bash); it prints nothing.
  if (args.some((w) => w.text === '-')) return null;
  const flags = args
    .filter((w) => /^[-+]/.test(w.text))
    .map((w) => w.text)
    .join('');
  const names = args.filter((w) => !/^[-+]/.test(w.text));
  if (/[fF]/.test(flags)) return null;
  if (!names.length) return `\`${cmd}\` with no name prints every variable, values and all. ${ENV_WHY}`;
  const prints = /[pm]/.test(flags) || (!flags && (name === 'declare' || name === 'typeset'));
  if (!prints) return null;
  // A word with = in it assigns (`declare "$k=$v"`), whatever its variables hold.
  const read = names.filter((w) => !(w.tmpl ?? w.text).includes('='));
  const risky = read.find((w) => w.unknown || SECRET_VAR.test(w.text) || GH_VARS.test(w.text) || (/m/.test(flags) && /[*?[]/.test(w.text)));
  return risky ? `\`${cmd}\` would print ${risky.unknown ? "a variable the tripwire can't read" : risky.text}, which may hold a token. ${ENV_WHY}` : null;
}

/** A filter that keeps only the names of `env`'s NAME=value lines: `cut -d= -f1`, `awk -F= '{print $1}'`, `sed 's/=.*/ /'` (#485). */;
function namesOnly(ws: string[]): boolean {
  const [name, ...a] = ws;
  const opts = a.join(' ').replace(/\s+/g, ' ');
  if (name === 'cut') return /^(-d ?=|--delimiter==) (-f ?1|--fields=1)$|^(-f ?1|--fields=1) (-d ?=|--delimiter==)$/.test(opts);
  if (name === 'awk') return /^-F ?= \{ ?print \$1;? ?\}$/.test(opts);
  if (name === 'sed') return /^(-e )?s\/=\.\*\/\/$/.test(opts);
  return false;
}

/**
 * Why a sqlite3 call on the live data is blocked, or null: state.db (every minion's session) opened
 * writable, or SQL that reads the credentials or stored_secrets table (linked accounts, saved secrets), a whole-file `.dump` included.
 */
function sqliteReason(args: Word[], st: State, cfg: TripwireConfig): string | null {
  const a = args.map((w) => w.text);
  const [db, ...sql] = sqliteOperands(args);
  if (!db) return null;
  const file = db.text.startsWith('file:') ? { ...db, text: db.text.slice(5).replace(/\?.*$/, '') } : db;
  // The turn's own scheme folder (its worktrees, TMPDIRs) holds the scheme's own databases, not the live
  // ones (#468 S01-5); where a symlink or glob there leads still counts.
  const own = join(cfg.data, 'projects', String(cfg.project));
  const p = pathsOf(file, st, cfg)
    .map((x) => livePath(x, cfg.data))
    .find((x) => under(x, cfg.data) && !under(x, own) && !(cfg.copies && under(x, cfg.copies)));
  if (!p) return null;
  const readonly = a.some((t) => t === '-readonly' || t === '--readonly' || t.includes('mode=ro'));
  if (/^state\b/.test(basename(p)) && !readonly) return `${basename(p)} holds every minion's Claude session. Open it with \`sqlite3 -readonly\`.`;
  if (!sqlShown(args)) return 'SQL piped in, from a heredoc or read from a file can\'t be checked for the credentials table. Pass it as an argument instead, several statements in one quoted string or one argument each: `sqlite3 -readonly <db> "select …; select …"`.';
  const shown = [...sql, ...args.filter((_, k) => /^--?cmd$/.test(a[k - 1] ?? ''))].map((w) => w.text);
  if (shown.some((t) => /\b(credentials|stored_secrets)\b/i.test(t) || /^\s*\.dump\s*$/m.test(t))) return "The credentials and stored_secrets tables hold people's linked accounts and saved secrets; nothing here needs to read them. Name the tables you need (`.dump tickets`, or `.schema` for every table's columns).";
  return null;
}

/** Whether a sqlite3 call's SQL is all in the command, rather than on stdin or in a file it reads. */
function sqlShown(args: Word[]): boolean {
  const plain = args.filter((w) => !w.text.startsWith('-'));
  return plain.length > 1 && !args.some((w) => /^\s*\.(read|restore|import|load|shell|system)\b/m.test(w.text));
}

function gitReason(args: Word[], st: State, cfg: TripwireConfig, assigned: Map<string, string[] | undefined>): Verdict | null {
  let dirs = [st.cwd, ...(st.others ?? [])];
  // A git folder or work tree named on the side, by option or variable: git writes there, not where -C leads (#2919).
  const named = (name: string): Word[] => {
    if (!assigned.has(name) && !st.vars.has(name) && valueOf(name, st, cfg) === undefined) return [];
    const vals = assigned.has(name) ? assigned.get(name) : valueOf(name, st, cfg);
    return vals?.map((v) => ({ text: v, unknown: v.includes('\0'), tmpl: v })) ?? [{ text: '', unknown: true }];
  };
  const gitDirs = named('GIT_DIR');
  const trees = named('GIT_WORK_TREE');
  let j = 0;
  for (; j < args.length; j++) {
    const t = args[j].text;
    const side = /^--(git-dir|work-tree)(=|$)/.exec(t);
    // git applies each -C in turn, a relative one inside the last.
    // After a cd it lost track of, both count: the folder named, and the words alone, as before.
    if (t === '-C') dirs = [...foldersOf(args[++j], dirs, st, cfg), ...dirs.filter((d) => d === null)];
    else if (side) (side[1] === 'git-dir' ? gitDirs : trees).push(side[2] ? args[j] : (args[++j] ?? { text: '', unknown: true }));
    else if (t === '-c' || t === '--namespace') j++;
    else if (!t.startsWith('-')) break;
  }
  const at = (ws: Word[]) => (ws.length ? ws.flatMap((w) => foldersOf(w, dirs, st, cfg)) : dirs);
  const sides = gitDirs.length || trees.length ? [...at(gitDirs), ...at(trees)] : [];
  const sub = args[j]?.text ?? '';
  const byHand = sharedRepoReason(sub, args.slice(j + 1), gitDirs.length ? at(gitDirs) : dirs, (w) => expand(w, st, cfg).flatMap((x) => (x.unknown ? [x] : braces(x.text).map((text) => ({ text, unknown: false })))), cfg, st.repo);
  if (byHand) return byHand;
  const rest = args.slice(j + 1).map((w) => w.text);
  const opts = rest.filter((t) => t.startsWith('-'));
  const plain = rest.filter((t) => !t.startsWith('-'));
  const listing =
    GIT_READ.has(sub) ||
    (/^diff-(tree|index|files)$/.test(sub) && !args.slice(j + 1).some((w) => expand(w, st, cfg).some((x) => x.text.includes('--o')))) ||
    // One name reads it; a second one, or -d, writes.
    (sub === 'symbolic-ref' && plain.length === 1 && /^[\w./@-]+$/.test(plain[0]) && !args.slice(j + 1).some((w) => w.unknown) && opts.every((t) => /^(-q|--quiet|--short|--(no-)?recurse)$/.test(t))) ||
    (sub === 'branch' && !opts.some((t) => /^-[a-zA-Z]*[dDmMcCf]|^--(delete|move|copy|force|set-upstream|unset-upstream|edit)/.test(t)) && (plain.length === 0 || opts.some((t) => ['-a', '-r', '-l', '--list', '--contains', '--merged', '--no-merged', '--points-at'].includes(t)))) ||
    (sub === 'tag' && (plain.length === 0 || opts.some((t) => t === '-l' || t === '--list' || t === '--contains'))) ||
    (sub === 'remote' && (plain.length === 0 || ['show', 'get-url'].includes(plain[0]))) ||
    (sub === 'stash' && ['list', 'show'].includes(rest[0])) ||
    (sub === 'worktree' && plain[0] === 'list') ||
    (sub === 'config' && opts.some((t) => ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(t))) ||
    (sub === 'reflog' && !['delete', 'expire'].includes(plain[0]));
  if (listing) return null;
  if ([...dirs, ...sides].includes(MORE)) return hard(`\`git ${sub}\` here is blocked: it reaches more folders than the 31 the tripwire follows in one call, or a range like {1..9} it doesn't expand, so uncommitted work in the rest could go unchecked. Name the folders, and split a longer list over several calls.`);
  // Until tools/deploy.sh exists, a fast-forward of the live checkout is how deploys happen.
  if ((sub === 'pull' || sub === 'merge') && rest.includes('--ff-only') && !hasDeployScript(cfg) && [...dirs, ...sides].every((d) => d && under(d, cfg.checkout))) return null;
  for (const dir of [...dirs, ...sides]) {
    const why = dir ? writeReason(dir, cfg) : null;
    if (why) return hard(`git ${sub} would change ${dir}. ${why}`);
  }
  // A commit or tag message is text, not a path (#468 S01-12).
  const message = textOperands('git', args.slice(j + 1));
  const targets =
    sub === 'clone'
      ? args
          .slice(j + 1)
          .filter((w) => !w.text.startsWith('-'))
          .slice(1)
      : args.slice(j + 1).filter((w) => !message.has(w));
  // Relative paths after -C are relative to that folder.
  for (const w of targets) {
    for (const p of dirs.flatMap((cwd) => pathsOf(w, { ...st, cwd, others: [] }, cfg))) {
      const r = writeReason(p, cfg);
      if (r) return hard(`git ${sub} would change ${p}. ${r}`);
    }
  }
  const committed = st.committed;
  const moved = st.moved;
  // Commit first, then move: the move's dirty check can't see what the commit will take.
  if (sub === 'commit') st.committed = true;
  // A reset after a rebase or merge in the same call runs on a HEAD the check can't see yet (not after an abort).
  if (['rebase', 'merge', 'pull'].includes(sub) && !rest.some((t) => /^--(abort|quit|skip)$/.test(t))) st.moved = true;
  const side = sides.length ? sideTreeReason(sub, args.slice(j + 1), sides, cfg) : null;
  if (side) return side;
  for (const dir of dirs) {
    const why = gitHabitReason(sub, args.slice(j + 1), dir, cfg, committed, moved, st.saves);
    if (why) return why;
  }
  return null;
}

function segmentReason(seg: Segment, st: State, cfg: TripwireConfig): Verdict | null {
  for (const r of seg.redirects) {
    if (r.op === '<<<' || r.op === '<<') continue;
    if (r.target.unknown && ENVIRON_HIDDEN.test(r.target.text)) return hard(`The redirect from ${r.target.text} is blocked. ${ENVIRON_WHY}`);
    // Appending (>>) can't wipe a file; the rest can.
    const blind = /^(<|>>|&>>)$/.test(r.op) ? null : blindWriteReason(r.target, st, cfg, '');
    if (blind) return { ...blind, reason: `The redirect to ${blind.reason}` };
    for (const p of pathsOf(r.target, st, cfg)) {
      const read = readReason(p, cfg);
      if (read) return hard(`The redirect to ${p} is blocked. ${read}`);
      const why = r.op === '<' ? null : writeReason(p, cfg);
      if (why && !noteSaved(p, r.target, '', [], st, cfg)) return { reason: `The redirect to ${p} is blocked. ${why}`, ask: askable(p, '', cfg) };
    }
  }
  const words = seg.words;
  const assigned = new Map<string, string[] | undefined>();
  let i = 0;
  // `env $VARS PORT=1 cmd`: an unknown word after env is most likely more assignments.
  const takeAssignments = (orUnknown = false) => {
    while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i].text) || (orUnknown && words[i].unknown))) assigned.set(...assignment(words[i++], st, cfg));
  };
  // `do f=…` and `then f=…`: an assignment right after a keyword sets its variable too, as one at the line's start does.
  while (i < words.length - 1 && KEYWORDS.has(words[i].text)) i++;
  // A branch or loop body may not run, or another branch may set the variable too: its values add to the old ones, as after && does.
  const inBranch = words.slice(0, i).some((w) => ['then', 'else', 'elif', 'do'].includes(w.text));
  takeAssignments();
  const ghSet = () => [...assigned.keys()].find((v) => GH_VARS.test(v));
  if (ghSet()) return hard(`Setting ${ghSet()} is blocked. ${GH_ENV_WHY}`);
  if (i === words.length) {
    const was = st.maybe;
    if (inBranch) st.maybe = true;
    for (const [name, value] of assigned) setVar(st, name, value);
    st.maybe = was;
    return null;
  }
  // Step over keywords and wrappers (env VAR=x, timeout 5m, nice -n 5, …) to the real command.
  let viaXargs = false;
  let flockShell = false;
  // systemd-run's --setenv=NAME=value (or -E) sets NAME for the command it runs (#485).
  const runEnv = new Set<string>();
  for (;;) {
    const name = basename(words[i]?.text ?? '');
    if (KEYWORDS.has(name)) i++;
    else if (WRAPPERS.has(name)) {
      if (name === 'xargs') viaXargs = true;
      // `command -v pkill` only looks the name up (#468 S01-14).
      if (name === 'command' && /^-[pvV]*[vV]/.test(words[i + 1]?.text ?? '')) return null;
      i++;
      while (i < words.length && words[i].text.startsWith('-')) {
        const opt = words[i++].text;
        if (name === 'systemd-run') {
          if (opt === '--') break;
          const env = /^(--setenv|-E)$/.test(opt) ? (words[i]?.text ?? '') : /^(--setenv=|-E)/.test(opt) ? opt.replace(/^(--setenv=|-E)/, '') : '';
          const m = /^([A-Za-z_]\w*)=/.exec(env);
          if (m) runEnv.add(m[1]);
          if (systemdRunValue(opt)) i++;
          continue;
        }
        if (name === 'env' && (/^(-u|--unset)$/.test(opt) ? GH_VARS.test(words[i]?.text ?? '') : GH_VARS.test(opt.replace(/^(-u|--unset=)/, '')))) return hard(`Unsetting ${opt.replace(/^(-u|--unset=?)/, '') || words[i].text} is blocked. ${GH_ENV_WHY}`);
        if (/^-(u|C|n|I|P|d|L|s|E|k|a)$|^--(unset|chdir|adjustment|signal|kill-after|arg-file|what|minutes)$/.test(opt)) i++;
        else if (name === 'flock' && /^(-w|--wait|--timeout|--conflict-exit-code)$/.test(opt)) i++;
      }
      // `flock <lock file> cmd …` and `flock <lock file> -c '…'` (#468 S01-15); `flock 9` locks a descriptor.
      if (name === 'flock' && i + 1 < words.length) {
        i++;
        if (/^(-c|--command)$/.test(words[i].text)) flockShell = true;
        if (flockShell) break;
      }
      takeAssignments(name === 'env');
      if (ghSet()) return hard(`Setting ${ghSet()} is blocked. ${GH_ENV_WHY}`);
      if (name === 'env' && i >= words.length) return hard(ENV_ALL);
      if (/^(timeout|nice|ionice|chrt)$/.test(name) && /^[\d.]+[smhd]?$/.test(words[i]?.text ?? '')) i++;
    } else break;
    if (i >= words.length) return null;
  }
  const cmd = words[i];
  // flock's -c string runs in sh, checked as `sh -c` is.
  const name = flockShell ? 'sh' : basename(cmd.text);
  const args = words.slice(flockShell ? i : i + 1);
  const vars = new Set([...st.vars, ...assigned.keys(), ...runEnv]);

  if (name === 'claude') {
    // Through known variables too (`a=ultrareview; claude "$a"`); a word it can't know might be the subcommand.
    const words = args.flatMap((w) => expand(w, st, cfg));
    if (words.some((w) => ULTRAREVIEW_ARG.test(w.text))) return hard(`\`claude ultrareview\` is blocked. ${ULTRAREVIEW_WHY}`);
    const blind = words.find((w) => w.unknown);
    if (blind) return hard(`\`claude\` with ${shown(blind)}, a word the tripwire can't read, is blocked: it could launch an ultra review. Write the arguments out. ${ULTRAREVIEW_WHY}`);
  }
  const dump = /^(export|declare|local|typeset)$/.test(name) || (name === 'set' && !args.length) ? envDump(name, args) : null;
  if (dump) return hard(dump);
  if (/^(export|declare|local|readonly|typeset|unset)$/.test(name)) {
    const gh = args.map((w) => w.text.split('=')[0]).find((v) => GH_VARS.test(v));
    if (gh) return hard(`${name === 'unset' ? 'Unsetting' : 'Setting'} ${gh} is blocked. ${GH_ENV_WHY}`);
  }
  if (name === 'export' || name === 'declare' || name === 'local' || name === 'readonly' || name === 'typeset') {
    for (const w of args) if (/^[A-Za-z_]\w*=/.test(w.text)) setVar(st, ...assignment(w, st, cfg));
    return null;
  }
  // Variables set from what the command reads or loops over: their values can't be known.
  if (name === 'for' || name === 'select') {
    // `for f in a b`: f takes each listed value, when they're all known.
    if (/^[A-Za-z_]\w*$/.test(args[0]?.text ?? ''))
      setVar(
        st,
        args[0].text,
        args[1]?.text === 'in'
          ? known(
              args.slice(2).flatMap((w) => expand(w, st, cfg)),
              cfg,
            )?.flatMap(braces)
          : undefined,
      );
  } else if (/^(read|mapfile|readarray|getopts)$/.test(name)) {
    const names = name === 'getopts' ? args.slice(1, 2) : args.filter((w, k) => !w.text.startsWith('-') && !/^-[a-zA-Z]*[pdnNtuaC]$/.test(args[k - 1]?.text ?? ''));
    for (const w of names) if (/^[A-Za-z_]\w*$/.test(w.text)) setVar(st, w.text, undefined);
    if (name === 'read' && !names.length) setVar(st, 'REPLY', undefined);
    return null;
  }
  if (name === 'cd' || name === 'pushd') {
    const to = args.find((w) => !w.text.startsWith('-') || w.text === '-');
    const all = !to ? [cfg.home] : to.text === '-' ? [null] : foldersOf(to, [st.cwd, ...(st.others ?? [])], st, cfg);
    st.cwd = all.find((d) => d !== null && d !== MORE) ?? null;
    st.others = all.filter((d) => d !== st.cwd);
    return null;
  }
  if (name === 'popd') {
    st.cwd = null;
    st.others = [];
    return null;
  }
  if (SHELLS.has(name) || name === 'eval') {
    const k = name === 'eval' ? -1 : args.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w.text));
    // A shell with no script file reads its script from stdin: a heredoc or here-string shows it.
    const stdin = seg.redirects.filter((r) => r.op === '<<' || r.op === '<<<').map((r) => r.target);
    const script = name === 'eval' ? args : k >= 0 && args[k + 1] ? [args[k + 1]] : args.every((w) => w.text.startsWith('-')) && stdin.length ? stdin.slice(-1) : null;
    if (script) {
      // What the inner shell gets: the words with the variables we know filled in, the rest left for it to expand.
      const text = (w: Word) => (w.unknown ? w.tmpl!.replace(/\0([A-Za-z_]\w*)\0/g, '${$1}').replace(/\0\0/g, '${__unknown}') : w.text);
      const all = script.reduce((all, w, k) => all.flatMap((s) => expand(w, st, cfg).map((x) => `${s}${k ? ' ' : ''}${text(x)}`)).slice(0, 65), ['']);
      // From 32, the script as written too: its git calls then meet the variable's own values, too many to follow.
      const scripts = all.length < 32 ? all : [...all.slice(0, 64), script.map(text).join(' ')];
      for (const inner of scripts) {
        // `DATA_DIR=… PORT=… bash -c '…'`: the shell starts with the variables set before it (#468 S01-11).
        // Its $1…$9 are its own words, not those of a function it sits in.
        const values = new Map(st.values);
        if (name !== 'eval') for (let n = 1; n <= 9; n++) values.delete(`__${n}`);
        const why = commandReason(inner, { cwd: st.cwd, others: st.others, vars: new Set([...vars, '__unknown', ...(name === 'eval' ? [] : ['__1', '__2', '__3', '__4', '__5', '__6', '__7', '__8', '__9'])]), values, saves: st.saves, repo: st.repo }, cfg);
        if (why) return why;
      }
      return null;
    }
  }
  if (REMOTE.has(name)) return null;
  // `ps e`, `ps aux e`, `ps auxe`: BSD-style e prints each process's environment. A word after -o, -C,
  // -u and the like is that option's value.
  const bsdE = (w: Word, k: number) => /^[a-zA-Z]*e[a-zA-Z]*$/.test(w.text) && !/^-[a-zA-Z]*[oOpCuUgGtq]$|^--\w+$|^[a-zA-Z]*[oOpUt]$/.test(args[k - 1]?.text ?? '');
  if (name === 'ps' && args.some(bsdE)) return hard(`This \`ps\` prints processes' environments. ${ENVIRON_WHY}`);
  const sub = args.filter((w) => !w.text.startsWith('-')).map((w) => w.text);
  if (name === 'gh' && sub[0] === 'auth' && /^(login|logout|refresh|switch)$/.test(sub[1] ?? '')) return hard(`\`gh auth ${sub[1]}\` would change which GitHub login gh uses. ${GH_ENV_WHY}`);
  // Every turn, Citadel, its contraptions and other people's dev servers run as the one account, so a
  // pattern kill reaches them all: on 2026-11-03 a turn's `pkill -f app/dev/dev.ts` killed two minions'
  // shells (#299; what took Citadel down was a kill fed by grep, see listingKill).
  if (name === 'pkill' || name === 'killall') return hard(`\`${name}\` kills by name across the whole account: other minions' shells and dev servers, Citadel and its contraptions. ${STOP_BY_PID} Check that a pid you didn't start is yours with \`readlink /proc/<pid>/cwd\`.`);
  if (name === 'printenv') return hard(`\`printenv\` prints the environment. ${ENV_WHY}`);
  // Anywhere among the plain words: an option's value (`--model haiku`) comes before the subcommand.
  const print = args.some((w) => w.text === '-p' || w.text === '--print');
  if (name === 'claude' && (sub.includes('setup-token') || sub.includes('/login') || sub.some((t, k) => t === 'auth' && sub[k + 1] === 'login') || (sub[0] === 'login' && !print))) {
    return hard('Signing Claude in from a turn would make or replace a login token. People sign in themselves, in their own terminal.');
  }
  if (NETWORK.has(name) && args.some((w) => RUNNER_API.test(w.text) || /(citadel|claude)-runner[^/\s]*\.sock/.test(w.text))) return hard("A runner's socket and its endpoints in Citadel's API are for the runner and Citadel; a turn never pairs, connects or sends as one.");
  if (name === 'podman' || name === 'docker') {
    // unshare enters podman's user namespace, where every container's files (and sign-in) are open.
    if (sub[0] === 'unshare') return hard(`\`${name} unshare\` opens podman's storage, which holds every person's Claude container and sign-in. ${CLAUDE_CONTAINERS_WHY}`);
    if (args.some((w) => /citadel-claude/.test(w.text))) return hard(`That \`${name}\` call reaches a person's Claude container or volume. ${CLAUDE_CONTAINERS_WHY}`);
    const all = args.some((w) => /^(-l|--latest|--all|-[a-zA-Z]*a[a-zA-Z]*)$/.test(w.text));
    if ((all && (PODMAN_ALL.test(sub[0] ?? '') || sub[0] === 'exec' || (sub[0] === 'container' && PODMAN_ALL.test(sub[1] ?? '')) || (sub[0] === 'volume' && sub[1] === 'rm'))) || (sub[0] === 'system' && /^(prune|reset|migrate|renumber)$/.test(sub[1] ?? '')) || (sub[0] === 'volume' && sub[1] === 'prune')) {
      return hard(`That \`${name}\` call takes every container or volume at once, people's Claude ones included. ${CLAUDE_CONTAINERS_WHY}`);
    }
  }
  if (name === 'sqlite3') {
    const why = sqliteReason(args, st, cfg);
    if (why) return hard(why);
  }
  if (name === 'gh' && sub[0] === 'auth' && (sub[1] === 'token' || (sub[1] === 'status' && args.some((w) => /^(-t|--show-token)$/.test(w.text))))) return hard(`\`gh auth\` would print the token. ${GH_TOKEN_WHY}`);

  const recursive = name === 'rg' || name === 'ag' || args.some((w) => /^-[a-zA-Z]*[rR]|^--recursive$|^--dereference-recursive$|^--directories=recurse$/.test(w.text));
  if (SEARCHERS.has(name) && recursive) {
    const roots = searchRoots(args);
    const paths = roots.length ? roots.flatMap((w) => pathsOf(w, st, cfg)) : cwds(st);
    for (const p of paths) {
      const secret = secretInside(p, cfg, follows(name, args));
      if (secret) return hard(`Searching ${p} would read ${secret}.${searchInstead(p, cfg)}`);
    }
    const env = cfg.envFiles && searchesEnv(name, args) ? (opensArchives(args) && paths.some((p) => cfg.envFiles!.some((r) => under(p, r) || under(r, p))) ? 'archives it would open' : envBelow(paths, cfg, follows(name, args), excludedDirs(name, args))) : null;
    if (env) {
      const p = paths.length === 1 ? paths[0] : 'there';
      return hard(`Searching ${p} could print .env files (${env}). ${ENV_FILE_WHY} Leave them out: \`--exclude='.env*'\` for grep, or let rg skip hidden files.`);
    }
  }
  const text = textOperands(name, args);
  for (const w of METADATA.has(name) ? [] : args.filter((x) => !text.has(x))) {
    if (w.unknown && ENVIRON_HIDDEN.test(w.text)) return hard(`Reading ${w.text.replace('//', '/<pid>/')} is blocked. ${ENVIRON_WHY}`);
    for (const p of pathsOf(w, st, cfg)) {
      const why = readReason(p, cfg);
      if (why) return hard(`Reading ${p} is blocked. ${why}`);
    }
  }

  // --now restarts even when that cuts off running turns (ones not in a unit of their own): a person's call.
  // `cd tools && ./deploy.sh` too, and a deploy.sh in a folder the tripwire lost track of (#468 S01-15).
  const isDeploy = (w: Word) => /(^|\/)tools\/deploy\.sh$/.test(w.text) || (basename(w.text) === 'deploy.sh' && ((!st.cwd && !isAbsolute(w.text)) || pathsOf(w, st, cfg).some((p) => p.endsWith('/tools/deploy.sh'))));
  const deployCall = words.findIndex((w, k) => k >= i && isDeploy(w));
  if (deployCall >= 0 && words.slice(deployCall + 1).some((w) => w.text === '--now')) {
    return { reason: '`tools/deploy.sh --now` restarts the server even if that cuts off running turns. Run plain tools/deploy.sh unless a person has said to force it.', ask: true };
  }
  // The deploy script is the sanctioned way to touch the live checkout and restart the service: running
  // it (itself, through systemd-run, or as a shell's script) is fine, naming it to rm, cp or git is not (#468 S01-2).
  const deploy = join(cfg.checkout, 'tools/deploy.sh');
  const fromOperand = (ws: Word[]) =>
    ws.slice(
      Math.max(
        0,
        ws.findIndex((w) => !w.text.startsWith('-')),
      ),
    );
  let run = [cmd, ...args];
  if (run[0] && SHELLS.has(basename(run[0].text))) run = fromOperand(run.slice(1));
  if (run[0] && !run[0].text.startsWith('-') && pathsOf(run[0], { ...st, others: [] }, cfg).includes(deploy)) return null;

  // A command that only prints or searches its words (`echo systemctl …`) doesn't run it (#468 S01-12).
  const sysctl = PRINTERS.test(name) || SEARCHERS.has(name) ? -1 : words.findIndex((w, k) => k >= i && basename(w.text) === 'systemctl');
  if (sysctl >= 0) {
    // An option's value isn't the verb (`-s KILL kill`), and a unit may be a glob (`'claude-coordinator*'`; #468 S01-15).
    const rest = words.slice(sysctl + 1).map((w) => w.text);
    const plain = rest.filter((t, k) => !t.startsWith('-') && !/^-[stHMpPon]$|^--(signal|type|host|machine|property|output|lines|state|kill-whom|kill-value|what|job-mode|root|image|when|timestamp|message|drop-in|preset-mode|check-inhibitors)$/.test(rest[k - 1] ?? ''));
    const [verb, ...units] = plain;
    const appUnit = (u: string) => APP_UNITS.test(u) || (/[*?[]/.test(u) && APP_UNIT_NAMES.some((n) => globRe(u).test(n) || globRe(u).test(`${n}.service`)));
    if (STOP_VERBS.has(verb) && units.some(appUnit)) {
      return hard(
        `systemctl ${verb} of ${units.join(' ')} is blocked: it cuts off every running turn (or the shared Godot editor, or a person's Claude container and their turns). Deploy with ${hasDeployScript(cfg) ? 'tools/deploy.sh, which restarts without stopping running turns' : 'the cc-restart-when-idle unit'}, or ask a person.`,
      );
    }
    // `systemctl edit` opens an editor, which would hang a headless turn.
    if (UNIT_FILE_VERBS.has(verb)) return { reason: `systemctl ${verb} changes the box's unit files. Put units in the repo (deploy/) and ask Cara to install them.`, ask: verb !== 'edit' };
    if (sysctl === i) return null;
  }

  // Anywhere among the words, since a prefix the tripwire doesn't know may run it (`npx tsx`, `taskset -c 0 node`), but
  // not in a command that only reads or searches them (`grep -n node src/server.ts`, `git log -S node -- server.ts`; #1317).
  const reader = SEARCHERS.has(name) || PRINTERS.test(name) || READERS.test(name);
  const runner = reader ? -1 : words.findIndex((w, k) => k >= i && /^(node|tsx|bun|deno|ts-node)$/.test(basename(w.text)));
  const npmStart = /^(npm|pnpm|yarn)$/.test(name) && (args[0]?.text === 'start' || (args[0]?.text === 'run' && args[1]?.text === 'start'));
  // The runner's own words: its options, their values (--import ./x.ts) and its script, not the script's arguments
  // (`node tools/count.ts src/server.ts`, #468 S01-11). With -e or -p there's no script file, so every word counts.
  // A word right after an option that may take a value may be that value, so the script may be the next one: both count.
  const runnerWords = (ws: Word[]): Word[] => {
    if (ws.some((w) => /^(-e|--eval|-p|--print)$/.test(w.text))) return ws;
    const script = ws.findIndex((w, k) => {
      const prev = ws[k - 1]?.text ?? '';
      return !w.text.startsWith('-') && /[./]/.test(w.text) && !(prev.startsWith('-') && !prev.includes('=') && !RUNNER_FLAG.test(prev));
    });
    return script < 0 ? ws : ws.slice(0, script + 1);
  };
  const own = runner >= 0 ? runnerWords(words.slice(runner + 1)) : [];
  const runsServer =
    (runner >= 0 && !own.some((w) => w.text === '--check' || w.text === '-c') && own.some((w) => basename(w.text) === 'server.ts' || /\b(import|require)\s*\(\s*['"`][^'"`]*server\.ts['"`]/.test(w.text))) ||
    (npmStart && !!st.cwd && existsSync(join(st.cwd, 'package.json')) && readFileSync(join(st.cwd, 'package.json'), 'utf8').includes('server.ts'));
  if (runsServer && !(vars.has('DATA_DIR') && vars.has('PORT'))) {
    return hard(
      'Running server.ts without both DATA_DIR and PORT set points it at the live database and port (its schema changes would run on live data). For a dev copy of Citadel, run `citadel-dev-copy start` (a copy of the live data, `--data empty` for none) and `citadel-dev-copy stop`. Otherwise use `DATA_DIR=$(mktemp -d) PORT=<free port> node server.ts` (copy the DB in if you need data), or `node --check server.ts` for a syntax check.',
    );
  }

  if (name === 'git') return gitReason(args, st, cfg, assigned);
  if (/^(ln|cp|rm)$/.test(name)) noteLink(name, args, (w) => pathsOf(w, st, cfg), st.repo);
  // xargs hands the command paths from stdin, which can't be read here.
  if (viaXargs && (REMOVERS.has(name) || name === 'truncate')) return hard(`\`xargs ${name}\` takes its paths from its input, so the tripwire can't tell whether they reach ${cfg.data}, the live data dir. Name the paths in the command, or use \`find <folder> … -delete\` on a folder outside it. ${SCRATCH}`);
  for (const w of writeTargets(name, args)) {
    if (name !== 'touch' && name !== 'mkdir' && !(name === 'tee' && args.some((x) => /^-[a-zA-Z]*a|^--append$/.test(x.text)))) {
      const blind = blindWriteReason(w, st, cfg, name);
      if (blind) return { ...blind, reason: `\`${name}\` on ${blind.reason}` };
    }
    for (const p of pathsOf(w, st, cfg)) {
      const why = writeReason(p, cfg);
      if (why && !(!viaXargs && noteSaved(p, w, name, args, st, cfg))) return { reason: `\`${name}\` would change ${p}. ${why}`, ask: askable(p, name === 'sqlite3' && !sqlShown(args) ? '' : name, cfg) };
      if ((REMOVERS.has(name) || name === 'find') && containsProtected(p, cfg)) return hard(`\`${name}\` on ${p} would take protected folders with it (the live checkout, data, config or keys). Name the exact path you mean.`);
      if ((REMOVERS.has(name) || name === 'find') && schemeFolder(p, cfg)) return hard(`\`${name}\` on ${p} would take a whole part of your scheme's folder with it (its main checkout, every minion's worktree, the shared folder or every TMPDIR). Name the exact path you mean, one level further down.`);
      if ((REMOVERS.has(name) || name === 'find') && hostFolder(p)) return hard(`\`${name}\` on ${p} would take a whole folder of its owner's PC with it, and Citadel can't roll those back. Name the exact files you mean inside it.`);
    }
  }
  return null;
}

/** The command a segment runs and its arguments, past assignments, keywords and wrappers (`xargs -n1 kill` is kill). */
export function commandOf(seg: Segment): { name: string; args: Word[] } {
  const w = seg.words;
  let i = 0;
  for (let wrapped = false, lock = false, run = false; i < w.length; i++) {
    const t = w[i].text;
    if (basename(t) === 'command' && /^-[pvV]*[vV]/.test(w[i + 1]?.text ?? '')) return { name: '', args: [] };
    // flock's lock file (#468 S01-15).
    if (lock && !t.startsWith('-') && !/^[\d.]+$/.test(t)) lock = false;
    else if (WRAPPERS.has(basename(t))) (wrapped = true), (lock = basename(t) === 'flock'), (run = basename(t) === 'systemd-run');
    else if (run && systemdRunValue(w[i - 1].text)) continue;
    else if (w[i - 1]?.text === '--what' && basename(w[i - 2]?.text ?? '') === 'heavy-unit') continue;
    else if (!/^[A-Za-z_]\w*=/.test(t) && !KEYWORDS.has(t) && !(wrapped && (t.startsWith('-') || /^[\d.]+[smhd]?$/.test(t)))) break;
  }
  return { name: basename(w[i]?.text ?? ''), args: w.slice(i + 1) };
}

// What a whole listing lists (bits, so a pipe or variable can carry both).
const SOCKETS = 1;
const PROCESSES = 2;

/**
 * Every socket on the account, left for grep or awk to narrow down (ss with no port filter, netstat,
 * lsof -i with no port), or every process picked by a pattern (pgrep, ps without -p or a --ppid of your own): which, or 0.
 */
function wholeListing({ name, args }: { name: string; args: Word[] }, own: (w: Word | undefined) => boolean): number {
  if (name === 'netstat') return SOCKETS;
  if (name === 'ss') return args.some((w) => /\b([sd]port|src|dst)\b/.test(w.text)) ? 0 : SOCKETS;
  const inet = (t: string) => /^-[a-zA-Z]*i/.test(t);
  if (name === 'lsof') return args.some((w) => inet(w.text)) && !args.some((w, k) => w.text.includes(':') && (inet(w.text) || /^-[a-zA-Z]*i$/.test(args[k - 1]?.text ?? ''))) ? SOCKETS : 0;
  if (name === 'pgrep') return PROCESSES;
  if (name === 'ps') return args.some((w) => /^-[a-zA-Z]*[pq]$|^--(pid|quick-pid)\b/.test(w.text)) || ownChildren(args, own) ? 0 : PROCESSES;
  return 0;
}

/** The allowed ways to stop your own server, named in every kill-by-name refusal (Mandate #86's logs: 4 sessions retried); citadel-stop is the by-name one (#2497). */
const STOP_BY_PID =
  "To stop your own processes by name, run `citadel-stop <pattern>` (on every turn's PATH): it matches the pattern against command lines as `pkill -f` does but stops only yours (your turn's, its heavy commands', and ones working in your worktree or $TMPDIR), and leaves the rest running; `citadel-stop <pattern> --list` shows them first. Or stop your own server by its pid: `kill <pid>` with the pid it printed when it started (`citadel-dev-copy start` prints one, and `citadel-dev-copy stop` stops it), `$!` right after you start it in the background, or the pid `ss -ltnp 'sport = :<your port>'` shows for your own port, written out.";
const LISTING_KILL_WHY =
  'That `kill` takes its pids from the whole socket table narrowed by grep or awk, so a pattern that comes out empty or loose kills every server on the account: on 2026-11-03 `kill $(ss -ltnp | grep ":$P " …)` with an empty $P took Citadel and every contraption down for 7½ hours (#299). ' + STOP_BY_PID;
const PROCESS_KILL_WHY =
  "That `kill` takes its pids from a process listing (ps or pgrep) picked by a pattern, which is `pkill -f` spelled out: every turn, Citadel, its contraptions and other people's dev servers run as the one account, so it reaches them all (on 2026-11-03 `pkill -f app/dev/dev.ts` killed two minions' shells, #299). " +
  STOP_BY_PID +
  ' For what your own process started: `kill $(ps -o pid= --ppid $!)`, with `$!`, `$$` or `$(cat $TMPDIR/<name>.pid)` as the parent. To go through matches, check each one first: `[ "$(readlink /proc/$p/cwd)" = "$PWD" ] && kill $p`.';

/**
 * The functions a command defines (`f() { … }`, `function f() { … }`) whose every call it can see: run
 * by name as a command, and never named anywhere else (`export -f f`, `trap 'f' EXIT`, `eval "f x"`),
 * in a command whose every command word it can read (not `$g x`). Their bodies are checked at each call,
 * with the call's words as $1…$9 (#485); any other function's body is checked where it stands, with
 * $1…$9 unknown.
 */
function traceableFunctions(toks: Tok[]): Set<string> {
  const defined = new Map<string, number>();
  const called = new Set<string>();
  const named: string[] = [];
  let blind = false;
  let words: Word[] = [];
  toks.forEach((t, k) => {
    if (t.kind === 'word') return void words.push(t.word);
    if (t.kind === 'redir') return;
    const head = words.map((w) => w.text);
    const next = toks[k + 1];
    if (t.text === '(' && next?.kind === 'op' && next.text === ')' && words.length) {
      // Defined once: a second definition (in a subshell, after ||, in an if) may or may not have replaced the first.
      const plain = head.length === 1 || (head.length === 2 && head[0] === 'function');
      defined.set(head.at(-1)!, plain ? (defined.get(head.at(-1)!) ?? 0) + 1 : 2);
    } else if (words.length) {
      const c = commandOf({ words, redirects: [] });
      const at = words.length - c.args.length - 1;
      // A sourced file can call any function unseen.
      // `f=$1` alone is an assignment with no command, not an unknown command (#2695).
      if ((words[at]?.unknown && !(at === words.length - 1 && /^[A-Za-z_]\w*=/.test(words[at].text))) || c.name === '.' || c.name === 'source') blind = true;
      else if (c.name) called.add(c.name);
      named.push(...words.filter((w, j) => j !== at && !w.text.startsWith('-')).map((w) => w.tmpl ?? w.text));
    }
    words = [];
  });
  if (words.length) named.push(...words.map((w) => w.tmpl ?? w.text));
  const edge = '[\\s;&|(){}`\'"]';
  return new Set(
    blind
      ? []
      : [...defined]
          .filter(([, n]) => n === 1)
          .map(([f]) => f)
          .filter((f) => called.has(f) && /^[A-Za-z_][\w-]*$/.test(f) && !named.some((t) => new RegExp(`(^|${edge})${f}($|${edge})`).test(t))),
  );
}

/** Where the `}` that closes the body opened at toks[from - 1] is, or -1. */
function closingBrace(toks: Tok[], from: number): number {
  let depth = 1;
  for (let k = from; k < toks.length; k++) {
    const t = toks[k];
    if (t.kind !== 'word' || t.word.unknown) continue;
    if (t.word.text === '{') depth++;
    else if (t.word.text === '}' && --depth === 0) return k;
  }
  return -1;
}

/** Why this Bash command is blocked, or null. One hard-blocked part makes the whole command a hard block. */
export function commandReason(command: string, st: State, cfg: TripwireConfig): Verdict | null {
  // Open parens: the folder and variables before each, and for a $( … ), the command it sits in, to pick up after it.
  const stack: { cwd: string | null; others?: (string | null)[]; vars: Set<string>; values: Map<string, string[]>; outer?: Segment; redir: string | null; listed: number; anyListed: number }[] = [];
  let seg: Segment = { words: [], redirects: [] };
  let redir: string | null = null;
  let asked: Verdict | null = null;
  // A kill whose pids come from a whole listing (SOCKETS, PROCESSES): through a pipe (`| xargs kill`,
  // `| while read p`), a $( … ) it sits in, or a variable set from one. `listed`: this pipeline so far;
  // `anyListed`: this paren level. A variable from a process listing may be killed once the command has
  // checked that pid on its own (a word with /proc/$p/ in it, `[ "$(readlink /proc/$p/cwd)" = "$PWD" ]`).
  // shortcut: misses a kill inside `xargs sh -c '…'`, a listing saved to a file or read through <( … ), and
  // a tainted variable echoed into xargs; takes any /proc/$p/ word before the kill as its check, whether
  // or not the kill depends on it. Widen or tighten it if a turn trips over one of those.
  const fed = new Map<Segment, number>();
  const tainted = new Map<string, number>();
  const checked = new Set<string>();
  let listed = 0;
  let anyListed = 0;
  let prevOp = '';
  const pids = ownPids(cfg, (path) => {
    const w = lex(path, cfg.home)[0];
    return w?.kind === 'word' && !expand(w.word, st, cfg).some((x) => x.unknown) ? pathsOf(w.word, st, cfg) : [];
  });
  const listingKill = (s: Segment): Verdict | null => {
    const c = commandOf(s);
    const from = listed | (fed.get(s) ?? 0);
    for (const v of tainted.keys()) if (s.words.some((w) => w.tmpl?.includes(`/proc/\0${v}\0/`))) checked.add(v);
    if (c.name === 'kill') {
      let kinds = from;
      for (const w of c.args) if (w.unknown) for (const [v, k] of tainted) if (w.tmpl!.includes(`\0${v}\0`)) kinds |= checked.has(v) ? k & SOCKETS : k;
      if (kinds & SOCKETS) return hard(LISTING_KILL_WHY);
      if (kinds & PROCESSES) return hard(PROCESS_KILL_WHY);
    }
    if (from) {
      const names = !c.name ? s.words.map((w) => w.text.split('=')[0]) : c.name === 'for' ? c.args.slice(0, 1).map((w) => w.text) : c.name === 'read' ? c.args.filter((w) => !w.text.startsWith('-')).map((w) => w.text) : [];
      for (const n of names) tainted.set(n, (tainted.get(n) ?? 0) | from), checked.delete(n);
    } else if (!c.name) for (const w of s.words) tainted.delete(w.text.split('=')[0]);
    pids.note(c.name, s.words.slice(s.words.findIndex((w) => !KEYWORDS.has(w.text))));
    const kind = wholeListing(c, pids.has) | (fed.get(s) ?? 0);
    listed |= kind;
    anyListed |= kind;
    return null;
  };
  // A function every call of which shows is checked at each call: its body is spliced in after the
  // call, between a bind of $1…$9 to the call's words and an unbind (#485).
  type Step = Tok | { kind: 'bind'; name: string; args: Word[] | null } | { kind: 'unbind' };
  // A command that defines its own basename can't count on $(basename …) being one name.
  const own = /(^|[\s;&|({])(function\s+)?basename\s*\(|alias\s+basename=/.test(command);
  const toks: Step[] = [...lex(command, cfg.home), { kind: 'op' as const, text: ';' }].map((t): Step => (own && t.kind === 'word' && t.word.tmpl?.includes(`\0${ONE_NAME}\0`) ? { kind: 'word' as const, word: { ...t.word, tmpl: t.word.tmpl.replaceAll(`\0${ONE_NAME}\0`, '\0\0') } } : t));
  const traceable = traceableFunctions(toks as Tok[]);
  const funcs = new Map<string, Step[]>();
  const calls = new WeakSet<Step>();
  const binds: { name: string; saved: [string, boolean, string[] | undefined][] }[] = [];
  let spliced = 0;
  for (let k = 0; k < toks.length; k++) {
    const tok = toks[k];
    if (tok.kind === 'bind') {
      // Every word is read before any is bound: `g "$2" "$1"` inside f reads f's own. From a word bash may
      // split, glob, brace-expand or drop when empty, the words after it land at other numbers: unknown.
      let moved = false;
      const values = Array.from({ length: 9 }, (_, n) => {
        const a = tok.args?.[n];
        const v = a && !moved ? known(expand(a, st, cfg), cfg) : undefined;
        if (!v || /[*?[{]/.test(a!.text) || (a!.tmpl && v.some((x) => !x || /[\s*?[{]/.test(x)))) return void (moved = true);
        return v;
      });
      const saved: [string, boolean, string[] | undefined][] = [];
      values.forEach((v, n) => {
        saved.push([`__${n + 1}`, st.vars.has(`__${n + 1}`), st.values.get(`__${n + 1}`)]);
        // A missing word stays unknown: `${1:-<path>}` would take its default.
        setVar(st, `__${n + 1}`, v);
      });
      binds.push({ name: tok.name, saved });
      continue;
    }
    if (tok.kind === 'unbind') {
      for (const [v, had, values] of binds.pop()?.saved ?? []) {
        if (values) st.values.set(v, values);
        else st.values.delete(v);
        if (!had) st.vars.delete(v);
      }
      continue;
    }
    const head = seg.words.map((w) => w.text);
    if (tok.kind === 'op' && tok.text === '(' && (head.length === 1 || (head.length === 2 && head[0] === 'function')) && traceable.has(head.at(-1)!) && !seg.redirects.length && !redir) {
      const next = toks[k + 1];
      const brace = toks[k + 2];
      const end = next?.kind === 'op' && next.text === ')' && brace?.kind === 'word' && brace.word.text === '{' ? closingBrace(toks as Tok[], k + 3) : -1;
      const body = end > 0 ? toks.slice(k + 3, end) : [];
      // A body that moves its arguments (shift, set --, getopts) or scopes variables (local) is checked where it stands.
      if (end > 0 && !body.some((t) => t.kind === 'word' && /^(shift|set|getopts|local|declare|typeset|readonly)$/.test(t.word.text))) {
        funcs.set(head.at(-1)!, body);
        seg = { words: [], redirects: [] };
        k = end;
        continue;
      }
    }
    if (tok.kind === 'op' && tok.text !== '(' && !calls.has(tok) && seg.words.length) {
      const c = commandOf(seg);
      const body = funcs.get(c.name);
      // A call from inside its own body is checked once more with its words unknown, then no deeper.
      const depth = binds.filter((b) => b.name === c.name).length;
      if (body && depth < 2) {
        if (++spliced > 64) return hard(`This command calls \`${c.name}\` and its other functions more often than the tripwire follows (64 calls). Split it up, or write the calls out as plain commands.`);
        const end: Step = { kind: 'op', text: ';' };
        calls.add(end);
        toks.splice(k, 1, end, { kind: 'bind', name: c.name, args: depth ? null : c.args }, ...body, { kind: 'op', text: ';' }, { kind: 'unbind' }, tok);
        k--;
        continue;
      }
    }
    if (tok.kind === 'word') {
      if (redir) seg.redirects.push({ op: redir, target: tok.word });
      else seg.words.push(tok.word);
      redir = null;
    } else if (tok.kind === 'redir') redir = tok.op;
    else if (tok.text === '$(') {
      stack.push({ cwd: st.cwd, others: st.others, vars: new Set(st.vars), values: new Map(st.values), outer: seg, redir, listed, anyListed });
      seg = { words: [], redirects: [] };
      redir = null;
      prevOp = '';
      listed = anyListed = 0;
    } else {
      redir = null;
      st.maybe = prevOp === '&&' || prevOp === '||';
      let why = segmentReason(seg, st, cfg) ?? listingKill(seg);
      // `env | cut -d= -f1`: the names alone, to see whether a variable is set (#485).
      if (why?.reason === ENV_ALL && tok.text === '|' && !seg.redirects.length) {
        const next: string[] = [];
        for (let j = k + 1; toks[j]?.kind === 'word'; j++) next.push((toks[j] as { word: Word }).word.text);
        // A value with a line break would put its later lines through as names.
        if (namesOnly(next) && !Object.values(cfg.env ?? process.env).some((v) => v?.includes('\n'))) why = null;
      }
      st.maybe = false;
      prevOp = tok.text;
      seg = { words: [], redirects: [] };
      if (why && !why.ask) return why;
      asked ??= why;
      if (tok.text !== '|' && tok.text !== '|&' && tok.text !== '(') listed = 0;
      // A cd or a variable set inside ( … ) or $( … ) doesn't outlive it (#468 S01-1 review).
      // `ss -ltnp | ( grep x | xargs kill )`: the pipe carries on into the subshell.
      if (tok.text === '(') {
        stack.push({ cwd: st.cwd, others: st.others, vars: new Set(st.vars), values: new Map(st.values), redir: null, listed, anyListed });
        anyListed = 0;
      }
      if (tok.text === ')' && stack.length) {
        const open = stack.pop()!;
        const inner = anyListed;
        ({ cwd: st.cwd, others: st.others, vars: st.vars, values: st.values } = open);
        ({ listed, anyListed } = open);
        if (open.outer) {
          (seg = open.outer), (redir = open.redir);
          if (inner) fed.set(seg, (fed.get(seg) ?? 0) | inner);
        } else {
          listed |= inner;
          anyListed |= inner;
        }
      }
    }
  }
  return asked;
}

/** What tripwire reads of Claude Code's PreToolUse hook input: JSON from outside, so each field is checked where it is read. */
interface HookCall {
  tool_name?: unknown;
  cwd?: unknown;
  tool_input?: object | null;
}

/**
 * Why this tool call is stopped, or null. `input` is Claude Code's PreToolUse hook input. Only a Bash
 * call in a turn that can show cards may ask, and only with a description that explains it: the
 * card shows the description as the minion's reason.
 */
export function tripwire(input: HookCall | null, cfg: TripwireConfig, saves?: Save[]): Verdict | null {
  const tool = String(input?.tool_name ?? '');
  const ti = (input?.tool_input ?? {}) as Record<string, unknown>;
  const cwd = typeof input?.cwd === 'string' ? input.cwd : null;
  if (tool === 'Bash') {
    const v = typeof ti.command === 'string' ? commandReason(ti.command, { cwd, vars: new Set(), values: new Map(), saves, repo: { from: [], on: [] } }, cfg) : null;
    if (!v?.ask) return v;
    if (!cfg.ask) return hard(v.reason);
    if (explanation(ti)) return v;
    return hard(`${v.reason} A person can approve this one call on a card, but only with an explanation: if the work really needs it, retry once with a Bash description of at least ${MIN_EXPLANATION} characters that says why (e.g. "Delete the DB copies Cara OK'd in #54").`);
  }
  if (tool === 'Skill') {
    const skill = String(ti.skill ?? '');
    if (/(^|:)ultrareview$/.test(skill) || (/(^|:)code-review$/.test(skill) && /(^|\s)ultra\b/.test(String(ti.args ?? '')))) return hard(`The ${skill} skill's ultra review is blocked. ${ULTRAREVIEW_WHY}`);
    return null;
  }
  // Glob with no path: an absolute pattern searches from its folder part (`~/.ssh/**` from ~/.ssh).
  const file = ti.file_path ?? ti.notebook_path ?? ti.path ?? (tool === 'Glob' && /^[/~]/.test(String(ti.pattern)) ? String(ti.pattern).replace(/\/[^/]*[*?[{].*$/, '') || '/' : undefined);
  if (typeof file !== 'string' || !file) return null;
  const st = { cwd, vars: new Set<string>(), values: new Map<string, string[]>(), repo: { from: [], on: [] } };
  const word = { text: file, unknown: false };
  const all = pathsOf(word, st, cfg);
  const p = all[0];
  if (!p) return null;
  // Where it really is counts too (#2609): a Gemini turn's HOME links its folders to the person's.
  const read = all.map((x) => readReason(x, cfg)).find(Boolean);
  if (read) return hard(`${tool} of ${p} is blocked. ${read}`);
  const secret = tool === 'Grep' ? all.map((x) => secretInside(x, cfg)).find(Boolean) : null;
  if (secret) return hard(`Grep of ${p} would read ${secret}.${searchInstead(p, cfg)}`);
  // The Grep tool searches hidden files; a `glob` that can't match .env keeps them out.
  const env = tool === 'Grep' && (typeof ti.glob !== 'string' || globCovers([ti.glob.replace(/^\*\*\//, '')], '.env') || globCovers([ti.glob.replace(/^\*\*\//, '')], '.env.local')) ? envBelow([p], cfg, false) : null;
  if (env) return hard(`Grep of ${p} could print .env files (${env}). ${ENV_FILE_WHY} Give it a \`glob\` such as "*.ts", or use grep with \`--exclude='.env*'\`.`);
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const why = writeReason(p, cfg);
    if (why && !all.every((x) => !writeReason(x, cfg) || noteSaved(x, word, '', [], st, cfg))) return hard(`${tool} of ${p} is blocked. ${why}`);
  }
  return null;
}

/** The minion's explanation for a Bash call (its description), if it is long enough to count. */
export function explanation(toolInput: { description?: unknown } | null | undefined): string | null {
  const d = typeof toolInput?.description === 'string' ? toolInput.description.trim() : '';
  return d.length >= MIN_EXPLANATION ? d : null;
}

/** A caught error's message. Its own, as src/thrown.ts isn't among the files a Codex turn gets (CODEX_FILES). */
const caught = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The hook's answer to one raw call and its config argument: what its process prints and how it exits (hook-run.ts runs it in one process with the others). */
export function tripwireResult(stdin: string, cfgArg: string): { stdout?: string; stderr?: string; code?: number } {
  // Fails open: a broken config or input lets the call through rather than wedging every turn.
  let v: Verdict | null = null;
  let cfg: TripwireConfig;
  // A file checkout or restore over uncommitted edits passes once its diff is saved (#1716): queued here, written below.
  const saves: Save[] = [];
  try {
    cfg = JSON.parse(cfgArg) as TripwireConfig;
    v = tripwire(JSON.parse(stdin), cfg, saves);
  } catch (err) {
    return { stderr: `[tripwire] skipped: ${caught(err)}\n` };
  }
  // Fails closed: a file checkout or restore over uncommitted edits passes only once its patches are written (#1716),
  // before an ask too, since approvals' card lets the same call through.
  let note = '';
  if (!v?.reason || v.ask) {
    try {
      if (saves.length) note = writeSaves(saves, cfg);
    } catch (err) {
      return { stderr: `[tripwire] This call would throw away uncommitted edits, and ${caught(err)}. Commit first (a WIP commit is fine).\n`, code: 2 };
    }
  }
  if (v?.ask) {
    // Claude Code sends this call to the turn's permission-prompt tool, which shows the card.
    return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `[tripwire] ${v.reason}` } }) };
  }
  if (v) return { stderr: `[tripwire] ${v.reason}\n[tripwire] This guard stops known accidents in Citadel (src/tripwire.ts). ${ASK}\n`, code: 2 };
  return note ? { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: note } }) } : {};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let stdin: string;
  try {
    stdin = readFileSync(0, 'utf8');
  } catch (err) {
    process.stderr.write(`[tripwire] skipped: ${caught(err)}\n`);
    process.exit(0);
  }
  const r = tripwireResult(stdin, process.argv[2]);
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.code) process.exit(r.code);
}
