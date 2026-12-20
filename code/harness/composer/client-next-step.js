// The greyed next-step hint in the empty composer, which Tab takes. (↑/↓ recall is DSH's own from 0.3; Fig's
// per-workspace input history was removed 2026-12-15.)
import { pageRpc } from '../shared/page-rpc.js'

const call = pageRpc('/fig-composer')

/** @param {typeof import('react')} react */
export function nextStepHint({ createElement, useEffect, useRef }) {
  // Tab in an empty composer takes the greyed next-step hint (next-step.js on the Host).
  function bindTab(editor, adapter) {
    const keydown = event => {
      if (event.key !== 'Tab' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || adapter.blocked()) return
      const text = adapter.hint()
      if (!text || adapter.draft() !== '') return
      event.preventDefault()
      event.stopImmediatePropagation()
      adapter.accept(text)
    }
    editor.addEventListener('keydown', keydown, true)
    return () => editor.removeEventListener('keydown', keydown, true)
  }

  // DSH has no key hook for the composer; the dock slot sits beside the editor,
  // so walk up from it to the one Lexical editor of this composer.
  function findEditor(anchor) {
    for (let parent = anchor.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const editors = parent.querySelectorAll('[data-lexical-editor="true"][contenteditable="true"]')
      if (editors.length === 1) return editors[0]
      if (editors.length > 1) return undefined
    }
    return undefined
  }

  const hasAttachments = state => (state.attachmentIds?.length ?? 0) > 0

  function NextStepDock({ ctx, sessionId }) {
    const anchor = useRef(/** @type {HTMLSpanElement | null} */ (null))
    useEffect(() => {
      const binding = ctx.sessions.binding(sessionId)
      if (binding === undefined) return
      const input = ctx.conversation.input.for(binding.ctx)
      const menu = ctx.inputTriggers.sessionOf(binding.ctx).menu
      // Declared before any subscription, since a store may call back on subscribe and paint() reads them.
      let editor, hint, asked = false, painted
      let offKeys = () => {}

      const offInput = input.state.subscribe(() => paint())

      // Next-step hint: asked for once each time the Session stops running, and shown in place of
      // the composer placeholder (hintStyle below) while the draft is empty.
      const running = () => ctx.sessions.list.getSnapshot().byId[sessionId]?.running === true
      let disposed = false
      function paint() {
        const placeholder = editor?.parentElement?.querySelector('[data-composer-placeholder]') ?? undefined
        if (painted && painted !== placeholder) painted.removeAttribute('data-fig-next-step')
        painted = placeholder
        if (hint && input.state.getSnapshot().draft === '') placeholder?.setAttribute('data-fig-next-step', hint)
        else placeholder?.removeAttribute('data-fig-next-step')
      }
      const refresh = () => {
        if (running()) { hint = undefined; asked = false; paint(); return }
        if (asked) return
        asked = true
        call('next-step/get', { sessionId }).then(value => {
          if (disposed || !asked || running()) return
          hint = value?.text || undefined
          paint()
        }, () => {})
      }
      const offList = ctx.sessions.list.subscribe(refresh)

      const blocked = () => {
        const state = input.state.getSnapshot()
        return state.phase === 'adjudicating' || state.phase === 'submitting'
          || hasAttachments(state) || state.occurrences.length > 0 || menu.getSnapshot().open
      }
      const connect = () => {
        const next = anchor.current ? findEditor(anchor.current) : undefined
        if (next === editor) return paint()
        offKeys()
        offKeys = () => {}
        editor = next
        paint()
        if (editor === undefined) return
        const draft = () => input.state.getSnapshot().draft
        const accept = text => { hint = undefined; input.setDraft(text); paint() }
        offKeys = bindTab(editor, { draft, blocked, hint: () => hint, accept })
      }
      connect()
      refresh()
      const observer = new MutationObserver(connect)
      const parent = anchor.current?.parentElement?.parentElement
      if (parent) observer.observe(parent, { childList: true, subtree: true })
      return () => { disposed = true; observer.disconnect(); offKeys(); offInput(); offList(); hint = undefined; paint() }
    }, [ctx, sessionId])
    return createElement('span', { ref: anchor, hidden: true, 'data-fig-next-step-dock': '' })
  }

  return { NextStepDock }
}

/*
 * Next-step hint. NextStepDock puts the suggested reply in data-fig-next-step on the composer placeholder
 * ([data-composer-placeholder], absolutely placed over the empty editor); it replaces the placeholder text, and
 * DSH still hides the placeholder once the draft has text. tests/next-step-smoke.mjs covers it.
 */
const hintStyle = `[data-composer-placeholder][data-fig-next-step] { color: transparent; }
[data-composer-placeholder][data-fig-next-step]::before {
  content: attr(data-fig-next-step);
  position: absolute; inset: 0;
  color: var(--dsw-alias-label-caption);
  white-space: pre; overflow: hidden; text-overflow: ellipsis;
}`

/** Puts the next-step hint style in the page; returns its removal, for the plugin's dispose. */
export function installHintStyle(doc = document) {
  const style = doc.createElement('style')
  style.id = 'fig-composer-style'
  style.textContent = hintStyle
  doc.head.append(style)
  return () => style.remove()
}
