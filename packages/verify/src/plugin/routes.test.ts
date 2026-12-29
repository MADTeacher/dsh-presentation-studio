/**
 * T7.2b — unit contract of `registerRoutes` when `webServer` arrives LATE.
 *
 * Live packaged DSH 0.3.0-rc.4: `apply` runs before the optional `@deepseek-ai/dsh-host-webserver`
 * service is declared. The old `registerRoutes` read `ctx.get('webServer')` once and returned
 * silently, so all six `/presentation-studio/*` routes were never registered (state → 404,
 * thumbnails/assets → 404). The fix keeps the synchronous behaviour when `webServer` is
 * already available, and otherwise subscribes through Cordis `ctx.inject(['webServer'], cb)`:
 * the callback runs in a child fork once the service is ready, re-runs when the service is
 * replaced, and the fork's effects (one `ctx2.effect(() => webServer.register(route), label)`
 * per route) are disposed on unload/replacement.
 *
 * The lightweight harness below mirrors exactly that Cordis behaviour that `registerRoutes`
 * relies on: `get('webServer')` is `undefined` at apply, `inject(deps, cb)` is recorded and
 * invoked later by `provide()`, effects of the fork are disposed before a re-run (service
 * replacement) and when the parent plugin unloads. No DSH process, no network.
 */
import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DECKS_ROUTE,
  EXPORTS_ROUTE,
  FONTS_ROUTE,
  HISTORY_ROUTE,
  STATE_PATH,
  THUMBS_ROUTE,
  UI_COMMAND_PATH,
  DeckService,
  registerRoutes,
} from '@madteacher/dsh-presentation-studio/host';
import type { RoutesHost, WebRouteDefinition, WebServerLike } from '@madteacher/dsh-presentation-studio/host';

import { fixtureDeck, makeTempRoot } from './helpers';

const EXPECTED_ROUTES: readonly { readonly kind: 'exact' | 'prefix'; readonly path: string; readonly auth: 'required' }[] = [
  { kind: 'exact', path: STATE_PATH, auth: 'required' },
  { kind: 'exact', path: UI_COMMAND_PATH, auth: 'required' },
  { kind: 'prefix', path: FONTS_ROUTE, auth: 'required' },
  { kind: 'prefix', path: DECKS_ROUTE, auth: 'required' },
  { kind: 'prefix', path: THUMBS_ROUTE, auth: 'required' },
  { kind: 'prefix', path: EXPORTS_ROUTE, auth: 'required' },
  { kind: 'prefix', path: HISTORY_ROUTE, auth: 'required' },
];
const EXPECTED_PATHS = EXPECTED_ROUTES.map((route) => route.path);
const EXPECTED_LABELS = EXPECTED_PATHS.map((path) => 'prs: route ' + path);

/** Fake `webServer.register` collector: records calls and removes a route when its disposer runs. */
interface FakeWebServer extends WebServerLike {
  readonly routes: WebRouteDefinition[];
  readonly registerCalls: string[];
  readonly unregisterCalls: string[];
}

function makeWebServer(): FakeWebServer {
  const routes: WebRouteDefinition[] = [];
  const registerCalls: string[] = [];
  const unregisterCalls: string[] = [];
  return {
    routes,
    registerCalls,
    unregisterCalls,
    register(definition: WebRouteDefinition): () => void {
      registerCalls.push(definition.path);
      if (routes.some((route) => route.kind === definition.kind && route.path === definition.path)) {
        throw new Error(`duplicate ${definition.kind} route ${definition.path}`);
      }
      routes.push(definition);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        unregisterCalls.push(definition.path);
        const index = routes.indexOf(definition);
        if (index !== -1) routes.splice(index, 1);
      };
    },
  };
}

interface EffectRecord {
  readonly label: string;
  readonly dispose: () => unknown;
}

interface Subscription {
  readonly deps: readonly string[];
  readonly callback: (ctx: RoutesHost) => unknown;
  readonly effects: EffectRecord[];
  active: boolean;
}

/**
 * Minimal Cordis-shaped host for the tests:
 * - `get('webServer')` returns the current fake service or `undefined`;
 * - `effect(cb, label)` runs `cb` and records the returned disposer on the owning ctx;
 * - `inject(deps, cb)` starts a child fork: its effects belong to the fork, and the fork's
 *   teardown is registered as a parent effect (as Cordis does for `ctx.plugin()`);
 * - `provide(server)` makes `webServer` available and (re)runs every ready fork: previous fork
 *   effects are disposed first — exactly what happens when Cordis replaces the service;
 * - `unload()` disposes the parent's effects in reverse registration order (plugin unload),
 *   which also disposes the child fork and therefore its route registrations.
 */
interface RoutesHarness {
  readonly ctx: RoutesHost;
  readonly mainEffects: EffectRecord[];
  readonly subscriptions: Subscription[];
  readonly current: () => FakeWebServer | null;
  provide(server: FakeWebServer | null): void;
  unload(): Promise<void>;
}

function makeRoutesHarness(initial: FakeWebServer | null = null): RoutesHarness {
  let current: FakeWebServer | null = initial;
  const mainEffects: EffectRecord[] = [];
  const subscriptions: Subscription[] = [];

  const recordEffect = (effects: EffectRecord[], callback: () => unknown, label?: string): unknown => {
    const disposer = callback();
    effects.push({
      label: label ?? '',
      dispose: typeof disposer === 'function' ? (disposer as () => unknown) : () => undefined,
    });
    return disposer;
  };

  const unloadFork = (fork: Subscription): void => {
    fork.active = false;
    for (const effect of fork.effects.splice(0).reverse()) effect.dispose();
  };

  const forkContext = (fork: Subscription): RoutesHost => ({
    get(name: string): unknown {
      return name === 'webServer' ? (current ?? undefined) : undefined;
    },
    effect(callback: () => unknown, label?: string): unknown {
      return recordEffect(fork.effects, callback, label);
    },
  });

  const ctx: RoutesHost = {
    get(name: string): unknown {
      return name === 'webServer' ? (current ?? undefined) : undefined;
    },
    effect(callback: () => unknown, label?: string): unknown {
      return recordEffect(mainEffects, callback, label);
    },
    inject(deps: readonly string[], callback: (fork: RoutesHost) => unknown): unknown {
      const fork: Subscription = { deps: [...deps], callback, effects: [], active: false };
      subscriptions.push(fork);
      // Cordis: the child fiber is owned by the parent fiber through an effect (`ctx.plugin()`).
      mainEffects.push({ label: 'ctx.plugin()', dispose: () => unloadFork(fork) });
      return fork;
    },
  };

  const provide = (server: FakeWebServer | null): void => {
    current = server;
    for (const fork of subscriptions) {
      // Service replacement/unavailability unloads the fork first; the callback re-runs only
      // while every declared dependency is available.
      unloadFork(fork);
      if (server !== null && fork.deps.every((dep) => dep === 'webServer')) {
        fork.active = true;
        fork.callback(forkContext(fork));
      }
    }
  };

  const unload = async (): Promise<void> => {
    for (const effect of mainEffects.splice(0).reverse()) await Promise.resolve(effect.dispose());
  };

  return { ctx, mainEffects, subscriptions, current: () => current, provide, unload };
}

function routeShape(server: FakeWebServer): { kind: string; path: string; auth: string }[] {
  return server.routes.map((route) => ({ kind: route.kind, path: route.path, auth: route.auth }));
}

let tempRoot = '';
let service: DeckService;

beforeAll(() => {
  tempRoot = makeTempRoot('prs-t72b-routes-');
  cpSync(fixtureDeck('basic'), join(tempRoot, 'basic'), { recursive: true });
  service = new DeckService({ decksRoot: tempRoot });
});

afterAll(async () => {
  if (service !== undefined) await service.close();
  if (tempRoot !== '') rmSync(tempRoot, { recursive: true, force: true });
});

describe('registerRoutes with a late webServer (T7.2b)', () => {
  it('no webServer at apply → subscribes once via inject([\'webServer\'], cb); when it arrives, seven routes are registered through fork effects and disposed with the fork', async () => {
    const harness = makeRoutesHarness();
    registerRoutes(harness.ctx, service);

    // At apply time webServer is undefined: nothing is registered synchronously, no
    // `prs: route ...` effect leaks onto the plugin ctx, and exactly one subscription exists.
    expect(harness.current()).toBeNull();
    expect(harness.subscriptions).toHaveLength(1);
    expect(harness.subscriptions[0]?.deps).toEqual(['webServer']);
    expect(routeShape(makeWebServer())).toEqual([]);
    expect(harness.mainEffects.map((effect) => effect.label).filter((label) => label.startsWith('prs: route '))).toEqual([]);

    // The service is provided later: Cordis runs the fork callback with a child ctx.
    const server = makeWebServer();
    harness.provide(server);

    expect(routeShape(server)).toEqual(EXPECTED_ROUTES);
    expect(server.registerCalls).toEqual(EXPECTED_PATHS);
    for (const route of server.routes) {
      expect(route.path.startsWith('/'), route.path).toBe(true);
      expect(route.path.endsWith('/'), route.path).toBe(false);
      expect(typeof route.handler, route.path).toBe('function');
    }
    // One fork effect per route, labelled with the registered path; none on the parent ctx.
    expect(harness.subscriptions[0]?.effects.map((effect) => effect.label)).toEqual(EXPECTED_LABELS);
    expect(harness.mainEffects.map((effect) => effect.label).filter((label) => label.startsWith('prs: route '))).toEqual([]);

    // Disposing the fork effects (service unload or plugin unload) removes all seven routes.
    harness.provide(null);
    expect(server.routes).toHaveLength(0);
    expect(server.unregisterCalls).toEqual([...EXPECTED_PATHS].reverse());
    expect(harness.subscriptions[0]?.effects).toEqual([]);

    // Parent unload with a live fork also disposes the child fork's route effects.
    const again = makeRoutesHarness();
    registerRoutes(again.ctx, service);
    const live = makeWebServer();
    again.provide(live);
    expect(live.routes).toHaveLength(7);
    await again.unload();
    expect(live.routes).toHaveLength(0);
    expect(live.unregisterCalls).toEqual([...EXPECTED_PATHS].reverse());
    expect(again.subscriptions[0]?.active).toBe(false);
  });

  it('service replacement: the old fork effects are disposed and the callback registers the seven routes on the new webServer', () => {
    const harness = makeRoutesHarness();
    registerRoutes(harness.ctx, service);

    const first = makeWebServer();
    harness.provide(first);
    expect(first.routes).toHaveLength(7);

    // Cordis replaces the service: unload the fork (old effects disposed), then re-run it.
    const second = makeWebServer();
    harness.provide(second);
    expect(first.routes).toHaveLength(0);
    expect(first.unregisterCalls).toEqual([...EXPECTED_PATHS].reverse());
    expect(second.routes).toHaveLength(7);
    expect(routeShape(second)).toEqual(EXPECTED_ROUTES);
    expect(second.registerCalls).toEqual(EXPECTED_PATHS);
    // Still exactly one subscription: the same fork was re-run, not duplicated.
    expect(harness.subscriptions).toHaveLength(1);
    expect(harness.subscriptions[0]?.effects.map((effect) => effect.label)).toEqual(EXPECTED_LABELS);
  });

  it('immediate webServer: synchronous registration on the plugin ctx unchanged — seven host effects, inject is not called', async () => {
    const server = makeWebServer();
    const harness = makeRoutesHarness(server);
    let injectCalls = 0;
    const ctx: RoutesHost = {
      get: harness.ctx.get,
      effect: harness.ctx.effect,
      inject() {
        injectCalls += 1;
        return undefined;
      },
    };

    registerRoutes(ctx, service);

    expect(injectCalls).toBe(0);
    expect(routeShape(server)).toEqual(EXPECTED_ROUTES);
    expect(server.registerCalls).toEqual(EXPECTED_PATHS);
    expect(harness.mainEffects.map((effect) => effect.label)).toEqual(EXPECTED_LABELS);
    expect(harness.subscriptions).toEqual([]);

    // Unloading the plugin ctx disposes the seven host effects → the routes are removed.
    await harness.unload();
    expect(server.routes).toHaveLength(0);
    expect(server.unregisterCalls).toEqual([...EXPECTED_PATHS].reverse());
  });

  it('without webServer and without inject (non-web profile / lightweight fakes) returns silently; an unusable webServer value is treated as absent', () => {
    expect(() => registerRoutes({ get: () => null, effect: () => undefined }, service)).not.toThrow();
    expect(() => registerRoutes({ get: () => undefined, effect: () => undefined }, service)).not.toThrow();
    expect(() => registerRoutes({ get: () => ({ register: 'not-a-function' }), effect: () => undefined }, service)).not.toThrow();
    // A subscribe-capable ctx with a non-registerable value must not throw either.
    const harness = makeRoutesHarness();
    let called = 0;
    registerRoutes(
      {
        get: () => ({ register: 42 }),
        effect: harness.ctx.effect,
        inject(deps: readonly string[], callback: (fork: RoutesHost) => unknown) {
          called += 1;
          return harness.ctx.inject?.(deps, callback);
        },
      },
      service,
    );
    expect(called).toBe(1);
    expect(() => harness.provide(null)).not.toThrow();
  });
});
