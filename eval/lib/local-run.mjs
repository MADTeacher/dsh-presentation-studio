/**
 * Executable eval mode for a real model endpoint (`eval/run.mjs --run`, T6.1).
 *
 * Wires the provider-agnostic agent loop (`agent.mjs`) and the single-flight
 * OpenAI-compatible client (`model-client.mjs`) to the REAL Presentation Studio
 * host tools: `DeckService` + `createPresentationTools` from the plugin host
 * (the same handlers DSH exposes to the agent — no direct file edits). Each
 * task runs in a fresh conversation in the prepared run-dir:
 *
 *   decks/<slug>/...        decks created/edited by the agent via tools
 *   logs/<taskId>.json      per-task log (turns, tool calls, timings, usage)
 *   logs/transcripts/...    full message transcript (optional, for analysis)
 *   run-summary.json        aggregate of the --run invocation(s)
 *   run.json                tasks[id].session/notes updated
 *
 * `--run` is the only network-touching mode; `--prepare`/`--score` stay
 * deterministic. The model/endpoint come from `eval/profiles/<profile>.json`
 * + EVAL_* env (see profile.mjs).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { registerWorkspaceLoader } from '../../packages/cli/src/loader.ts';

import { buildSystemPrompt, runAgentTask } from './agent.mjs';
import { createModelClient } from './model-client.mjs';
import { EvalError, REPO_ROOT } from './tasks.mjs';

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJson(path, label) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new EvalError(`eval: не удалось прочитать ${label} (${path}): ${error instanceof Error ? error.message : String(error)}`, 2);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new EvalError(`eval: ${label} (${path}) — невалидный JSON: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Prompt of a task as the agent receives it: ingest gets the absolute copied source path. */
export function taskPrompt(task, runDirAbs) {
  let prompt = task.prompt;
  if (task.scenario === 'ingest' && task.source && typeof task.source.path === 'string') {
    const sourceAbs = join(runDirAbs, 'sources', basename(task.source.path));
    prompt = prompt.replaceAll('{{sourcePath}}', sourceAbs);
  }
  return prompt;
}

const INFRA_KINDS = new Set(['timeout', 'network', 'http-server', 'rate-limit', 'invalid-response']);

/**
 * Runs the selected tasks against the model profile, one at a time (par=1).
 *
 * @param {{
 *   profile: string, profileConfig: ReturnType<import('./profile.mjs').loadProfile>,
 *   runDir: string, manifest: any, date: string|null, model?: string|null,
 *   taskIds?: string[]|null, captureTranscript?: boolean,
 *   log?: (line: string) => void,
 * }} options
 */
export async function runLocal(options) {
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`));
  const profileConfig = options.profileConfig;
  const runDirAbs = resolve(process.cwd(), options.runDir);
  if (!existsSync(runDirAbs)) throw new EvalError(`eval: --run-dir не найден: ${runDirAbs} (сначала --prepare)`, 2);
  const runJsonPath = join(runDirAbs, 'run.json');
  if (!existsSync(runJsonPath)) {
    throw new EvalError(`eval: в run-dir нет run.json: ${runDirAbs}. Сначала выполните --prepare для этого профиля.`, 2);
  }
  const runJson = readJson(runJsonPath, 'run.json');
  if (!isObject(runJson) || !isObject(runJson.tasks)) throw new EvalError(`eval: run.json должен быть объектом с полем tasks: ${runJsonPath}`, 2);
  const date = options.date ?? (typeof runJson.date === 'string' && runJson.date !== '' ? runJson.date : '');
  const effectiveModel = typeof options.model === 'string' && options.model.trim() !== '' ? options.model.trim() : profileConfig.model;

  const allIds = options.manifest.tasks.map((task) => task.id);
  const selectedIds = options.taskIds === undefined || options.taskIds === null ? allIds : options.taskIds;
  for (const id of selectedIds) {
    if (!allIds.includes(id)) throw new EvalError(`eval: неизвестная задача «${id}» (в манифесте: ${allIds.join(', ')})`, 2);
  }
  const selected = options.manifest.tasks.filter((task) => selectedIds.includes(task.id));

  const decksRoot = join(runDirAbs, 'decks');
  mkdirSync(decksRoot, { recursive: true });
  const logsDir = join(runDirAbs, 'logs');
  mkdirSync(logsDir, { recursive: true });
  if (options.captureTranscript !== false) mkdirSync(join(logsDir, 'transcripts'), { recursive: true });

  // Real host tools in-process: the same DeckService + 18 tool handlers the DSH plugin registers.
  registerWorkspaceLoader();
  const { DeckService } = await import('../../packages/plugin-dsh/src/host/index.ts');
  const { createPresentationTools, PROMPT_TEXT } = await import('../../packages/plugin-dsh/src/host/tools/index.ts');
  const service = new DeckService({ decksRoot });
  const toolImpls = createPresentationTools(service);
  const toolsByName = new Map(toolImpls.map((tool) => [tool.name, tool]));
  const openAiTools = toolImpls.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  }));
  const systemPrompt = buildSystemPrompt(PROMPT_TEXT);

  const client = createModelClient({
    baseUrl: profileConfig.baseUrl,
    model: effectiveModel,
    apiKey: profileConfig.apiKey,
    retry: profileConfig.retry,
    retryDelayMs: profileConfig.retryDelayMs,
    requestTimeoutMs: profileConfig.requestTimeoutMs,
  });

  const summaryPath = join(runDirAbs, 'run-summary.json');
  let previousSummary = null;
  if (existsSync(summaryPath)) {
    try {
      const parsed = readJson(summaryPath, 'run-summary.json');
      if (isObject(parsed) && isObject(parsed.tasks)) previousSummary = parsed;
    } catch {
      previousSummary = null;
    }
  }
  const summary = {
    version: 1,
    profile: options.profile,
    model: effectiveModel,
    baseUrl: profileConfig.baseUrl,
    date,
    runDir: options.runDir,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    aborted: false,
    abortReason: null,
    config: {
      par: 1,
      temperature: profileConfig.temperature,
      maxTokens: profileConfig.maxTokens,
      reasoningEffort: profileConfig.reasoningEffort,
      maxTurns: profileConfig.maxTurns,
      maxNudges: profileConfig.maxNudges,
      requestTimeoutMs: profileConfig.requestTimeoutMs,
      taskTimeoutMs: profileConfig.taskTimeoutMs,
      retry: profileConfig.retry,
      pauseMs: profileConfig.pauseMs,
    },
    tasks: previousSummary !== null && previousSummary.model === effectiveModel ? { ...previousSummary.tasks } : {},
    invocation: { taskIds: [...selectedIds], startedAt: new Date().toISOString(), finishedAt: null, durationMs: null },
  };
  const started = Date.now();
  const saveSummary = () => {
    summary.finishedAt = new Date().toISOString();
    summary.durationMs = Date.now() - started;
    summary.invocation.finishedAt = summary.finishedAt;
    summary.invocation.durationMs = summary.durationMs;
    writeJson(summaryPath, summary);
  };

  // The effective model is recorded in run.json so the --score report names the real model.
  if (runJson.model !== effectiveModel) runJson.model = effectiveModel;
  if (typeof runJson.date !== 'string' || runJson.date === '') runJson.date = date;
  runJson.profile = options.profile;
  writeJson(runJsonPath, runJson);

  let infraErrorStreak = 0;
  let exitCode = 0;
  log(
    `[local] profile=${options.profile} model=${effectiveModel} base=${profileConfig.baseUrl} par=1 tasks=${selectedIds.join(',')} temperature=${profileConfig.temperature} reasoning=${profileConfig.reasoningEffort ?? 'default'} maxTokens=${profileConfig.maxTokens}`,
  );

  const executeTool = async (name, args) => {
    const tool = toolsByName.get(name);
    if (tool === undefined) return { ok: false, error: { code: 'EVAL_UNKNOWN_TOOL', message: `unknown tool «${name}»` } };
    return await tool.execute(args);
  };

  try {
    for (const task of selected) {
      const taskStarted = Date.now();
      log(`[local] >>> ${task.id} (${task.scenario}) — turn loop started`);
      let result;
      try {
        result = await runAgentTask({
          taskId: task.id,
          prompt: taskPrompt(task, runDirAbs),
          systemPrompt,
          tools: openAiTools,
          chat: client.chat,
          executeTool,
          maxTurns: profileConfig.maxTurns,
          maxNudges: profileConfig.maxNudges,
          taskTimeoutMs: profileConfig.taskTimeoutMs,
          requestTimeoutMs: profileConfig.requestTimeoutMs,
          temperature: profileConfig.temperature,
          maxTokens: profileConfig.maxTokens,
          reasoningEffort: profileConfig.reasoningEffort,
          pauseMs: profileConfig.pauseMs,
          requiredExport: Array.isArray(task.export) ? task.export : ['html', 'pdf'],
          captureTranscript: options.captureTranscript !== false,
          onEvent: (event) => {
            if (event.type === 'tool') {
              log(`[local] ${task.id} t${event.turn} ${event.name} ok=${event.ok}${event.code ? ` code=${event.code}` : ''} ${event.ms}ms`);
            } else if (event.type === 'loop-nudge') {
              log(`[local] ${task.id} t${event.turn} loop-nudge ${JSON.stringify(event.guardCounts)}`);
            } else if (event.type === 'nudge') {
              log(`[local] ${task.id} t${event.turn} nudge #${event.nudge} (exported: ${event.exportedTargets.join('+') || 'none'})`);
            } else if (event.type === 'final') {
              log(`[local] ${task.id} t${event.turn} final status=${event.status}`);
            } else if (event.type === 'model-error') {
              log(`[local] ${task.id} t${event.turn} MODEL ERROR ${event.kind}: ${event.message}`);
            }
          },
        });
      } catch (caught) {
        result = {
          taskId: task.id,
          status: 'error',
          error: { kind: 'runner_exception', message: caught instanceof Error ? (caught.stack ?? caught.message) : String(caught) },
          nudges: 0,
          turns: 0,
          turnsLog: [],
          usage: null,
          toolCalls: 0,
          toolErrors: 0,
          exportedTargets: [],
          requiredExport: Array.isArray(task.export) ? task.export : ['html', 'pdf'],
          durationMs: Date.now() - taskStarted,
          startedAt: new Date(taskStarted).toISOString(),
          finishedAt: new Date().toISOString(),
          finalContent: '',
        };
      }

      // Per-task log: compact turns + usage (the transcript goes to a sibling file).
      const { transcript, ...compact } = result;
      const logRel = `logs/${task.id}.json`;
      writeJson(join(logsDir, `${task.id}.json`), {
        version: 1,
        profile: options.profile,
        model: effectiveModel,
        baseUrl: profileConfig.baseUrl,
        taskId: task.id,
        scenario: task.scenario,
        ...compact,
      });
      if (typeof transcript !== 'undefined' && transcript !== null) {
        writeJson(join(logsDir, 'transcripts', `${task.id}.json`), transcript);
      }

      const taskSummary = {
        status: result.status,
        error: result.error ?? null,
        turns: result.turns,
        nudges: result.nudges,
        toolCalls: result.toolCalls,
        toolErrors: result.toolErrors,
        exportedTargets: result.exportedTargets,
        durationMs: result.durationMs,
        usage: result.usage,
        log: logRel,
      };
      summary.tasks[task.id] = taskSummary;

      const entry = isObject(runJson.tasks[task.id]) ? runJson.tasks[task.id] : { deck: `decks/${task.slug}`, session: null, notes: '' };
      entry.session = `eval-local:${date}:${task.id}`;
      if (result.status === 'ok') {
        if (typeof entry.notes !== 'string' || /^agent: /.test(entry.notes)) entry.notes = '';
      } else {
        const why = result.error ? `${result.error.kind}: ${String(result.error.message).slice(0, 300)}` : result.status;
        entry.notes = `agent: ${result.status} (${why})`;
      }
      runJson.tasks[task.id] = entry;
      writeJson(runJsonPath, runJson);
      saveSummary();

      const u = result.usage;
      log(
        `[local] <<< ${task.id}: status=${result.status} turns=${result.turns} tools=${result.toolCalls} toolErrors=${result.toolErrors} nudges=${result.nudges} exported=${result.exportedTargets.join('+') || 'none'} duration=${Math.round(result.durationMs / 1000)}s tokens(prompt=${u?.promptTokens ?? 0}, completion=${u?.completionTokens ?? 0}, reasoning=${u?.reasoningTokens ?? 0})` +
          (result.error ? ` error=${result.error.kind}: ${String(result.error.message).slice(0, 200)}` : ''),
      );

      if (result.status !== 'ok') {
        exitCode = 1;
        const kind = result.error?.kind ?? '';
        if (INFRA_KINDS.has(kind)) infraErrorStreak += 1;
        else infraErrorStreak = 0;
        if (infraErrorStreak >= 2) {
          summary.aborted = true;
          summary.abortReason = `endpoint errors in ${infraErrorStreak} consecutive tasks (last: ${kind})`;
          log(`[local] ABORT: ${summary.abortReason}; remaining tasks are skipped`);
          break;
        }
      } else {
        infraErrorStreak = 0;
      }
    }
  } finally {
    try {
      if (typeof service.close === 'function') await service.close();
    } catch {
      // closing the engine must not mask the run result
    }
  }

  for (const task of selected) {
    if (summary.tasks[task.id] === undefined) {
      summary.tasks[task.id] = { status: 'skipped', error: { kind: 'aborted', message: summary.abortReason ?? 'run aborted' }, turns: 0, nudges: 0, toolCalls: 0, toolErrors: 0, exportedTargets: [], durationMs: 0, usage: null, log: null };
      const entry = isObject(runJson.tasks[task.id]) ? runJson.tasks[task.id] : { deck: `decks/${task.slug}`, session: null, notes: '' };
      entry.notes = `agent: skipped (${summary.abortReason ?? 'run aborted'})`;
      runJson.tasks[task.id] = entry;
      exitCode = 1;
    }
  }
  writeJson(runJsonPath, runJson);
  saveSummary();
  summary.totals = {
    tasks: selected.length,
    ok: selected.filter((task) => summary.tasks[task.id]?.status === 'ok').length,
    notOk: selected.filter((task) => summary.tasks[task.id]?.status !== 'ok').length,
    turns: selected.reduce((sum, task) => sum + (summary.tasks[task.id]?.turns ?? 0), 0),
    toolCalls: selected.reduce((sum, task) => sum + (summary.tasks[task.id]?.toolCalls ?? 0), 0),
    toolErrors: selected.reduce((sum, task) => sum + (summary.tasks[task.id]?.toolErrors ?? 0), 0),
    promptTokens: selected.reduce((sum, task) => sum + (summary.tasks[task.id]?.usage?.promptTokens ?? 0), 0),
    completionTokens: selected.reduce((sum, task) => sum + (summary.tasks[task.id]?.usage?.completionTokens ?? 0), 0),
    reasoningTokens: selected.reduce((sum, task) => sum + (summary.tasks[task.id]?.usage?.reasoningTokens ?? 0), 0),
    modelAttempts: selected.reduce((sum, task) => sum + (summary.tasks[task.id]?.usage?.attempts ?? 0), 0),
    durationMs: Date.now() - started,
  };
  saveSummary();
  log(
    `[local] done: ok=${summary.totals.ok}/${summary.totals.tasks} turns=${summary.totals.turns} toolCalls=${summary.totals.toolCalls} toolErrors=${summary.totals.toolErrors} promptTokens=${summary.totals.promptTokens} completionTokens=${summary.totals.completionTokens} reasoningTokens=${summary.totals.reasoningTokens} duration=${Math.round(summary.totals.durationMs / 1000)}s; summary: ${summaryPath}`,
  );
  return { exitCode, summary };
}

export { REPO_ROOT };
