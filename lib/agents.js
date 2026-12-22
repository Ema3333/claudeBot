// Running the Claude agents (Claude Agent SDK) and the coordinator logic.
import fs from 'node:fs';
import path from 'node:path';
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import * as store from './store.js';
import { refreshUsageSoon } from './usage.js';
import { engineOptions } from './engine.js';
import { getModels } from './models.js';
import { stopWslProcesses, turnEnv } from './wsl.js';

let broadcast = () => {};
export const setBroadcast = (fn) => (broadcast = fn);

const queues = new Map(); // chatId -> Promise (turn queue, one at a time per chat)
const busy = new Map(); // chatId -> queued or running turns
const epochs = new Map(); // chatId -> number that increases on every "stop" (cancels the queue)
const running = new Map(); // chatId -> Map of the running turns: AbortController -> start time (several with duplicable bots)
const copies = new Map(); // chatId -> tasks queued or running on each copy of a duplicable bot
const permissions = new Map(); // message id -> { chatId, finish }
const tasks = new Map(); // taskId -> task assigned by a coordinator

// ---------------------------------------------------------------- status

export function statusSnapshot() {
  const waiting = {};
  for (const p of permissions.values()) waiting[p.chatId] = (waiting[p.chatId] || 0) + 1;
  return {
    busy: Object.fromEntries([...busy].filter(([, n]) => n > 0).map(([k]) => [k, true])),
    // when the current turn started (the oldest one, if several copies are working); absent while only queued
    since: Object.fromEntries([...running].filter(([, turns]) => turns.size).map(([k, turns]) => [k, Math.min(...turns.values())])),
    waiting,
    pendingPermissions: [...permissions.keys()],
  };
}
const pushStatus = () => broadcast({ type: 'status', ...statusSnapshot() });

function addMessage(chatId, msg) {
  const m = { id: store.newId('m'), ts: Date.now(), ...msg };
  store.getMessages(chatId).push(m);
  store.saveChat(chatId);
  broadcast({ type: 'message', chatId, message: m });
  return m;
}

function updateMessage(chatId, m) {
  store.saveChat(chatId);
  broadcast({ type: 'message_update', chatId, message: m });
}

/** Queues a turn. Turns in the same lane run one at a time; by default a chat is a single lane. */
function enqueue(chatId, fn, lane = chatId) {
  const epoch = epochs.get(chatId) || 0;
  busy.set(chatId, (busy.get(chatId) || 0) + 1);
  pushStatus();
  const next = (queues.get(lane) || Promise.resolve())
    .catch(() => {})
    .then(() => ((epochs.get(chatId) || 0) !== epoch ? null : fn()))
    .finally(() => {
      busy.set(chatId, busy.get(chatId) - 1);
      pushStatus();
    });
  queues.set(lane, next);
  return next;
}

const MAX_PARALLEL = 3; // coordinator tasks running at once in a group; further tasks wait for a free slot
const MAX_COPIES = MAX_PARALLEL; // copies of the same bot in a group: more could never run together

const slots = new Map(); // groupId -> { used, waiters: [wake functions] }
const slotsOf = (groupId) => {
  if (!slots.has(groupId)) slots.set(groupId, { used: 0, waiters: [] });
  return slots.get(groupId);
};
/** Lets the queued tasks check again whether there is a free slot, or whether they were cancelled. */
function wakeSlots(groupId) {
  for (const wake of slotsOf(groupId).waiters.splice(0)) wake();
}
/** Runs fn when one of the group's MAX_PARALLEL slots is free; null if it is cancelled while waiting. */
async function withSlot(groupId, cancelled, fn) {
  const slot = slotsOf(groupId);
  while (!cancelled() && slot.used >= MAX_PARALLEL) await new Promise((wake) => slot.waiters.push(wake));
  if (cancelled()) return null;
  slot.used++;
  try {
    return await fn();
  } finally {
    slot.used--;
    wakeSlots(groupId);
  }
}

/** Picks the least loaded copy (1…MAX_COPIES) of a duplicable bot; releaseCopy() frees it when the task ends. */
function takeCopy(chatId) {
  if (!copies.has(chatId)) copies.set(chatId, Array(MAX_COPIES).fill(0));
  const load = copies.get(chatId);
  const i = load.indexOf(Math.min(...load));
  load[i]++;
  return i + 1;
}
const releaseCopy = (chatId, copy) => void copies.get(chatId)[copy - 1]--;

const copyName = (name, copy) => (copy ? `${name} #${copy}` : name);

// ---------------------------------------------------------------- permissions

const HIDDEN_TOOLS = new Set(['ToolSearch']); // internal calls that would only be noise in the chat

const short = (s, n = 180) => {
  s = String(s ?? '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

export function summarizeTool(name, input = {}) {
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return short(input.command);
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return short(input.file_path || input.notebook_path);
    case 'Glob':
    case 'Grep':
      return short(`${input.pattern}${input.path ? `  in ${input.path}` : ''}`);
    case 'WebFetch':
      return short(input.url);
    case 'WebSearch':
      return short(input.query);
    case 'Task':
    case 'Agent':
      return short(input.description || input.prompt);
    case 'TodoWrite':
      return `${(input.todos || []).length} to-dos`;
    case 'mcp__team__assign_task':
      return short(`${input.bot} → ${input.task}`, 240);
    case 'mcp__team__continue_task':
      return short(`${input.task_id}${input.message ? ` → ${input.message}` : ''}`, 240);
    case 'mcp__team__wait_for_tasks':
      return input.task_ids?.length ? input.task_ids.join(', ') : 'all tasks';
    case 'mcp__team__list_team':
    case 'mcp__team__task_status':
      return '';
    default:
      return short(JSON.stringify(input));
  }
}

function requestPermission(chatId, who, toolName, input, signal, reason) {
  return new Promise((resolve) => {
    let details = JSON.stringify(input, null, 2);
    if (details.length > 6000) details = `${details.slice(0, 6000)}\n…`;
    const msg = addMessage(chatId, {
      role: 'permission',
      who,
      tool: toolName,
      summary: summarizeTool(toolName, input),
      details,
      reason: reason || '',
      status: 'pending',
    });
    const finish = (allow, note) => {
      if (!permissions.has(msg.id)) return;
      permissions.delete(msg.id);
      msg.status = allow ? 'allowed' : 'denied';
      updateMessage(chatId, msg);
      pushStatus();
      resolve(
        allow
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: note || 'The user denied permission for this action.' },
      );
    };
    permissions.set(msg.id, { chatId, finish });
    signal?.addEventListener('abort', () => finish(false, 'Operation interrupted.'), { once: true });
    pushStatus();
  });
}

export const answerPermission = (id, allow) => permissions.get(id)?.finish(Boolean(allow));

function permissionOptions(mode, chatId, who) {
  if (mode === 'full') return { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true };
  return {
    permissionMode: mode === 'edits' ? 'acceptEdits' : 'default',
    canUseTool: (toolName, input, { signal, decisionReason }) =>
      requestPermission(chatId, who, toolName, input, signal, decisionReason),
  };
}

// ---------------------------------------------------------------- one agent turn

// Automatic compaction. With 1M-token models Claude Code would only compact around 967k: every call
// would resend huge conversations, so the user chooses the limit (settings.compactLimit). Claude Code
// takes a window size and compacts ~33k tokens before it is full.
const COMPACT_MARGIN = 33_000;
const autoCompactWindow = () => store.getDb().settings.compactLimit + COMPACT_MARGIN;

// Whatever a tool returns stays in the context and is sent again on every following call.
// Longer command output goes to a file (the agent gets a preview and the path); longer files are read in parts.
const BASH_OUTPUT_CHARS = 12_000; // default 30,000
const FILE_READ_TOKENS = 12_000; // default 25,000

const STOP_GRACE_MS = 3000; // time an agent has to stop by itself before its process is closed

// Tools the members do not need: each one adds tokens to the context of every call.
const MEMBER_DISALLOWED = [
  'CronCreate', 'CronDelete', 'CronList', 'EnterWorktree', 'ExitWorktree', 'ListAgents', 'McpTaskCheck',
  'PushNotification', 'RemoteTrigger', 'ReportFindings', 'SavePlugin', 'ScheduleWakeup', 'SendMessage',
  'Skill', 'TaskStop', 'NotebookEdit',
];

/**
 * Lightweight configuration for members: none of the user's personal skills, plugins and MCP servers,
 * nor their global settings (~/.claude), only the project's. A base of ~23k tokens instead of ~38k.
 */
const LIGHT_OPTIONS = {
  skills: [],
  strictMcpConfig: true,
  settingSources: ['project', 'local'],
};

function checkFolder(cwd) {
  if (!cwd) throw new Error('No working folder set.');
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`The folder "${cwd}" does not exist.`);
}

/**
 * Runs one turn: sends `prompt` to the agent (resuming its session for that folder) and
 * streams text, tools used and permission requests into the chat.
 * Returns the final text of the response.
 */
async function runAgentTurn({ chatId, copy, entity, prompt, cwd, systemAppend, model, effort, mode, mcpServers, allowedTools, light, controller, startedAt, outcome = {} }) {
  checkFolder(cwd);
  const add = (msg) => addMessage(chatId, copy ? { ...msg, copy } : msg);
  const engine = await engineOptions();
  const sessionKey = path.resolve(cwd).toLowerCase();
  entity.sessions ??= {};

  const attempt = async (resume) => {
    let live = null; // assistant message being streamed
    let lastAssistant = null;
    let finalText = '';
    let started = false;
    let usedModel = ''; // actual model (e.g. claude-opus-5-6), shown below the response

    const closeLive = () => {
      if (!live) return;
      live.streaming = false;
      updateMessage(chatId, live);
      live = null;
    };

    // Aborting the SDK directly leaves the agent working (and using tokens) for several seconds:
    // first ask it to stop, which also saves the conversation, then close the process.
    const kill = new AbortController();
    const turnId = store.newId('turn');
    let background = []; // ids of the commands and subagents running in the background
    let stopping = null;
    let replied = false;

    // With a plain text prompt the SDK closes the agent's input at the first reply, and from then on it
    // could no longer be told to stop. Keep it open until nothing is running in the background.
    let closeInput;
    const inputClosed = new Promise((r) => (closeInput = r));
    async function* input() {
      yield { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null };
      await inputClosed;
    }
    const closeIfIdle = () => {
      if (replied && !background.length) closeInput();
    };
    const q = query({
      prompt: input(),
      options: {
        ...engine,
        cwd,
        model: model || undefined,
        effort: effort || undefined,
        resume,
        abortController: kill,
        includePartialMessages: true,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: systemAppend },
        disallowedTools: ['AskUserQuestion', ...(light ? MEMBER_DISALLOWED : [])],
        mcpServers,
        allowedTools,
        ...(light ? LIGHT_OPTIONS : {}),
        env: { ...process.env, ...turnEnv(turnId), CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: String(FILE_READ_TOKENS) },
        settings: { autoCompactWindow: autoCompactWindow(), bashOutputMaxChars: BASH_OUTPUT_CHARS },
        ...permissionOptions(mode, chatId, entity.name),
      },
    });

    const stop = () => {
      const timeout = new Promise((r) => setTimeout(r, STOP_GRACE_MS)).then(() => kill.abort());
      const interrupt = Promise.resolve()
        .then(() => q.interrupt())
        .catch(() => kill.abort());
      // background commands would survive the agent: stop them while it is still there to do it
      stopping = Promise.race([timeout, Promise.allSettled([interrupt, ...background.map((id) => q.stopTask(id))])]);
      if (replied) stopping.then(() => kill.abort()); // idle: no other message would end the loop
    };
    if (controller.signal.aborted) stop();
    else controller.signal.addEventListener('abort', stop, { once: true });

    try {
      for await (const msg of q) {
        if (controller.signal.aborted) {
          if (msg.type === 'result') {
            await stopping;
            break;
          }
          if (msg.type !== 'system') continue; // whatever arrives after the stop is not shown
        }
        if (msg.type === 'system' && msg.subtype === 'init') {
          started = true;
          usedModel = msg.model || '';
          entity.sessions[sessionKey] = msg.session_id;
          store.saveDb();
        } else if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') {
          background = msg.tasks.map((t) => t.task_id);
          closeIfIdle();
        } else if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
          closeLive();
          const before = msg.compact_metadata?.pre_tokens;
          add({
            role: 'system',
            text: `Context compacted${before ? ` (was ~${Math.round(before / 1000)}k tokens)` : ''}: the oldest part of the conversation is now a summary.`,
          });
        } else if (msg.type === 'stream_event' && !msg.parent_tool_use_id) {
          const ev = msg.event;
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
            if (!live) live = lastAssistant = add({ role: 'assistant', text: '', streaming: true });
            live.text += ev.delta.text;
            broadcast({ type: 'delta', chatId, id: live.id, text: ev.delta.text });
          }
        } else if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
          for (const block of msg.message?.content || []) {
            if (block.type === 'text') {
              if (live) {
                live.text = block.text;
                closeLive();
              } else if (block.text.trim()) {
                lastAssistant = add({ role: 'assistant', text: block.text });
              }
              if (block.text.trim()) finalText = block.text;
            } else if (block.type === 'tool_use' && !HIDDEN_TOOLS.has(block.name)) {
              closeLive();
              add({ role: 'tool', tool: block.name, summary: summarizeTool(block.name, block.input) });
            }
          }
        } else if (msg.type === 'rate_limit_event') {
          refreshUsageSoon(1000);
        } else if (msg.type === 'result') {
          closeLive();
          replied = true;
          closeIfIdle();
          refreshUsageSoon();
          if (msg.session_id) {
            entity.sessions[sessionKey] = msg.session_id;
            store.saveDb();
          }
          if (msg.subtype === 'success' && !msg.is_error) {
            finalText = msg.result || finalText;
            if (lastAssistant) {
              lastAssistant.meta = { duration: Date.now() - startedAt, cost: msg.total_cost_usd, turns: msg.num_turns, model: usedModel };
              updateMessage(chatId, lastAssistant);
            }
          } else {
            const why = msg.result || (msg.errors || []).join('\n') || msg.subtype;
            add({ role: 'error', text: why });
            outcome.status = 'error';
            finalText = finalText || `Error: ${why}`;
          }
        }
      }
      if (controller.signal.aborted) throw new Error('Interrupted.');
    } catch (err) {
      closeLive();
      err.started = started;
      throw err;
    } finally {
      closeInput();
      controller.signal.removeEventListener('abort', stop);
      if (controller.signal.aborted) void stopWslProcesses(turnId);
    }
    return finalText;
  };

  const resume = entity.sessions[sessionKey];
  try {
    return await attempt(resume);
  } catch (err) {
    if (controller.signal.aborted) throw err;
    // The saved session no longer exists: start over with a new conversation.
    if (resume && !err.started) {
      delete entity.sessions[sessionKey];
      store.saveDb();
      return await attempt(undefined);
    }
    throw err;
  }
}

async function guardedTurn(chatId, params, externalSignal) {
  const controller = new AbortController();
  if (externalSignal) {
    if (externalSignal.aborted) {
      if (params.outcome) params.outcome.status = 'interrupted';
      return '(cancelled)';
    }
    externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  if (!running.has(chatId)) running.set(chatId, new Map());
  const startedAt = Date.now();
  running.get(chatId).set(controller, startedAt);
  pushStatus();
  const tag = params.copy ? { copy: params.copy } : {};
  try {
    return await runAgentTurn({ chatId, controller, startedAt, ...params });
  } catch (err) {
    if (params.outcome) params.outcome.status = controller.signal.aborted ? 'interrupted' : 'error';
    if (controller.signal.aborted) {
      addMessage(chatId, { role: 'system', text: 'Interrupted.', ...tag });
      return '(interrupted)';
    }
    addMessage(chatId, { role: 'error', text: err?.message || String(err), ...tag });
    return `Error: ${err?.message || err}`;
  } finally {
    running.get(chatId).delete(controller);
  }
}

// ---------------------------------------------------------------- group members

/** For every agent: the user cannot see how long a command will take, nor when it would be cut off. */
const LONG_COMMANDS = `Long commands (tests, builds, simulations, anything that may take more than about 2 minutes):
- Before launching one, write a short message to the user, in their language, with: what you are launching, the estimated duration and what the estimate is based on, the timeout you set, and the clock time at which it would be stopped. If you have nothing to base an estimate on, say so instead of guessing.
- The timeout to report is the shortest one that applies: the tool's own, a \`timeout\` inside the command or script, or the test's own limit. Set it to at least twice the estimate.
- Estimate for the way you actually run it: fewer processes than the documented run, or other heavy work at the same time, make it longer. Use the free cores without starting more busy processes than there are cores.
- Prefer commands that print progress or save partial results, so a timeout does not lose everything.
- If your reply ends while the command is still running, repeat the estimated end time and the timeout in it.`;

function memberSystemPrompt(bot, group) {
  const coord = group.coordinatorName || 'Coordinator';
  return [
    `You are "${bot.name}", a ClaudeBot agent, member of the group "${group.name}" led by ${coord}.`,
    bot.description ? `Your role: ${bot.description}` : '',
    bot.instructions ? `Instructions:\n${bot.instructions}` : '',
    `The group works in the folder ${group.cwd}, alongside other agents that may be working in parallel with you.`,
    `You usually receive tasks from ${coord}: touch only the files your task needs and finish with a short report (files changed, outcome, open issues). Save tokens: everything you read stays in your context and is paid for again at every step, so search first and read only the parts you need, never print whole files or long logs, do not read the same thing twice, and group related commands into one call. Sometimes the user writes to you directly instead: in that case, reply to the user.`,
    LONG_COMMANDS,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Message to a group member: from the user (empty from) or from the coordinator.
 * With `taskSessions` (the coordinator's tasks, already self-contained) the turn uses the task's own
 * conversation: context does not pile up from task to task, the direct conversation with the user
 * stays as it was, and an interrupted task can be continued. These turns also wait for a free slot.
 * `outcome.status` is set to 'interrupted' or 'error' if the turn does not finish.
 * `copy` is the number of the copy of a duplicable bot: each copy has its own queue, so copies work in parallel.
 */
export function sendToMember(groupId, botId, text, { from, prompt, signal, taskSessions, outcome, copy, effort } = {}) {
  const group = store.findGroup(groupId);
  const bot = store.findBot(botId);
  if (!group || !bot || !group.memberIds.includes(botId)) return Promise.resolve('Error: member not found.');
  const chatId = store.memberChatId(groupId, botId);
  addMessage(chatId, { role: 'user', text, from: from || null, ...(copy ? { copy } : {}) });
  const epoch = epochs.get(chatId) || 0;
  const cancelled = () => Boolean(signal?.aborted) || (epochs.get(chatId) || 0) !== epoch;
  signal?.addEventListener('abort', () => wakeSlots(groupId), { once: true });
  const turn = () => {
    // each bot has a separate conversation in each group
    const sessions = taskSessions || ((group.memberSessions ??= {})[botId] ??= {});
    return guardedTurn(
      chatId,
      {
        copy,
        outcome,
        entity: { name: copyName(bot.name, copy), sessions },
        light: true,
        prompt: prompt || text,
        cwd: group.cwd,
        systemAppend: memberSystemPrompt(bot, group),
        model: bot.model,
        effort: effort ?? bot.effort,
        mode: bot.permissionMode,
      },
      signal,
    );
  };
  return enqueue(chatId, () => (taskSessions ? withSlot(groupId, cancelled, turn) : turn()), copy ? `${chatId}#${copy}` : chatId);
}

// ---------------------------------------------------------------- groups and coordinator

const membersOf = (group) => group.memberIds.map(store.findBot).filter(Boolean);

const TASK_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// Ability and price of each model compared with Sonnet (API list prices, December 2026).
const MODEL_TIERS = {
  haiku: 'fastest and simplest, by far the cheapest',
  sonnet: 'capable, cost 1x',
  opus: 'smarter, cost 2x',
  fable: 'smartest, cost 4x',
};

function modelLabel(model) {
  const id = model || getModels()[''] || '';
  const family = Object.keys(MODEL_TIERS).find((k) => id.includes(k));
  return family ? `${family}: ${MODEL_TIERS[family]}` : 'default model';
}

/** A member's line in the team list: model and cost, and what the coordinator is allowed to do with it. */
function describeMember(b) {
  const traits = [modelLabel(b.model), !b.effortAuto && b.effort && `fixed ${b.effort} effort`, b.duplicable && 'duplicable', b.effortAuto && 'you choose the effort'].filter(Boolean);
  return `- ${b.name}${traits.length ? ` [${traits.join(', ')}]` : ''}${b.description ? `: ${b.description}` : ''}`;
}

function coordinatorSystemPrompt(group) {
  const members = membersOf(group);
  const team = members.map(describeMember).join('\n');
  const head = [
    `You are "${group.coordinatorName || 'Coordinator'}", the coordinator of the group "${group.name}" in ClaudeBot.`,
    group.description ? `Group goal: ${group.description}` : '',
  ];
  if (!team) {
    return [
      ...head,
      `You work in the folder ${group.cwd}. The group has no members for now: do the work yourself directly.`,
      LONG_COMMANDS,
      group.instructions ? `Additional instructions:\n${group.instructions}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  return [
    ...head,
    `Your team works in the folder ${group.cwd}:\n${team}`,
    `Your job is to plan, delegate and verify, not to do everything yourself:
1. Understand the request. Look at the project only as much as needed to divide the work (folder structure, file names, a few key files at most): do not read it in depth, because members read the files for their own task themselves and every file read twice costs.
2. Divide the work into as few tasks as possible: one by default, two or three only if the parts are truly independent and each is substantial. Every task costs about 20k tokens before it starts, plus reading its files, so keep work on the same files or needing the same background in one task. Assign each with assign_task. Members do not see this conversation or previous tasks: every task must state the goal, files involved, constraints, useful context from previous steps and what to report back. Put short shared rules in the task itself instead of in a file each member has to read.
3. Tasks run in parallel, up to ${MAX_PARALLEL} at a time in the group; the others wait their turn. Do not have two members modify the same files at the same time; if one step depends on another, wait for the first result before assigning it.
4. Collect the results with wait_for_tasks (no need to poll with task_status) and check them without redoing the work. For corrections or closely related next steps use continue_task: the member still remembers the files it read. Use it also for interrupted or failed tasks: never assign them again from scratch, unless they must move to another member.
5. At the end, summarize for the user what each member did and what remains open.
For simple questions or minimal work, answer or act directly: a task would cost more.`,
    `${LONG_COMMANDS}\n- When a member's report mentions a command still running, pass its estimate and timeout on to the user.`,
    `Choosing the member: the user pays for every token and has a usage limit, so for each task judge how complex it is and pick the cheapest member that can do it well. The user's description says what each member is for; the label in brackets says how smart its model is and how much it costs.
- Mechanical or routine work (translations, renames, formatting, simple scripts, summaries): the cheapest suitable member.
- Ordinary development: a mid-level member.
- Smarter, more expensive members: only for hard design, subtle bugs or work where a mistake is costly. Being free or specialized is not enough of a reason.
If a cheaper member fails for lack of ability, then move the task to a smarter one, passing on what was learned.`,
    members.some((b) => b.duplicable)
      ? `Members marked "duplicable" can work on several tasks at once: call assign_task several times with the same name and each task goes to a separate copy (up to ${MAX_COPIES} at a time, further tasks are queued). Use this when the work splits into independent parts of the same kind; copies must not modify the same files either. Other members do one task at a time.`
      : '',
    members.some((b) => b.effortAuto)
      ? 'For members marked "you choose the effort", set the effort parameter of assign_task according to the difficulty of the task. Always set it, as low as the task allows: low for mechanical work, medium for ordinary work, high for code that needs care, xhigh or max only for truly hard problems, because they are slower and use more. For other members the effort is fixed.'
      : '',
    group.instructions ? `Additional instructions:\n${group.instructions}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

const REPORT = 'When you are done, reply with a short report: what you did, files changed, outcome, open issues.';

const text = (t) => ({ content: [{ type: 'text', text: t }] });

const STATUS_NOTE = {
  interrupted: 'interrupted before finishing: resume it with continue_task',
  error: 'failed: if the cause was temporary (e.g. the usage limit), resume it with continue_task',
};

const MAX_SAVED_TASKS = 20; // per group: enough to continue recent work without bloating db.json

/** Tasks are saved with their conversation, so they can be continued even after closing the program. */
function saveTask(group, t) {
  const { id, botId, botName, task, effort, status, sessions } = t;
  const saved = (group.tasks ??= []);
  const i = saved.findIndex((x) => x.id === id);
  const record = { id, botId, botName, task, effort, status, sessions };
  if (i >= 0) saved[i] = record;
  else saved.push(record);
  while (saved.length > MAX_SAVED_TASKS) {
    const old = saved.findIndex((x) => x.status !== 'running');
    if (old < 0) break;
    saved.splice(old, 1);
  }
  store.saveDb();
}

// Tasks that were running when the program closed can be continued like the interrupted ones.
for (const g of store.getDb().groups) for (const t of g.tasks || []) if (t.status === 'running') t.status = 'interrupted';

function findTask(group, id) {
  const live = tasks.get(id);
  if (live) return live.groupId === group.id ? live : null;
  const saved = (group.tasks || []).find((t) => t.id === id);
  return saved ? { ...saved, groupId: group.id, result: '', collected: true } : null;
}

/** Starts (or resumes) a task; `shown` is the text shown in the chats, `prompt` what the member receives. */
function startTask(group, member, t, { shown, prompt }) {
  const from = group.coordinatorName || 'Coordinator';
  const chatId = store.memberChatId(group.id, member.id);
  const copy = member.duplicable ? takeCopy(chatId) : undefined;
  const ctl = new AbortController();
  const outcome = {};
  Object.assign(t, { copy, ctl, status: 'running', result: '', collected: false });
  t.sessions ??= {};
  const card = addMessage(group.id, { role: 'task', taskId: t.id, botId: member.id, botName: member.name, copy, effort: t.effort, task: shown, status: 'running' });
  tasks.set(t.id, t);
  saveTask(group, t);
  t.promise = sendToMember(group.id, member.id, shown, { from, prompt, signal: ctl.signal, taskSessions: t.sessions, outcome, copy, effort: t.effort })
    .then((result) => {
      // no result: stopped while it was still queued
      t.status = outcome.status || (result == null ? 'interrupted' : 'done');
      t.result = result ?? '(stopped before it started)';
    })
    .catch((err) => {
      t.result = String(err?.message || err);
      t.status = 'error';
    })
    .finally(() => {
      if (copy) releaseCopy(chatId, copy);
      card.status = t.status;
      card.result = short(t.result, 3000);
      updateMessage(group.id, card);
      if (tasks.get(t.id) === t) saveTask(group, t); // not after "New conversation"
    });
}

/** Reminder for the coordinator, added to the user's message, of the tasks left unfinished. */
function unfinishedNote(group) {
  const open = (group.tasks || []).filter((t) => t.status === 'interrupted' || t.status === 'error');
  if (!open.length) return '';
  const lines = open.map((t) => `- ${t.id} (${t.botName}, ${t.status}): ${short(t.task.replace(/\s+/g, ' '), 100)}`);
  return `\n\n[Note from ClaudeBot: these tasks did not finish. If the user wants that work done, resume them with continue_task, which keeps what the member already read; otherwise ignore them.\n${lines.join('\n')}]`;
}

function formatTask(t) {
  const head = `[${t.id}] ${copyName(t.botName, t.copy)} — ${t.status === 'running' ? 'in progress' : t.status === 'done' ? 'completed' : STATUS_NOTE[t.status] || t.status}`;
  return t.status === 'running' ? head : `${head}\n${t.result || '(no text)'}`;
}

function createTeamServer(group) {
  const coordName = group.coordinatorName || 'Coordinator';
  return createSdkMcpServer({
    name: 'team',
    version: '1.0.0',
    timeout: 60 * 60 * 1000,
    alwaysLoad: true, // used in almost every turn: no need to look them up with ToolSearch first
    tools: [
      tool('list_team', 'Lists the team members with their description and whether they are busy.', {}, async () => {
        const st = statusSnapshot();
        const lines = membersOf(group).map(
          (b) =>
            describeMember(b) +
            (!st.busy[store.memberChatId(group.id, b.id)] ? '' : b.duplicable ? ' (working: new tasks go to other copies)' : ' (busy: new tasks are queued)'),
        );
        return text(lines.join('\n') || 'The team is empty.');
      }),

      tool(
        'assign_task',
        'Assigns a task to a team member. The task runs in parallel with the others; returns an id to pass to wait_for_tasks. The member does not see the conversation: write a complete, self-contained task.',
        {
          bot: z.string().describe('Name of the member'),
          task: z.string().describe('The task, complete and self-contained'),
          effort: z.enum(TASK_EFFORTS).optional().describe('Reasoning effort for this task; only for members marked "you choose the effort", ignored for the others'),
        },
        async ({ bot, task, effort: wanted }) => {
          const member = membersOf(group).find((b) => b.name.trim().toLowerCase() === bot.trim().toLowerCase());
          if (!member) {
            return text(`No member is named "${bot}". Members: ${membersOf(group).map((b) => b.name).join(', ')}`);
          }
          const effort = member.effortAuto ? wanted : undefined; // undefined: the bot's own effort
          const t = { id: store.newId('t'), groupId: group.id, botId: member.id, botName: member.name, task, effort };
          startTask(group, member, t, {
            shown: task,
            prompt: `[Task from ${coordName}, coordinator of the group "${group.name}"]\n\n${task}\n\n${REPORT}`,
          });
          return text(`Task ${t.id} assigned to ${copyName(member.name, t.copy)}${effort ? ` with ${effort} effort` : ''}.${wanted && !member.effortAuto ? ' The effort of this member is fixed: the requested one was ignored.' : ''} Use wait_for_tasks to get the result.`);
        },
      ),

      tool(
        'continue_task',
        'Resumes a task in its own conversation, with the same member: the member remembers what it read and did, so it costs much less than a new task. For interrupted or failed tasks, and for corrections or follow-ups on completed ones.',
        {
          task_id: z.string().describe('Task id'),
          message: z.string().optional().describe('Corrections or further instructions; leave it out to just finish the task'),
        },
        async ({ task_id, message }) => {
          const t = findTask(group, task_id);
          if (!t) return text(`Task ${task_id} not found: assign a new one with assign_task.`);
          if (t.status === 'running') return text(`Task ${task_id} is still in progress: wait for it with wait_for_tasks.`);
          const member = membersOf(group).find((b) => b.id === t.botId);
          if (!member) return text(`${t.botName} is no longer in the group: assign the task to another member.`);
          const finished = t.status === 'done';
          if (finished && !message) return text(`Task ${task_id} is already completed: write in message what else to do.`);
          startTask(group, member, t, {
            shown: message ? `Continue: ${message}` : `Continue the interrupted task: ${t.task}`,
            // the original task is repeated in case its conversation no longer exists
            prompt: [
              `[From ${coordName}, coordinator of the group "${group.name}"]`,
              finished
                ? 'Follow-up on the task you completed.'
                : 'Your task was interrupted. Continue from where you left off without rereading what you already have; just check whether your last change was saved.',
              message || '',
              `Original task, for reference:\n${t.task}`,
              REPORT,
            ]
              .filter(Boolean)
              .join('\n\n'),
          });
          return text(`Task ${t.id} resumed by ${copyName(member.name, t.copy)}. Use wait_for_tasks to get the result.`);
        },
      ),

      tool(
        'wait_for_tasks',
        'Waits for the given tasks to finish (if none are given, all those not yet collected) and returns their results. If time runs out, returns the finished ones and says which are still in progress.',
        {
          task_ids: z.array(z.string()).optional().describe('Task ids; if omitted, all those not yet collected'),
          timeout_minutes: z.number().optional().describe('Maximum time to wait, in minutes (default 20)'),
        },
        async ({ task_ids, timeout_minutes }) => {
          const list = [...tasks.values()].filter(
            (t) => t.groupId === group.id && (task_ids?.length ? task_ids.includes(t.id) : !t.collected),
          );
          if (!list.length) return text(`No tasks to wait for.${unfinishedNote(group)}`);
          const ms = Math.max(1, Math.min(timeout_minutes ?? 20, 55)) * 60 * 1000;
          let timer;
          await Promise.race([
            Promise.allSettled(list.map((t) => t.promise)),
            new Promise((r) => (timer = setTimeout(r, ms))),
          ]);
          clearTimeout(timer);
          for (const t of list) if (t.status !== 'running') t.collected = true;
          return text(list.map(formatTask).join('\n\n'));
        },
      ),

      tool('task_status', 'Shows the status of all tasks assigned in this group, without waiting.', {}, async () => {
        const live = [...tasks.values()].filter((t) => t.groupId === group.id);
        // after a restart only the saved ones are left
        const list = [...(group.tasks || []).filter((t) => !tasks.has(t.id)), ...live];
        return text(list.map((t) => `[${t.id}] ${copyName(t.botName, t.copy)} — ${STATUS_NOTE[t.status] || t.status}: ${short(t.task, 120)}`).join('\n') || 'No tasks.');
      }),
    ],
  });
}

export function sendToGroup(groupId, userText) {
  const group = store.findGroup(groupId);
  if (!group) return Promise.resolve();
  addMessage(groupId, { role: 'user', text: userText });
  return enqueue(groupId, () =>
    guardedTurn(groupId, {
      entity: { ...group, name: group.coordinatorName || 'Coordinator', sessions: (group.sessions ??= {}) },
      prompt: userText + unfinishedNote(group),
      cwd: group.cwd,
      systemAppend: coordinatorSystemPrompt(group),
      model: group.model,
      effort: group.effort,
      mode: group.permissionMode,
      mcpServers: { team: createTeamServer(group) },
      allowedTools: ['mcp__team__list_team', 'mcp__team__assign_task', 'mcp__team__continue_task', 'mcp__team__wait_for_tasks', 'mcp__team__task_status'],
    }),
  );
}

// ---------------------------------------------------------------- commands

export function stopChat(chatId) {
  epochs.set(chatId, (epochs.get(chatId) || 0) + 1);
  for (const controller of running.get(chatId)?.keys() || []) controller.abort();
  for (const t of tasks.values()) if (t.groupId === chatId && t.status === 'running') t.ctl.abort();
  wakeSlots(chatId.split('~')[0]);
}

/** Stops the coordinator and all members of a group. */
export function stopGroup(group) {
  stopChat(group.id);
  for (const id of group.memberIds) stopChat(store.memberChatId(group.id, id));
}

function clear(chatId) {
  store.clearChat(chatId);
  broadcast({ type: 'chat_cleared', chatId });
}

/** New conversation: for a group everything restarts (coordinator and members), for a member only that one. */
export function resetChat(chatId) {
  const r = store.resolveChat(chatId);
  if (!r) return;
  const { group, bot } = r;
  if (bot) {
    stopChat(chatId);
    (group.memberSessions ??= {})[bot.id] = {};
    clear(chatId);
  } else {
    stopGroup(group);
    for (const t of [...tasks.values()]) if (t.groupId === group.id) tasks.delete(t.id);
    group.tasks = [];
    group.sessions = {};
    group.memberSessions = {};
    clear(group.id);
    for (const id of group.memberIds) clear(store.memberChatId(group.id, id));
  }
  store.saveDb();
}
