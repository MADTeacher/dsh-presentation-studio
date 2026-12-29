/**
 * T5.1 — DSH event/lifecycle wiring of `registerVersioning` (criterion 13):
 * four listeners through `ctx.effect` (exact event names verified with
 * `cordis_inspect` against DSH 0.3.0-rc.4), delivery without exceptions,
 * repeated `registerVersioning` does not duplicate, `Config.versioning=false`
 * leaves versioning off, effect disposal removes listeners, and
 * `service.close()` stops timers/watchers (idempotent, no commits after close).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { apply } from '@madteacher/dsh-presentation-studio';
import { registerVersioning } from '@madteacher/dsh-presentation-studio/host';

import { disposeHostCtx, emitHostEvent, fakeHostCtx } from '../plugin/helpers';
import {
  claimedPayload,
  cleanupTempRoots,
  disposedPayload,
  makeService,
  makeTempRoot,
  sleep,
  subjects,
  turnStoppingPayload,
  userMessage,
  waitFor,
  writeMiniDeck,
} from './helpers';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

afterAll(() => {
  cleanupTempRoots();
});

const VERSIONING_EVENTS = ['agent/turn-stopping', 'api-session/status', 'agent/disposed', 'agent/inbox/claimed'] as const;

describe('registerVersioning: listeners through ctx.effect (T5.1 criterion 13)', () => {
  it('enables the controller, registers exactly the four DSH events once, and repeated registration does not duplicate them', async () => {
    const tempRoot = makeTempRoot('prs-events-');
    const svc = makeService(tempRoot);
    const host = fakeHostCtx();
    try {
      expect(svc.versioning.enabled).toBe(false);
      const controller = registerVersioning(host.ctx, svc);
      expect(controller).toBe(svc.versioning);
      expect(svc.versioning.enabled).toBe(true);
      expect(host.effectLabels).toEqual(VERSIONING_EVENTS.map((event) => `prs: versioning ${event}`));
      for (const event of VERSIONING_EVENTS) {
        expect(host.listeners.get(event), event).toHaveLength(1);
      }
      // A repeated registration is idempotent: no duplicate listeners, no extra effects.
      const again = registerVersioning(host.ctx, svc);
      expect(again).toBe(controller);
      for (const event of VERSIONING_EVENTS) {
        expect(host.listeners.get(event), event).toHaveLength(1);
      }
      expect(host.effectLabels).toHaveLength(4);

      // Delivery: every event reaches its listener and never throws; handlers return synchronously (fire-and-forget).
      expect(() => emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('ev1', userMessage('Задача без правок'), 1))).not.toThrow();
      expect(() => emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('ev1', userMessage('selection', { selection: true }), 1))).not.toThrow();
      expect(() => emitHostEvent(host, 'api-session/status', 'ev1', true)).not.toThrow();
      expect(() => emitHostEvent(host, 'api-session/status', 'ev1', false)).not.toThrow();
      expect(() => emitHostEvent(host, 'agent/turn-stopping', turnStoppingPayload('ev1', 1))).not.toThrow();
      expect(() => emitHostEvent(host, 'agent/disposed', disposedPayload('ev1'))).not.toThrow();
      // Malformed payloads are ignored safely.
      expect(() => emitHostEvent(host, 'agent/inbox/claimed', null)).not.toThrow();
      expect(() => emitHostEvent(host, 'agent/disposed', { agent: {} })).not.toThrow();
      expect(() => emitHostEvent(host, 'agent/turn-stopping', {})).not.toThrow();
      expect(() => emitHostEvent(host, 'api-session/status', '', true)).not.toThrow();
      // No deck was touched: nothing was committed / no repo created.
      expect(svc.getState().git).toEqual({ available: null, error: null, lastCommit: null, externalChange: null });
      expect(existsSync(join(tempRoot, '.git'))).toBe(false);
    } finally {
      await svc.close();
      await disposeHostCtx(host);
    }
    expect(host.listeners.get('api-session/status')).toHaveLength(0);
  });

  it('disposing the ctx effects removes all four listeners; emitting afterwards does nothing and does not throw', async () => {
    const tempRoot = makeTempRoot('prs-events-dispose-');
    const svc = makeService(tempRoot);
    const host = fakeHostCtx();
    try {
      registerVersioning(host.ctx, svc);
      await disposeHostCtx(host);
      for (const event of VERSIONING_EVENTS) expect(host.listeners.get(event), event).toHaveLength(0);
      expect(host.effectLabels).toHaveLength(4);
      expect(host.disposers).toHaveLength(0);
      expect(() => {
        emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('ev2', userMessage('После dispose'), 1));
        emitHostEvent(host, 'agent/turn-stopping', turnStoppingPayload('ev2', 1));
        emitHostEvent(host, 'api-session/status', 'ev2', false);
        emitHostEvent(host, 'agent/disposed', disposedPayload('ev2'));
      }).not.toThrow();
    } finally {
      await svc.close();
    }
  });
});

describe('service.close() lifecycle with a live watcher and pending manual timer (criterion 13)', () => {
  it('watchDeck + external edit → external commit; noteManualEdit then close() cancels the timer and stops the watcher; close is idempotent and nothing changes afterwards', async () => {
    const tempRoot = makeTempRoot('prs-events-close-');
    const deckId = 'events-deck';
    const root = writeMiniDeck(tempRoot, deckId);
    const svc = makeService(tempRoot, { manualDebounceMs: 80, externalQuietMs: 50 });
    const host = fakeHostCtx();
    registerVersioning(host.ctx, svc); // enables versioning
    // No build/Chromium needed: watchDeck is the same call openDeck makes after buildView.
    // The repo is ensured first (as openDeck does before starting the watcher), otherwise the first
    // external edit would be swallowed by the `deck: init` commit instead of producing `external:`.
    expect(await svc.ensureGit(deckId)).toMatchObject({ ok: true });
    svc.versioning.watchDeck(deckId, root);
    const target = join(root, 'slides', '02-bullets.html');
    writeFileSync(target, `${readFileSync(target, 'utf8')}<!-- внешняя до close -->\n`, 'utf8');
    await waitFor(() => subjects(root).includes('external: 02-bullets'), 'watcher live before close', 20_000);
    await waitFor(() => svc.getState().git.externalChange?.commit != null, 'state.externalChange before close', 10_000);
    const afterExternal = svc.getState();
    expect(afterExternal.git.externalChange?.commit).not.toBeNull();

    // A pending 80 ms manual timer + an in-flight state; close() directly afterwards must cancel, not flush it.
    svc.versioning.noteManualEdit(deckId);
    await svc.close();
    await svc.close(); // idempotent
    await sleep(350);
    // The manual timer was cancelled (no manual: commit) and the watcher no longer reacts.
    expect(subjects(root)).toEqual(['deck: init', 'external: 02-bullets']);
    writeFileSync(target, `${readFileSync(target, 'utf8')}<!-- внешняя после close -->\n`, 'utf8');
    await sleep(300);
    expect(subjects(root)).toEqual(['deck: init', 'external: 02-bullets']);
    const afterClose = svc.getState();
    expect(afterClose.git.externalChange).toEqual(afterExternal.git.externalChange);
    expect(afterClose.git.lastCommit).toEqual(afterExternal.git.lastCommit);
    expect(afterClose.revision).toBe(afterExternal.revision);
    expect(readFileSync(target, 'utf8')).toContain('внешняя после close');
    await disposeHostCtx(host);
  });
});

describe('Config.versioning gates the registration in apply() (Q8)', () => {
  it('versioning:false → no versioning listeners; default (true) → four listeners after bridge', async () => {
    const tempRoot = makeTempRoot('prs-events-apply-');
    const off = fakeHostCtx();
    expect(() => apply(off.ctx, { decksRoot: tempRoot, versioning: false })).not.toThrow();
    expect(off.listeners.get('api-session/status')).toHaveLength(1); // only the selection bridge
    expect(off.listeners.get('agent/disposed')).toHaveLength(1);
    expect(off.listeners.get('agent/inbox/claimed') ?? []).toHaveLength(0);
    expect(off.listeners.get('agent/turn-stopping') ?? []).toHaveLength(0);
    expect(off.effectLabels.some((label) => label.startsWith('prs: versioning '))).toBe(false);
    await disposeHostCtx(off);

    const on = fakeHostCtx();
    expect(() => apply(on.ctx, { decksRoot: tempRoot })).not.toThrow();
    expect(on.listeners.get('api-session/status')).toHaveLength(2); // bridge + versioning
    expect(on.listeners.get('agent/disposed')).toHaveLength(2);
    expect(on.listeners.get('agent/inbox/claimed')).toHaveLength(1);
    expect(on.listeners.get('agent/turn-stopping')).toHaveLength(1);
    for (const event of VERSIONING_EVENTS) {
      expect(on.effectLabels, event).toContain(`prs: versioning ${event}`);
    }
    await disposeHostCtx(on);
    for (const event of VERSIONING_EVENTS) expect(on.listeners.get(event), event).toHaveLength(0);
  });
});
