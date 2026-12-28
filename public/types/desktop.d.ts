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
  onTrayPause?(cb: (kind: 'hour' | 'tomorrow' | 'resumed' | null) => void): void;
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
}

export interface TrayState {
  /** `none`: no dot (this PC isn't connected to Citadel). */
  tone: 'ok' | 'paused' | 'needs' | 'trouble' | 'none';
  word: string;
  line: string;
  /** What its menu offers. */
  pause: 'pause' | 'resume' | null;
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
