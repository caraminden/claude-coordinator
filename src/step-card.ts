// A steps card (#2847): a test a person does by hand, one step open at a time. It is a `question` event with `steps`, so
// what waits on whom, its link, Dismiss and settle_question work as on any card. No server here, so a table test reaches it.
import { HttpError, str } from './http.ts';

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

/** The steps a call sent, checked; `room` is how many fit. */
export function cleanSteps(raw: unknown, untagged: (text: string) => boolean, room = MAX_STEPS): Step[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > room) throw new HttpError(400, `steps must be a list of 1 to ${room} steps`);
  return raw.map((r: Record<string, unknown> | null, i) => {
    const n = `Step ${i + 1}`;
    if (!r || typeof r !== 'object') throw new HttpError(400, `${n} must be an object`);
    const step: Step = { title: str(r.title, `${n} title`, 100), do: str(r.do, `${n} do`, 2000), see: str(r.see, `${n} see`, 500) };
    if (untagged(step.do) || untagged(step.see)) throw new HttpError(400, `${n} has a code block with no tag: tag it with where it runs (\`\`\`powershell-admin, \`\`\`wsl, …)`);
    if (r.image != null && r.image !== '') step.image = str(r.image, `${n} image`, 1000);
    return step;
  });
}

/** The steps of a card that carries on from `old`: what worked stays ticked, and `rest`, when given, replaces the steps from there on. */
export function carryOn(old: Steps, rest: Step[] | null): Step[] {
  const at = currentStep(old);
  if (at >= old.list.length) throw new HttpError(409, 'Every step on that card worked: post a new one without continues');
  return [...old.list.slice(0, at), ...(rest ?? old.list.slice(at).map(({ worked: _w, off: _o, ...s }) => s))];
}

/** `steps` with step `i` marked, or the HttpError that says why it can't be. */
export function markStep(steps: Steps, i: unknown, mark: { worked: StepResult } | { off: StepResult & { note?: string } }): Steps {
  const at = currentStep(steps);
  if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= steps.list.length) throw new HttpError(400, 'No such step');
  if (i < at) throw new HttpError(409, `${steps.list[i].worked!.by} already ticked step ${i + 1}`);
  if (i > at) throw new HttpError(409, `Step ${at + 1} comes first`);
  return { ...steps, list: steps.list.map((s, j) => (j === i ? { ...s, ...mark } : s)) };
}

const pictures = (s: Step) => {
  const r = s.off ?? s.worked;
  const n = (r?.images?.length ?? 0) + (r?.files?.length ?? 0);
  return n ? ` (${n} attached)` : '';
};

/** The one message the minion reads when a card ends: trouble at a step, or all of them worked. */
export function stepsText(steps: Steps, cardId: string): string {
  const { list, title } = steps;
  const off = list.findIndex((s) => s.off);
  const worked = list.flatMap((s, i) => (s.worked ? [`${i + 1}. ${s.title}: worked${pictures(s)}`] : []));
  if (off < 0) return `Your steps card "${title}": all ${list.length} steps worked.\n\n${worked.join('\n')}`;
  const s = list[off];
  const left = list.length - off - 1;
  return [
    `Your steps card "${title}": something's off at step ${off + 1} of ${list.length}, "${s.title}"${pictures(s)}.`,
    s.off!.note ?? '',
    `It should have been: ${s.see}`,
    worked.length ? `Before it:\n${worked.join('\n')}` : '',
    left ? `Not tried yet: ${left === 1 ? 'the last step' : `the ${left} steps after it`}.` : '',
    `That card is closed. Once it's fixed, call ask_steps with continues "${cardId}" and changed: what worked stays ticked, and they carry on from step ${off + 1}.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}
