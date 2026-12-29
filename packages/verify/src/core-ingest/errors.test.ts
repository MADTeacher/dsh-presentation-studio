/**
 * T3.3 §3: E500–E504 in `ERROR_CODES`, uniqueness of codes and lossless
 * `PresentationError` → plugin envelope conversion.
 */
import { describe, expect, it } from 'vitest';

import { ERROR_CODES, PresentationError } from '@prs/core';
import type { ErrorCode } from '@prs/core';
import { PRS_ERROR_CODES, toEnvelope, toPrsError } from '@madteacher/dsh-presentation-studio/host';

const INGEST_CODES = {
  E500: 'INGEST_INVALID_SOURCE',
  E501: 'INGEST_LIMIT',
  E502: 'INGEST_EXTRACTION_FAILED',
  E503: 'INGEST_URL_BLOCKED',
  E504: 'INGEST_NOT_FOUND',
} as const;

describe('ERROR_CODES: E500–E504 are the ingest codes', () => {
  it('declares the five ingest codes with their names', () => {
    for (const [code, name] of Object.entries(INGEST_CODES)) {
      expect((ERROR_CODES as Record<string, string>)[code], code).toBe(name);
      expect(code).toMatch(/^E5\d\d$/);
    }
    expect(ERROR_CODES.E500).toBe('INGEST_INVALID_SOURCE');
    expect(ERROR_CODES.E501).toBe('INGEST_LIMIT');
    expect(ERROR_CODES.E502).toBe('INGEST_EXTRACTION_FAILED');
    expect(ERROR_CODES.E503).toBe('INGEST_URL_BLOCKED');
    expect(ERROR_CODES.E504).toBe('INGEST_NOT_FOUND');
  });

  it('keeps the existing codes untouched and every value unique', () => {
    const codes = ERROR_CODES as Record<string, string>;
    const entries = Object.entries(codes);
    // 58 pre-T3.3 codes + 5 ingest codes.
    expect(entries).toHaveLength(63);
    expect(new Set(entries.map(([code]) => code)).size).toBe(entries.length);
    expect(new Set(entries.map(([, name]) => name)).size).toBe(entries.length);
    // Spot-check every range.
    expect(codes.E001).toBe('YAML_PARSE');
    expect(codes.E011).toBe('IO_ERROR');
    expect(codes.E022).toBe('SLIDE_ID_DUPLICATE');
    expect(codes.E104).toBe('ENGINE_MERMAID');
    expect(codes.E225).toBe('VALIDATION_FAILED');
    expect(codes.E304).toBe('EXPORT_IO');
    expect(codes.E600).toBe('CONTENT_MERMAID');
    expect(codes.E604).toBe('CONTENT_LINK_UNSAFE');
    // Plugin-local E4xx codes are NOT part of core's ERROR_CODES.
    for (const pluginCode of Object.values(PRS_ERROR_CODES)) expect(codes[pluginCode], pluginCode).toBeUndefined();
    expect(PRS_ERROR_CODES.UNSUPPORTED).toBe('E405');
  });
});

describe('PresentationError E500–E504 → plugin envelope', () => {
  it('keeps code, message and details through toEnvelope/toPrsError for every ingest code', () => {
    const samples: { code: ErrorCode; details: Record<string, unknown> }[] = [
      { code: 'E500', details: { reason: 'empty-text' } },
      { code: 'E501', details: { limit: 'pdf-pages', actual: 301, max: 300 } },
      { code: 'E502', details: { reason: 'empty-text', hint: 'scanned or image-only PDF; OCR is not supported — provide text' } },
      { code: 'E503', details: { reason: 'blocked-address', host: 'evil.example', address: '10.0.0.7' } },
      { code: 'E504', details: { ingestId: 'text-0000000000000000' } },
    ];
    for (const { code, details } of samples) {
      const error = new PresentationError({ code, message: `ingest error ${code}`, details });
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe('PresentationError');
      expect(error.code).toBe(code);
      expect(error.codeName).toBe(`${code} ${(ERROR_CODES as Record<string, string>)[code]}`);
      expect(error.toJSON()).toEqual({ code, message: `ingest error ${code}`, file: null, line: null, column: null, details });
      // Message is Russian prose without a stack: no `at …:line:col` frames.
      expect(error.message).not.toContain('\n    at ');

      const envelope = toEnvelope(error);
      expect(envelope).toEqual({ ok: false, error: { code, message: `ingest error ${code}`, details } });
      if (!envelope.ok) {
        expect(envelope.error.details).toEqual(details);
        expect(JSON.stringify(envelope)).not.toMatch(/stack|PresentationError|\n\s+at /);
      }
      expect(toPrsError(error)).toEqual({ code, message: `ingest error ${code}`, details });
    }
  });

  it('preserves file/line/column when present and never invents them otherwise', () => {
    const located = new PresentationError({ code: 'E502', message: 'bad file', file: 'x.md', line: 3, column: 7, details: { reason: 'invalid-utf8' } });
    expect(toEnvelope(located)).toEqual({
      ok: false,
      error: { code: 'E502', message: 'bad file', file: 'x.md', line: 3, column: 7, details: { reason: 'invalid-utf8' } },
    });
    const plain = new PresentationError({ code: 'E504', message: 'not found', details: { ingestId: 'text-0000000000000000' } });
    const envelope = toEnvelope(plain);
    expect(envelope.ok).toBe(false);
    if (!envelope.ok) {
      expect('file' in envelope.error).toBe(false);
      expect('line' in envelope.error).toBe(false);
      expect('column' in envelope.error).toBe(false);
      expect(envelope.error.details).toEqual({ ingestId: 'text-0000000000000000' });
    }
  });

  it('E500–E504 codes survive an unknown error boundary: only non-coded errors become E410', () => {
    const unknown = toEnvelope(new Error('boom'));
    expect(unknown).toMatchObject({ ok: false, error: { code: 'E410' } });
    if (!unknown.ok) expect(unknown.error.message).not.toContain('\n    at ');
    for (const code of Object.keys(INGEST_CODES)) {
      const envelope = toEnvelope(new PresentationError({ code: code as ErrorCode, message: 'm', details: { reason: 'r' } }));
      expect(envelope).toMatchObject({ ok: false, error: { code } });
    }
  });
});
