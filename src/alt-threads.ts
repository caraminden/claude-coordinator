// A minion's turns off Claude (Codex, #337; Gemini, #2583): whether its next turn leaves Claude, the hand-over a
// Codex or Gemini turn starts from, and the hand-back to Claude after them. Each keeps a thread setting
// ({ thread, person, log }) while its turns run there; Claude's first good turn after takes the logs and drops them.
// Moved out of runner.ts (#2583), which calls it at a turn's start and end.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeParts, codexSwitchKey, codexThreadKey, fitLog, isCodexModel, readParts, toClaudePreamble, type CodexThread } from './codex.ts';
import type { Store } from './db.ts';
import { geminiSwitchKey, geminiThreadKey, geminiToClaudePreamble, isGeminiModel, type GeminiThread } from './gemini.ts';

type Thread = CodexThread | GeminiThread;

export class AltThreads {
  private store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** Which runner a person's switch puts their turns on, if any (only one is on at once). */
  switched(person: number | null): 'codex' | 'gemini' | null {
    if (person === null) return null;
    return this.store.getSetting<boolean>(codexSwitchKey(person)) ? 'codex' : this.store.getSetting<boolean>(geminiSwitchKey(person)) ? 'gemini' : null;
  }

  /** Whether a minion's next turn would leave Claude (so it keeps no Claude cache): its pick, the person's switch, or a thread still open. */
  offClaude(ticketId: number, model: string | null, person: number | null): boolean {
    return isCodexModel(model) || isGeminiModel(model) || !!this.switched(person) || !!this.store.getSetting(codexThreadKey(ticketId)) || !!this.store.getSetting(geminiThreadKey(ticketId));
  }

  /**
   * At a turn's start. A Claude turn after Codex or Gemini turns gets them first, verbatim (`handBack`); a Codex or
   * Gemini turn resumes its thread only when it's this person's (`resume`).
   */
  start(ticketId: number, person: number | null, on: 'codex' | 'gemini' | null) {
    const codex = this.store.getSetting<CodexThread>(codexThreadKey(ticketId));
    const gemini = this.store.getSetting<GeminiThread>(geminiThreadKey(ticketId));
    const msg = (text: string) => ({ author: 'System', text, images: [] as never[] });
    const handBack = on ? [] : [...(codex ? [msg(toClaudePreamble(fitLog(readParts(codex.log))))] : []), ...(gemini ? [msg(geminiToClaudePreamble(fitLog(readParts(gemini.log))))] : [])];
    const mine = on === 'codex' ? codex : on === 'gemini' ? gemini : null;
    return { handBack, resume: (mine?.person === person && mine.thread) || null };
  }

  /**
   * A Codex or Gemini turn's handover.md: the Claude conversation from its last compaction, then the Codex turns, then
   * (for Gemini) another person's Gemini turns, verbatim. A new thread starts from it; the shim skips it on a resume.
   * A thread that isn't this person's starts again here, keeping its log.
   */
  async handover(dir: string, ticketId: number, person: number, on: 'codex' | 'gemini', transcript: string | null, resume: string | null) {
    let claudeJsonl = '';
    try {
      if (transcript) claudeJsonl = await readFile(transcript, 'utf8');
    } catch {
      // No transcript: the hand-over is the Codex or Gemini turns alone, if any.
    }
    const codex = this.store.getSetting<CodexThread>(codexThreadKey(ticketId));
    const gemini = on === 'gemini' ? this.store.getSetting<GeminiThread>(geminiThreadKey(ticketId)) : null;
    await writeFile(join(dir, 'handover.md'), fitLog([...claudeParts(claudeJsonl), ...readParts(codex?.log ?? ''), ...readParts(gemini?.log ?? '')]));
    const key = on === 'codex' ? codexThreadKey(ticketId) : geminiThreadKey(ticketId);
    if (!resume) this.store.setSetting(key, { thread: null, person, log: (on === 'codex' ? codex : gemini)?.log ?? '' });
  }

  /**
   * A hand-back turn's end: once it succeeded Claude has the turns and their threads go. One that failed or was stopped
   * may still have done work their threads never saw, so the next Codex or Gemini turn starts a new one from the hand-over.
   */
  handedBack(ticketId: number, cleared: boolean) {
    for (const key of [codexThreadKey(ticketId), geminiThreadKey(ticketId)]) {
      const t = this.store.getSetting<Thread>(key);
      if (cleared) this.store.deleteSetting(key);
      else if (t?.thread) this.store.setSetting(key, { ...t, thread: null });
    }
  }
}
