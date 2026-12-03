// Reading what a command ran and why it failed: test and check commands, the failed tests an output names, the files an
// edit writes, a refused ship's kind. Pure. These fed the stall step-up suggestions (#1139), retired by Cara, 2026-12-03, on
// #2649's card ("Retire the suggestions", #2651): the server counts nothing and suggests nothing, and Taskmasters step
// minions up on their own judgment. Only tests import this now.
import { classifyLandFailure, NO_CODE } from './land.ts';
import type { ContentBlock } from './claude-events.ts';

/**
 * A failed ship's kind: classifyLandFailure's, or `no-answer` for exit 75 (CI gave no verdict), or `cut-off` for a run that
 * ended with no exit code, whatever it printed first (as the ship trail reads it).
 */
export function refusalKind(output: string, code: number | null = null): string | null {
  // A ship the minion ran itself says its exit code only in the text.
  if (code === 75 || /^(tools\/land\.sh exited|Exit code) 75\b/.test(output)) return 'no-answer';
  if (output.trimEnd().endsWith(NO_CODE.trim())) return 'cut-off';
  // A conflict the recorded fix resolved (land.sh's rerere_on) didn't refuse the ship: read the rest.
  const read = output.includes("resolved the rebase's conflicts") ? output.replace(/^CONFLICT \(.*$/gm, '') : output;
  return classifyLandFailure(read)?.kind ?? null;
}

// A tool name only counts as the command a segment runs (at the start, or after ;, &, |, a bracket or a newline), past any
// VAR=value, cd, timeout or wrapper (citadel-heavy, npx), and as a whole word: `cat $TMPDIR/citadel-test.log` and
// `grep -rn pytest pyproject.toml` are no test runs.
const PREFIX = String.raw`(?:(?:\w+=\S*|citadel-heavy(?:\s+--(?:here|heavy))*|citadel-job(?:\s+--minutes\s+\S+)?|npx|env|time|nice|timeout\s+\S+|(?:pnpm|yarn)\s+exec)\s+)*`;
const words = (alts: string) => new RegExp(`(?:^|[;&|(\`\n]|\\$\\()\\s*${PREFIX}(?:${alts})(?=$|[\\s;&|)\`])`, 'i');
const TESTS = words(String.raw`citadel-test|node\s+--test|(?:npm|pnpm|yarn)\s+(?:run\s+)?test|cargo\s+(?:test|nextest)|pytest|vitest|jest|go\s+test|\S*run-tests(?:\.sh)?|\S*gradlew\s+\S*[tT]est\w*|deno\s+test|bun\s+test|dotnet\s+test`);
const CHECKS = words(String.raw`cargo\s+(?:build|check|clippy)|tsc|(?:npm|pnpm|yarn)\s+run\s+(?:build|lint|check|typecheck)|eslint|\S*gradlew\s+\S*(?:build|assemble)\w*|dotnet\s+build|go\s+(?:build|vet)`);
/** A shell command that runs tests, in any scheme's stack. */
export const testCommand = (cmd: string) => TESTS.test(cmd);
/** A shell command that checks the code: a test run, a build, type check or lint. */
export const checkCommand = (cmd: string) => testCommand(cmd) || CHECKS.test(cmd);

// One pattern per runner's way of naming a failed test; group 1 (and 2) the name kept. citadel-test's line is
// `✖ test/x.test.ts:91 › name`: the file and name are kept, the line number moves as the test is edited.
const FAILED: RegExp[] = [
  /^\s*✖ (test\/[^\s:]+)(?::\d+)?(?: (› .+?))?\s*$/gm, // citadel-test
  /^\s*not ok \d+ - (.+?)\s*(?:#.*)?$/gm, // node --test (TAP)
  /^test (\S+) \.\.\. FAILED$/gm, // cargo
  /^FAILED (\S+)/gm, // pytest
  /^\s*--- FAIL: (\S+)/gm, // go
  /^\s*FAIL (\S+\.\w+)/gm, // jest, vitest
];

/** The failed tests a test run's output names, deduped, at most 20. */
export function failingTests(output: string): string[] {
  const names = new Set<string>();
  for (const re of FAILED) for (const m of output.matchAll(re)) names.add((m[2] ? `${m[1]} ${m[2]}` : m[1]).trim().slice(0, 200));
  return [...names].slice(0, 20);
}

/** The files an edit tool call writes (Claude's edit tools, or a Codex turn's apply_patch: `files: ['update <path>']`). */
export function editedFiles(block: ContentBlock): string[] {
  if (block?.type !== 'tool_use') return [];
  if (block.name === 'apply_patch') return (Array.isArray(block.input?.files) ? block.input.files : []).map((f: unknown) => String(f).replace(/^\S+ /, '')).filter(Boolean);
  if (!['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(block.name ?? '')) return [];
  const p = block.input?.file_path ?? block.input?.notebook_path;
  return typeof p === 'string' && p ? [p] : [];
}
