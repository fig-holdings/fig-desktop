// The page of a business plugin's left panel: header with tabs and one main action, up to four figures, a filter bar,
// the object list with paging, a read-only side pane for the selected object, row menus, a confirm dialog, empty and
// failure states, and an error boundary so a render error stays inside the panel. Written for any plugin; it knows
// nothing about the objects. Layout and type follow DSH's own pages: 960px content, a 20/500 title, DSH theme tokens
// (light and dark follow), Fig orange for the accent. Self-contained (no imports): the plugin's client inlines it.

/**
 * `ReactDOM`: for dialogs, drawn at the end of <body> (optional: inline without it). `ui`: DSH's client primitives
 * (Modal, Button, Input, Switch, Menu); with them the dialogs and controls are DSH's own, without them the page
 * draws plain equivalents.
 */
export function objectPanelKit(React, ReactDOM, ui = {}) {
  const h = React.createElement
  const ATTR = 'data-fig-object-panel'
  const orange = '#ff6a1a', orangeText = 'var(--dsw-alias-brand-text, #b64000)'
  const c = { primary: 'var(--dsw-alias-label-primary)', secondary: 'var(--dsw-alias-label-secondary)', border: 'var(--dsw-alias-border-l2, rgba(127,127,127,.25))',
    layer: 'var(--dsw-alias-bg-layer-1, #fff)', base: 'var(--dsw-alias-bg-base, Canvas)', hover: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.1))' }
  const S = `[${ATTR}]`
  const css = `
${S}{display:flex;height:100%;min-height:0;background:${c.base};color:${c.primary};font-size:14px;line-height:22px}
${S} .op-scroll{flex:1;min-width:0;overflow:auto;scrollbar-gutter:stable}
${S} .op-page{max-width:960px;margin:0 auto;padding:calc(28px + var(--dsh-frame-top-clearance,0px)) clamp(24px,4vw,48px) 48px}
${S} .op-head{display:flex;align-items:center;gap:16px;min-height:32px;flex-wrap:wrap}
${S} .op-head>h1{font-size:20px;line-height:28px;font-weight:500;margin:0}
${S} .op-tabs{display:flex;gap:4px;flex:1}
${S} button{font:inherit;color:inherit}
${S} .op-tabs button{height:30px;padding:0 12px;border:0;border-radius:8px;background:none;color:${c.secondary};cursor:pointer}
${S} .op-tabs button:hover{color:${c.primary}}
${S} .op-tabs button[aria-selected="true"]{background:${c.hover};color:${c.primary};font-weight:500}
${S} .op-btn{height:32px;padding:0 14px;border-radius:8px;border:1px solid ${c.border};background:${c.layer};display:inline-flex;align-items:center;gap:6px;white-space:nowrap;cursor:pointer;font-size:13px}
${S} .op-btn:hover:not(:disabled){background:${c.hover}}
${S} .op-btn.primary{background:${orange};border-color:transparent;color:#14161b;font-weight:500}
${S} .op-btn.primary:hover:not(:disabled){background:#e85a0c}
${S} .op-btn.sm{height:28px;padding:0 10px}
${S} .op-btn:disabled{opacity:.45;cursor:default}
${S} .op-icon{width:28px;height:28px;border-radius:6px;display:inline-grid;place-items:center;color:${c.secondary};background:none;border:0;cursor:pointer;flex:none}
${S} .op-icon:hover{background:${c.hover};color:${c.primary}}
${S} :focus-visible{outline:2px solid ${orange};outline-offset:2px}
${S} .op-metrics{display:grid;grid-template-columns:repeat(var(--op-n,3),minmax(0,1fr));gap:12px;margin-top:20px}
${S} .op-metric{text-align:left;background:${c.layer};border:1px solid ${c.border};border-radius:12px;padding:12px 16px;cursor:pointer}
${S} .op-metric[aria-pressed="true"]{border-color:color-mix(in srgb,${orange} 35%,transparent);background:color-mix(in srgb,${orange} 8%,${c.layer})}
${S} .op-metric span{display:block;font-size:13px;color:${c.secondary}}
${S} .op-metric b{display:block;font-size:24px;line-height:32px;font-weight:500;font-variant-numeric:tabular-nums}
${S} .op-metric b.accent{color:${orangeText}}
${S} .op-bar{display:flex;align-items:center;gap:12px;margin-top:20px;flex-wrap:wrap}
${S} .op-seg{display:inline-flex;flex-wrap:wrap;gap:2px;padding:2px;border-radius:8px;background:${c.hover}}
${S} .op-seg button{height:28px;padding:0 12px;border:0;border-radius:6px;background:none;color:${c.secondary};font-size:13px;cursor:pointer}
${S} .op-seg button[aria-pressed="true"]{background:${c.layer};color:${c.primary};box-shadow:0 0 0 1px ${c.border}}
${S} .op-seg i{font-style:normal;margin-left:4px;opacity:.8;font-variant-numeric:tabular-nums}
${S} .op-search{margin-left:auto;display:flex;align-items:center;gap:6px;height:32px;padding:0 10px;border-radius:8px;border:1px solid ${c.border};background:${c.layer};width:240px;max-width:100%}
${S} .op-search.wide{width:100%;margin-left:0}
${S} .op-search input{border:0;outline:0;background:none;color:${c.primary};font:inherit;font-size:13px;width:100%}
${S} .op-list{margin-top:12px;background:${c.layer};border:1px solid ${c.border};border-radius:12px}
${S} .op-row{display:grid;grid-template-columns:var(--op-cols);align-items:center;gap:12px;padding:10px 10px 10px 16px;border-top:1px solid ${c.border};cursor:pointer;position:relative}
${S} .op-row:first-child{border-top:0;border-radius:12px 12px 0 0}
${S} .op-row:last-child{border-radius:0 0 12px 12px}
${S} .op-row:only-child{border-radius:12px}
${S} .op-row:hover{background:${c.hover}}
${S} .op-row[aria-selected="true"]{background:color-mix(in srgb,${c.primary} 7%,transparent)}
${S} .op-main{min-width:0}
${S} .op-main>b{display:block;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
${S} .op-main>small{display:block;font-size:12px;line-height:18px;color:${c.secondary};white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
${S} .op-aside{text-align:right;font-size:13px;line-height:20px;color:${c.secondary};white-space:nowrap}
${S} .op-lead{color:${c.secondary};position:relative;display:inline-flex}
${S} .op-lead .dot{position:absolute;right:-2px;bottom:0;width:7px;height:7px;border-radius:50%;background:${orange};box-shadow:0 0 0 2px ${c.layer}}
${S} .op-menu{position:absolute;right:8px;top:calc(100% - 6px);z-index:20;min-width:220px;background:${c.layer};border:1px solid ${c.border};border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.18);padding:4px;cursor:default}
${S} .op-menu.up{top:auto;bottom:calc(100% - 6px)}
${S} .op-menu button{display:flex;width:100%;align-items:center;gap:8px;min-height:32px;padding:6px 10px;border:0;border-radius:6px;background:none;text-align:left;font-size:13px;cursor:pointer}
${S} .op-menu button:hover:not(:disabled){background:${c.hover}}
${S} .op-menu button:disabled{color:${c.secondary};cursor:default}
${S} .op-menu button small{margin-left:auto;font-size:11px;color:${c.secondary};padding-left:12px}
${S} .op-menu .op-group{font-size:11px;color:${c.secondary};padding:6px 10px 2px}
${S} .op-menu hr{border:0;border-top:1px solid ${c.border};margin:4px 6px}
${S} .op-pager{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:12px;font-size:13px;color:${c.secondary}}
${S} .op-pager span:last-child{display:flex;gap:6px}
${S} .op-empty{background:${c.layer};border:1px solid ${c.border};border-radius:12px;padding:56px 24px;text-align:center;margin-top:20px}
${S} .op-empty.small{padding:36px 24px;margin-top:12px}
${S} .op-empty h2{font-size:16px;font-weight:500;margin:0 0 4px}
${S} .op-empty p{color:${c.secondary};margin:0 auto 18px;max-width:460px}
${S} .op-empty .op-acts{justify-content:center}
${S} .op-acts{display:flex;gap:8px;flex-wrap:wrap}
${S} .op-failure{background:${c.layer};border:1px solid color-mix(in srgb,#db5555 40%,transparent);border-radius:12px;padding:20px;margin-top:20px}
${S} .op-failure b{display:block;font-weight:500}
${S} .op-failure p{margin:2px 0 12px;color:${c.secondary}}
${S} .op-pane{width:400px;flex:none;background:${c.layer};border-left:1px solid ${c.border};overflow:auto;padding:calc(20px + var(--dsh-frame-top-clearance,0px)) 22px 32px;position:relative}
${S} .op-pane-head{display:flex;align-items:center;gap:8px}
${S} .op-pane-head h2{font-size:18px;line-height:26px;font-weight:500;margin:0;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${S} .op-kv{display:grid;grid-template-columns:104px minmax(0,1fr);gap:10px 12px;margin-top:18px;font-size:13px;line-height:20px}
${S} .op-kv dt{color:${c.secondary}} ${S} .op-kv dd{margin:0;min-width:0;overflow-wrap:anywhere}
${S} .op-kv.icons{grid-template-columns:128px minmax(0,1fr)}
${S} .op-kv.icons dt{display:flex;align-items:flex-start;gap:8px}
${S} .op-kv-icon{width:16px;height:20px;flex:none;display:inline-flex;align-items:center;justify-content:center;color:${c.secondary}}
${S} .op-section{margin-top:24px}
${S} .op-section h3{font-size:14px;font-weight:500;margin:0 0 8px;display:flex;gap:6px;align-items:center}
${S} .op-section h3 i{font-style:normal;font-weight:400;color:${c.secondary}}
${S} .op-mini{border:1px solid ${c.border};border-radius:10px}
${S} .op-mini>button{display:flex;width:100%;justify-content:space-between;gap:10px;padding:9px 12px;border:0;border-top:1px solid ${c.border};background:none;text-align:left;font-size:13px;cursor:pointer}
${S} .op-mini>button:first-child{border-top:0}
${S} .op-mini>button:hover{background:${c.hover}}
${S} .op-mini small{color:${c.secondary};font-size:12px;text-align:right}
${S} .op-note{font-size:12px;line-height:18px;color:${c.secondary};background:${c.hover};border-radius:8px;padding:8px 10px;margin-top:12px}
${S} .op-note.warn{color:${orangeText};background:color-mix(in srgb,${orange} 8%,transparent)}
${S} .op-dim{color:${c.secondary}}
${S} .op-accent{color:${orangeText}}
${S} .op-link{color:${orangeText};cursor:pointer;background:none;border:0;padding:0;font-size:inherit}
${S} .op-link:hover{text-decoration:underline}
${S} .op-mono{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px}

.op-dialog-body{display:flex;flex-direction:column;gap:14px;font-size:14px;line-height:22px;color:${c.primary};min-width:0;max-width:100%}
.op-modal-wide{width:min(560px,calc(100vw - 48px))!important;max-width:min(560px,calc(100vw - 48px))!important}
.op-modal-report{width:min(1100px,calc(100vw - 48px))!important;max-width:min(1100px,calc(100vw - 48px))!important}
.op-dialog-body p{margin:0;color:${c.secondary};font-size:13px;line-height:20px}
.op-dialog-body ul{margin:0;padding-left:18px;color:${c.secondary};font-size:13px;line-height:20px}
.op-dialog-body .op-error{color:#db5555;font-size:13px}
.op-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.op-field-label{font-size:13px;color:${c.secondary}}
.op-field-hint{font-size:12px;color:${c.secondary}}
.op-inline{display:flex;gap:8px;align-items:center;min-width:0}
.op-inline>:first-child{flex:1;min-width:0}
.op-chips{display:flex;gap:6px;flex-wrap:wrap}
.op-input{height:32px;border-radius:8px;border:1px solid ${c.border};background:${c.base};color:${c.primary};padding:0 10px;font:inherit;font-size:13px;outline:0;width:100%;box-sizing:border-box}
.op-textarea{min-height:76px;resize:vertical;border-radius:10px;border:1px solid ${c.border};background:${c.base};color:${c.primary};padding:8px 10px;font:inherit;font-size:13px;line-height:20px;outline:0;width:100%;box-sizing:border-box}
.op-textarea:focus,.op-input:focus{border-color:${orange}}
.op-rowcard{border:1px solid ${c.border};border-radius:14px;padding:0 16px;background:${c.layer}}
.op-rowcard-row{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:52px;border-top:1px solid ${c.border}}
.op-rowcard-row:first-child{border-top:0}
.op-rowcard-label{display:inline-flex;align-items:center;gap:10px;white-space:nowrap}
.op-rowcard-label{flex:none}
.op-select{display:inline-flex;align-items:center;gap:6px;max-width:100%;min-width:0;border:0;background:none;color:${c.primary};font:inherit;font-size:14px;padding:4px 6px;margin-right:-6px;border-radius:6px;cursor:pointer}
.op-select:hover{background:${c.hover}}
.op-select-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.op-rowcard-value{min-width:0;flex:1;text-align:right;color:${c.secondary};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums}
.op-rowcard-value .op-mono{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px}
[data-fig-object-dialog]{position:fixed;inset:0;background:rgba(0,0,0,.32);display:grid;place-items:center;z-index:1000}
[data-fig-object-dialog]>div{width:460px;max-width:calc(100vw - 32px);max-height:calc(100vh - 40px);overflow:auto;background:${c.layer};color:${c.primary};border:1px solid ${c.border};border-radius:14px;box-shadow:0 8px 24px rgba(0,0,0,.3);padding:20px 20px 16px;font-size:14px;line-height:22px}
[data-fig-object-dialog] h3{margin:0 0 8px;font-size:16px;font-weight:500}
[data-fig-object-dialog] p,[data-fig-object-dialog] li{color:${c.secondary};font-size:13px;line-height:20px}
[data-fig-object-dialog] ul{padding-left:18px;margin:8px 0}
[data-fig-object-dialog] .op-acts{justify-content:flex-end;margin-top:16px}
[data-fig-object-dialog] .op-error{color:#db5555;font-size:13px;margin-top:8px}
@media(max-width:1180px){${S} .op-pane{position:absolute;right:0;top:0;bottom:0;z-index:30;box-shadow:0 8px 24px rgba(0,0,0,.25);max-width:calc(100% - 48px)}}
@media(max-width:767px){${S} .op-page{padding-inline:20px} ${S} .op-search{width:100%;margin-left:0}}
`
  let installed = false
  function ensureStyle() {
    if (installed || typeof document === 'undefined') return
    installed = true
    const style = document.createElement('style')
    style.setAttribute('data-fig-object-panel-style', '')
    style.textContent = css
    document.head.append(style)
  }

  const icon = (d, size = 16) => h('svg', { width: size, height: size, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d }))
  const Icons = {
    plus: icon('M10 4v12M4 10h12'), close: icon('m5 5 10 10M15 5 5 15'), search: icon('M13 13l4 4M9 14.5a5.5 5.5 0 1 1 0-11 5.5 5.5 0 0 1 0 11Z', 15),
    more: h('svg', { width: 16, height: 16, viewBox: '0 0 20 20', fill: 'currentColor', 'aria-hidden': true }, [5, 10, 15].map(x => h('circle', { key: x, cx: x, cy: 10, r: 1.4 }))),
    chevron: icon('m6 8 4 4 4-4', 14)
  }

  /** Keeps a render error inside the panel: shows `fallback(error, retry)` instead of the children. */
  class Boundary extends React.Component {
    constructor(props) { super(props); this.state = { error: null } }
    static getDerivedStateFromError(error) { return { error } }
    componentDidCatch(error) { this.props.onError?.(error) }
    render() { return this.state.error ? this.props.fallback(this.state.error, () => this.setState({ error: null })) : this.props.children }
  }

  /** The page: header (title, tabs, action) over the content; `pane` beside it when an object is selected. */
  function Page({ title, tabs = [], tab, onTab, action, pane, children, ...rest }) {
    ensureStyle()
    return h('div', { [ATTR]: '', ...rest },
      h('div', { className: 'op-scroll' }, h('div', { className: 'op-page' },
        h('div', { className: 'op-head' }, h('h1', null, title),
          h('div', { className: 'op-tabs', role: 'tablist' }, tabs.map(x => h('button', { key: x.id, type: 'button', role: 'tab', 'aria-selected': x.id === tab, 'data-op-tab': x.id, onClick: () => onTab?.(x.id) }, x.label))),
          action),
        children)),
      pane ?? null)
  }

  /** Up to four figures; each is a filter: `onPick(id)` (picking the active one again clears it). */
  function Metrics({ items, active, onPick }) {
    const list = items.slice(0, 4)
    return h('div', { className: 'op-metrics', style: { '--op-n': list.length } }, list.map(m => h('button', { key: m.id, type: 'button', className: 'op-metric', 'aria-pressed': m.id === active, 'data-op-metric': m.id, onClick: () => onPick?.(m.id === active ? null : m.id) },
      h('span', null, m.label), h('b', { className: m.accent && m.value ? 'accent' : '' }, m.value))))
  }

  /** Segments (one active) and a search box; either may be absent. */
  function FilterBar({ segments, active, onPick, search, onSearch, placeholder }) {
    return h('div', { className: 'op-bar' },
      segments && h('div', { className: 'op-seg' }, segments.map(s => h('button', { key: s.id, type: 'button', 'aria-pressed': s.id === active, 'data-op-segment': s.id, onClick: () => onPick?.(s.id) }, s.label, s.count ? h('i', null, s.count) : null))),
      onSearch && h('label', { className: 'op-search' + (segments ? '' : ' wide') }, Icons.search, h('input', { value: search ?? '', placeholder, 'data-op-search': '', onChange: e => onSearch(e.target.value) })))
  }

  /** A popover menu: `items` are { label, hint, disabled, onClick, testId } or { group } or 'separator'. */
  function Menu({ items, onClose, up }) {
    const ref = React.useRef(null)
    React.useEffect(() => {
      const away = e => { if (ref.current && !ref.current.contains(e.target)) onClose() }
      const esc = e => { if (e.key === 'Escape') onClose() }
      document.addEventListener('mousedown', away); document.addEventListener('keydown', esc)
      return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc) }
    }, [])
    return h('div', { ref, className: 'op-menu' + (up ? ' up' : ''), role: 'menu', onClick: e => e.stopPropagation() }, items.filter(Boolean).map((x, i) =>
      x === 'separator' ? h('hr', { key: i }) : x.group ? h('div', { key: i, className: 'op-group' }, x.group)
        : h('button', { key: i, type: 'button', role: 'menuitem', disabled: x.disabled, 'data-op-menu-item': x.testId, onClick: () => { onClose(); x.onClick?.() } }, x.label, x.hint ? h('small', null, x.hint) : null)))
  }

  /** A "⋯" button with its menu. */
  function MoreButton({ items, label, up, testId }) {
    const [open, setOpen] = React.useState(false)
    return h('span', { style: { position: 'relative', display: 'inline-flex' } },
      h('button', { type: 'button', className: 'op-icon', 'aria-label': label, 'aria-haspopup': 'menu', 'data-op-more': testId, onClick: e => { e.stopPropagation(); setOpen(!open) } }, Icons.more),
      open && h(Menu, { items: items(), onClose: () => setOpen(false), up }))
  }

  /**
   * The object list, `pageSize` per page. `row(item)`: { lead, title, subtitle, middle, aside, menu: () => items }.
   * `columns`: the grid template of lead (optional), main, middle, aside and the menu button.
   */
  function List({ items, rowKey, row, selected, onSelect, pageSize = 20, columns, strings, label }) {
    const [page, setPage] = React.useState(0)
    const pages = Math.max(1, Math.ceil(items.length / pageSize))
    const p = Math.min(page, pages - 1)
    React.useEffect(() => { if (page !== p) setPage(p) }, [p])
    const slice = items.slice(p * pageSize, p * pageSize + pageSize)
    return h(React.Fragment, null,
      h('div', { className: 'op-list', role: 'listbox', 'aria-label': label, style: { '--op-cols': columns } }, slice.map(item => {
        const key = rowKey(item), r = row(item)
        return h('div', { key, className: 'op-row', role: 'option', 'aria-selected': key === selected, 'data-op-row': key, tabIndex: 0, title: r.tooltip,
          onClick: () => onSelect?.(key === selected ? null : key), onKeyDown: e => { if (e.key === 'Enter') onSelect?.(key === selected ? null : key) } },
          r.lead !== undefined && h('span', { className: 'op-lead' }, r.lead, r.dot ? h('span', { className: 'dot' }) : null),
          h('div', { className: 'op-main' }, h('b', null, r.title), r.subtitle != null && h('small', null, r.subtitle)),
          r.middle !== undefined && h('div', null, r.middle),
          h('div', { className: 'op-aside' }, r.aside),
          h('span', { onClick: e => e.stopPropagation() }, r.menu ? h(MoreButton, { items: r.menu, label: strings.more, testId: key }) : null))
      })),
      pages > 1 && h('div', { className: 'op-pager', 'data-op-pager': '' }, h('span', null, strings.range(p * pageSize + 1, p * pageSize + slice.length, items.length)),
        h('span', null, h('button', { type: 'button', className: 'op-btn sm', disabled: p === 0, 'data-op-page': 'prev', onClick: () => setPage(p - 1) }, strings.previous),
          h('button', { type: 'button', className: 'op-btn sm', disabled: p >= pages - 1, 'data-op-page': 'next', onClick: () => setPage(p + 1) }, strings.next))))
  }

  /** The read-only side pane of the selected object. */
  function Pane({ title, actions, onClose, closeLabel, children, ...rest }) {
    return h('aside', { className: 'op-pane', ...rest },
      h('div', { className: 'op-pane-head' }, h('h2', { title: typeof title === 'string' ? title : undefined }, title), actions,
        h('button', { type: 'button', className: 'op-icon', 'aria-label': closeLabel, 'data-op-pane-close': '', onClick: onClose }, Icons.close)),
      children)
  }
  /** Key-value rows: [[label, value], …]; empty values are left out. */
  /** Key-value rows: [[label, value, icon?], …]; empty values are left out. With icons the labels line up after them. */
  const KV = ({ rows }) => {
    const shown = rows.filter(r => r && r[1] !== undefined && r[1] !== null && r[1] !== '')
    const icons = shown.some(r => r[2])
    return h('dl', { className: 'op-kv' + (icons ? ' icons' : '') }, shown.map(([k, v, icon], i) => h(React.Fragment, { key: i },
      h('dt', null, icons ? h('span', { className: 'op-kv-icon' }, icon ?? null) : null, k), h('dd', null, v))))
  }
  const Section = ({ title, count, children, ...rest }) => h('div', { className: 'op-section', ...rest }, h('h3', null, title, count !== undefined ? h('i', null, count) : null), children)
  /** A list of small linked rows inside the pane: [{ key, label, sub, aside, onClick }]. */
  const MiniList = ({ items }) => h('div', { className: 'op-mini' }, items.map(x => h('button', { key: x.key, type: 'button', 'data-op-mini': x.key, onClick: x.onClick }, h('span', null, x.label, x.sub ? h('small', { style: { display: 'block', textAlign: 'left' } }, x.sub) : null), x.aside ? h('small', null, x.aside) : null)))

  const Empty = ({ title, text, actions, small }) => h('div', { className: 'op-empty' + (small ? ' small' : ''), 'data-op-empty': small ? 'filtered' : 'none' }, h('h2', null, title), h('p', null, text), actions && h('div', { className: 'op-acts' }, actions))
  const Failure = ({ title, text, retry, onRetry }) => h('div', { className: 'op-failure', role: 'alert', 'data-op-failure': '' }, h('b', null, title), h('p', null, text), onRetry && h('button', { type: 'button', className: 'op-btn', onClick: onRetry }, retry))

  /** A button: DSH's `Button` (variant primary | outline | ghost, size sm) when available. */
  function Button({ variant = 'outline', size, children, testId, ...rest }) {
    const data = testId ? { 'data-op-button': testId } : {}
    if (ui.Button) return h(ui.Button, { variant, ...size ? { size } : {}, ...data, ...rest }, children)
    return h('button', { type: 'button', className: 'op-btn' + (variant === 'primary' ? ' primary' : '') + (size === 'sm' ? ' sm' : ''), ...data, ...rest }, children)
  }
  /** A text field: DSH's `Input` when available; `onValue(text)`. */
  const TextInput = ({ value, onValue, testId, ...rest }) => h(ui.Input ?? 'input', { value, onChange: e => onValue(e.target.value), ...testId ? { 'data-op-input': testId } : {}, ...ui.Input ? {} : { className: 'op-input' }, ...rest })
  /** A switch: DSH's `Switch` when available; `onValue(checked)`. */
  const Toggle = ({ checked, onValue, label, testId }) => ui.Switch ? h('span', testId ? { 'data-op-toggle': testId } : null, h(ui.Switch, { checked, label, onChange: v => onValue(typeof v === 'boolean' ? v : Boolean(v?.target?.checked ?? !checked)) }))
    : h('input', { type: 'checkbox', checked, 'aria-label': label, 'data-op-toggle': testId, onChange: e => onValue(e.target.checked) })
  /** A choice of `items` [{ id, label }]: a value-and-chevron button anchoring DSH's `Menu` (as DSH's own settings
   * dropdowns), else a native select. */
  function Select({ items, selectedId, onSelect, label, valueLabel, testId }) {
    const id = React.useId(), labelId = id + '-label', valueId = id + '-value'
    const [open, setOpen] = React.useState(false)
    const trigger = React.useRef(null)
    const shown = valueLabel ?? items.find(x => x.id === selectedId)?.label ?? ''
    if (!ui.Menu) return h('span', { 'data-op-select': testId, style: { display: 'inline-flex', minWidth: 0 } }, h('span', { id: labelId, hidden: true }, label),
      h('select', { id, 'aria-labelledby': labelId, value: selectedId ?? '', onChange: e => onSelect(e.target.value) }, items.map(x => h('option', { key: x.id, value: x.id }, x.label))))
    const anchor = h('button', { ref: trigger, id, type: 'button', className: 'op-select', 'aria-haspopup': 'menu', 'aria-expanded': open, 'aria-labelledby': `${labelId} ${valueId}`, onClick: () => setOpen(v => !v) },
      h('span', { id: valueId, className: 'op-select-label' }, shown), ui.IconChevronDownOutlineRegular ? h(ui.IconChevronDownOutlineRegular, { size: 14 }) : Icons.chevron)
    return h('span', { 'data-op-select': testId, style: { display: 'inline-flex', minWidth: 0, maxWidth: '100%' } }, h('span', { id: labelId, hidden: true }, label),
      h(ui.Menu, { open, onClose: () => setOpen(false), items, selectedId, portal: true, autoFocus: true, minWidthFromAnchor: true, anchor,
        onSelect: v => { trigger.current?.focus({ preventScroll: true }); setOpen(false); if (v !== selectedId) onSelect(v) } }))
  }
  /** A labelled form field. */
  const Field = ({ label, children, hint }) => h('label', { className: 'op-field' }, h('span', { className: 'op-field-label' }, label), children, hint ? h('span', { className: 'op-field-hint' }, hint) : null)
  /** A card of rows, label on the left and value on the right (a settings card): [{ key, label, icon, value }]. */
  const RowCard = ({ rows, ...rest }) => h('div', { className: 'op-rowcard', ...rest }, rows.filter(Boolean).map(r => h('div', { key: r.key, className: 'op-rowcard-row', 'data-op-row-field': r.key },
    h('span', { className: 'op-rowcard-label' }, r.icon ?? null, r.label), h('span', { className: 'op-rowcard-value' }, r.value))))

  /**
   * A modal dialog: DSH's `Modal` when available, else drawn at the end of <body>. `actions`: [{ label, primary,
   * onClick, disabled, testId }]; an onClick that returns a Promise of `{ ok: false, error }` keeps the dialog open
   * with the error. `description`: a line under the title. `wide`: true for forms with a card (560px), 'report' for
   * reading a long text (1100px).
   */
  function Dialog({ title, description, children, actions, onClose, closeLabel = '×', wide, ...rest }) {
    ensureStyle()
    const [busy, setBusy] = React.useState(false), [error, setError] = React.useState('')
    const buttons = actions.map((a, i) => h(Button, { key: i, variant: a.primary ? 'primary' : 'outline', disabled: busy || a.disabled, testId: 'dialog-' + (a.testId ?? String(i)),
      onClick: async () => {
        if (!a.onClick) return onClose()
        setBusy(true); setError('')
        const r = await a.onClick()
        setBusy(false)
        if (r && r.ok === false) setError(r.error || '')
        else onClose()
      } }, a.label))
    const body = h('div', { className: 'op-dialog-body' + (wide ? ' wide' : ''), ...rest }, children, error && h('div', { className: 'op-error', role: 'alert' }, error))
    if (ui.Modal) return h(ui.Modal, { open: true, onClose: () => { if (!busy) onClose() }, title, closeLabel, ...wide ? { className: wide === 'report' ? 'op-modal-report' : 'op-modal-wide' } : {}, ...description ? { description } : {}, footer: h(React.Fragment, null, buttons) }, body)
    const node = h('div', { 'data-fig-object-dialog': '', onMouseDown: e => { if (e.target === e.currentTarget) onClose() } },
      h('div', { role: 'dialog', 'aria-modal': true, 'aria-label': title }, h('h3', null, title), description && h('p', null, description), body, h('div', { className: 'op-acts' }, buttons)))
    return ReactDOM?.createPortal ? ReactDOM.createPortal(node, document.body) : node
  }

  return { Page, Metrics, FilterBar, List, Pane, KV, Section, MiniList, Menu, MoreButton, Empty, Failure, Dialog, Button, TextInput, Toggle, Select, Field, RowCard, Boundary, Icons, ensureStyle }
}
