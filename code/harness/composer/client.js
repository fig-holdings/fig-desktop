import { install } from './client-locale.js'
import { installHintStyle, nextStepHint } from './client-next-step.js'
import { queueNotice } from './client-queue.js'

// The composer's page half: the greyed next-step hint in the empty input (Tab fills it) and the note that stopping keeps
// queued messages. ↑/↓ recall is DSH's own from 0.3 (Fig's input history removed 2026-12-15). The hint is on whenever this plugin is: no settings switch.
window.__ModuleLoader__.load({
  id: '@local/dsh-composer',
  factory(require) {
    const react = require('react')
    const { NextStepDock } = nextStepHint(react)
    const QueueNotice = queueNotice(react.createElement)
    return {
      inject: ['slots', 'sessions', 'conversation', 'inputTriggers', 'locale'],
      apply(ctx) {
        install(ctx)
        const h = react.createElement
        ctx.effect(() => installHintStyle())
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
          { name: 'conversation.input.dock', id: 'fig-next-step', order: -100 },
          props => h(NextStepDock, { ctx, sessionId: props.session.sessionId })
        ))
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
          { name: 'conversation.input.dock', id: 'fig-stop-queue-notice', order: 100 }, QueueNotice
        ))
      }
    }
  }
})
