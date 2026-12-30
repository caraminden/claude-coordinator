// The MCP tools that put a card in front of a person (questions, plans, proposals, approvals, memory): definitions and handlers. mcp.ts keeps the tool lists and their order.
import { setTimeout as sleep } from 'node:timers/promises';
import { APP_NAME } from './appname.ts';
import { ROLE_NAMES, ROLES } from './machine-roles.ts';
import { thrown } from './thrown.ts';
import { C, TICKET_ID, WHEN_CI_PASSES, call, id, NOT_HERE } from './mcp-call.ts';

// A card addressed to one person (#687): the shared parts of ask_question's and propose_plan's schemas.
const DIRECT_TO = {
  type: 'string',
  description:
    'Leave out: a card goes to everyone in this chat, and any member can answer it. Set it only when one person is asking another, or a decision truly needs one specific person: their login (a member of this scheme; a wrong name is refused with the list). It then counts in only their Needs-you list and pings only their devices, in every scheme they open. Anyone in the scheme can still answer it in the chat, and the answer starts your next turn.',
};

export const ASK_QUESTION = () => ({
  name: 'ask_question',
  description:
    // Always loaded (ALWAYS_LOAD), so only its first sentence is here: each other rule is in the result or refusal that meets it (#1575).
    'Ask people in this chat 1 to 4 multiple-choice questions on a card they answer with a click (or type).',
  inputSchema: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: {
          type: 'object',
          properties: {
            question: { type: 'string', maxLength: 2000, description: 'The full question, ending in "?". A command can go in it as a tagged fenced block (```powershell-admin, ```wsl, …), drawn like one in a reply, with Copy.' },
            header: { type: 'string', maxLength: 24, description: 'A very short label for the card, e.g. "Layout"' },
            multiSelect: { type: 'boolean', description: 'true if several options can be picked (default false)' },
            options: {
              type: 'array',
              minItems: 2,
              maxItems: 6,
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', maxLength: 80, description: '1 to 5 words' },
                  description: { type: 'string', maxLength: 300, description: 'What picking it means' },
                  image: {
                    type: 'string',
                    maxLength: 1000,
                    description: 'A path in your working or shared folder to an image, mp4, webm or mov; pictured options show as a gallery.',
                  },
                  recommended: { type: 'boolean', description: 'true on the option you recommend, listed first; the card labels it "(Recommended)".' },
                  why_not: { type: 'string', maxLength: 200, description: 'Required unless recommended: the reason why not' },
                  start: {
                    type: 'object',
                    description:
                      'Starts: {handoff, title, type, model?, effort?, start_after?, build?, after?, when?, machines? (["windows"])}. model and effort: both or neither, a model-table tier by full id (claude-opus-5-6; "opus" is refused). after: another option here with a start (label or handoff); start_after: an existing minion\'s number.',
                  },
                },
                required: ['label'],
              },
            },
          },
          required: ['question', 'options'],
        },
      },
      kind: {
        type: 'string',
        enum: ['merge', 'ship', 'land'],
        description:
          '"merge" (or "ship", the same; an old "land" too) when the card asks people for the go to ship a change (the self-review\'s high-risk card, a build\'s go card): its chip then reads "Ship It", or "Merge" on a feeder\'s card (a minion in a build, which merges into `build/<n>`; header and option "Merge"). Leave out otherwise.',
      },
      to: DIRECT_TO,
      not_duplicate: { type: 'boolean', description: 'true: post though refused as a twin; yours differs' },
      stay_open: { type: 'string', maxLength: 160, description: 'With starts: why you carry on after them, shown on the card, e.g. "it runs the chapter 1.00 film". Left out, a pick that starts everything closes you once nothing is left' },
      doc: {
        type: 'string',
        maxLength: 1000,
        description: 'With no questions: the path of a choices page (a mock kit page with pick bars) in your working directory or shared folder. The card names the page and opens it; it lists no options of its own. The picks arrive as a message from the person who pressed Send on the page, which settles the card.',
      },
      notice: {
        type: 'string',
        maxLength: 500,
        description: 'With to and no questions: a one-line notice for that person instead of a question (at most 500 characters). They see it with a "Got it" button, and nothing comes back to you.',
      },
      secret: {
        type: 'object',
        description: 'With no questions: a masked field for a password, API key or token. The value goes to the secret store, never the chat; you get the name it was saved as, and turns read it from $CITADEL_SECRET_<NAME> (CITADEL_SECRET_NAMES lists the ones a turn has).',
        properties: {
          name: { type: 'string', maxLength: 64, description: 'What to save it as: letters, digits and underscores, a letter first, e.g. AZURE_SPEECH_KEY (upper-cased)' },
          scope: { type: 'string', enum: ['person', 'scheme'], description: '"person" (default): the answerer\'s own, for turns that run as them. "scheme": every turn in this scheme, and its members can replace it.' },
          why: { type: 'string', maxLength: 300, description: 'What it is for, shown on the card, e.g. "To sign in to the TWI site"' },
        },
        required: ['name'],
      },
      // A Taskmaster has no branch, so the server always refuses it one (src/ci-armed.ts).
      ...(C().PR_SHIPS && C().ROLE === 'thread' ? { when_ci_passes: WHEN_CI_PASSES } : {}),
    },
  },
});

// Not in ALWAYS_LOAD: the briefing and self-review skills name it.
export const ASK_STEPS = {
  name: 'ask_steps',
  description:
    "Ask a person to try something by hand (on their own PC, in a game) as a steps card: one step open at a time, each with Worked and Something's off, and room for screenshots. Use it for a by-hand test of two steps or more, instead of steps typed in chat or a card per step. You are woken once: when every step worked, or right away when something's off.",
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', maxLength: 120, description: 'What the test answers, e.g. "Does Peek survive alt-tab?"' },
      why: { type: 'string', maxLength: 500, description: "Why it matters, in a sentence, for someone who hasn't followed the work" },
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: 12,
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', maxLength: 100, description: 'The step in a few words, shown while it is folded' },
            do: { type: 'string', maxLength: 2000, description: 'What to do, in markdown, naming the window or page. A command goes in a tagged fenced block (```powershell-admin, ```wsl, …), drawn with Copy' },
            see: { type: 'string', maxLength: 500, description: 'What should happen if it works, as they would see it' },
            image: { type: 'string', maxLength: 1000, description: 'Optional picture or video: a path in your working directory or shared folder' },
          },
          required: ['title', 'do', 'see'],
        },
      },
      unblocks: { type: 'array', items: { type: 'integer' }, maxItems: 10, description: 'Numbers of the minions that start once this is done; the card says so' },
      to: DIRECT_TO,
      continues: { type: 'string', description: "After Something's off: that card's id or link. What worked stays ticked and they carry on from that step. Leave out title, why, unblocks and steps to keep them; steps, if given, replaces the ones from that step on" },
      changed: { type: 'string', maxLength: 500, description: 'With continues: what you changed since, in a sentence' },
    },
  },
};

export const SETTLE_QUESTION = {
  name: 'settle_question',
  description:
    "Settle a card of yours that someone answered by typing a reply instead of clicking it, or that a newer card replaced, or withdraw one no longer wanted. Use your judgement: settle a question only if their message really answers it. A settled question card greys out as answered and a plan-type card (propose_plan, edit_instructions' held edit) as withdrawn; either leaves the needs-you list, can no longer be answered, and no longer holds the minion open. Without question_id it settles your one open question card, and refuses when more than one is open, listing them; a plan-type card is withdrawn only by its id.",
  inputSchema: {
    type: 'object',
    properties: {
      question_id: { type: 'string', description: "The card's id (from ask_question, propose_plan or edit_instructions), or its link; needed for a plan-type card; leave out only when one question card is open" },
      done: { type: 'string', maxLength: 300, description: "For a card that ended with a step by hand still owed (Doing it now, Later, Something's off): who said it is done or not wanted, once all its steps are" },
    },
  },
};

export const HOLD_SHIP_CARD = {
  name: 'hold_ship_card',
  description:
    "Hold, withdraw or lift a minion's open Ship It card in this scheme, without waking the minion. hold: a press ships nothing and points the person at your newer question; call it in the same turn you post that question. Its answer lifts nothing by itself: in the turn the answer comes, lift the card (ship as it is) or withdraw it (fix first). withdraw: the card stops waiting on people, for when the work under it will change. Refused if someone already pressed it, saying what they picked.",
  inputSchema: {
    type: 'object',
    properties: {
      ticket_id: TICKET_ID,
      action: { type: 'string', enum: ['hold', 'withdraw', 'lift'] },
      why: { type: 'string', maxLength: 300, description: 'For hold and withdraw: why, as people read it on the card, e.g. "the review found five faults in it"' },
      question: { type: 'string', description: "The newer question card's link, from ask_question. Needed for hold" },
    },
    required: ['ticket_id', 'action'],
  },
};

export const PROPOSE_PLAN = {
  name: 'propose_plan',
  description:
    'Post a plan in this chat as a card people answer with Approve or Revise, for a run-back before code or any plan that needs a go. Only a person can approve it. Write it for someone who hasn\'t followed the work: plain words, minions named by what they do with #N after, no paths, line numbers or hashes. After calling it, finish your turn with a short reply and write no code: the card shows below your reply, even when you asked early in a long turn (say "the card below", never "above"), and the go (Approve) or the notes to revise it come as the next message. To revise, call propose_plan again with the whole new plan; the old card shows as superseded. A card from an earlier turn that is still open sits above your later replies: name it or say "above", never "below". The result gives the card\'s link: make every mention of the card a link to it, as in [the plan card below](#/p/2/t/12?e=345).',
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', maxLength: 200, description: 'One line on what the plan builds, at most 200 characters, e.g. "Usage bar in the top bar, fed by the turn stats"' },
      plan: { type: 'string', maxLength: 20000, description: 'The whole plan in markdown: what you will change and how, what you will not do, and how you will test it. At most 20,000 characters' },
      to: DIRECT_TO,
    },
    required: ['summary', 'plan'],
  },
};

// propose_setting and list_settings (#3111; Cara, 2026-12-29: "a more generic system for minions/taskmasters to be able to
// ask for settings type changes", "a button to just do it").
export const PROPOSE_SETTING = {
  name: 'propose_setting',
  description:
    "Ask a person for a change to a Citadel setting, as a card in this chat with a button that saves it. Use it whenever you want a setting changed (a scheme's Minion rules, its pause or spend cap, Citadel-wide switches) instead of telling a person which page to open. The card shows the setting as its page does, its value now, the one you ask for and your why; the person can pick another value before approving. Approving saves it exactly as the page does, so only who could change it there can approve; the answer comes as a message saying what was saved, which may not be what you asked for. If someone changed it while the card waited, nothing is overwritten and the card asks again. Passwords, logins, who can see what, and settings with their own page get a card that links to the exact spot instead: ask those the same way, and never put a password or key in value or why. A person who already asked you in this chat for a change you can make yourself needs no card. A computer's lending has its own card: propose_machine_lend. Link every mention of the card, as with propose_plan.",
  inputSchema: {
    type: 'object',
    properties: {
      setting: { type: 'string', maxLength: 60, description: "The setting's key, from list_settings, e.g. go_from" },
      value: { description: 'What you want it to be, as list_settings says it takes: one of its options, a number, null for none where it says so, text, or for a list the whole new list. Leave out for a login or key' },
      why: { type: 'string', maxLength: 500, description: 'Why, for a person who has not followed your work: at most 500 characters' },
      target: { type: 'string', maxLength: 200, description: 'Which one, where the setting is one per thing (auto_deploy: the release target)' },
      to: { type: 'string', maxLength: 80, description: "For someone's own setting: whose it is. Default: the person this minion works for" },
    },
    required: ['setting', 'why'],
  },
};
export const LIST_SETTINGS = {
  name: 'list_settings',
  description: "Look up Citadel's settings: each one's key for propose_setting, its name with a link to its spot, its value now, what it takes and who may change it. Some are link only, with why. Passwords, keys and people's own settings are named, never their values.",
  inputSchema: { type: 'object', properties: { query: { type: 'string', maxLength: 100, description: 'Words to narrow it, e.g. "auto-deploy" or "spend". Leave out for all of them' } } },
};

// propose_machine_lend (#1638; Cara, 2026-11-22): Taskmasters and minions both, as a card a person approves.
export const PROPOSE_MACHINE_LEND = {
  name: 'propose_machine_lend',
  description:
    "Ask for a connected machine's lending to change, as a card in this chat: put this scheme on its list or take it off (here), tick or untick its workspaces (folders) and its MCP server, lend this scheme one job it does or take it back (lend_jobs, take_jobs), and set its switches (workspace tools, always on, GPU jobs). Use it instead of describing the Machines page to a person; when you mention the page, link it with the machine's page link list_machines and this tool's reply give. Only who can save that machine on the page approves (an admin, or its owner for someone's own); approving saves it exactly as the page does (its agent is told, and sessions on what is no longer lent end), rejecting changes nothing, and either comes as a message. A scheme's minions use a workspace only if it is ticked AND the scheme is on the machine's list, so ask for both in one card. When a job is paused, not set up or failed its test there, the card says what else is needed. Ticks are the machine's, shared by every scheme it is lent to. Names come from list_machines; a newer proposal for the same machine replaces an open one. Minion turns get the change from their next start. Link every mention of the card, as with propose_plan.",
  inputSchema: {
    type: 'object',
    properties: {
      machine: { type: 'string', description: 'The machine, as list_machines names it, e.g. citadel-test-vm' },
      here: { type: 'boolean', description: "true: put this scheme on the machine's list, for every job switched on there (for one job, lend_jobs instead); false: take it off. Leave out to keep it as it is" },
      lend_jobs: {
        type: 'array',
        items: { type: 'string', enum: [...ROLES] },
        description: `Jobs to lend to this scheme, as the Machines page's scheme chips do: ${ROLES.map((r) => `${r} (${ROLE_NAMES[r]})`).join(', ')}. One that is off is switched on by the same Approve, and the card says so. A CI runner host takes ci only`,
      },
      take_jobs: { type: 'array', items: { type: 'string', enum: [...ROLES] }, description: 'Jobs to take back from this scheme' },
      tick: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Workspaces (folders) to tick, by the names list_machines shows' },
      untick: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Workspaces to untick: every scheme it is lent to loses them' },
      server: { type: ['string', 'null'], description: 'The MCP server to lend (it lends one at a time), or null to untick it. Leave out to keep it' },
      workspace_tools: { type: 'boolean', description: 'Only for an agent from before ticks: all its folders on or off' },
      always_on: { type: 'boolean', description: 'true: offline over 5 minutes shows as Down (a desktop); false: shows as Asleep (a laptop)' },
      gpu: { type: 'boolean', description: 'The GPU jobs switch: false refuses GPU tasks (run-gpu) and stops one running; true allows them again' },
      why: { type: 'string', maxLength: 500, description: 'What it is for, for the person approving: at most 500 characters' },
    },
    required: ['machine'],
  },
};

export const PROPOSE_HOST_TOOL = () => ({
  name: 'propose_host_tool',
  description: `Propose installing a command-line tool on the server every turn runs on (yours too, in a container, which can't install one), as a card in this chat showing the exact install command. Only a member of the ${APP_NAME} scheme can approve it: approve installs it with mise (an Arch package is installed by a person, as the server has no root) and ships its line in the server's host tools list, which a rebuild installs from; reject installs nothing. Either comes as a message. Pin one exact version and say in why what it's for.${C().HOST_TOOLS_LIST ? ` What the server has already: ${C().HOST_TOOLS_LIST}.` : ''} A newer proposal for the same package replaces an open one. Link every mention of the card, as with propose_plan.`,
  inputSchema: {
    type: 'object',
    properties: {
      source: {
        type: 'string',
        enum: ['mise', 'npm', 'pypi', 'cargo', 'github', 'pacman'],
        description: "Where it comes from: mise (mise's own tools and registry, e.g. jq, go), npm, pypi (a Python CLI), cargo (a Rust crate, built from source: minutes), github (a release binary, package owner/repo), pacman (an Arch package)",
      },
      package: { type: 'string', maxLength: 140, description: 'Its name in that source, e.g. "ripgrep", "@biomejs/biome", "BurntSushi/ripgrep"' },
      version: { type: 'string', maxLength: 64, description: 'One exact version, e.g. "14.1.1": no ranges, no "latest"' },
      why: { type: 'string', maxLength: 500, description: 'What it is for, for the person approving: at most 500 characters' },
    },
    required: ['source', 'package', 'version', 'why'],
  },
});

export const PROPOSE_MACHINE_NOTES = {
  name: 'propose_machine_notes',
  description:
    'Propose a connected machine\'s whole new notes (its owner\'s instructions that every scheme using it reads as "Notes on <machine> from its owner") as a card in this chat with a diff, when your work changes how the machine should be used. Only its owner or an admin can approve it; approving saves them, rejecting leaves them as they are, and either comes as a message. Send the full text minions should read, not just the change: it replaces the old notes. A newer proposal for the same machine replaces an open one. Link every mention of the card, as with propose_plan.',
  inputSchema: {
    type: 'object',
    properties: {
      // A free string, checked by the server (#878): an enum of this turn's machines would change the tool list with the sender.
      machine: { type: 'string', description: 'The machine, one this turn got' },
      notes: { type: 'string', maxLength: 2000, description: 'The whole new notes, at most 2,000 characters' },
    },
    required: ['machine', 'notes'],
  },
};

export const PROPOSE_MEMORY = () => ({
  name: 'propose_memory',
  description:
    "For a memory curator run: send a tidy of this scheme's Claude Code memory: the minions' notes (MEMORY.md and its notes, which every minion loads) and the Taskmaster's notes in its taskmaster/ folder (only the Taskmaster loads them), named `taskmaster/<file>`. The server applies it at once, except that with over 3 deletes or over 3 big cuts (an edit to under half the note's length) in one run, all its deletes and big cuts wait on a card in this chat. A member approves those on the card (then you apply them with apply_memory) or ticks them on the Memory page; the decision comes as a message. A note changed since your run began is skipped, never overwritten; when an edit or new note is skipped or fails, the deletes and anything that would wait are held back for you to send again. One change per note file: edit (whole new text, and optionally a new index line), add (new note with its index line), delete, index (only its MEMORY.md line), move (to the other folder, with its index line, or a new one in `line`), or flag (no change, just the reason, for a person to judge). Every change needs a reason people decide from. A newer proposal replaces one still waiting. Never edit memory files yourself in a curator run.",
  inputSchema: {
    type: 'object',
    properties: {
      changes: {
        type: 'array',
        maxItems: 300,
        items: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['edit', 'add', 'delete', 'index', 'flag', 'move'] },
            file: { type: 'string', description: "The note file name, like some-note.md, or taskmaster/some-note.md for one in the Taskmaster's notes (MEMORY.md only with flag)" },
            text: { type: 'string', description: 'edit, add: the whole new note, frontmatter included' },
            line: { type: 'string', description: "add, index (optional on edit and move: a move's goes in the other folder's index): its whole MEMORY.md line, '- [Name](file.md) — hook', under about 150 characters" },
            reason: { type: 'string', maxLength: 500, description: 'Why, in one plain sentence' },
          },
          required: ['action', 'file', 'reason'],
        },
      },
    },
    required: ['changes'],
  },
});

export const APPLY_MEMORY = {
  name: 'apply_memory',
  inputSchema: { type: 'object', properties: {} },
  description:
    "For a memory curator run, only after a member approved your memory tidy card (the approval comes as a message): applies every change on that card to the memory folder through the Memory page's own apply, and returns what changed and what was skipped (a note changed since you proposed it is skipped, never overwritten). Refused before an approval, and for a tidy someone already decided on the Memory page. Never edit memory files yourself.",
};

export const STRIKE_TEXT = {
  name: 'strike_text',
  description:
    'Strike through words of yours that turned out wrong, once you are proven wrong in a disagreement (with the Taskmaster, a minion, or anyone; by a test, git, the live state, a person), quoting them exactly: it finds the newest of your replies, or of your messages to another thread, containing the text, shows that text struck through there, and posts a note with your reason. In your reply, also write the wrong words as `~~…~~` with the fix right after.',
  inputSchema: {
    type: 'object',
    properties: {
      text: { type: 'string', maxLength: 10000, description: 'The wrong words, verbatim from one of your messages (Markdown and all), as short as still pins down the claim (at most 10,000 characters)' },
      reason: { type: 'string', maxLength: 1000, description: 'One sentence (at most 1,000 characters) on what proved it wrong and what is right instead; the note shows it after the struck words, e.g. "git log shows abc123 is on main, so #12 has shipped."' },
    },
    required: ['text', 'reason'],
  },
};

export const MARK_IMAGE = {
  name: 'mark_image',
  description:
    'Point at parts of a picture (#960): boxes, arrows, numbered pins and short labels drawn over it in the chat, which people can hide, and edit or add to before replying. Returns a markdown image line: put it in your reply as it is. Use it when someone asks where something is on a screenshot or your answer points at part of one, instead of describing where.',
  inputSchema: {
    type: 'object',
    properties: {
      image: { type: 'string', description: "The picture: a pasted one's path from the turn's picture line, or a PNG, JPEG, GIF or WebP in your working directory, files folder or shared folder" },
      alt: { type: 'string', description: 'Optional: a few words on what it shows' },
      marks: {
        type: 'array',
        maxItems: 20,
        description: 'Coordinates are percent of the picture from its top left: [0, 0] top left, [100, 100] bottom right',
        items: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['box', 'arrow', 'pin', 'label'] },
            at: { type: 'array', items: { type: 'number' }, description: "[x, y]: a box's corner, an arrow's tail, a pin's or label's centre" },
            to: { type: 'array', items: { type: 'number' }, description: "Box and arrow: [x, y] of the box's opposite corner or the arrow's tip" },
            n: { type: 'integer', description: 'Pin: its number, by default 1, 2, 3 in order' },
            text: { type: 'string', maxLength: 40, description: 'Label: its words' },
            colour: { type: 'string', enum: ['red', 'yellow'], description: 'Optional, default red' },
          },
          required: ['kind', 'at'],
        },
      },
    },
    required: ['image', 'marks'],
  },
};

// Claude Code's permission-prompt tool (--permission-prompt-tool): not one for Claude to call itself.
export const APPROVE = {
  name: 'approve',
  description: 'Used by Claude Code itself to ask people in the chat to approve a tool call. Do not call it yourself.',
  inputSchema: {
    type: 'object',
    properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
    required: ['tool_name', 'input'],
  },
};

/**
 * Post an Approve / Deny card for a tool call and wait, however long it takes, for a person to
 * click. Answers in the shape Claude Code expects from a permission-prompt tool. Anything other
 * than a person's Approve, including errors and expired cards, denies.
 */
async function approve(args: Record<string, unknown>): Promise<string> {
  let decision: { state: string; by?: string; reason?: string; href?: string } | undefined;
  try {
    const { id, refused, allowed } = await call<{ id: string; refused?: string; allowed?: true }>('POST', `/api/tickets/${C().TICKET}/approvals`, { tool_name: args.tool_name, input: args.input ?? {}, tool_use_id: args.tool_use_id });
    if (refused) return JSON.stringify({ behavior: 'deny', message: refused });
    if (allowed) return JSON.stringify({ behavior: 'allow', updatedInput: args.input ?? {} });
    // Each request waits up to half a minute on the server; keep asking until the card is settled.
    for (let failures = 0; !decision || decision.state === 'pending'; ) {
      try {
        decision = await call<{ state: string; by?: string; reason?: string; href?: string }>('GET', `/api/tickets/${C().TICKET}/approvals?id=${encodeURIComponent(id)}`);
        failures = 0;
      } catch (err) {
        if (++failures >= 5) throw err;
        await sleep(2000);
      }
    }
  } catch (err) {
    decision = { state: 'expired', reason: `The approval card failed: ${thrown(err).message}` };
  }
  if (decision!.state === 'allowed') return JSON.stringify({ behavior: 'allow', updatedInput: args.input ?? {} });
  if (decision!.state === 'late')
    return JSON.stringify({
      behavior: 'deny',
      message: `Nobody has answered the approval card yet, so this was not run. The card stays open in this chat: ${decision!.href}. Carry on with everything that does not need this call, don't retry it or work around it, and link the card in your reply. An Approve wakes you to run it.`,
    });
  const message =
    decision!.state === 'denied'
      ? `${decision!.by} denied this in the chat. It was not run. Do not retry it or work around it; say what you needed it for, carry on with anything that does not need it, and hand the commands it needed to a person in your reply.`
      : `Nobody approved this, so it was not run (${decision!.reason ?? 'the card expired'}).`;
  return JSON.stringify({ behavior: 'deny', message });
}

/** Answers this family's tools; NOT_HERE for any other. */
export async function runCardsTool(name: string, args: Record<string, unknown>): Promise<string | typeof NOT_HERE> {
  switch (name) {
    case 'approve':
      return approve(args);
    case 'mark_image': {
      const r = await call('POST', `/api/tickets/${C().TICKET}/mark-image`, args);
      return `Put this line in your reply as it is; the chat draws the marks over the picture (${r.w}x${r.h}):\n${r.markdown}`;
    }
    case 'ask_question': {
      const direct = args.to ? { to: args.to } : {};
      if (args.doc != null && args.questions == null) {
        const ci = args.when_ci_passes === true ? { when_ci_passes: true } : {};
        const { id: questionId, href, armed } = await call('POST', `/api/tickets/${C().TICKET}/questions`, { doc: args.doc, ...direct, ...ci });
        if (armed) return `${armed} End your turn now with a short reply that says the card comes once CI passes, and set state outside.`;
        return `The choices card (id ${questionId}) is in the chat${args.to ? ` for ${args.to}` : ''}; it opens the page. Its link is ${href}: link every mention of it, in this reply and later ones, e.g. [the card below](${href}), and link the card rather than the page when you point people at the choices. End your turn now with a short reply; the picks will come as a message from whoever presses Send on the page.`;
      }
      if (args.secret != null && args.questions == null) {
        const { id: questionId, href } = await call('POST', `/api/tickets/${C().TICKET}/questions`, { secret: args.secret, ...direct });
        return `The secret card (id ${questionId}) is in the chat${args.to ? ` for ${args.to}` : ''}; its link is ${href}: link every mention of it, e.g. [the card below](${href}). End your turn now with a short reply. Once someone saves it, you get a message with the name it was saved as (never the value), and your next turn has it in $CITADEL_SECRET_<NAME>: use it in commands without ever printing it.`;
      }
      if (args.to && args.questions == null) {
        const { href, armed } = await call('POST', `/api/tickets/${C().TICKET}/questions`, { ...direct, notice: args.notice, ...(args.when_ci_passes === true ? { when_ci_passes: true } : {}) });
        if (armed) return `${armed} Nothing comes back from it, so keep working.`;
        return `The notice for ${args.to} is in the chat; its link is ${href}. Nothing comes back from it, so keep working.`;
      }
      // A choices page or a secret card asks on its own: questions beside it would post a plain card and drop the page or field.
      if (args.questions != null && args.doc != null) throw new Error('Pass doc or questions, not both: a choices page (citadel:docs-and-mocks) asks on its own page, and its Send settles the card. Call again with doc alone, or questions alone.');
      if (args.questions != null && args.secret != null) throw new Error('Pass secret or questions, not both: a secret card is one masked field for a password, API key or token. Call again with secret alone; you get only the name it was saved as.');
      if (args.questions == null) throw new Error('questions is required, unless you send a notice to one person (to and notice), ask on a choices page (doc) or ask for a secret (secret)');
      const ci = args.when_ci_passes === true ? { when_ci_passes: true } : {};
      const everyone = args.for_everyone === true ? { for_everyone: true } : {};
      const {
        id: questionId,
        href,
        armed,
        merged,
        stayOpen,
        warning,
      } = await call('POST', `/api/tickets/${C().TICKET}/questions`, {
        questions: args.questions,
        ...(args.not_duplicate === true ? { not_duplicate: true } : {}),
        ...(args.stay_open != null ? { stay_open: args.stay_open } : {}),
        ...(args.kind ? { kind: args.kind } : {}),
        ...(args.hand_off !== undefined ? { hand_off: args.hand_off } : {}),
        ...direct,
        ...ci,
        ...everyone,
      });
      if (armed) return `${armed} End your turn now with a short reply that says the card comes once CI passes, and set state outside.`;
      // A card whose options carry starts (#2050) says once what a pick does, here rather than in the always-loaded schema.
      const starts = (args.questions as { options?: { start?: unknown }[] }[]).some((q) => q.options?.some((o) => o.start))
        ? ` A pick of options with start (no typed words) starts those minions by itself: when that was the whole answer and all started, ${args.stay_open != null || stayOpen ? 'you stay open and are woken to carry on' : 'you and your Taskmaster get it as held mail, and you are closed once nothing is left for people (stay_open on the card says why you carry on instead)'}; else you are woken with what started and what refused. A pick with typed words starts nothing and wakes you as usual. A start joins no build or chain unless it says so (build, start_after: a minion that already exists). Siblings picked on this card chain with after (the leader option's label) and when (live, default, or merged): the leader starts first and the follower is sealed on its new number; a leader not picked is skipped: the follower waits for the nearest picked one before it, else starts at once, its brief saying so.`
        : '';
      // The handoff-set check (#2401): a warning line, first, so it is read before the end-your-turn text.
      const warned = warning ? `${warning}\n` : '';
      if (merged)
        return `${warned}Your earlier question card of this turn was still unanswered, so these questions joined it (up to 8 questions in all): people see one card with one Send and answer all of them in one message. Its link is ${href} (the same one; link it, e.g. [the card below](${href}), "below" this turn, "above" later). End your turn now with a short reply; the answers will come as the next message.${starts}`;
      return `${warned}The question card (id ${questionId}) is in ${args.for_everyone === true ? "the Overlord's chat, for everyone" : 'the chat'}${args.to ? ` for ${args.to}` : ''}${href ? `; its link is ${href}. Link every mention of it, in this reply and later ones, e.g. [${args.for_everyone === true ? "the card in the Overlord's chat" : 'the card below'}](${href})${args.for_everyone === true ? '' : ' ("below" this turn, "above" later)'}` : ''}. End your turn now with a short reply; the answers will come as ${args.to ? `a message from ${args.to}` : 'the next message'}.${args.kind ? '' : ' A plain card you ask later this turn, while this one is still unanswered, joins it (up to 8 questions in all), so people see one card with one Send.'}${starts}`;
    }
    case 'ask_steps': {
      const { id: cardId, href } = await call('POST', `/api/tickets/${C().TICKET}/steps`, args);
      return `The steps card (id ${cardId}) is in the chat${args.to ? ` for ${args.to}` : ''}; its link is ${href}. Link every mention of it, e.g. [the steps below](${href}), and don't repeat the steps in your reply. End your turn now with a short reply: you get one message when every step has worked, or as soon as something's off.`;
    }
    case 'settle_question': {
      const { settled, by_hand } = await call<{ settled: unknown[]; by_hand?: boolean }>('POST', `/api/tickets/${C().TICKET}/settle`, { questionId: args.question_id ?? null, done: args.done });
      if (args.done != null) return `Noted in the chat: ${settled.join(', ')} owes no step now.`;
      return settled.length ? `Settled ${settled.join(', ')}: shown as answered (a plan-type card as withdrawn) in the chat.${by_hand ? ' It asked for a step by hand: if they said they are doing it, or later, it is still owed, so ship with stay_open and waiting_on naming it.' : ''}` : 'No card of yours was open.';
    }
    case 'hold_ship_card': {
      const { also } = await call<{ also?: string }>('POST', `/api/tickets/${await id(args)}/ship-card`, { action: args.action, why: args.why, question: args.question });
      const more = also ? ` ${also}` : '';
      if (args.action === 'lift') return `#${args.ticket_id}'s card is off hold: a press ships it again.`;
      if (args.action === 'withdraw') return `#${args.ticket_id}'s card is withdrawn${args.question ? '' : ', with no newer question for people to open (pass question when there is one)'}. It reads that on its next turn; nothing woke it.${more}`;
      return `#${args.ticket_id}'s card is on hold: a press ships nothing and links your question. When the answer comes, lift or withdraw it that same turn. It reads this on its next turn; nothing woke it.${more}`;
    }
    case 'strike_text':
      await call('POST', `/api/tickets/${C().TICKET}/strike`, { text: args.text, reason: args.reason });
      return 'Struck through in the chat, with your reason in a note.';
    case 'propose_machine_notes': {
      if (!C().MACHINES.includes(String(args.machine ?? '').toLowerCase())) throw new Error(C().MACHINES.length ? `No machine called ${args.machine} that this turn got: it has ${C().MACHINES.join(', ')}` : 'This turn got no connected machines, so there are no notes to propose');
      const { href, owner } = await call('POST', `/api/tickets/${C().TICKET}/machine-notes`, { machine: args.machine, notes: args.notes });
      return `The notes card is in the chat; its link is ${href}. Link every mention of it, e.g. [the notes card below](${href}). Only ${owner ? `${owner} (its owner) or an admin` : 'an admin'} can approve it, and the answer comes as a message. Keep working on what doesn't depend on it.`;
    }
    case 'propose_setting': {
      const { value, ...rest } = args;
      const r = await call<{ href: string; page: string; label: string; link: string | null; admin: boolean; to: string | null }>('POST', `/api/tickets/${C().TICKET}/setting`, 'value' in args ? { ...rest, value } : rest);
      const who = r.to ? `Only ${r.to} can answer it` : r.admin ? 'Only an admin can approve it' : 'Any member can approve it';
      return `The settings card is in the chat; its link is ${r.href}. Link every mention of it, e.g. [the settings card below](${r.href}).${r.link ? ` It has no button (${r.link}): it links to [${r.label}](${r.page}), and the person says when it is done.` : ''} ${who}, and the answer comes as a message. Keep working on what doesn't depend on it.`;
    }
    case 'list_settings': {
      const { lines } = await call<{ lines: string[] }>('GET', `/api/tickets/${C().TICKET}/settings?q=${encodeURIComponent(String(args.query ?? ''))}`);
      return lines.length ? lines.join('\n') : 'No setting matches: try fewer words, or none for all of them.';
    }
    case 'propose_machine_lend': {
      const { href, owner, page, needs } = await call<{ href: string; owner: string | null; page: string; needs: string[] }>('POST', `/api/tickets/${C().TICKET}/machine-lend`, args);
      return `The lending card is in the chat; its link is ${href}. Link every mention of it, e.g. [the lending card below](${href}), and the machine itself as [${String(args.machine).toLowerCase()} on the Machines page](${page}). Only ${owner ? `${owner} (its owner) or an admin` : 'an admin'} can approve it, and the answer comes as a message. Keep working on what doesn't depend on it.${needs.length ? ` The card says what Approve alone doesn't settle: ${needs.join(' ')}` : ''}`;
    }
    case 'propose_host_tool': {
      const { href } = await call('POST', `/api/tickets/${C().TICKET}/host-tool`, { source: args.source, package: args.package, version: args.version, why: args.why });
      return `The host tool card is in the chat; its link is ${href}. Link every mention of it, e.g. [the host tool card below](${href}). Only a member of the ${APP_NAME} scheme can approve it, and the answer comes as a message, then another once it's installed. Keep working on what doesn't depend on it.`;
    }
    case 'propose_memory': {
      const { href, counts, held, line, page } = await call('POST', `/api/tickets/${C().TICKET}/memory-proposal`, { changes: args.changes });
      const report = `${line} Say that in a few plain lines, with a link to [the Memory page](${page}), where what applied can be put back for 30 days.`;
      if (held)
        return `${line} The changes held back were not applied and are on no card: an edit or new note was skipped or failed, and a delete may rest on it (the note merged into it). Read the skipped notes again, then call propose_memory once more with the fixed edits and every change held back that still holds; leave out what already applied. If a note was skipped as changed since your run began, it stays skipped in this run: leave it and any delete that rests on it for the next run. Then report both calls together.`;
      if (!href) return `${report} Nothing waits for a person: close yourself with close_self.`;
      return `${report} The card for what waits (${counts}) is in the chat; its link is ${href}. Link every mention of it. A member approves it there or picks changes on the Memory page, and the answer comes as a message. End your turn now, in state ready. On an approval, call apply_memory; then, or on any other answer, report it and close yourself with close_self.`;
    }
    case 'apply_memory':
      return `${(await call('POST', `/api/tickets/${C().TICKET}/memory-proposal/apply`, {})).line} Report that in a few lines, then close yourself with close_self.`;
    case 'propose_plan': {
      const { href } = await call('POST', `/api/tickets/${C().TICKET}/plans`, { summary: args.summary, plan: args.plan, ...(args.to ? { to: args.to } : {}) });
      return `The plan card is in the chat${args.to ? ` for ${args.to}` : ''}${href ? `; its link is ${href}. Link every mention of it, in this reply and later ones, e.g. [the plan card below](${href})` : ''}. End your turn now with a short reply and write no code; the go or the notes to revise it will come as ${args.to ? `a message from ${args.to}` : 'the next message'}.`;
    }
    default:
      return NOT_HERE;
  }
}
