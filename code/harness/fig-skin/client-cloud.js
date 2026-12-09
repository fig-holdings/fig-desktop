// The cloud workbench's page behavior that CSS alone cannot do (Profile `host: cloud`; Fig Cowork NOTICE 2026-12-02):
// - --fig-sidebar-width on <html>: the sidebar's current width, so the brand row's buttons sit at its right edge
//   (client-cloud-css.js). DSH sizes the sidebar's inner box with an inline width and lets it be dragged.
// - The browser tab title: DSH 0.2.2-rc.5 writes 「DeepSeek Harness」 or 「<session> — DeepSeek Harness」 (dsh-client-ui-layout
//   DocumentTitle, a build-time constant). The product name part becomes the Profile's productTitle in the interface
//   language (zh or en, never mixed), again after each DSH write and on a language switch. Local adaptation: recheck when
//   DSH changes the constant or the separator.

const dshTitle = 'DeepSeek Harness'
const separator = ' — '

/** The title with its product name part swapped: DSH's own, or one this module wrote earlier. */
export function retitle(title, product, previous = []) {
  for (const name of [dshTitle, ...previous]) {
    if (!name) continue
    if (title === name) return product
    if (title.endsWith(separator + name)) return title.slice(0, -name.length) + product
  }
  return title
}

/** `productTitle` for a locale id: zh for Chinese, en otherwise; undefined when that language has none. */
export function productName(productTitle, locale) {
  const name = String(locale ?? '').toLowerCase().startsWith('zh') ? productTitle?.zh : productTitle?.en
  return typeof name === 'string' && name.trim() ? name.trim() : undefined
}

export function installCloudPage(ctx, profile) {
  const disposers = []
  // Sidebar width.
  const root = document.documentElement
  let observed
  const resize = new ResizeObserver(entries => {
    // The border box: the inner box has padding, and the buttons line up with its outer edge.
    const width = entries.at(-1)?.borderBoxSize?.[0]?.inlineSize ?? entries.at(-1)?.target.getBoundingClientRect().width
    if (width) root.style.setProperty('--fig-sidebar-width', `${Math.round(width)}px`)
  })
  const watch = () => {
    const inner = document.querySelector('[data-slot="sidebar"] > div')
    if (inner && inner !== observed) { if (observed) resize.unobserve(observed); observed = inner; resize.observe(inner) }
  }
  const tree = new MutationObserver(watch)
  tree.observe(document.body, { childList: true, subtree: true })
  watch()
  disposers.push(() => { tree.disconnect(); resize.disconnect(); root.style.removeProperty('--fig-sidebar-width') })

  // Browser title.
  const productTitle = profile?.productTitle
  if (productTitle && ctx.locale) {
    // fig-skin's Host half may already have put either language's name in index.html (index.js indexTitle).
    const written = new Set([productTitle.zh?.trim(), productTitle.en?.trim()].filter(Boolean))
    const apply = () => {
      const product = productName(productTitle, ctx.locale.getSnapshot()?.active)
      if (!product) return
      const next = retitle(document.title, product, [...written])
      written.add(product)
      if (next !== document.title) document.title = next
    }
    const titleWatch = new MutationObserver(apply)
    titleWatch.observe(document.head, { childList: true, subtree: true, characterData: true })
    const unsubscribe = ctx.locale.subscribe?.(apply)
    apply()
    disposers.push(() => { titleWatch.disconnect(); unsubscribe?.() })
  }
  return () => { for (const dispose of disposers) dispose() }
}
