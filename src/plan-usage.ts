// Whose plan a turn runs on and each plan's usage: the server login's and each person's Claude windows (the top bar's
// meter, and a lifted limit freeing the turns waiting on it), and each person's Codex switch, windows and thread log.
// Why a person can't use Codex (codexWhy) stays in runner.ts, which launches turns with it.
// Moved out of runner.ts (#2045): it takes what it needs from the Runner as `PlanUsageDeps`.
import type { Project, Store, TicketFields } from './db.ts';
import { accountUsageKey, API_ACCOUNT } from './account-pick.ts';
import { codexSwitchKey, codexThreadKey, codexUsageKey, HANDOVER_MAX, type CodexThread, type CodexUsage } from './codex.ts';
import { geminiSwitchKey, geminiThreadKey, geminiUsageKey, type GeminiThread, type GeminiUsage } from './gemini.ts';
import { parseUsage } from './gemini-link.ts';
import type { LimitResume, Resumes } from './resumes.ts';
import { usageWindow, type CodexLimits, type CodexWindow, type QueuedMessage, type RateLimitInfo, type Usage } from './turn-messages.ts';
import { turnKey } from './turn-keys.ts';
import type { Broadcast, LiveTurn, TurnState } from './runner.ts';

/** The most of a minion's Codex log kept for the way back, as characters (twice what a hand-over carries). */
const CODEX_LOG_MAX = 2 * HANDOVER_MAX;

/** What plan usage needs from the Runner. The optional hooks are the Runner's own, which server.ts sets after it is made. */
/** The API-key overflow account as the usage bar shows it (#2487): dollars of a cap, not a %. */
export interface UsageApi {
  cap_usd: number;
  spent_usd: number;
  ready: boolean;
  last4: string;
}

export interface PlanUsageDeps {
  store: Store;
  turns: Map<number, LiveTurn>;
  resumes: () => Resumes;
  broadcast: Broadcast;
  codexWhy: (person: number | null) => string | null;
  geminiWhy: (person: number | null) => string | null;
  turnPerson: (ticket: TicketFields, project: Project, waiting: QueuedMessage[], resuming?: boolean) => number | null;
  limitCleared: (payer: number | null) => void;
  claudeAccounts: (person: number) => { inUse: number | null; why?: string; pinned?: number; api?: UsageApi; accounts: { n: number; label: string; same?: string; size?: number | null }[] } | null | undefined;
  onCleared: (person: number, account: number) => void;
}

export class PlanUsage {
  /** A person's Gemini usage report, when it's due (server.ts sets it: GeminiLink.readUsage). */
  readGemini?: (uid: number) => Promise<string | null>;
  private d: PlanUsageDeps;
  constructor(d: PlanUsageDeps) {
    this.d = d;
  }

  get usage(): Usage | null {
    return this.d.store.getSetting<Usage>('usage');
  }

  /** Whose plan a person's turns run on: null for the server login (its owner's turns run on the host), else their own. */
  payerOf(uid: number | null | undefined): number | null {
    return uid && !this.d.store.getUser(uid)?.server_login ? uid : null;
  }

  /** A plan as the minion's chip names it: payerOf's id, and whose it is (the server login's owner for it). */
  payerView(uid: number | null, user = (id: number) => this.d.store.getUser(id)): { id: number | null; name: string } | null {
    if (!uid) return null;
    const id = user(uid)?.server_login ? null : uid;
    const name = user(id ?? this.d.store.serverLoginOwner() ?? uid)?.name;
    return name ? { id, name } : null;
  }

  /** A turn is running with this Claude config folder now (#779: unlinking its account would end it on a 401). */
  turnIn(configDir: string): boolean {
    return [...this.d.turns.values()].some((t) => t.configDir === configDir);
  }

  /**
   * A person's own plan usage, for their top-bar meter: the server login's, or their container turns', of the
   * account in use. With several accounts (#779) it says which, and carries each account's.
   */
  usageOf(uid: number | null | undefined): (Usage & { account?: number; why?: string; pinned?: number; accounts?: { n: number; label: string; same?: string; size?: number | null; usage: Usage | null }[]; api?: UsageApi }) | null {
    const payer = this.payerOf(uid);
    const acc = uid ? this.d.claudeAccounts(uid) : null;
    // The API account (#2487) is overflow, not a plan: the bar shows the plans' meter, and its dollars ride beside it.
    const plan = acc?.inUse && acc.inUse !== API_ACCOUNT ? acc.inUse : (acc?.accounts[0]?.n ?? 1);
    const usage = this.d.store.getSetting<Usage>(accountUsageKey(payer, plan));
    const api = acc?.api ? { api: { cap_usd: acc.api.cap_usd, spent_usd: acc.api.spent_usd, ready: acc.api.ready, last4: acc.api.last4 } } : null;
    const onApi = acc?.inUse === API_ACCOUNT ? { account: API_ACCOUNT, ...(acc.why ? { why: acc.why } : {}) } : {};
    if (!acc || acc.accounts.length < 2) return api ? { ...(usage ?? { weekly: null, session: null, updatedAt: 0 }), ...onApi, ...api } : usage;
    // `account` is where a new or cold turn goes now, and `why` (#793): it has a 5-hour window with room, its week resets soonest, it's pinned, or every account is near full.
    return { ...(usage ?? { weekly: null, session: null, updatedAt: 0 }), account: acc.inUse ?? 1, ...(acc.why ? { why: acc.why } : {}), ...(acc.pinned ? { pinned: acc.pinned } : {}), accounts: acc.accounts.map((a) => ({ ...a, usage: this.d.store.getSetting<Usage>(accountUsageKey(payer, a.n)) })), ...api };
  }

  /** What the usage bar shows of a person's Codex: whether they can use it, the switch and its windows. */
  codexView(uid: number | null | undefined): { ready: boolean; why: string | null; on: boolean; usage: CodexUsage | null } | null {
    if (!uid) return null;
    const why = this.d.codexWhy(uid);
    return { ready: !why, why, on: !!this.d.store.getSetting<boolean>(codexSwitchKey(uid)), usage: this.d.store.getSetting<CodexUsage>(codexUsageKey(uid)) };
  }

  /**
   * "Enable Codex override" (#337). Switching on resumes the person's minions waiting out a usage
   * limit right away (on Codex now); returns why it can't, or null.
   */
  setCodexSwitch(uid: number, on: boolean): string | null {
    if (on) {
      const why = this.d.codexWhy(uid);
      if (why) return why;
      this.d.store.setSetting(codexSwitchKey(uid), true);
      // One at a time (Cara, 2026-12-01): Codex on turns Gemini off.
      if (this.d.store.getSetting<boolean>(geminiSwitchKey(uid))) {
        this.d.store.deleteSetting(geminiSwitchKey(uid));
        this.d.broadcast({ type: 'gemini', gemini: this.geminiView(uid), to: uid });
      }
    } else this.d.store.deleteSetting(codexSwitchKey(uid));
    this.d.broadcast({ type: 'codex', codex: this.codexView(uid), to: uid });
    if (on) this.resumeLimitWaits(uid);
    return null;
  }

  /** A person's limit waits, due now on the runner they just switched on (`codex` marks either: off Claude's limit), spaced limitGapMs apart like any limit resume. */
  private resumeLimitWaits(uid: number) {
    const mine = (w: LimitResume) => {
      const t = this.d.store.getTicket(w.ticket);
      const p = t && this.d.store.getProject(t.project_id);
      return !!p && this.d.turnPerson(t!, p, [], true) === uid;
    };
    const list = this.d.resumes().limit.all();
    if (list.some(mine)) this.d.resumes().saveLimits(list.map((w) => (mine(w) ? { ...w, at: Date.now(), tries: 0, codex: true as const } : w)));
  }

  /** What the usage bar shows of a person's Gemini (#2583): whether they can use it, the switch and its quotas. */
  geminiView(uid: number | null | undefined): { ready: boolean; why: string | null; on: boolean; usage: GeminiUsage | null } | null {
    if (!uid) return null;
    const why = this.d.geminiWhy(uid);
    return { ready: !why, why, on: !!this.d.store.getSetting<boolean>(geminiSwitchKey(uid)), usage: this.d.store.getSetting<GeminiUsage>(geminiUsageKey(uid)) };
  }

  /** The Gemini switch, as Codex's: on turns Codex's off (one at a time) and resumes the person's limit waits on Gemini; returns why it can't, or null. */
  setGeminiSwitch(uid: number, on: boolean): string | null {
    if (on) {
      const why = this.d.geminiWhy(uid);
      if (why) return why;
      this.d.store.setSetting(geminiSwitchKey(uid), true);
      if (this.d.store.getSetting<boolean>(codexSwitchKey(uid))) {
        this.d.store.deleteSetting(codexSwitchKey(uid));
        this.d.broadcast({ type: 'codex', codex: this.codexView(uid), to: uid });
      }
    } else this.d.store.deleteSetting(geminiSwitchKey(uid));
    this.d.broadcast({ type: 'gemini', gemini: this.geminiView(uid), to: uid });
    if (on) this.resumeLimitWaits(uid);
    return null;
  }

  /** Record a person's Gemini usage: a /usage report's quotas (text), and a turn's tokens. Either may be missing; the other is kept. */
  updateGeminiUsage(text: string | null, person: number | null, tokens?: unknown) {
    if (person === null) return;
    // A turn's tokens also re-read the quotas (`agy -p /usage`, at most every 5 minutes), as Codex's turns bring theirs.
    // shortcut: it can run beside the turn's own agy, sharing its token file; if that ever signs people out, read after the turn ends.
    if (tokens && this.readGemini)
      void this.readGemini(person).then(
        (t) => t && this.updateGeminiUsage(t, person),
        () => {},
      );
    const was = this.d.store.getSetting<GeminiUsage>(geminiUsageKey(person));
    const t = tokens as { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown } | undefined;
    const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    const quotas = text ? parseUsage(text).quotas : (was?.quotas ?? []);
    const tok = t ? { input: n(t.input_tokens), output: n(t.output_tokens), cacheRead: n(t.cache_read_input_tokens) } : (was?.tokens ?? null);
    this.d.store.setSetting(geminiUsageKey(person), { quotas, tokens: tok, updatedAt: Date.now() });
    this.d.broadcast({ type: 'gemini', gemini: this.geminiView(person), to: person });
  }

  /** Add a finished Gemini turn's log to its minion's Gemini thread. */
  keepGeminiLog(ticketId: number, log: string | null) {
    const t = this.d.store.getSetting<GeminiThread>(geminiThreadKey(ticketId));
    if (!t || !log) return;
    let all = t.log + log;
    if (all.length > CODEX_LOG_MAX) all = all.slice(all.indexOf('\n', all.length - CODEX_LOG_MAX) + 1);
    this.d.store.setSetting(geminiThreadKey(ticketId), { ...t, log: all });
  }

  /** Record a Codex turn's usage windows (account/rateLimits) as its person's, for their usage bar. */
  updateCodexUsage(l: unknown, person: number | null) {
    const w = (x: CodexWindow | null | undefined) => (x && typeof x.usedPercent === 'number' ? { usedPercent: x.usedPercent, windowDurationMins: typeof x.windowDurationMins === 'number' ? x.windowDurationMins : null, resetsAt: typeof x.resetsAt === 'number' ? x.resetsAt : null } : null);
    if (person === null || !l) return;
    this.d.store.setSetting(codexUsageKey(person), { primary: w((l as CodexLimits).primary), secondary: w((l as CodexLimits).secondary), updatedAt: Date.now() });
    this.d.broadcast({ type: 'codex', codex: this.codexView(person), to: person });
  }

  /** Add a finished Codex turn's log to its minion's Codex thread. */
  keepCodexLog(ticketId: number, log: string | null) {
    const t = this.d.store.getSetting<CodexThread>(codexThreadKey(ticketId));
    if (!t || !log) return;
    // Past what a hand-over can carry, the oldest turns go: fitLog would cut them to nothing anyway.
    let all = t.log + log;
    if (all.length > CODEX_LOG_MAX) all = all.slice(all.indexOf('\n', all.length - CODEX_LOG_MAX) + 1);
    this.d.store.setSetting(codexThreadKey(ticketId), { ...t, log: all });
  }

  /** Record a turn's plan usage: the server login's (the top bar's meter), or a container turn's payer's own (#213). */
  updateUsage(info: unknown, ticketId?: number) {
    const turn = ticketId === undefined ? null : this.d.store.getSetting<TurnState>(turnKey(ticketId));
    this.recordUsage(info, turn?.container && turn.person ? turn.person : null, turn?.person ?? null, turn?.account);
  }

  /** Record a Claude turn's `rate_limit_info` on `account` of `payer` (null: the server login), a minion's or an app's (#793). */
  recordUsage(info: unknown, payer: number | null, person: number | null, account?: number) {
    const windows = (info as RateLimitInfo | null | undefined)?.unifiedWindows;
    if (!windows) return;
    const key = accountUsageKey(payer, account);
    const was = this.d.store.getSetting<Usage>(key);
    const now = Date.now();
    // An event may report one window: the other keeps its last reading until it resets, so the account pick still sees a nearly
    // spent week. Not its status: a stale 'rejected' would hold the next limit's turns until that window's reset.
    const kept = (w: Usage['weekly'] | undefined) => (w && w.resetsAt && w.resetsAt > now ? { ...w, status: null } : null);
    const usage: Usage = { weekly: usageWindow(windows.seven_day) ?? kept(was?.weekly), session: usageWindow(windows.five_hour) ?? kept(was?.session), updatedAt: now };
    if (!usage.weekly && !usage.session) return;
    this.d.store.setSetting(key, usage);
    // The plan's limit lifted (#477): every window that was hit now says otherwise, so what waits on it needn't wait for the reset time.
    const hit = (['session', 'weekly'] as const).filter((k) => was?.[k]?.status === 'rejected');
    if (hit.length && hit.every((k) => usage[k]?.status && usage[k]!.status !== 'rejected')) {
      if (person && account) this.d.onCleared(person, account);
      this.d.limitCleared(payer);
    }
    // Only the payer's own meter shows it (server.ts, broadcast): the account in use's, whichever account this turn ran on.
    this.d.broadcast({ type: 'usage', usage: person ? (this.usageOf(person) ?? usage) : usage, payer });
  }
}
