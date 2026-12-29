// The desktop app's bridge and the browser globals the page adds.
// Part of the page's shapes: the rules and the shared core are in ../types.d.ts.

/** The desktop app's bridge (desktop/preload.cjs), on `window` only in it. */
export interface CitadelDesktop {
  app: string;
  show(): void;
  /** A PNG of `rect` (desktop/main.cjs: capturePage().toPNG(), a Buffer over IPC). */
  capture(rect: object): Promise<Uint8Array<ArrayBuffer>>;
  inspect(x: number, y: number): void;
  /** The sign-in page's saved password (desktop/saved-login.cjs). */
  savedLogin(): Promise<{ canSave: boolean; login: { login: string; password: string } | null }>;
  saveLogin(login: string, password: string): Promise<boolean>;
  forgetLogin(): Promise<boolean>;
  // This PC (#3035). An app from before has none of these, so each is asked for before it is used.
  /** What the app can say of the PC it runs on (desktop/this-pc.cjs). */
  thisPc?(): Promise<ThisPc | null>;
  /** "Start with Windows", hidden in the tray; answers how it stands now. */
  startWithWindows?(on: boolean): Promise<boolean | null>;
  /** What the tray's dot and menu show. */
  trayState?(state: TrayState): void;
  /** The tray's pause and Resume (null), handed to the page. */
  onTrayPause?(cb: (kind: 'hour' | 'morning' | 'resumed' | null) => void): void;
  // Fix it (#3036): an app that has these also gives thisPc's `steadyFor`.
  /** Install its connection again and start it; `name` is one of thisPc's. Resolves when it ends; false: not started. */
  fixPc?(name: string): Promise<boolean>;
  /** The end of that connection's log and what the last fix said, tokens cut out. */
  pcLog?(name: string): Promise<string | null>;
  onFix?(cb: (run: FixRun) => void): void;
  // Set up this PC (#3038): an app that has these also gives thisPc's `upFor`.
  /** Run the setup script: `who` is a join code, or the connection this PC has. Resolves when it ends; false: not started. */
  setupPc?(who: string): Promise<boolean>;
  /** Restart the PC, for WSL; false: Windows wouldn't. */
  restartPc?(): Promise<boolean>;
  /** The tray's Fix it, handed to the page. */
  onTrayFix?(cb: () => void): void;
  /** The tray's "Sign in to Claude" (#3037). */
  onTraySignIn?(cb: () => void): void;
}

/** One run of Fix it or Set up this PC (desktop/connect-script.cjs). */
export interface FixRun {
  /** The connection it fixes; '' for a setup. */
  name: string;
  /** It is Set up this PC. */
  setup?: boolean;
  state: 'running' | 'done' | 'failed';
  steps: { key: string; state: 'running' | 'ok' | 'warn' | 'fail'; text: string }[];
  /** Why it failed, in plain words. */
  why: string;
  /** When it ended; 0 while it runs. */
  at: number;
  /** On a run the page shows before the app has one: the `at` of the app's older run, which it stands over. */
  over?: number;
}

export interface ThisPc {
  /** The names its connection's scheduled tasks go by; empty: this PC has none. */
  names: string[];
  host: string;
  /** Percent of every core since the last ask; null on the first. */
  cpu: number | null;
  memory: { used: number; total: number };
  /** Whether it starts with Windows; null: this copy has no launcher to start. */
  startWithWindows: boolean | null;
  /** How long this PC has been awake and reached Citadel, in ms; an app without Fix it leaves it out. */
  steadyFor?: number;
  /** How long ago Windows started, in ms; an app without Set up this PC leaves it out. */
  upFor?: number;
  /** The last Fix it or setup since the app started. */
  fix?: FixRun | null;
}

export interface TrayState {
  /** `none`: no dot (this PC isn't connected to Citadel). */
  tone: 'ok' | 'paused' | 'needs' | 'trouble' | 'none';
  word: string;
  line: string;
  /** What its menu offers. */
  pause: 'pause' | 'resume' | null;
  fix?: boolean;
  /** Its menu offers the Claude sign-in. */
  signin?: boolean;
}

declare global {
  interface Window {
    citadelDesktop?: CitadelDesktop;
  }
  interface Navigator {
    /** Chromium's Network Information API. */
    connection?: { saveData?: boolean };
  }
  interface NotificationOptions {
    renotify?: boolean;
  }
}
