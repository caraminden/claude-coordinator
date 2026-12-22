// A steps card (#2847): a test a person does by hand, one step open at a time. It is a `question` event with `steps`, so
// what waits on whom, its link, Dismiss and settle_question work as on any card. Imports nothing: every turn's
// pinned copy of mcp.ts takes card-links.ts and all it imports along, and http.ts would bring the whole server. The checks
// on what a call sends are in routes/steps.ts.

export interface StepResult {
  by: string;
  at: number;
  /** Pasted pictures, by their name in the chat's images. */
  images?: string[];
  files?: { name: string; type?: string }[];
}
export interface Step {
  title: string;
  /** What to do, in markdown. */
  do: string;
  /** What should happen. */
  see: string;
  image?: string;
  worked?: StepResult;
  off?: StepResult & { note?: string };
}
export interface Steps {
  title: string;
  why: string;
  /** Minions that start once every step worked, by number. */
  unblocks?: number[];
  /** On a card that carries on from another: what the minion changed since. */
  changed?: string;
  list: Step[];
}

export const MAX_STEPS = 12;
/** The step to do now: the first that hasn't worked. The list's length once all have. */
export const currentStep = (s: Steps): number => {
  const i = s.list.findIndex((x) => !x.worked);
  return i < 0 ? s.list.length : i;
};
export const stepsProgress = (s: Steps): string => `${currentStep(s)} of ${s.list.length} done`;

const pictures = (s: Step) => {
  const r = s.off ?? s.worked;
  const n = (r?.images?.length ?? 0) + (r?.files?.length ?? 0);
  return n ? ` (${n} attached)` : '';
};

const workedLines = (s: Steps) => s.list.flatMap((x, i) => (x.worked ? [`${i + 1}. ${x.title}: worked${pictures(x)}`] : []));
/** What the minion hears of a dismissed card's answers: none, or on a steps card the steps that worked before it. */
export function unanswered(steps?: Steps): string {
  const done = steps?.list.flatMap((x, i) => (x.worked ? [`${i + 1}. ${x.title}: worked`] : [])) ?? [];
  return done.length ? `Nothing more was answered and this is not a go.\n\nBefore that, these steps worked:\n${done.join('\n')}` : 'Nothing was answered and this is not a go.';
}

/** The one message the minion reads when a card ends: trouble at a step, or all of them worked. `gone`: what it can't carry, and where that is. */
export function stepsText(steps: Steps, cardId: string, gone: string[] = []): string {
  const { list, title } = steps;
  const off = list.findIndex((s) => s.off);
  const worked = workedLines(steps);
  const rest = gone.length ? `Not attached to this message:\n${gone.join('\n')}` : '';
  if (off < 0) {
    const waits = steps.unblocks?.length ? `The card said ${steps.unblocks.map((n) => `#${n}`).join(', ')} start${steps.unblocks.length === 1 ? 's' : ''} after this: tell them now.` : '';
    return [`Your steps card "${title}": all ${list.length} steps worked.`, worked.join('\n'), rest, waits].filter(Boolean).join('\n\n');
  }
  const s = list[off];
  const left = list.length - off - 1;
  return [
    `Your steps card "${title}": something's off at step ${off + 1} of ${list.length}, "${s.title}"${pictures(s)}.`,
    s.off!.note ?? '',
    `It should have been: ${s.see}`,
    worked.length ? `Before it:\n${worked.join('\n')}` : '',
    rest,
    left ? `Not tried yet: ${left === 1 ? 'the last step' : `the ${left} steps after it`}.` : '',
    `That card is closed. Once it's fixed, call ask_steps with continues "${cardId}" and changed: what worked stays ticked, and they carry on from step ${off + 1}.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}
