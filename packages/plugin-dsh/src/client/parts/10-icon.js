/* global h */
/*
 * Former sidebar icon (`sidebar.panellist`). The plugin now lives in
 * `conversation.view`, whose tabs are text-only; the part stays in the build
 * for the client parts contract and can be used by another host later.
 * Original artwork: a presentation screen with a title line and a rising chart
 * stroke. Only `currentColor` is used.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- kept as a reusable artwork part; not registered now
function PanelIcon(props) {
  const owner = props || {};
  const raw = owner.size;
  const size = typeof raw === 'number' && isFinite(raw) && raw > 0 ? raw : 20;
  const active = owner.active === true;
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: active ? 2 : 1.7,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    h('rect', { x: 2.5, y: 3.5, width: 19, height: 13, rx: 2 }),
    h('path', { d: 'M12 16.5V21' }),
    h('path', { d: 'M8 21h8' }),
    h('path', { d: 'M6.5 13.2l3.2-3.4 2.8 2.6 4.9-5.1' }),
  );
}
