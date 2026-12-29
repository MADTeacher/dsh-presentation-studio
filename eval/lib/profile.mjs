/**
 * Model profiles for the executable eval mode (`eval/run.mjs --run`, T6.1).
 *
 * `--prepare` / `--score` stay deterministic and never touch the network. `--run`
 * is the only mode that talks to a model: it reads `eval/profiles/<profile>.json`
 * (baseUrl / model / timeouts / sampling) and lets env override the endpoint:
 *
 *   local: EVAL_LOCAL_BASEURL, EVAL_LOCAL_MODEL (+ optional numeric/sampling overrides)
 *   cloud: EVAL_CLOUD_BASEURL, EVAL_CLOUD_MODEL, EVAL_CLOUD_APIKEY
 *
 * The LAN address lives in `eval/profiles/local.json`, never in this module.
 * A profile is single-flight (`par === 1`): the Lemonade host serves one model
 * request at a time, so anything else is rejected at load time.
 *
 * Node built-ins only (imported by the plain-Node eval harness).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { EvalError, REPO_ROOT } from './tasks.mjs';

/** Request timeout floor for model calls (the task requires >= 300 s). */
export const MIN_REQUEST_TIMEOUT_MS = 300_000;
/** Whole-task timeout floor. */
export const MIN_TASK_TIMEOUT_MS = 300_000;
export const REASONING_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high']);

/** Path of a profile config (`eval/profiles/<profile>.json`). */
export function profilePath(profile, repoRoot = REPO_ROOT) {
  return join(repoRoot, 'eval', 'profiles', `${profile}.json`);
}

function parseNumber(name, raw, { integer = false, min = -Infinity, max = Infinity } = {}) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
    const range = `${integer ? 'целое ' : ''}число в диапазоне ${min}…${max}`;
    throw new EvalError(`eval: профиль: ${name} должен быть ${range} (получено ${JSON.stringify(raw)})`, 2);
  }
  return value;
}

/**
 * Loads and validates a model profile. Env overrides the config file; for a
 * profile without a config file all required fields must come from env.
 *
 * @param {'local'|'cloud'|string} profile
 * @param {{env?: Record<string,string|undefined>, repoRoot?: string, requireApiKey?: boolean}} [options]
 */
export function loadProfile(profile, options = {}) {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  if (profile !== 'local' && profile !== 'cloud') {
    throw new EvalError(`eval: неизвестный профиль «${profile}» (допустимы: local, cloud)`, 2);
  }
  const prefix = `EVAL_${profile.toUpperCase()}_`;
  const envValue = (name) => {
    const value = env[`${prefix}${name}`];
    return value === undefined || value === '' ? undefined : value;
  };

  const file = profilePath(profile, repoRoot);
  let fileConfig = {};
  if (existsSync(file)) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      throw new EvalError(`eval: не удалось прочитать профиль ${file}: ${error instanceof Error ? error.message : String(error)}`, 2);
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('ожидается JSON-объект');
      fileConfig = parsed;
    } catch (error) {
      throw new EvalError(`eval: профиль ${file} — невалидный JSON: ${error instanceof Error ? error.message : String(error)}`, 2);
    }
  }

  // API key: explicit env, or the env var named by `apiKeyEnv`. Never stored in the profile file.
  // Checked before the endpoint fields so `--profile cloud --run` without a key reports the
  // missing key (the DeepSeek control run is unavailable) rather than a missing baseUrl.
  let apiKey = envValue('APIKEY') ?? null;
  if (apiKey === null && typeof fileConfig.apiKeyEnv === 'string' && fileConfig.apiKeyEnv !== '') {
    const key = env[fileConfig.apiKeyEnv];
    if (key !== undefined && key !== '') apiKey = key;
  }
  if (apiKey === null && profile === 'cloud') {
    // DeepSeek convention: DEEPSEEK_API_KEY. Used only if EVAL_CLOUD_APIKEY is absent.
    const key = env.DEEPSEEK_API_KEY;
    if (key !== undefined && key !== '') apiKey = key;
  }
  const needsApiKey = options.requireApiKey ?? fileConfig.requireApiKey ?? profile === 'cloud';
  if (needsApiKey && (apiKey === null || apiKey === '')) {
    const expected = fileConfig.apiKeyEnv ? `${prefix}APIKEY / ${fileConfig.apiKeyEnv}` : `${prefix}APIKEY`;
    throw new EvalError(
      `eval: профиль ${profile}: API-ключ не задан (${expected}) — профиль недоступен; для local ключ не нужен`,
      2,
    );
  }

  const baseUrlRaw = envValue('BASEURL') ?? fileConfig.baseUrl;
  if (typeof baseUrlRaw !== 'string' || baseUrlRaw.trim() === '') {
    throw new EvalError(
      `eval: профиль ${profile}: не задан baseUrl (env ${prefix}BASEURL или eval/profiles/${profile}.json)`,
      2,
    );
  }
  const baseUrl = baseUrlRaw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+/i.test(baseUrl)) {
    throw new EvalError(`eval: профиль ${profile}: baseUrl должен быть http(s)-URL (получено «${baseUrlRaw}»); подойдёт …/v1`, 2);
  }
  const modelRaw = envValue('MODEL') ?? fileConfig.model;
  if (typeof modelRaw !== 'string' || modelRaw.trim() === '') {
    throw new EvalError(`eval: профиль ${profile}: не задана модель (env ${prefix}MODEL или eval/profiles/${profile}.json)`, 2);
  }
  const model = modelRaw.trim();

  const par = fileConfig.par ?? 1;
  if (par !== 1) {
    throw new EvalError(
      `eval: профиль ${profile}: par=${JSON.stringify(par)} недопустим — Lemonade обслуживает один запрос за раз, все прогоны идут par=1`,
      2,
    );
  }

  const requestTimeoutMs = parseNumber(`${prefix}TIMEOUT_MS`, envValue('TIMEOUT_MS') ?? fileConfig.requestTimeoutMs ?? 300_000, {
    integer: true,
    min: MIN_REQUEST_TIMEOUT_MS,
    max: 3_600_000,
  });
  const taskTimeoutMs = parseNumber(`${prefix}TASK_TIMEOUT_MS`, envValue('TASK_TIMEOUT_MS') ?? fileConfig.taskTimeoutMs ?? 2_400_000, {
    integer: true,
    min: MIN_TASK_TIMEOUT_MS,
    max: 24 * 3_600_000,
  });
  if (taskTimeoutMs < requestTimeoutMs) {
    throw new EvalError(`eval: профиль ${profile}: taskTimeoutMs (${taskTimeoutMs}) меньше requestTimeoutMs (${requestTimeoutMs})`, 2);
  }
  const retry = parseNumber(`${prefix}RETRY`, envValue('RETRY') ?? fileConfig.retry ?? 1, { integer: true, min: 0, max: 3 });
  const retryDelayMs = parseNumber(`${prefix}RETRY_DELAY_MS`, envValue('RETRY_DELAY_MS') ?? fileConfig.retryDelayMs ?? 3000, {
    integer: true,
    min: 1,
    max: 60_000,
  });
  const temperature = parseNumber(`${prefix}TEMPERATURE`, envValue('TEMPERATURE') ?? fileConfig.temperature ?? 0, { min: 0, max: 2 });
  const maxTokens = parseNumber(`${prefix}MAX_TOKENS`, envValue('MAX_TOKENS') ?? fileConfig.maxTokens ?? 4096, {
    integer: true,
    min: 256,
    max: 131_072,
  });
  const maxTurns = parseNumber(`${prefix}MAX_TURNS`, envValue('MAX_TURNS') ?? fileConfig.maxTurns ?? 90, { integer: true, min: 1, max: 500 });
  const maxNudges = parseNumber(`${prefix}MAX_NUDGES`, envValue('MAX_NUDGES') ?? fileConfig.maxNudges ?? 2, { integer: true, min: 0, max: 10 });
  const pauseMs = parseNumber(`${prefix}PAUSE_MS`, envValue('PAUSE_MS') ?? fileConfig.pauseMs ?? 0, { integer: true, min: 0, max: 60_000 });

  const effortRaw = envValue('REASONING_EFFORT') ?? fileConfig.reasoningEffort ?? null;
  let reasoningEffort = null;
  if (effortRaw !== null && effortRaw !== 'default' && effortRaw !== undefined) {
    if (!REASONING_EFFORTS.includes(effortRaw)) {
      throw new EvalError(`eval: профиль ${profile}: reasoningEffort должен быть default|none|low|medium|high (получено ${JSON.stringify(effortRaw)})`, 2);
    }
    reasoningEffort = effortRaw;
  }

  return Object.freeze({
    profile,
    baseUrl,
    model,
    apiKey,
    par: 1,
    requestTimeoutMs,
    taskTimeoutMs,
    retry,
    retryDelayMs,
    temperature,
    maxTokens,
    reasoningEffort,
    maxTurns,
    maxNudges,
    pauseMs,
    configFile: existsSync(file) ? file : null,
    configSource: existsSync(file) ? 'file+env' : 'env',
  });
}
