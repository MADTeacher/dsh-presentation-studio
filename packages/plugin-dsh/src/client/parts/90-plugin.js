/*
 * Client plugin entry for @madteacher/dsh-presentation-studio (returned from the factory as
 * `prsPlugin` by the wrapper generated in scripts/build-client.mjs).
 *
 * Registers, inside `ctx.effect` cleanups only:
 *   - locale dictionaries for ns `presentation-studio` (ru + en);
 *   - `conversation.view` entry { id: 'presentations', order: 20, label thunk }
 *     with the page. The page becomes a tab in the conversation header next to
 *     Chat and Trajectory; the native conversation composer stays in place.
 * No timers, subscriptions or DOM access happen outside `apply` (and none here
 * at all); the panel is never selected programmatically on load, so the page
 * does not steal focus from the user's current panel.
 */

/*
 * DSH 0.4.0-rc.1: Cordis associated service keys use `:` instead of `.`
 * (`remote:commands`, `uiSession:sessionStatus`). Property access stays dotted
 * (`ctx.remote.commands.execute`, `ctx.uiSession.sessionStatus`).
 */
const PRS_INJECT = ['slots', 'remote', 'remote:commands', 'uiSession', 'uiSession:sessionStatus'];

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- returned from the factory in the bundle wrapper (scripts/build-client.mjs)
const prsPlugin = {
  inject: PRS_INJECT.slice(),
  apply: function (ctx) {
    if (!ctx) return;
    const slots =
      ctx.slots ||
      (typeof ctx.get === 'function' ? ctx.get('slots') : null) ||
      null;
    if (!slots || typeof slots.register !== 'function' || typeof slots.inject !== 'function') {
      throw new Error('@madteacher/dsh-presentation-studio client: the slots service is unavailable');
    }
    const effect =
      typeof ctx.effect === 'function'
        ? ctx.effect.bind(ctx)
        : function (fn) {
            return fn();
          };
    const locale = (typeof ctx.get === 'function' ? ctx.get('locale') : null) || ctx.locale || null;
    const t = prsCreateTranslator(locale);

    if (locale && typeof locale.register === 'function') {
      effect(function () {
        const disposers = [];
        try {
          disposers.push(locale.register(NS, 'ru', DICT.ru));
          disposers.push(locale.register(NS, 'en', DICT.en));
        } catch {
          /* Fallback dictionaries in the closure still work if DSH refuses the namespace. */
        }
        return function () {
          for (let i = disposers.length - 1; i >= 0; i -= 1) {
            const dispose = disposers[i];
            if (typeof dispose === 'function') {
              try {
                dispose();
              } catch {
                /* Disposal is best-effort; never break plugin unload. */
              }
            }
          }
        };
      }, 'presentation-studio: locale');
    }

    const Page = prsMakePage(ctx, t);

    effect(function () {
      const dispose = slots.inject('conversation.view', function () {
        return slots.register(
          {
            name: 'conversation.view',
            id: PANEL_ID,
            order: 20,
            label: function () {
              return t('panel');
            },
          },
          Page,
        );
      });
      return function () {
        if (typeof dispose === 'function') dispose();
      };
    }, 'presentation-studio: conversation.view');
  },
};
