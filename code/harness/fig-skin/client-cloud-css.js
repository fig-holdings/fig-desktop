// Placement of the top row without macOS traffic lights: the cloud browser and the content area of the native Windows
// window. In both the brand and Back/Forward share the top row with the existing sidebar toggle. The row's look is in
// client-page-css.js; on macOS the native shell places it with window.css instead. The selectors below adapt the
// DSH 0.2.2 sidebar markup.
export const captionlessCss = `
html:is([data-fig-host="cloud"], [data-fig-host="windows"]) {
  [data-fig-product-title] { left: 16px; }
  [data-fig-page-navigation] { left: 104px; }
  [data-fig-brand="window-mark"] { flex: none; margin-right: 3px; }
  [data-slot="sidebar"] > div { padding-top: 50px; }
  [data-slot="sidebar"] > div:not([class*="_collapsed"]) { position: relative; }
  [data-slot="sidebar"] > div:not([class*="_collapsed"]) [data-window-drag] button[class*="_toggle"] { position: absolute; top: 5px; right: calc(var(--dsh-sidebar-inline-padding, 12px) - 4px); width: 36px; height: 36px; border-radius: var(--dsw-radius-md); }
  body [data-fig-rail-toggle] { left: 12px; }
  [data-sidebar-collapsed] [data-slot="main.conversation"] header[data-window-drag] { padding-left: 52px; }
}
html[data-fig-host="windows"] [data-fig-page-navigation] { left: 122px; }
/* The cloud workbench's brand row as Fig Cowork's prototype draws it (Shell.tsx .sh-brand, shell.css; NOTICE 2026-12-02):
 * 「Fig Cowork」 in 16px bold with an orange 「i」 and a grey 「Cowork」, then Back, Forward and Collapse at the sidebar's right
 * edge, each 28×30 with a 6px radius and 2px apart. The sidebar is resizable: client-cloud.js keeps its width in
 * --fig-sidebar-width. The desktop's row is unchanged. */
html[data-fig-host="cloud"] {
  [data-fig-product-title] { font-size: 16px; font-weight: 700; }
  [data-fig-product-title] > span { color: var(--dsw-alias-label-secondary); }
  [data-fig-brand-letter] { color: #ff6a1a; }
  [data-fig-page-navigation] { top: 7px; height: 30px; left: calc(var(--fig-sidebar-width, 280px) - 96px); }
  [data-fig-page-navigation] button { width: 28px; height: 30px; border-radius: 6px; }
  [data-slot="sidebar"] > div:not([class*="_collapsed"]) [data-window-drag] button[class*="_toggle"] { top: 7px; right: 8px; width: 28px; height: 30px; border-radius: 6px; }
}
/* DSH mounts its own leading button in drawer mode; hide the Fig rail button on narrow Windows content. */
@media (width < 768px) {
  html[data-fig-host="windows"] body [data-fig-rail-toggle] { display: none !important; }
}
`
