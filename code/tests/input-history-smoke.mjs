import { setTimeout as delay } from 'node:timers/promises'
import { cleanUp, isolatedProfile, launchFig, workbenchPage } from '../scripts/isolated-fig.mjs'

// ↑ in an empty composer recalls this Session's sent text: DSH 0.3's own recall, which Fig no longer intercepts (Fig's
// per-workspace input history was removed, user 2026-12-15). Guards that nothing of Fig's takes the arrow keys first.
// The model endpoint is unreachable, so the first turn keeps retrying and the second send is queued.
const { profile, env } = await isolatedProfile('history')
let app, passed = false
const text = editor => editor.evaluate(node => node.innerText.trim())

try {
  app = await launchFig(env)
  const page = await workbenchPage(app)
  const editor = page.locator('[data-lexical-editor="true"][contenteditable="true"]').last()
  await editor.waitFor({ timeout: 30000 })
  for (const message of ['first message 101', 'second message 202']) {
    await editor.click(); await editor.fill(message); await editor.press('Enter')
    await page.getByText(message).first().waitFor({ timeout: 30000 })
    await delay(1500)
  }
  await editor.click()
  if (await text(editor) !== '') throw new Error('The composer should be empty after sending.')
  await editor.press('ArrowUp')
  const recalled = await text(editor)
  if (!['second message 202', 'first message 101'].includes(recalled)) throw new Error('↑ did not recall a sent message: ' + JSON.stringify(recalled))
  console.log('PASS ↑ recalls this Session\'s sent text (' + recalled + ')')
  for (let i = 0; i < 3; i++) await editor.press('ArrowDown')
  if (await text(editor) !== '') throw new Error('↓ past the newest entry should restore the empty draft: ' + JSON.stringify(await text(editor)))
  await editor.type('draft'); await editor.press('ArrowUp')
  if (await text(editor) !== 'draft') throw new Error('↑ must not replace a typed draft.')
  console.log('PASS ↓ returns to the empty draft and a typed draft is left alone')
  if (await page.locator('[data-fig-input-history]').count() !== 0) throw new Error('Fig\'s removed input history is still mounted.')
  passed = true
} finally {
  await app?.close().catch(() => {})
  await cleanUp(profile, passed)
}
