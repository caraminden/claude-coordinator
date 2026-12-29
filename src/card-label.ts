// A card's short label, for links, lists and messages. Not in card-links.ts: the MCP servers and hooks run as flat copies of
// their src/ imports (pinnedCopy, src/turn-launch.ts), and a copy can't load anything from public/ (#3058).
import { approvalSays } from '../public/approval-words.js';
import { type CardData, clip } from './card-links.ts';
import { type Steps, stepsProgress } from './step-card.ts';

/** A card's short label from its chat event's data; `project` is the scheme it is in. */
export function cardLabel(kind: string, stored: unknown, project?: number): string {
  const data = stored as CardData | null | undefined;
  if (kind === 'plan') return clip(data?.summary);
  if (kind === 'question' && data?.notice) return clip(data.notice);
  if (kind === 'question' && data?.doc) return clip(`picks on “${data.doc.title}”`);
  if (kind === 'question' && data?.secret) return clip(`a secret to save as ${data.secret.name}`);
  if (kind === 'question' && data?.steps) return `${clip(data.steps.title, 65)} (${stepsProgress(data.steps)})`;
  if (kind === 'question')
    return clip(
      (data?.questions ?? [])
        .map((q) => q?.header || q?.question)
        .filter(Boolean)
        .join(', '),
    );
  return clip(approvalSays(data ?? {}, project));
}

/** What the minion hears of a dismissed card's answers: none, or on a steps card the steps that worked before it. */
export function unanswered(steps?: Steps): string {
  const done = steps?.list.flatMap((x, i) => (x.worked ? [`${i + 1}. ${x.title}: worked`] : [])) ?? [];
  return done.length ? `Nothing more was answered and this is not a go.\n\nBefore that, these steps worked:\n${done.join('\n')}` : 'Nothing was answered and this is not a go.';
}
