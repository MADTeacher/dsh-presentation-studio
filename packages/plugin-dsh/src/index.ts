/**
 * Root entry of the Presentation Studio host plugin (`@madteacher/dsh-presentation-studio`) — T2.4.
 *
 * `apply(ctx, rawConfig)` is the integration point DSH activates:
 * 1. validates the raw config once more through the Standard Schema `Config`
 *    (idempotent — DSH may already have validated it) and builds `DeckService`;
 * 2. owns `service.close()` through `ctx.effect` (engine teardown on unload);
 * 3. registers, in order: the six T2.1 UI commands, the T2.1 HTTP routes
 *    (optional `webServer`: synchronous when already available, otherwise
 *    late-bound through Cordis `ctx.inject(['webServer'], cb)` — T7.2b, because
 *    packaged DSH runs `apply` before the service is declared), the T2.2 agent
 *    tools + prompt section, the T2.4 selection bridge (busy listeners +
 *    `/prs_selection_set`) and the T5.1 versioning listeners (after the bridge,
 *    so busy is already updated). Versioning is on by default
 *    (`Config.versioning = true`); with `versioning: false` it is not
 *    registered at all.
 *
 * Registrations are synchronous (`apply` is not async) and throw on failure:
 * DSH then reports activation failure instead of silently losing tools or the
 * bridge. Every registration function accepts the real Cordis context and the
 * light fakes of the tests structurally (`unknown`/local interfaces), so this
 * module imports no `@deepseek-ai/*`.
 *
 * `PACKAGE_NAME` is not re-exported here: the plain-ESM entry `index.js` keeps
 * that export with a fallback (see `index.d.ts`).
 *
 * @module index
 */

import { Config, DeckService, registerRoutes, registerUiCommands } from './host/index.js';
import { registerBridge } from './host/bridge/index.js';
import { registerPresentationTools } from './host/tools/index.js';
import { registerVersioning } from './host/versioning.js';

export { Config };

/** Cordis services the host plugin needs (static `inject` array). */
export const inject = ['tools', 'agents', 'systemPrompt', 'commands'];

/** Minimal structural host context used by `apply`; the real Cordis `ctx` and test fakes fit. */
export interface HostContext {
  effect(callback: () => unknown, label?: string): unknown;
}

/**
 * Activates the host plugin. Validates the config (`Error('invalid config: …')`
 * on issues), creates the service and registers commands/routes/tools/prompt/
 * bridge. Synchronous; a throwing registration aborts activation as intended.
 */
export function apply(ctx: HostContext, rawConfig: unknown = {}): void {
  const result = Config['~standard'].validate(rawConfig ?? {});
  if ('issues' in result && result.issues.length > 0) {
    throw new Error('invalid config: ' + result.issues.map((issue) => issue.message).join('; '));
  }
  const cfg = 'value' in result ? result.value : undefined;
  if (cfg === undefined) throw new Error('invalid config');

  const service = new DeckService({
    decksRoot: cfg.decksRoot,
    allowErrors: cfg.allowErrors,
    maxGuideChars: cfg.maxGuideChars,
    maxSelectionElements: cfg.maxSelectionElements,
  });

  ctx.effect(() => () => service.close(), 'prs: close');
  registerUiCommands(ctx, service);
  registerRoutes(ctx, service);
  registerPresentationTools(ctx, service);
  registerBridge(ctx, service);
  if (cfg.versioning) registerVersioning(ctx, service);
}
