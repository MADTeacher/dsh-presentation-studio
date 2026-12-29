/** T5.5 M3 — типы для `dsh-light-theme.mjs` (эталон светлой темы DSH для стендов verify). */
export declare const DSH_LIGHT_THEME_SOURCE: {
  readonly app: string;
  readonly file: string;
  readonly block: string;
  readonly captured: string;
};
export declare const DSH_LIGHT_THEME: Readonly<Record<string, string>>;
export declare function dshLightThemeCss(indent?: string): string;
