import { installAttentionHooks } from './client-attention-hooks.js'
import { desktopEditionSource } from './client-edition-source.js'
import { pageAttributes } from '../shared/page-contract.ts'

// The page half of Fig Desktop's shell channel: the globals main calls to hold back a notification for the open
// conversation and to open the session a clicked notification names.
window.__ModuleLoader__.load({
  id: '@local/dsh-shell-bridge',
  /** @param {(id: string) => any} loadModule */
  factory(loadModule) {
    return {
      // `slots` too: the preview-notice cell below is registered through it.
      inject: ['uiWorkspace', 'layout', 'slots'],
      apply(ctx) {
        ctx.effect(() => installAttentionHooks(ctx))
        // Desktop-only page pieces; none applies when this page is opened in a plain browser (no Electron bridge).
        const editionSource = desktopEditionSource(globalThis.__FIG_EDITION__)
        if (editionSource) {
          // The team account's identity and actions, which fig-skin's account menu reads.
          ctx.provide('figEditionSource', editionSource)
          // DSH rc.5's Web preview notice is an onboarding list cell. Shadow just that cell in Fig Desktop,
          // advancing the coordinator without storing an acknowledgement or touching the next step.
          const react = loadModule('react')
          ctx.slots.inject('settings.onboarding', () => ctx.slots.register(
            { name: 'settings.onboarding', id: 'welcome-notice', order: -100, priority: -100 },
            function SkipPreviewNotice({ complete }) {
              react.useEffect(() => { complete() }, [complete])
              return null
            }
          ))
        }
        // The Windows window keeps its native caption: fig-skin's cloud/Windows layout and desktop-brand's window mark
        // key on this host mark.
        if (globalThis.__FIG_WINDOWS_WINDOW__ === true) ctx.effect(() => {
          document.documentElement.setAttribute(pageAttributes.host, 'windows')
          return () => document.documentElement.removeAttribute(pageAttributes.host)
        })
        // rc.5 memoizes the picker for the lifetime of the connection. Re-read on opening
        // after a minute; the Host still owns the TTL and credentials of each route.
        ctx.inject(['modelDirectories'], scope => scope.effect(() => {
          const proto = loadModule('@deepseek-ai/dsh-client-ui-model-selection')?.ModelDirectory?.prototype
          if (typeof proto?.load !== 'function') return
          const original = proto.load
          let nextRead = 0
          /** @this {any} */
          function load(...args) {
            if (Date.now() >= nextRead && typeof this.catalog?.refresh === 'function') {
              nextRead = Date.now() + 60_000
              this.catalog.refresh()
            }
            return original.apply(this, args)
          }
          proto.load = load
          return () => { if (proto.load === load) proto.load = original }
        }))
      }
    }
  }
})
