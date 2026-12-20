// Esecuzione degli agenti Claude (Claude Agent SDK) e logica del coordinatore.
import fs from 'node:fs';
import path from 'node:path';
import { query, tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import * as store from './store.js';
import { refreshUsageSoon } from './usage.js';

let broadcast = () => {};
export const setBroadcast = (fn) => (broadcast = fn);

const queues = new Map(); // chatId -> Promise (coda dei turni, uno alla volta per chat)
const busy = new Map(); // chatId -> turni in coda o in corso
const epochs = new Map(); // chatId -> numero che aumenta a ogni "stop" (annulla la coda)
const running = new Map(); // chatId -> AbortController del turno in corso
const permissions = new Map(); // id messaggio -> { chatId, finish }
const tasks = new Map(); // taskId -> compito assegnato da un coordinatore

// ---------------------------------------------------------------- stato

export function statusSnapshot() {
  const waiting = {};
  for (const p of permissions.values()) waiting[p.chatId] = (waiting[p.chatId] || 0) + 1;
  return {
    busy: Object.fromEntries([...busy].filter(([, n]) => n > 0).map(([k]) => [k, true])),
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

function enqueue(chatId, fn) {
  const epoch = epochs.get(chatId) || 0;
  busy.set(chatId, (busy.get(chatId) || 0) + 1);
  pushStatus();
  const next = (queues.get(chatId) || Promise.resolve())
    .catch(() => {})
    .then(() => ((epochs.get(chatId) || 0) !== epoch ? null : fn()))
    .finally(() => {
      busy.set(chatId, busy.get(chatId) - 1);
      pushStatus();
    });
  queues.set(chatId, next);
  return next;
}

// ---------------------------------------------------------------- permessi

const HIDDEN_TOOLS = new Set(['ToolSearch']); // chiamate interne che in chat sarebbero solo rumore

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
      return `${(input.todos || []).length} attività`;
    case 'mcp__team__assign_task':
      return short(`${input.bot} → ${input.task}`, 240);
    case 'mcp__team__wait_for_tasks':
      return input.task_ids?.length ? input.task_ids.join(', ') : 'tutti i compiti';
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
          : { behavior: 'deny', message: note || "L'utente ha negato il permesso per questa azione." },
      );
    };
    permissions.set(msg.id, { chatId, finish });
    signal?.addEventListener('abort', () => finish(false, 'Operazione interrotta.'), { once: true });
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

// ---------------------------------------------------------------- un turno di un agente

function checkFolder(cwd) {
  if (!cwd) throw new Error('Nessuna cartella di lavoro impostata.');
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`La cartella "${cwd}" non esiste.`);
}

/**
 * Esegue un turno: invia `prompt` all'agente (riprendendo la sua sessione per quella cartella),
 * riversa in chat testo in streaming, strumenti usati e richieste di permesso.
 * Restituisce il testo finale della risposta.
 */
async function runAgentTurn({ chatId, entity, prompt, cwd, systemAppend, model, effort, mode, mcpServers, allowedTools, controller }) {
  checkFolder(cwd);
  const sessionKey = path.resolve(cwd).toLowerCase();
  entity.sessions ??= {};

  const attempt = async (resume) => {
    let live = null; // messaggio dell'assistente in streaming
    let lastAssistant = null;
    let finalText = '';
    let started = false;

    const closeLive = () => {
      if (!live) return;
      live.streaming = false;
      updateMessage(chatId, live);
      live = null;
    };

    const q = query({
      prompt,
      options: {
        cwd,
        model: model || undefined,
        effort: effort || undefined,
        resume,
        abortController: controller,
        includePartialMessages: true,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: systemAppend },
        disallowedTools: ['AskUserQuestion'],
        mcpServers,
        allowedTools,
        ...permissionOptions(mode, chatId, entity.name),
      },
    });

    try {
      for await (const msg of q) {
        if (msg.type === 'system' && msg.subtype === 'init') {
          started = true;
          entity.sessions[sessionKey] = msg.session_id;
          store.saveDb();
        } else if (msg.type === 'stream_event' && !msg.parent_tool_use_id) {
          const ev = msg.event;
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
            if (!live) live = lastAssistant = addMessage(chatId, { role: 'assistant', text: '', streaming: true });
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
                lastAssistant = addMessage(chatId, { role: 'assistant', text: block.text });
              }
              if (block.text.trim()) finalText = block.text;
            } else if (block.type === 'tool_use' && !HIDDEN_TOOLS.has(block.name)) {
              closeLive();
              addMessage(chatId, { role: 'tool', tool: block.name, summary: summarizeTool(block.name, block.input) });
            }
          }
        } else if (msg.type === 'rate_limit_event') {
          refreshUsageSoon(1000);
        } else if (msg.type === 'result') {
          closeLive();
          refreshUsageSoon();
          if (msg.session_id) {
            entity.sessions[sessionKey] = msg.session_id;
            store.saveDb();
          }
          if (msg.subtype === 'success' && !msg.is_error) {
            finalText = msg.result || finalText;
            if (lastAssistant) {
              lastAssistant.meta = { duration: msg.duration_ms, cost: msg.total_cost_usd, turns: msg.num_turns };
              updateMessage(chatId, lastAssistant);
            }
          } else {
            const why = msg.result || (msg.errors || []).join('\n') || msg.subtype;
            addMessage(chatId, { role: 'error', text: why });
            finalText = finalText || `Errore: ${why}`;
          }
        }
      }
    } catch (err) {
      closeLive();
      err.started = started;
      throw err;
    }
    return finalText;
  };

  const resume = entity.sessions[sessionKey];
  try {
    return await attempt(resume);
  } catch (err) {
    if (controller.signal.aborted) throw err;
    // La sessione salvata non esiste più: si riparte con una conversazione nuova.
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
    if (externalSignal.aborted) return '(annullato)';
    externalSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  running.set(chatId, controller);
  try {
    return await runAgentTurn({ chatId, controller, ...params });
  } catch (err) {
    if (controller.signal.aborted) {
      addMessage(chatId, { role: 'system', text: 'Interrotto.' });
      return '(interrotto)';
    }
    addMessage(chatId, { role: 'error', text: err?.message || String(err) });
    return `Errore: ${err?.message || err}`;
  } finally {
    if (running.get(chatId) === controller) running.delete(chatId);
  }
}

// ---------------------------------------------------------------- bot

function botSystemPrompt(bot) {
  return [
    `Sei "${bot.name}", un agente di ClaudeBot.`,
    bot.description ? `Descrizione: ${bot.description}` : '',
    bot.instructions ? `Istruzioni:\n${bot.instructions}` : '',
    'A volte ricevi compiti da un coordinatore che gestisce un gruppo di agenti che lavorano in parallelo sulla stessa cartella: in quel caso tocca solo i file che servono al tuo compito e chiudi con un resoconto breve (file modificati, esito, problemi aperti).',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Messaggio a un bot: dall'utente (from vuoto) o da un coordinatore. */
export function sendToBot(botId, text, { from, prompt, cwd, signal } = {}) {
  const bot = store.findBot(botId);
  if (!bot) return Promise.resolve('Errore: bot inesistente.');
  addMessage(botId, { role: 'user', text, from: from || null });
  return enqueue(botId, () =>
    guardedTurn(
      botId,
      {
        entity: bot,
        prompt: prompt || text,
        cwd: cwd || bot.cwd,
        systemAppend: botSystemPrompt(bot),
        model: bot.model,
        effort: bot.effort,
        mode: bot.permissionMode,
      },
      signal,
    ),
  );
}

// ---------------------------------------------------------------- gruppi e coordinatore

const membersOf = (group) => group.memberIds.map(store.findBot).filter(Boolean);

function coordinatorSystemPrompt(group) {
  const team = membersOf(group)
    .map((b) => `- ${b.name}${b.description ? `: ${b.description}` : ''}`)
    .join('\n');
  return [
    `Sei "${group.coordinatorName || 'Coordinatore'}", il coordinatore del gruppo "${group.name}" in ClaudeBot.`,
    group.description ? `Obiettivo del gruppo: ${group.description}` : '',
    `Il tuo team lavora nella cartella ${group.cwd}:\n${team || '(nessun membro)'}`,
    `Il tuo lavoro è pianificare, distribuire e verificare, non fare tutto da solo:
1. Capisci la richiesta; se serve, guarda i file del progetto per pianificare.
2. Dividi il lavoro in compiti indipendenti e assegna ciascuno con assign_task al membro più adatto. I membri non vedono questa conversazione: ogni compito deve dire obiettivo, file coinvolti, vincoli e cosa riportare.
3. I compiti assegnati partono subito e girano in parallelo. Non far modificare gli stessi file a due membri nello stesso momento; se un passo dipende da un altro, aspetta il primo risultato prima di assegnarlo.
4. Raccogli i risultati con wait_for_tasks, controllali e, se serve, assegna correzioni o i passi successivi.
5. Alla fine riassumi all'utente cosa ha fatto ciascun membro e cosa resta aperto.
Per domande semplici o lavori minimi puoi rispondere direttamente.`,
    group.instructions ? `Istruzioni aggiuntive:\n${group.instructions}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

const text = (t) => ({ content: [{ type: 'text', text: t }] });

function formatTask(t) {
  const head = `[${t.id}] ${t.botName} — ${t.status === 'running' ? 'in corso' : t.status === 'done' ? 'completato' : t.status}`;
  return t.status === 'running' ? head : `${head}\n${t.result || '(nessun testo)'}`;
}

function createTeamServer(group) {
  const coordName = group.coordinatorName || 'Coordinatore';
  return createSdkMcpServer({
    name: 'team',
    version: '1.0.0',
    timeout: 60 * 60 * 1000,
    tools: [
      tool('list_team', 'Elenca i membri del team con descrizione e se sono occupati.', {}, async () => {
        const st = statusSnapshot();
        const lines = membersOf(group).map(
          (b) => `- ${b.name}${b.description ? `: ${b.description}` : ''}${st.busy[b.id] ? ' (occupato: i nuovi compiti vanno in coda)' : ''}`,
        );
        return text(lines.join('\n') || 'Il team è vuoto.');
      }),

      tool(
        'assign_task',
        'Assegna un compito a un membro del team. Il compito parte subito, in parallelo agli altri; restituisce un id da passare a wait_for_tasks. Il membro non vede la conversazione: scrivi un compito completo e autosufficiente.',
        { bot: z.string().describe('Nome del membro'), task: z.string().describe('Il compito, completo e autosufficiente') },
        async ({ bot, task }) => {
          const member = membersOf(group).find((b) => b.name.trim().toLowerCase() === bot.trim().toLowerCase());
          if (!member) {
            return text(`Nessun membro si chiama "${bot}". Membri: ${membersOf(group).map((b) => b.name).join(', ')}`);
          }
          const ctl = new AbortController();
          const t = {
            id: store.newId('t'),
            groupId: group.id,
            botId: member.id,
            botName: member.name,
            task,
            status: 'running',
            result: '',
            collected: false,
            ctl,
          };
          t.msg = addMessage(group.id, { role: 'task', taskId: t.id, botId: member.id, botName: member.name, task, status: 'running' });
          const prompt = `[Compito da ${coordName}, coordinatore del gruppo "${group.name}"]\n\n${task}\n\nQuando hai finito, rispondi con un resoconto breve: cosa hai fatto, file modificati, esito, problemi aperti.`;
          t.promise = sendToBot(member.id, task, { from: `${coordName} · ${group.name}`, prompt, cwd: group.cwd, signal: ctl.signal })
            .then((result) => {
              t.result = result ?? '(annullato)';
              t.status = ctl.signal.aborted ? 'annullato' : 'done';
            })
            .catch((err) => {
              t.result = String(err?.message || err);
              t.status = 'errore';
            })
            .finally(() => {
              t.msg.status = t.status;
              t.msg.result = short(t.result, 3000);
              updateMessage(group.id, t.msg);
            });
          tasks.set(t.id, t);
          return text(`Compito ${t.id} assegnato a ${member.name}. Usa wait_for_tasks per avere il risultato.`);
        },
      ),

      tool(
        'wait_for_tasks',
        'Aspetta che finiscano i compiti indicati (se non ne indichi, tutti quelli non ancora raccolti) e ne restituisce i risultati. Se scade il tempo, restituisce quelli finiti e dice quali sono ancora in corso.',
        {
          task_ids: z.array(z.string()).optional().describe('Id dei compiti; se manca, tutti quelli non ancora raccolti'),
          timeout_minutes: z.number().optional().describe('Quanto aspettare al massimo, in minuti (predefinito 20)'),
        },
        async ({ task_ids, timeout_minutes }) => {
          const list = [...tasks.values()].filter(
            (t) => t.groupId === group.id && (task_ids?.length ? task_ids.includes(t.id) : !t.collected),
          );
          if (!list.length) return text('Nessun compito da aspettare.');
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

      tool('task_status', 'Mostra lo stato di tutti i compiti assegnati in questo gruppo, senza aspettare.', {}, async () => {
        const list = [...tasks.values()].filter((t) => t.groupId === group.id);
        return text(list.map((t) => `[${t.id}] ${t.botName} — ${t.status}: ${short(t.task, 120)}`).join('\n') || 'Nessun compito.');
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
      entity: { ...group, name: group.coordinatorName || 'Coordinatore', sessions: (group.sessions ??= {}) },
      prompt: userText,
      cwd: group.cwd,
      systemAppend: coordinatorSystemPrompt(group),
      model: group.model,
      effort: group.effort,
      mode: group.permissionMode,
      mcpServers: { team: createTeamServer(group) },
      allowedTools: ['mcp__team__list_team', 'mcp__team__assign_task', 'mcp__team__wait_for_tasks', 'mcp__team__task_status'],
    }),
  );
}

// ---------------------------------------------------------------- comandi

export function stopChat(chatId) {
  epochs.set(chatId, (epochs.get(chatId) || 0) + 1);
  running.get(chatId)?.abort();
  for (const t of tasks.values()) if (t.groupId === chatId && t.status === 'running') t.ctl.abort();
}

export function resetChat(chatId, entity) {
  stopChat(chatId);
  if (entity) {
    entity.sessions = {};
    store.saveDb();
  }
  store.clearChat(chatId);
  broadcast({ type: 'chat_cleared', chatId });
}
