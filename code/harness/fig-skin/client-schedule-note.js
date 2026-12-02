import { watchPage } from '../shared/page-observer.js'
import { t } from './client-locale.js'

// DSH's 自动化任务 page says nothing about when tasks run. DSH's schedule runs inside the host process, so a task falls
// due only while Fig runs, a restart sends only the latest missed occurrence, and a delivery record means the prompt
// reached the conversation, not that it ran well (dsh-schedule README). Fig adds that line under the page heading, in both
// editions, worded for where it runs: Fig on the desktop, the workbench in the cloud, which stops when idle and is not
// woken for a task. The page has no slot for it: a local adaptation on DSH's test id and
// heading class, written again whenever DSH re-renders the page (a language switch re-renders the heading).
export const scheduleNoteCss = `
[data-fig-schedule-note]{margin:-16px 0 20px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
`

/** @param {{ getSnapshot(): { host?: string } | undefined, subscribe(listener: () => void): () => void }} profile the figProfile store */
export function installScheduleNote(profile) {
  const note = document.createElement('p')
  note.dataset.figScheduleNote = ''
  function place() {
    const heading = document.querySelector('[data-testid="task-manager-page"] [class*="_pageHeading"]')
    if (!heading) { note.remove(); return }
    const text = t(profile.getSnapshot()?.host === 'cloud' ? 'schedule.noteCloud' : 'schedule.note')
    if (note.textContent !== text) note.textContent = text
    if (heading.nextElementSibling !== note) heading.after(note)
  }
  const stop = watchPage({ name: 'schedule note', timing: 'sync', childList: true, characterData: true,
    within: '[data-testid="task-manager-page"]', ignore: null, run: place })
  const unsubscribe = profile.subscribe(place)
  place()
  return () => { stop(); unsubscribe(); note.remove() }
}
