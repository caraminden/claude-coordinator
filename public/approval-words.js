// What an approval card's call does, in one plain sentence (#3058; Cara, 2026-12-28, over a card that read "Write": "This
// should describe what the agent is wanting to do"). Read from the call's own input, so cards from before it have one too.
// The chat's card, Needs you and the server's card links (src/card-label.ts) all say it. No page code in here: the server loads it.

/** @typedef {{ tool?: unknown, input?: Record<string, unknown> | null, tripwire?: unknown }} Call `tripwire`: it stopped this call */

/**
 * One text field of a call's input. A call too long for its card keeps only the start of its JSON (`truncated`, src/approvals.ts):
 * there a field is read up to where it was cut, and `cut` says so.
 * @param {Record<string, unknown> | null | undefined} input @param {string} name @returns {{ text: string, cut: boolean } | null}
 */
export function field(input, name) {
  const v = input?.[name];
  if (typeof v === 'string') return { text: v, cut: false };
  if (typeof input?.truncated !== 'string') return null;
  // A quote inside a text is escaped, so `"name":"` is only ever the field itself.
  const m = new RegExp(`"${name}":"((?:[^"\\\\]|\\\\(?:u[0-9a-fA-F]{4}|[^u]))*)("?)`).exec(input.truncated);
  if (!m) return null;
  return { text: JSON.parse(`"${m[1]}"`), cut: !m[2] };
}

/** @param {string} s @param {number} [n] */
const short = (s, n = 80) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** A note in Claude Code's memory, by its path: whose notes it is in, and its name (MEMORY.md is their index). @param {string} path @param {number | null} [project] */
function memoryNote(path, project) {
  const m = /[\\/]projects[\\/]([^\\/]+)[\\/]memory[\\/](.+)\.md$/.exec(path);
  if (!m) return null;
  const owner = /-projects-(\d+)-(repo|coordinator)$/.exec(m[1]);
  const scheme = project == null ? 'a' : Number(owner?.[1]) === project ? 'this' : 'another';
  // A Taskmaster's own notes are in a folder of the minions' (TASKMASTER_SUB, src/memory-files.ts), or, before that, under its own.
  const name = m[2].replace(/^taskmaster[\\/]/, '');
  const minions = owner?.[2] === 'repo' && name === m[2];
  return { name, whose: owner ? `${scheme} scheme's ${minions ? 'minions' : 'Taskmaster'}` : 'Claude' };
}

/** @param {string} path */
const fileName = (path) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** "create_issue" as "create issue". @param {string} name */
const spaced = (name) => name.replace(/[_-]+/g, ' ').trim();

/** `project` is the scheme the card is in, to say whose notes a memory file is. @param {Call} call @param {number | null} [project] @returns {string} */
export function approvalSays(call, project) {
  if (call.tripwire) return 'Run a command the tripwire stopped';
  const tool = String(call.tool ?? '');
  /** @param {string} name */
  const text = (name) => field(call.input, name)?.text.trim() ?? '';
  const path = text('file_path') || text('notebook_path');
  const note = memoryNote(path, project);
  switch (tool) {
    case 'Bash':
      return text('description').replace(/\.$/, '') || 'Run a command';
    case 'Write':
      if (note) return note.name === 'MEMORY' ? `Rewrite the index of the notes for ${note.whose}` : `Save a note for ${note.whose}: ${note.name}`;
      return path ? `Create or replace the file ${fileName(path)}` : 'Create or replace a file';
    case 'Edit':
    case 'MultiEdit':
      if (note) return note.name === 'MEMORY' ? `Change the index of the notes for ${note.whose}` : `Change a note for ${note.whose}: ${note.name}`;
      return path ? `Change part of the file ${fileName(path)}` : 'Change part of a file';
    case 'NotebookEdit':
      return path ? `Change a cell of the notebook ${fileName(path)}` : 'Change a notebook cell';
    case 'Read':
      return path ? `Read the file ${fileName(path)}` : 'Read a file';
    case 'Grep':
    case 'Glob':
      return text('pattern') ? `Search files for “${short(text('pattern'))}”` : 'Search files';
    case 'WebFetch':
      // Its host only: the card links the whole address below.
      return URL.canParse(text('url')) ? `Read a web page on ${new URL(text('url')).host}` : 'Read a web page';
    case 'WebSearch':
      return text('query') ? `Search the web for “${short(text('query'))}”` : 'Search the web';
    case 'Agent':
    case 'Task':
      return text('description') ? `Start a Grunt: ${short(text('description'))}` : 'Start a Grunt';
    case 'Skill':
      return text('skill') ? `Open the skill ${short(text('skill'))}` : 'Open a skill';
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  const about = ['title', 'name', 'subject', 'query', 'summary', 'url'].map(text).find(Boolean);
  // Citadel's own tools reach a minion as `thread` and a Taskmaster as `coordinator`.
  const does = !mcp ? `Use the tool ${tool || '(unnamed)'}` : `Use ${/^(thread|coordinator)$/.test(mcp[1]) ? 'Citadel' : mcp[1] === 'github' ? 'GitHub' : mcp[1]}: ${spaced(mcp[2])}`;
  return about ? `${does}, “${short(about)}”` : does;
}
