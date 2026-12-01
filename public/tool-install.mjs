// The CI runner agent's CI tools (#2576; Cara, 2026-12-01: "We also need to fix our machine setup so it gets everything it
// needs automatically, without shell commands"): which of the tools a scheme can pick (src/ci-tools.ts) are on this Windows PC,
// and installing the ones Citadel asks for. Citadel asks by itself when the PC lends CI to a scheme whose picked tool it said it
// lacks (src/tool-install.ts), and when the PC's owner presses Install C++ Build Tools on the CI card (#2529). The agent runs as
// SYSTEM, so the installers need no UAC prompt and nobody has to be at the PC. Each installer fetches only its maker's own
// release, checked (Microsoft's signature; Godot's SHA-256), and is run from this folder: install-msvc.ps1, install-tools.ps1.
// Beside runner-agent.mjs, which imports it; it imports nothing of the agent's, so the agent passes in what it needs.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';

const LOOK_MS = 20_000;

/**
 * Whether MSVC's C++ tools are on this Windows PC (#2390): Rust's Windows builds link with its link.exe, and without it Git's
 * GNU `link` answers instead ("link: extra operand"). vswhere comes with every Visual Studio and Build Tools install since 2017.
 * link.exe alone isn't enough: it also needs the Windows SDK's libs, or the link fails with LNK1181 on dbghelp.lib (caras-laptop, a
 * Build Tools install half done), so a Windows 10/11 SDK with kernel32.lib and dbghelp.lib for x64 is looked for too.
 * Null when vswhere couldn't be run, so Citadel keeps the last word it had.
 * @param {(cmd: { command: string, args: string[] }, env: NodeJS.ProcessEnv, limitMs?: number) => Promise<{ code: number | null, output: string }>} run
 * @param {(dir: string) => string[]} [list] the SDK's version folders, for tests
 */
export async function msvcHere(run, env = process.env, exists = existsSync, list = (dir) => readdirSync(dir)) {
  const programs = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
  const vswhere = join(programs, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!exists(vswhere)) return false;
  const { code, output } = await run({ command: vswhere, args: ['-nologo', '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'] }, env, LOOK_MS);
  if (code !== 0) return null;
  if (output.trim() === '') return false;
  // The SDK can live off its default folder (another drive, a standalone install): its installer records where.
  const reg = await run({ command: 'reg', args: ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots', '/v', 'KitsRoot10', '/reg:32'] }, env, LOOK_MS);
  const recorded =
    reg.code === 0
      ? /KitsRoot10\s+REG_\w+\s+(.+)/
          .exec(reg.output)?.[1]
          .trim()
          .replace(/[\\/]+$/, '')
      : undefined;
  // A key left by an SDK since moved or removed mustn't hide one in the default folder.
  for (const root of new Set([recorded, join(programs, 'Windows Kits', '10')])) {
    const found = root ? sdkHere(join(root, 'Lib'), exists, list) : false;
    if (found !== false) return found;
  }
  return false;
}

/** Whether (null: can't tell) a Windows 10/11 SDK under `lib` (Windows Kits\10\Lib) has the x64 libs a Rust link needs (#2390). */
function sdkHere(lib, exists, list) {
  let versions;
  try {
    versions = list(lib);
  } catch (e) {
    // No Kits folder means no SDK; any other error (a locked folder) gives no word, as a vswhere failure does.
    return /** @type {{ code?: string }} */ (e).code === 'ENOENT' ? false : null;
  }
  // x64 libs: Rust's x86_64-pc-windows-msvc target. An arm64-only PC would read as no MSVC, costing only where jobs go.
  return versions.some((v) => ['kernel32.lib', 'dbghelp.lib'].every((f) => exists(join(lib, v, 'um', 'x64', f))));
}

/** Where install-tools.ps1 puts Godot: its folder, named as its release zip is. */
export const GODOT_EXE = 'C:\\Godot\\Godot_v4.7.2-stable_mono_win64\\Godot_v4.7.2-stable_mono_win64_console.exe';
/** The Windows CI pool's root (runner-agent.mjs poolDir), which only SYSTEM and Administrators can write. */
const POOL = 'C:\\citadel-pool';
const dotnetDir = (env = process.env) => win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'dotnet');

/**
 * Which of the CI tools a scheme can pick (src/ci-tools.ts, #2576) are on this Windows PC, beside MSVC's own look: the .NET 8
 * SDK (under Program Files, or a `dotnet` on SYSTEM's PATH), Godot 4.7.2 .NET (Citadel's folder, or any scheme's `GODOT=` in a
 * `.env` of the pool's that names that release or says it is, #2360), and a GPU (a display device that isn't Microsoft's own, as
 * gpu.ps1 finds a test box's partition). A tool it couldn't look for is left out, so Citadel keeps its last word.
 * @param {Parameters<typeof msvcHere>[0]} run
 * @param {(dir: string) => string[]} [list] a folder's names, for tests
 * @param {(file: string) => string} [read] a file's text, for tests
 */
export async function toolsHere(run, env = process.env, exists = existsSync, list = (dir) => readdirSync(dir), read = (file) => readFileSync(file, 'utf8')) {
  /** @type {Record<string, boolean>} */
  const found = {};
  const sdks = (() => {
    try {
      return list(win32.join(dotnetDir(env), 'sdk'));
    } catch {
      return [];
    }
  })();
  if (sdks.some((v) => v.startsWith('8.'))) found['dotnet-8'] = true;
  else {
    const r = await run({ command: 'dotnet', args: ['--list-sdks'] }, env, LOOK_MS);
    found['dotnet-8'] = r.code === 0 && r.output.split('\n').some((l) => l.trim().startsWith('8.'));
  }
  const named = [GODOT_EXE];
  try {
    for (const f of list(POOL).filter((n) => n.toLowerCase().endsWith('.env'))) {
      for (const line of read(win32.join(POOL, f)).split(/\r?\n/)) {
        const m = /^\s*GODOT\s*=\s*"?([^"]+?)"?\s*$/i.exec(line);
        if (m) named.push(m[1]);
      }
    }
  } catch {}
  let godot = false;
  for (const exe of new Set(named.filter((x) => exists(x)))) {
    if (/Godot_v4\.7\.2-stable_mono_/i.test(exe)) godot = true;
    else godot = /^4\.7\.2\.stable\.mono/m.test((await run({ command: exe, args: ['--version'] }, env, LOOK_MS)).output);
    if (godot) break;
  }
  found['godot-4.7.2-mono'] = godot;
  const gpu = await run({ command: powershell(env), args: ['-NoProfile', '-NonInteractive', '-Command', "@(Get-PnpDevice -Class Display -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -notlike 'Microsoft *' }).Count"] }, env, LOOK_MS);
  const count = Number(gpu.output.trim().split('\n').at(-1));
  if (gpu.code === 0 && Number.isInteger(count)) found.gpu = count > 0;
  return found;
}

const powershell = (env = process.env) => join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// ---- Citadel's lines in every slot's .env ----
// launch-slot.ps1 adds these to each one-job runner's .env before the scheme's own <repo>.env, so a scheme's own line wins
// and that file (seeded once from its standing runners, edited by hand after) is never written by the agent. Named with an
// @, which no GitHub repo name has, so it is never a scheme's file.
export const TOOLS_ENV = win32.join(POOL, '@tools.env');

/**
 * The lines for the tools found where install-tools.ps1 puts them: Delve's jobs read $GODOT (#2556), Godot .NET reads DOTNET_ROOT.
 * @param {(p: string) => boolean} [exists]
 */
export function toolsEnvLines(exists = existsSync, env = process.env) {
  return [exists(GODOT_EXE) && `GODOT=${GODOT_EXE}`, exists(win32.join(dotnetDir(env), 'dotnet.exe')) && `DOTNET_ROOT=${dotnetDir(env)}`].filter((l) => typeof l === 'string');
}

/**
 * Writes @tools.env when its lines changed (removes it when none are left); true when it wrote. Run on the tools look's clock
 * and after an install, so a tool installed by hand where Citadel puts it gets its line too.
 * @param {{ exists?: (p: string) => boolean, read?: (f: string) => string, write?: (f: string, text: string) => void, remove?: (f: string) => void, env?: NodeJS.ProcessEnv }} [io]
 */
export function writeToolsEnv({ exists = existsSync, read = (f) => readFileSync(f, 'utf8'), write = (f, t) => (mkdirSync(POOL, { recursive: true }), writeFileSync(f, t)), remove = (f) => rmSync(f, { force: true }), env = process.env } = {}) {
  const lines = toolsEnvLines(exists, env);
  const text = lines.length ? [`# Citadel's lines for every scheme's one-job runners on this PC (#2576): where the CI tools are. The runner agent rewrites it; a scheme's own <repo>.env wins.`, ...lines, ''].join('\r\n') : '';
  let was = '';
  try {
    was = read(TOOLS_ENV);
  } catch {}
  if (was === text) return false;
  if (text) write(TOOLS_ENV, text);
  else remove(TOOLS_ENV);
  return true;
}

// ---- Installing them when Citadel asks ----
// Citadel sends { tools_install: [ids] }; the agent runs each tool's installer in turn, outside the job lock, as they take
// minutes (MSVC 10 to 30) and CI goes on meanwhile. Done means the look finds them after, not only that the installer said so.
export const INSTALL_MS = 90 * 60_000;
export const INSTALL_BEAT_MS = 60_000;
export const INSTALLING = 'installing CI tools';
/** Each tool's installer and its arguments, in this folder. */
const INSTALLERS = { msvc: ['install-msvc.ps1'], 'dotnet-8': ['install-tools.ps1', '-Tool', 'dotnet-8'], 'godot-4.7.2-mono': ['install-tools.ps1', '-Tool', 'godot-4.7.2-mono'] };
const NAMES = { msvc: 'the C++ Build Tools', 'dotnet-8': 'the .NET 8 SDK', 'godot-4.7.2-mono': 'Godot 4.7.2 (.NET)' };
/** @param {string} id @returns {id is keyof typeof INSTALLERS} */
const installable = (id) => Object.hasOwn(INSTALLERS, id);

export class ToolInstall {
  /**
   * `look()` is the tools look after (msvc among them; one it couldn't make left out); `report(body)` tells Citadel where it
   * stands: { state: running | done | failed, since, tools, why?, found? }; `found(tools)` gives the sampler the new word.
   * @param {{ dir: string, os?: string, run: Parameters<typeof msvcHere>[0], redact?: (s: string) => string, look: () => Promise<Record<string, boolean>>, report: (body: object) => unknown, found?: (tools: Record<string, boolean>) => void, env?: () => unknown, now?: () => number, log?: (line: string) => void }} opts
   */
  constructor({ dir, os = process.platform === 'linux' ? 'linux' : 'windows', run, redact = (s) => s, look, report, found = () => {}, env = () => writeToolsEnv(), now = Date.now, log = () => {} }) {
    Object.assign(this, { dir, os, run, redact, look, report, found, env, now, log, last: null, beat: null });
  }

  get running() {
    return this.last?.state === 'running';
  }

  /** Sends the last state again: on each connect (a restarted Citadel forgot it) and every minute while it runs. */
  say() {
    if (this.last) void Promise.resolve(this.report(this.last)).catch(() => {});
  }

  /** Citadel's ask. A second while one runs is the same ask; resolves once the installs have ended. @param {unknown} asked */
  async start(asked) {
    if (this.running) return this.say();
    const since = this.now();
    const tools = [...new Set(Array.isArray(asked) ? asked : [])].filter((t) => typeof t === 'string' && installable(t));
    if (this.os !== 'windows') return this.end({ state: 'failed', since, tools, why: 'only a Windows runner agent installs CI tools' });
    if (!tools.length) return this.end({ state: 'failed', since, tools, why: 'none of the tools asked for is one this agent installs' });
    this.last = { state: 'running', since, tools };
    this.say();
    this.beat = setInterval(() => this.say(), INSTALL_BEAT_MS);
    this.beat.unref?.();
    const names = (/** @type {string[]} */ ids) => ids.map((t) => NAMES[t] ?? t).join(', ');
    this.log(`Installing ${names(tools)}, as Citadel asked.`);
    const failed = [];
    let restart = false;
    for (const t of tools) {
      const [file, ...args] = INSTALLERS[t];
      try {
        const { code, output } = await this.run({ command: powershell(), args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(this.dir, file), ...args] }, process.env, INSTALL_MS);
        const last = output.trim().split('\n').at(-1) ?? '';
        if (code === 3010) restart = true;
        else if (code !== 0) failed.push(`${NAMES[t]}: ${this.redact(/install-(?:msvc|tools): (.+)$/.exec(last)?.[1]?.trim() ?? (last || `exit ${code}`)).slice(0, 200)}`);
      } catch (err) {
        failed.push(`${NAMES[t]}: ${err.message}`);
      }
    }
    try {
      this.env();
    } catch (err) {
      this.log(`Couldn't write ${TOOLS_ENV}: ${err.message}`);
    }
    // The word that sends jobs here is the look's, at once rather than on its 10-minute clock.
    const found = await this.look().catch(() => ({}));
    if (Object.keys(found).length) this.found(found);
    const still = tools.filter((t) => found[t] !== true);
    if (!still.length) return this.end({ state: 'done', since, tools, found, ...(restart ? { why: 'a restart of the PC finishes it' } : {}) });
    const why = failed.length ? failed.join('; ') : restart ? `the installer wants the PC restarted before ${names(still)} can be found` : `the installer said done, but ${names(still)} still can't be found`;
    return this.end({ state: 'failed', since, tools, found, why: why.slice(0, 300) });
  }

  end(last) {
    clearInterval(this.beat);
    this.beat = null;
    this.last = { ...last, at: this.now() };
    this.log(`CI tools install: ${last.state}${last.why ? `: ${last.why}` : ''}`);
    this.say();
  }
}
