/**
 * T6.1 — eval `local` profile: defaults come from `eval/profiles/local.json`
 * (the LAN address lives in config, not in code), env `EVAL_LOCAL_BASEURL` /
 * `EVAL_LOCAL_MODEL` override them, par must be 1 and timeouts must be >= 300 s.
 * No network: profile parsing and CLI argument errors only.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { REPO, cleanupTempRoots, loadEvalLib, runEval, tempRoot } from './helpers';

interface ProfileConfig {
  profile: string;
  baseUrl: string;
  model: string;
  apiKey: string | null;
  par: number;
  requestTimeoutMs: number;
  taskTimeoutMs: number;
  retry: number;
  retryDelayMs: number;
  temperature: number;
  maxTokens: number;
  reasoningEffort: string | null;
  maxTurns: number;
  maxNudges: number;
  configSource: string;
}

interface ProfileLib {
  MIN_REQUEST_TIMEOUT_MS: number;
  MIN_TASK_TIMEOUT_MS: number;
  profilePath(profile: string, repoRoot?: string): string;
  loadProfile(
    profile: string,
    options?: { env?: Record<string, string | undefined>; repoRoot?: string; requireApiKey?: boolean },
  ): ProfileConfig;
}

const profileLib = await loadEvalLib<ProfileLib>('profile.mjs');
const NO_ENV: Record<string, string | undefined> = {};

afterAll(cleanupTempRoots);

function tempRepoWithProfile(profile: string, config: Record<string, unknown>): string {
  const root = tempRoot('prs-eval-profile-');
  mkdirSync(join(root, 'eval', 'profiles'), { recursive: true });
  writeFileSync(join(root, 'eval', 'profiles', `${profile}.json`), JSON.stringify(config, null, 2), 'utf8');
  return root;
}

describe('eval profile local: config + env overrides', () => {
  it('defaults come from eval/profiles/local.json: LAN baseUrl, Qwen4-35B-A3B-Gufo, par=1, retry=1, timeouts >= 300 s', () => {
    const profile = profileLib.loadProfile('local', { env: NO_ENV });
    expect(profile.profile).toBe('local');
    expect(profile.baseUrl).toBe('http://192.0.2.25:13305/v1');
    expect(profile.model).toBe('Qwen4-35B-A3B-Gufo');
    expect(profile.apiKey).toBeNull();
    expect(profile.par).toBe(1);
    expect(profile.retry).toBe(1);
    expect(profile.requestTimeoutMs).toBeGreaterThanOrEqual(300_000);
    expect(profile.taskTimeoutMs).toBeGreaterThanOrEqual(profile.requestTimeoutMs);
    expect(profile.taskTimeoutMs).toBeGreaterThanOrEqual(300_000);
    expect(profile.configSource).toBe('file+env');
    // The measured SPIKE-05 recommendation is what the profile ships.
    expect(['none', 'low', 'medium', 'high', null]).toContain(profile.reasoningEffort);
  });

  it('the LAN address and model id live in the config file, not in eval/lib code', () => {
    const config = JSON.parse(readFileSync(join(REPO, 'eval/profiles/local.json'), 'utf8')) as { baseUrl: string; model: string; par: number };
    expect(config.baseUrl).toBe('http://192.0.2.25:13305/v1');
    expect(config.model).toBe('Qwen4-35B-A3B-Gufo');
    expect(config.par).toBe(1);
    for (const file of ['profile.mjs', 'model-client.mjs', 'agent.mjs', 'local-run.mjs', 'run.mjs']) {
      const text = readFileSync(join(REPO, 'eval/lib', file), 'utf8');
      expect(text, `${file} must not hardcode the LAN host`).not.toContain('192.0.2.25');
      expect(text, `${file} must not hardcode the model id`).not.toContain('Qwen4-35B-A3B-Gufo');
    }
  });

  it('EVAL_LOCAL_BASEURL and EVAL_LOCAL_MODEL override the file; trailing slashes are stripped', () => {
    const profile = profileLib.loadProfile('local', {
      env: { EVAL_LOCAL_BASEURL: 'http://127.0.0.1:9999/v1///', EVAL_LOCAL_MODEL: 'Other-Model' },
    });
    expect(profile.baseUrl).toBe('http://127.0.0.1:9999/v1');
    expect(profile.model).toBe('Other-Model');
  });

  it('numeric/sampling env overrides are parsed and validated', () => {
    const profile = profileLib.loadProfile('local', {
      env: { EVAL_LOCAL_TIMEOUT_MS: '600000', EVAL_LOCAL_TASK_TIMEOUT_MS: '3600000', EVAL_LOCAL_REASONING_EFFORT: 'none', EVAL_LOCAL_TEMPERATURE: '0', EVAL_LOCAL_MAX_TURNS: '7' },
    });
    expect(profile.requestTimeoutMs).toBe(600_000);
    expect(profile.taskTimeoutMs).toBe(3_600_000);
    expect(profile.reasoningEffort).toBe('none');
    expect(profile.temperature).toBe(0);
    expect(profile.maxTurns).toBe(7);
    expect(() => profileLib.loadProfile('local', { env: { EVAL_LOCAL_REASONING_EFFORT: 'ultra' } })).toThrow(/reasoningEffort/);
    expect(() => profileLib.loadProfile('local', { env: { EVAL_LOCAL_TIMEOUT_MS: 'abc' } })).toThrow(/EVAL_LOCAL_TIMEOUT_MS/);
  });

  it('rejects par != 1 (Lemonade serves one request at a time)', () => {
    const root = tempRepoWithProfile('local', {
      baseUrl: 'http://192.0.2.25:13305/v1',
      model: 'Qwen4-35B-A3B-Gufo',
      par: 2,
      requestTimeoutMs: 420_000,
      taskTimeoutMs: 2_400_000,
    });
    expect(() => profileLib.loadProfile('local', { env: NO_ENV, repoRoot: root })).toThrow(/par=2.*par=1/);
  });

  it('rejects request/task timeouts below 300 s and task timeout below request timeout', () => {
    const lowRequest = tempRepoWithProfile('local', {
      baseUrl: 'http://192.0.2.25:13305/v1',
      model: 'Qwen4-35B-A3B-Gufo',
      requestTimeoutMs: 299_999,
      taskTimeoutMs: 2_400_000,
    });
    expect(() => profileLib.loadProfile('local', { env: NO_ENV, repoRoot: lowRequest })).toThrow(/requestTimeoutMs|TIMEOUT_MS/);
    const boundary = tempRepoWithProfile('local', {
      baseUrl: 'http://192.0.2.25:13305/v1',
      model: 'Qwen4-35B-A3B-Gufo',
      requestTimeoutMs: 300_000,
      taskTimeoutMs: 300_000,
    });
    expect(() => profileLib.loadProfile('local', { env: NO_ENV, repoRoot: boundary })).not.toThrow();
    expect(() => profileLib.loadProfile('local', { env: { EVAL_LOCAL_TASK_TIMEOUT_MS: '120000' }, repoRoot: boundary })).toThrow(
      /taskTimeoutMs|TASK_TIMEOUT_MS/,
    );
    const lowTask = tempRepoWithProfile('local', {
      baseUrl: 'http://192.0.2.25:13305/v1',
      model: 'Qwen4-35B-A3B-Gufo',
      requestTimeoutMs: 420_000,
      taskTimeoutMs: 400_000,
    });
    expect(() => profileLib.loadProfile('local', { env: NO_ENV, repoRoot: lowTask })).toThrow(/меньше requestTimeoutMs/);
  });
});

describe('eval profile cloud / invalid profiles', () => {
  it('cloud without API key: clear "профиль недоступен" error (deepseek control is not run)', () => {
    expect(() => profileLib.loadProfile('cloud', { env: NO_ENV })).toThrow(/API-ключ не задан/);
  });

  it('cloud from env: baseUrl/model/API key; env-only profile works without a config file', () => {
    const profile = profileLib.loadProfile('cloud', {
      env: { EVAL_CLOUD_BASEURL: 'https://api.example.test/v1', EVAL_CLOUD_MODEL: 'deepseek-flash', EVAL_CLOUD_APIKEY: 'test-key' },
      repoRoot: tempRoot('prs-eval-noconfig-'),
    });
    expect(profile.baseUrl).toBe('https://api.example.test/v1');
    expect(profile.model).toBe('deepseek-flash');
    expect(profile.apiKey).toBe('test-key');
    expect(profile.configSource).toBe('env');
    expect(profile.par).toBe(1);
  });

  it('unknown profile, missing baseUrl/model and a non-http baseUrl are rejected (exit code 2)', () => {
    expect(() => profileLib.loadProfile('mystery', { env: NO_ENV })).toThrow(/неизвестный профиль/);
    const root = tempRepoWithProfile('local', { model: 'Qwen4-35B-A3B-Gufo' });
    expect(() => profileLib.loadProfile('local', { env: NO_ENV, repoRoot: root })).toThrow(/baseUrl/);
    const noModel = tempRepoWithProfile('local', { baseUrl: 'http://192.0.2.25:13305/v1' });
    expect(() => profileLib.loadProfile('local', { env: NO_ENV, repoRoot: noModel })).toThrow(/модель/);
    const badUrl = tempRepoWithProfile('local', { baseUrl: 'ftp://host/v1', model: 'm' });
    expect(() => profileLib.loadProfile('local', { env: NO_ENV, repoRoot: badUrl })).toThrow(/http\(s\)-URL/);
  });
});

describe('eval CLI: --run argument validation', () => {
  it('--help mentions --run and --only', async () => {
    const result = await runEval(['--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('--run');
    expect(result.stdout).toContain('--only');
  });

  it('--run with --prepare and --only with --score are rejected', async () => {
    const dir = join(tempRoot('prs-eval-args-'), 'run');
    const both = await runEval(['--profile', 'local', '--prepare', '--run', '--run-dir', dir]);
    expect(both.code).toBe(2);
    expect(both.stderr).toContain('--prepare и --run');
    const onlyScore = await runEval(['--profile', 'local', '--score', '--only', 'hash-tables', '--run-dir', dir]);
    expect(onlyScore.code).toBe(2);
    expect(onlyScore.stderr).toContain('--only');
  });

  it('--run on a missing run-dir → exit 2 with a hint to --prepare (no model call is made)', async () => {
    const dir = join(tempRoot('prs-eval-missing-'), 'no-such-run');
    const result = await runEval(['--profile', 'local', '--run', '--run-dir', dir]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--run-dir не найден');
  });

  it('--only with an unknown task id is rejected before any model call', async () => {
    const dir = join(tempRoot('prs-eval-only-'), 'run');
    const prepared = await runEval(['--profile', 'local', '--prepare', '--run-dir', dir, '--date', '2026-12-27']);
    expect(prepared.code, prepared.stderr).toBe(0);
    const result = await runEval(['--profile', 'local', '--run', '--run-dir', dir, '--only', 'no-such-task']);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('неизвестная задача');
  });
});
