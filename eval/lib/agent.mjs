/**
 * Provider-agnostic agent loop for the executable eval mode (`--run`, T6.1).
 *
 * Pure Node built-ins; the model client, the tool executor and the tool
 * definitions are injected, so the loop is unit-testable with a fake model and
 * fake tools. The real local run (eval/lib/local-run.mjs) wires the same loop
 * to Lemonade (OpenAI-compatible chat completions) and to the 18 real
 * Presentation Studio tools (`createPresentationTools(DeckService)`).
 *
 * One task = one fresh conversation: [system, user(prompt), assistant/tool...].
 * The loop stops when the model answers without tool calls after a successful
 * export_run. If it stops early (a question / an explanation instead of the
 * work), the harness sends a fixed nudge ("continue autonomously") at most
 * `maxNudges` times — the automated-run counterpart of an orchestrator saying
 * "продолжай".
 */

/** Appended to the skill prompt in `--run` mode: the eval has no interactive user. */
export const HARNESS_AUTONOMOUS_NOTE = [
  '## Automated run (harness note)',
  '',
  'You are running autonomously in an automated evaluation run of Presentation Studio: no interactive user is present and nobody will answer questions.',
  'Do not ask the user questions or wait for confirmation — make reasonable decisions yourself and complete the whole task end-to-end in this run.',
  'Use the Presentation Studio tools for every change. Deliver the requested deck, bring whole-deck lint to 0 errors and 0 warnings, export the requested targets with export_run, and only then finish with a brief report: what was done, final lint errors/warnings, export paths and pages, guides read.',
].join('\n');

/** Fixed user message sent when the model stops without having exported. */
export const CONTINUE_NUDGE =
  'Продолжай выполнение задачи самостоятельно. Не задавай вопросов — у тебя есть все данные и инструменты. Доведи работу до конца: создай и наполни все слайды по требованиям, добейся lint 0 ошибок и 0 предупреждений, вызови export_run для требуемых целей (HTML и PDF) и только после этого дай итоговый отчёт.';

/** Fixed user message after a streak of guard-detected no-op / repeated tool calls. */
export const LOOP_BREAK_NUDGE =
  'Ты несколько раз подряд отправил один и тот же no-op или повторный вызов инструмента — он не меняет деку. Остановись и смени действие: чтобы изменить содержимое элемента, вызови slide_patch с replaceElement {elementId, html} и реальным HTML; setSlot только переносит элемент в другой слот и не заполняет его. Затем переходи к следующему слайду.';

/**
 * Tools whose exact repetition is guarded: an identical successful call can only
 * be a no-op (or a duplicate), so it is answered with `EVAL_REPEATED_CALL`
 * instead of being executed again. Read-only tools and `export_run` are exempt
 * (re-reading or re-exporting after other edits is legitimate).
 */
const REPEAT_GUARDED_TOOLS = new Set(['deck_create', 'slide_create', 'slide_patch', 'slide_delete', 'deck_reorder', 'theme_set']);

/** Canonical JSON (sorted keys) for comparing tool arguments regardless of key order. */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function buildSystemPrompt(skillPrompt) {
  return `${String(skillPrompt).trimEnd()}\n\n${HARNESS_AUTONOMOUS_NOTE}`;
}

function truncate(text, max) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  return value.length <= max ? value : `${value.slice(0, max)}…(+${value.length - max})`;
}

function toolErrorEnvelope(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
}

/** Compact summary of a tool envelope for the per-task log (full results live in the transcript). */
export function summarizeToolResult(name, result, ms) {
  const out = { name, ms, ok: result?.ok === true };
  if (result?.ok !== true) {
    out.code = result?.error?.code ?? null;
    out.message = truncate(result?.error?.message ?? JSON.stringify(result ?? null), 500);
    return out;
  }
  if (name === 'lint_run') {
    out.errors = result.summary?.errors ?? null;
    out.warnings = result.summary?.warnings ?? null;
    out.issues = (Array.isArray(result.issues) ? result.issues : []).slice(0, 8).map((issue) => ({
      rule: issue?.rule ?? null,
      severity: issue?.severity ?? null,
      slideId: issue?.slideId ?? null,
      message: truncate(issue?.message ?? '', 220),
    }));
    out.issueCount = Array.isArray(result.issues) ? result.issues.length : 0;
  } else if (name === 'slide_patch') {
    out.lint = result.lint ? { errors: result.lint.errors ?? null, warnings: result.lint.warnings ?? null } : null;
    out.sourceChars = typeof result.source === 'string' ? result.source.length : null;
  } else if (name === 'guide_read') {
    out.topic = result.topic ?? null;
    out.chars = result.chars ?? null;
    out.truncated = result.truncated ?? null;
  } else if (name === 'deck_create') {
    out.deckId = result.deckId ?? null;
  } else if (name === 'slide_create') {
    out.slideId = result.slideId ?? null;
    out.file = result.file ?? null;
  } else if (name === 'slide_read') {
    out.slideId = result.slide?.id ?? null;
    out.layout = result.slide?.layout ?? null;
    out.elements = Array.isArray(result.slide?.elements) ? result.slide.elements.length : null;
    out.hasSource = typeof result.slide?.source === 'string';
  } else if (name === 'export_run') {
    out.pages = result.pages ?? null;
    out.paths = Array.isArray(result.paths) ? result.paths.map((p) => String(p).replace(/\\/g, '/')) : null;
  } else if (name === 'deck_manifest') {
    out.slides = result.manifest?.slides ?? null;
    out.lint = result.manifest?.lint ?? null;
  } else if (name === 'ingest_prepare') {
    out.ingestId = result.ingestId ?? null;
    out.sections = Array.isArray(result.sections) ? result.sections.length : null;
  } else if (name === 'ingest_read') {
    out.ingestId = result.ingestId ?? null;
    out.sectionIdx = result.sectionIdx ?? null;
    out.chars = result.chars ?? null;
  } else if (name === 'outline_write') {
    out.path = result.path ?? null;
  } else {
    out.keys = Object.keys(result).slice(0, 12);
  }
  out.size = JSON.stringify(result ?? null).length;
  return out;
}

function emptyUsage() {
  return {
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    predictedN: 0,
    predictedMs: 0,
    promptMs: 0,
    elapsedMs: 0,
    modelRequests: 0,
    attempts: 0,
    retries: 0,
    ttftMs: null,
    predictedPerSecondAvg: null,
    reasoningSharePct: null,
  };
}

function addUsage(usage, meta) {
  if (meta === null || typeof meta !== 'object') return;
  usage.promptTokens += meta.promptTokens ?? 0;
  usage.completionTokens += meta.completionTokens ?? 0;
  usage.reasoningTokens += meta.reasoningTokens ?? 0;
  usage.predictedN += meta.predictedN ?? 0;
  usage.predictedMs += meta.predictedMs ?? 0;
  usage.promptMs += meta.promptMs ?? 0;
  usage.elapsedMs += meta.elapsedMs ?? 0;
  usage.modelRequests += 1;
  usage.attempts += meta.attempts ?? 1;
  usage.retries += Math.max(0, (meta.attempts ?? 1) - 1);
  if (typeof meta.ttftMs === 'number') usage.ttftMs = meta.ttftMs;
}

function finalizeUsage(usage) {
  usage.predictedPerSecondAvg = usage.predictedMs > 0 ? Number(((usage.predictedN / usage.predictedMs) * 1000).toFixed(1)) : null;
  usage.reasoningSharePct = usage.completionTokens > 0 ? Number(((usage.reasoningTokens / usage.completionTokens) * 100).toFixed(1)) : null;
  for (const key of ['predictedMs', 'promptMs', 'elapsedMs']) usage[key] = Math.round(usage[key]);
  return usage;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs one task in a fresh conversation.
 *
 * @param {{
 *   taskId: string,
 *   prompt: string,
 *   systemPrompt: string,
 *   tools: Array<{type: 'function', function: {name: string, description: string, parameters: object}}>,
 *   chat: (payload: object, callOptions?: object) => Promise<{json: any, meta: object}>,
 *   executeTool: (name: string, args: object) => Promise<any>,
 *   maxTurns?: number, maxNudges?: number, taskTimeoutMs?: number, requestTimeoutMs?: number,
 *   temperature?: number, maxTokens?: number, reasoningEffort?: string|null,
 *   pauseMs?: number, requiredExport?: string[],
 *   onEvent?: (event: object) => void, now?: () => number, sleep?: (ms: number) => Promise<void>,
 *   captureTranscript?: boolean,
 * }} options
 */
export async function runAgentTask(options) {
  const {
    taskId,
    prompt,
    systemPrompt,
    tools,
    chat,
    executeTool,
    maxTurns = 90,
    maxNudges = 2,
    taskTimeoutMs = 2_400_000,
    requestTimeoutMs = 420_000,
    temperature = 0.2,
    maxTokens = 8192,
    reasoningEffort = null,
    pauseMs = 0,
    requiredExport = ['html', 'pdf'],
    onEvent = () => {},
    now = Date.now,
    sleep = defaultSleep,
    captureTranscript = false,
  } = options;
  if (typeof taskId !== 'string' || taskId === '') throw new Error('runAgentTask: taskId is required');
  if (typeof prompt !== 'string' || prompt === '') throw new Error('runAgentTask: prompt is required');
  if (!Array.isArray(tools) || tools.length === 0) throw new Error('runAgentTask: tools are required');
  if (typeof chat !== 'function' || typeof executeTool !== 'function') throw new Error('runAgentTask: chat and executeTool are required');

  const toolNames = new Set(tools.map((tool) => tool?.function?.name).filter((name) => typeof name === 'string'));
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: prompt },
  ];
  const usage = emptyUsage();
  const transcript = captureTranscript ? messages : null;
  const turnsLog = [];
  const exportedTargets = new Set();
  /** Last known source of each slide (`deckId::slideId`) — from slide_read / slide_create / slide_patch. */
  const knownSources = new Map();
  /** Guarded mutating calls already executed in this task: canonical key → outcome. */
  const executedMutating = new Map();
  const guardCounts = { noChange: 0, repeatedCall: 0, loopNudges: 0 };
  let noProgressStreak = 0;
  let nudges = 0;
  let toolCallsTotal = 0;
  let toolErrorsTotal = 0;
  let status = 'max_turns';
  let error = null;
  let finalContent = '';
  let turn = 0;
  const startedAt = new Date(now()).toISOString();
  const started = now();
  const deadline = started + taskTimeoutMs;

  for (turn = 1; turn <= maxTurns; turn += 1) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      status = 'task_timeout';
      error = { kind: 'task_timeout', message: `task exceeded ${taskTimeoutMs} ms before turn ${turn}` };
      break;
    }
    const timeoutMs = Math.max(10, Math.min(requestTimeoutMs, remaining));
    const payload = {
      messages,
      tools,
      tool_choice: 'auto',
      max_tokens: maxTokens,
      temperature,
      ...(reasoningEffort !== null && reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
    };
    let json;
    let meta;
    try {
      ({ json, meta } = await chat(payload, { label: `${taskId} turn ${turn}`, timeoutMs }));
    } catch (caught) {
      const kind = caught?.kind ?? 'model_error';
      status = kind === 'timeout' && now() >= deadline - 500 ? 'task_timeout' : 'model_error';
      error = {
        kind,
        message: caught instanceof Error ? caught.message : String(caught),
        status: caught?.status ?? null,
        attempts: caught?.attempts ?? null,
      };
      onEvent({ type: 'model-error', taskId, turn, kind, message: error.message });
      break;
    }
    addUsage(usage, meta);
    const choice = Array.isArray(json?.choices) ? json.choices[0] : undefined;
    const msg = choice && typeof choice.message === 'object' && choice.message !== null ? choice.message : {};
    const content = typeof msg.content === 'string' ? msg.content : '';
    const rawCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    const entry = {
      turn,
      finishReason: meta?.finishReason ?? choice?.finish_reason ?? null,
      elapsedMs: meta?.elapsedMs ?? null,
      promptTokens: meta?.promptTokens ?? null,
      predictedN: meta?.predictedN ?? null,
      predictedPerSecond: meta?.predictedPerSecond ?? null,
      ttftMs: meta?.ttftMs ?? null,
      reasoningTokens: meta?.reasoningTokens ?? null,
      contentChars: content.length,
      contentHead: truncate(content, 240),
      toolCalls: [],
      toolResults: [],
    };

    if (rawCalls.length === 0) {
      messages.push({ role: 'assistant', content });
      entry.nudge = null;
      const exported = requiredExport.every((target) => exportedTargets.has(target));
      if (exported) {
        status = 'ok';
        finalContent = content;
        turnsLog.push(entry);
        onEvent({ type: 'final', taskId, turn, status, contentChars: content.length });
        break;
      }
      if (nudges < maxNudges) {
        nudges += 1;
        entry.nudge = nudges;
        messages.push({ role: 'user', content: CONTINUE_NUDGE });
        turnsLog.push(entry);
        onEvent({ type: 'nudge', taskId, turn, nudge: nudges, exportedTargets: [...exportedTargets] });
        if (pauseMs > 0) await sleep(pauseMs);
        continue;
      }
      status = 'no_export';
      finalContent = content;
      error = { kind: 'no_export', message: `model stopped without exporting: required=${requiredExport.join('+')} exported=${[...exportedTargets].join('+') || 'none'}` };
      turnsLog.push(entry);
      onEvent({ type: 'final', taskId, turn, status, contentChars: content.length });
      break;
    }

    // Normalise tool calls: every call needs a unique id for the tool result message.
    const usedIds = new Set();
    const calls = rawCalls.map((tc, index) => {
      const fn = tc && typeof tc === 'object' && tc.function && typeof tc.function === 'object' ? tc.function : {};
      const name = typeof fn.name === 'string' ? fn.name : '';
      const argsRaw = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
      let id = typeof tc?.id === 'string' && tc.id !== '' ? tc.id : `call_${turn}_${index}`;
      if (usedIds.has(id)) id = `${id}_${index}`;
      usedIds.add(id);
      return { id, name, argsRaw };
    });
    messages.push({
      role: 'assistant',
      content,
      tool_calls: calls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.argsRaw } })),
    });

    for (const call of calls) {
      toolCallsTotal += 1;
      entry.toolCalls.push({ id: call.id, name: call.name, arguments: truncate(call.argsRaw, 2500) });
      const toolStarted = now();
      let parsed = null;
      let argsError = null;
      try {
        parsed = call.argsRaw.trim() === '' ? {} : JSON.parse(call.argsRaw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          argsError = 'arguments must be a JSON object';
          parsed = null;
        }
      } catch (caught) {
        argsError = caught instanceof Error ? caught.message : String(caught);
      }
      let result;
      const canonical = parsed !== null ? stableStringify(parsed) : null;
      const repeatKey = canonical !== null ? `${call.name}::${canonical}` : null;
      const guardedMutation = parsed !== null && REPEAT_GUARDED_TOOLS.has(call.name) && repeatKey !== null;
      let guardCode = null;
      if (argsError !== null) {
        result = toolErrorEnvelope('EVAL_BAD_ARGUMENTS', `arguments are not a valid JSON object: ${argsError}. Fix the arguments and call the tool again.`);
      } else if (!toolNames.has(call.name)) {
        result = toolErrorEnvelope('EVAL_UNKNOWN_TOOL', `unknown tool «${call.name}»; available tools: ${[...toolNames].join(', ')}`);
      } else if (guardedMutation && executedMutating.has(repeatKey)) {
        const previous = executedMutating.get(repeatKey);
        const previousOutcome = previous?.ok === true ? 'succeeded' : `failed with ${previous?.code ?? 'an error'}`;
        guardCode = 'EVAL_REPEATED_CALL';
        result = toolErrorEnvelope(
          'EVAL_REPEATED_CALL',
          `this exact ${call.name} call with identical arguments was already executed in this task and ${previousOutcome}. Repeating it unchanged cannot change the deck. Do not send this call again: change the arguments, use slide_read/slide_manifest to check the current state, or move on to another slide or tool.`,
          { repeatedCall: true, previousOutcome: previous?.ok === true ? 'ok' : previous?.code ?? 'error' },
        );
      } else {
        try {
          result = await executeTool(call.name, parsed);
          if (typeof result !== 'object' || result === null) {
            result = toolErrorEnvelope('EVAL_TOOL_RESULT', `tool «${call.name}» returned no envelope`);
          }
        } catch (caught) {
          result = toolErrorEnvelope('EVAL_TOOL_EXCEPTION', `tool «${call.name}» threw: ${caught instanceof Error ? caught.message : String(caught)}`);
        }
        if (guardedMutation) executedMutating.set(repeatKey, { ok: result?.ok === true, code: result?.error?.code ?? null });
        // Slide-source tracking: a successful patch that leaves the source byte-identical is a no-op
        // (e.g. setSlot to the element's current slot). Tell the model instead of silently looping.
        if (call.name === 'slide_read' && result.ok === true && parsed !== null && typeof result.slide?.source === 'string') {
          knownSources.set(`${parsed.deckId}::${result.slide.id ?? parsed.slideId}`, result.slide.source);
        } else if (call.name === 'slide_create' && result.ok === true && parsed !== null && typeof result.slideId === 'string' && typeof result.source === 'string') {
          knownSources.set(`${parsed.deckId}::${result.slideId}`, result.source);
        } else if (call.name === 'slide_patch' && result.ok === true && parsed !== null && typeof result.source === 'string') {
          const sourceKey = `${parsed.deckId}::${parsed.slideId}`;
          const previousSource = knownSources.get(sourceKey);
          knownSources.set(sourceKey, result.source);
          if (previousSource !== undefined && previousSource === result.source) {
            guardCode = 'EVAL_NO_CHANGE';
            result = toolErrorEnvelope(
              'EVAL_NO_CHANGE',
              'slide_patch returned ok, but the slide source is byte-identical to before: the ops changed nothing (for example setSlot to the slot the element already has, or setting a value that is already set). This is a no-op — do not repeat it. To fill or change content use replaceElement {elementId, html} with the real markup; use setFrontMatter {key, value} for title/notes, insertElement to add items, or move on to the next slide.',
              { noChange: true },
            );
          }
        }
      }
      const toolMs = Math.round(now() - toolStarted);
      if (result.ok !== true) toolErrorsTotal += 1;
      if (guardCode === 'EVAL_NO_CHANGE' || guardCode === 'EVAL_REPEATED_CALL') {
        noProgressStreak += 1;
        if (guardCode === 'EVAL_NO_CHANGE') guardCounts.noChange += 1;
        else guardCounts.repeatedCall += 1;
      } else if (result.ok === true) {
        noProgressStreak = 0;
      }
      if (call.name === 'export_run' && result.ok === true && parsed !== null && Array.isArray(parsed.targets)) {
        for (const target of parsed.targets) if (target === 'html' || target === 'pdf') exportedTargets.add(target);
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      entry.toolResults.push({ ...summarizeToolResult(call.name, result, toolMs), toolCallId: call.id });
      onEvent({ type: 'tool', taskId, turn, name: call.name, ok: result.ok === true, code: result?.error?.code ?? null, ms: toolMs });
    }
    if (noProgressStreak >= 3) {
      messages.push({ role: 'user', content: LOOP_BREAK_NUDGE });
      entry.loopNudge = true;
      guardCounts.loopNudges += 1;
      noProgressStreak = 0;
      onEvent({ type: 'loop-nudge', taskId, turn, guardCounts: { ...guardCounts } });
    }
    turnsLog.push(entry);
    if (pauseMs > 0) await sleep(pauseMs);
  }

  if (status === 'max_turns' && error === null) {
    error = { kind: 'max_turns', message: `model did not finish within ${maxTurns} turns` };
  }
  const durationMs = Math.round(now() - started);
  finalizeUsage(usage);
  return {
    taskId,
    status,
    error,
    nudges,
    turns: turnsLog.length,
    turnsLog,
    usage,
    toolCalls: toolCallsTotal,
    toolErrors: toolErrorsTotal,
    guards: { ...guardCounts },
    exportedTargets: [...exportedTargets],
    requiredExport,
    durationMs,
    startedAt,
    finishedAt: new Date(now()).toISOString(),
    finalContent,
    transcript: transcript ?? undefined,
  };
}
