// The 研发工作台's look, shared by the card, its dialogs and the right-sidebar tabs: DSH's own tokens with fallbacks,
// the page style sheet, and the style objects several components repeat.


/** Code and paths. */
export const mono = 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)'

/** `added`, `deleted`, `merged`: the dark-mode variables the style sheet sets, with the light colors as fallbacks. */
export const colors = {
  primary: 'var(--dsw-alias-label-primary)', secondary: 'var(--dsw-alias-label-secondary)',
  border: 'var(--dsw-alias-border-l2, rgba(127,127,127,.25))', card: 'var(--dsw-alias-bg-layer-1, #fff)',
  hover: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.1))', layer: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.08))',
  added: 'var(--fig-wb-added, #1a7f37)', deleted: 'var(--fig-wb-deleted, #cf222e)', merged: 'var(--fig-wb-merged, #8250df)',
  addedBg: 'var(--fig-wb-added-bg, rgba(46,160,67,.13))', deletedBg: 'var(--fig-wb-deleted-bg, rgba(248,81,73,.13))',
  selected: 'var(--fig-wb-selected, rgba(84,174,255,.22))', accent: 'var(--dsw-alias-brand-primary, #e8743b)'
}

const css = `
[data-fig-workbench] > :is([data-fig-workbench-changes], [data-fig-workbench-outputs]) { border-top: .5px solid ${colors.border}; margin-top: 10px; }
[data-fig-workbench-changes]:not(:has(> :nth-child(2))) { display: none !important; }
[data-fig-checkout-context] { position: relative; }
[data-fig-checkout-context] .fig-wb-partial { position: absolute; right: 0; top: 33px; }
[data-fig-checkout-context]:has(.fig-wb-partial) > :first-child .fig-wb-fact { padding-right: 28px; }
[data-fig-workbench] > :first-child[data-fig-workbench-todo] > :first-child { display: none; }
[data-fig-workbench-open-diff], [data-fig-diff-file] > button { flex-wrap: wrap; }
[data-fig-workbench-tasks] [data-testid="todo-panel"] { width: 100%; max-width: 100%; }
/* A Session with no todo list: DSH's todo panel draws nothing, so its block and the divider above it go too. */
[data-fig-workbench-todo]:not(:has([data-testid="todo-panel"], [data-fig-workbench-tasks-unavailable])) { display: none; }
@keyframes fig-ci-spin { to { transform: rotate(360deg); } }
.fig-ci-spinning { animation: fig-ci-spin 1.2s linear infinite; }
@media (prefers-reduced-motion: reduce) { .fig-ci-spinning { animation: none; } }

:is([data-fig-workbench], [data-fig-pull-detail]) button.fig-wb-link { border: 0; background: transparent; color: ${colors.secondary}; font: inherit; font-size: 12px;
  padding: 2px 6px; border-radius: 6px; cursor: pointer; }
:is([data-fig-workbench], [data-fig-pull-detail]) button.fig-wb-link:hover { background: ${colors.hover}; color: ${colors.primary}; }
:is([data-fig-workbench], [data-fig-pull-detail]) button.fig-wb-link:disabled { opacity: .5; cursor: default; }
:is([data-fig-workbench], [data-fig-pull-detail]) .fig-wb-row { display: flex; align-items: center; gap: 8px; width: calc(100% + 8px); margin: 0 -4px; padding: 2px 4px;
  min-height: 22px; border: 0; border-radius: 6px; background: transparent; color: ${colors.primary}; font: inherit; font-size: 13px;
  text-align: left; text-decoration: none; cursor: pointer; box-sizing: border-box; }
:is([data-fig-workbench], [data-fig-pull-detail]) .fig-wb-row:hover { background: ${colors.hover}; }
[data-fig-workbench] { padding-inline: 6px; }
[data-fig-workbench] .fig-wb-row, .fig-wb-fact { display: flex; align-items: center; gap: 10px; min-height: 32px; font-size: 14px; line-height: 20px; }
[data-fig-workbench] .fig-wb-row > svg:first-child, .fig-wb-fact svg { width: 16px; height: 16px; }
[data-fig-workbench] button.fig-wb-link { font-size: 13px; min-height: 28px; text-align: left; }
[data-fig-workbench] button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }
[data-fig-workbench] [role=menu] { max-width: 100%; box-sizing: border-box; }
.fig-wb-name { min-width: 0; display: flex; flex: 1; }
.fig-wb-change { display: flex; gap: 8px; align-items: center; min-width: 0; min-height: 34px; }
[data-fig-workbench] .fig-wb-change > .fig-wb-row { flex: 1; width: auto; min-width: 0; margin-right: 0; flex-wrap: nowrap; }
.fig-wb-change > span { flex: 1; }
.fig-wb-actions { position: relative; display: flex; align-items: center; flex: none; max-width: 45%; border-radius: 7px; background: var(--dsw-alias-interactive-bg-hover); }
.fig-wb-actions > button { font: inherit; font-size: 13px; color: inherit; background: transparent; border: none; padding: 4px 9px; min-height: 26px; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; border-radius: inherit; cursor: pointer; }
.fig-wb-actions > button + button { padding-inline: 6px; flex: none; border-left: 1px solid ${colors.border}; border-radius: 0 7px 7px 0; }
.fig-wb-actions > button:disabled { opacity: .55; cursor: default; }
.fig-wb-actions > button:hover:not(:disabled) { background: ${colors.hover}; }
[data-fig-workbench] .fig-wb-actions [role=menu] { max-width: none; min-width: 136px; top: 30px; }
[data-fig-workbench-pull-row] { position: relative; border-radius: 7px; }
[data-fig-workbench-pulls] { display: flex; flex-direction: column; min-width: 0; }
[data-fig-workbench-pull-row]:hover { background: ${colors.hover}; }
[data-fig-workbench-pull-row] > button.fig-wb-row { align-items: flex-start; padding-block: 7px; }
[data-fig-workbench-pull-row] > button.fig-wb-row:hover { background: transparent; }
[data-fig-workbench-pull-row] > button.fig-wb-link { position: absolute; right: -4px; top: 3px; font-size: 17px; line-height: 18px; }
.fig-wb-pull-text { display: grid; flex: 1; min-width: 0; grid-template-columns: minmax(0,1fr); gap: 2px; }
.fig-wb-pull-meta { display: flex; align-items: center; gap: 5px; min-width: 0; color: ${colors.secondary}; font-size: 13px; line-height: 18px; white-space: nowrap; }
.fig-wb-pull-meta > :last-child:not(:first-child) { flex-shrink: 0; max-width: 44%; }
.fig-wb-pull-meta .fig-wb-counts { flex-shrink: 0; gap: 4px !important; font-size: 12px !important; }
.fig-wb-counts > span { min-width: 0; text-overflow: ellipsis; overflow: hidden; }
.fig-wb-change .fig-wb-counts { min-width: 0; max-width: 66%; }
.fig-wb-pass { background: ${colors.added}; width: 7px; height: 7px; border-radius: 50%; margin-left: auto; }
/* light-dark() follows the color-scheme DSH sets for its chosen theme; prefers-color-scheme follows the OS instead. */
[data-fig-commit-dialog] button:disabled { opacity: .5; cursor: default !important; }
[data-fig-commit-file]:hover { background: ${colors.hover}; }
:is([data-fig-workbench], [data-fig-development-diff], [data-fig-pull-detail], [data-fig-commit-dialog]) { --fig-wb-added: light-dark(#1a7f37, #3fb950);
  --fig-wb-deleted: light-dark(#cf222e, #f85149); --fig-wb-merged: light-dark(#8250df, #a371f7);
  --fig-wb-added-bg: light-dark(rgba(46,160,67,.13), rgba(46,160,67,.2)); --fig-wb-deleted-bg: light-dark(rgba(248,81,73,.13), rgba(248,81,73,.18)); }
`
const styleId = 'fig-development-workbench-style'
let styleUsers = 0
/** @type {HTMLStyleElement | undefined} */
let styleElement

/**
 * Puts the style sheet in the page while anything holds it; the returned release removes it after the last holder.
 * The sheet is this instance's own element, never one found by id: after the plugin is updated, the new sheet goes in
 * (after any an older instance left) and the old instance's release takes only its own.
 */
export function retainStyle() {
  if (styleUsers++ === 0) {
    styleElement = document.createElement('style')
    styleElement.id = styleId
    styleElement.textContent = css
    document.head.append(styleElement)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    if (--styleUsers === 0) { styleElement?.remove(); styleElement = undefined }
  }
}

export const section = { padding: '12px 0 2px', display: 'flex', flexDirection: 'column', gap: 1 }
export const heading = { fontSize: 13, lineHeight: '20px', fontWeight: 500, marginBottom: 5, color: colors.secondary, display: 'flex', justifyContent: 'space-between' }
export const rowStyle = { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: colors.primary, minHeight: 22 }
export const muted = { color: colors.secondary, fontSize: 12 }
export const divider = { height: 0, borderTop: '.5px solid ' + colors.border, marginTop: 10 }
export const ellipsis = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }
/** A dialog's button. */
export const dialogButton = { border: '.5px solid ' + colors.border, background: 'transparent', color: colors.primary, font: 'inherit', fontSize: 13,
  padding: '6px 14px', borderRadius: 8, cursor: 'pointer' }
/** A labelled control in a dialog. */
export const field = { ...rowStyle, gap: 8 }
/** A one-line text input in a dialog (a branch name). */
export const textInput = { flex: 1, minWidth: 0, font: 'inherit', fontSize: 13, padding: '4px 8px', borderRadius: 6, border: '.5px solid ' + colors.border,
  background: 'transparent', color: colors.primary, fontFamily: mono }
/** A notice in a dialog: an error or a refusal. */
export const alertText = { fontSize: 12.5, color: colors.deleted }

/** A menu under its trigger; each menu adds its own placement, size and shadow. */
export const menuPanel = { position: 'absolute', top: 26, padding: 4, background: colors.card, border: '.5px solid ' + colors.border, display: 'flex', flexDirection: 'column' }
/** The floating row menus (path row, pull request ⋯). */
export const floatingMenu = { ...menuPanel, zIndex: 4, borderRadius: 10, boxShadow: '0 8px 24px rgba(0,0,0,.16)', gap: 1 }
/** A dialog's dimmed backdrop and its panel. */
export const dialogShell = {
  backdrop: { position: 'fixed', inset: 0, zIndex: 2147483000, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,.28)' },
  panel: { display: 'flex', flexDirection: 'column', gap: 10, padding: 18, borderRadius: 14, boxSizing: 'border-box', background: colors.card, color: colors.primary,
    boxShadow: '0 12px 40px rgba(0,0,0,.25)' }
}
