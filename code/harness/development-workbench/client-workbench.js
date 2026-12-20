import { t } from './client-locale.js'
import { pageRpc } from '../shared/page-rpc.js'
import { diffTab } from './client-diff.js'
import { iconFactory } from './client-icons.js'
import { card } from './client-card.js'
import { dialogs } from './client-dialogs.js'
import { pullDetail } from './client-pull-detail.js'
import { pullsKit } from './client-pulls.js'
import { workbenchStore } from './client-store.js'
import { retainStyle } from './client-theme.js'
import { uiKit } from './client-ui.js'

export { elapsed } from './client-ui.js'

// 研发工作台: the repository, its changes and this Session's outputs and tasks, as rows of DSH's
// Session panel's 环境 section (conversation.session.panel.environment.row; DSH 0.3), which docks beside the chat or opens as an overlay from
// DSH's own panel toggle. Its dialogs render from a host in the Session header, so they outlive the overlay.
// The parts live in client-card (the section), client-pulls (合并请求), client-pull-detail (PR 详情), client-dialogs,
// client-diff (代码变更), client-store (page state) and client-ui / client-theme (shared pieces); each module's factory
// takes `wb`, the parts built here.

/**
 * @param {typeof import('react')} react
 * @param {((node: any, container: Element) => any) | undefined} portal - react-dom createPortal
 */
export function developmentWorkbench(react, portal) {
  const { createElement: h, useEffect, useSyncExternalStore } = react
  /** The plugin's page context and DSH's workspace UI (to open a Session the workbench created), when mounted. */
  let pageCtx, uiWorkspace
  const rpc = pageRpc('/fig-development-workbench')
  let windowRequest, controller
  const disconnect = () => { controller?.abort(); windowRequest = undefined }
  const connect = async () => {
    const current = controller = new AbortController()
    const response = await fetch('/fig-development-workbench/window', { method: 'POST', signal: current.signal, credentials: 'same-origin' })
    const handle = response.headers.get('x-fig-watch')
    if (!response.ok || !handle || !response.body) throw new Error('Watch unavailable')
    void response.body.pipeTo(new WritableStream()).catch(() => {}).finally(() => { if (controller === current) disconnect() })
    return handle
  }
  const call = async (endpoint, payload) => {
    if (endpoint === 'autofix' && payload.on) {
      try { windowRequest ??= connect(); payload = { ...payload, window: await windowRequest } }
      catch (error) { disconnect(); throw error }
    }
    return rpc(endpoint, payload)
  }
  const store = workbenchStore(call, () => pageCtx)
  /** The parts every module's factory takes. */
  const wb = /** @type {any} */ ({ react, h, Icon: iconFactory(h), call, store, ctx: () => pageCtx, workspace: () => uiWorkspace })
  wb.ui = uiKit(wb)
  wb.pulls = pullsKit(wb)
  const { CommitDialog, ActionDialog } = dialogs(wb)
  const { Card, Tasks } = card(wb)
  const details = pullDetail(wb)
  const diffs = diffTab(react, call, store.quote, store.subscribeData, store.extensionEpoch, store.selection)

  /** The 环境 section's workbench rows: docked beside the chat or in the panel's overlay. */
  function WorkbenchSection({ sessionId, useProjection, presentation, dismissOverlay }) {
    useEffect(() => typeof dismissOverlay === 'function' ? store.holdOverlay(sessionId, dismissOverlay) : undefined, [sessionId, dismissOverlay])
    return h(Card, { sessionId, useProjection, mode: presentation === 'overlay' ? 'overlay' : 'docked' })
  }

  /** The Session's open 提交 or action dialog, from the header, so closing the panel's overlay does not take it. */
  function WorkbenchDialogs({ sessionId }) {
    const current = useSyncExternalStore(store.subscribe, store.snapshot)
    if (!portal) return null
    if (current.commitFor === sessionId) return portal(h(CommitDialog, { key: sessionId, sessionId }), document.body)
    if (current.action && current.action.sessionId === sessionId)
      return portal(h(ActionDialog, { key: current.action.kind + ':' + (current.action.data.pull?.url ?? ''), action: current.action }), document.body)
    return null
  }

  /** @param {any} ctx */
  function register(ctx) {
    ctx.provide('figDevelopmentView', Object.freeze({ version: 1, openComparison: store.openComparison }))
    ctx.effect(() => store.watchExtension())
    ctx.effect(() => {
      window.addEventListener('pagehide', disconnect)
      return () => { window.removeEventListener('pagehide', disconnect); disconnect() }
    })
    pageCtx = ctx
    // The style sheet lives as long as the plugin: an update's dispose takes the old sheet with it.
    ctx.effect(() => retainStyle())
    if (typeof ctx.inject === 'function') {
      ctx.inject(['uiWorkspace'], scope => { uiWorkspace = scope.uiWorkspace; scope.effect(() => () => { uiWorkspace = undefined }) })
      ctx.inject(['resources', 'sidebarRightTabs'], scope => { scope.effect(() => diffs.registerDiff(scope)); scope.effect(() => details.register(scope)) })
    }
    // DSH 0.3 heads the panel with 环境 (working folder); the workbench continues it as rows, not a titled section.
    ctx.effect(() => ctx.slots.inject('conversation.session.panel.environment.row', () => ctx.slots.register({
      name: 'conversation.session.panel.environment.row', id: 'fig-development-workbench', order: 50
    }, WorkbenchSection)))
    ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
      name: 'conversation.session.header.utilities', id: 'fig-development-workbench', order: -7,
      inject: sessionId => ({ sessionId })
    }, WorkbenchDialogs)))
  }

  return { register, Tasks }
}
