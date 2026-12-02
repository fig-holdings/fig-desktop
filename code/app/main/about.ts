import { app, BrowserWindow, dialog, nativeImage, nativeTheme } from 'electron'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import appIcon from '../../../assets/brand/app-icon.png?asset'
import { tr, uiLanguage } from './language'

// The About window and the third-party license list it opens (built into third-party-licenses/ beside main).
const licenseFolder = join(fileURLToPath(new URL('.', import.meta.url)), 'third-party-licenses')
// The commit date of the source this build came from (electron.vite.config.ts); null when it had no Git history.
declare const __FIG_RELEASE_DATE__: string | null
const licensesRequest = 'fig-about:licenses'
// The window's background before the page paints, and the page's own, per appearance.
const aboutBackground = { light: '#ececec', dark: '#1e1e1e' }
let aboutWindow: BrowserWindow | undefined
let licenseWindow: BrowserWindow | undefined

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)

/** The release date line's date in the interface language, or undefined without a valid build date. */
export function releaseDateText(iso: string | null | undefined, language: 'zh' | 'en'): string | undefined {
  const date = iso ? new Date(iso) : undefined
  if (!date || Number.isNaN(date.getTime())) return undefined
  return new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en-US', { year: 'numeric', month: language === 'zh' ? 'long' : 'short', day: 'numeric' }).format(date)
}

/** The About page: icon, name, what it runs on, both versions, the release date and the two buttons. */
export function aboutPage({ icon, version, dshRelease, released }: { icon: string, version: string, dshRelease: string, released?: string }): string {
  const lines = {
    powered: 'Powered by Fig &amp; DSH',
    version: escapeHtml(tr(`版本 Fig ${version}, DSH ${dshRelease}`, `Version Fig ${version}, DSH ${dshRelease}`)),
    released: released && escapeHtml(tr(`发布于 ${released}`, `Released ${released}`))
  }
  return `<!doctype html><html lang="${uiLanguage() === 'zh' ? 'zh-CN' : 'en'}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${escapeHtml(tr('关于 Fig Desktop', 'About Fig Desktop'))}</title>
<style>
:root { color-scheme: light dark; --page: ${aboutBackground.light}; --text: #1d1d1f; --muted: #4b4b50; --button: rgba(0,0,0,.07); --button-hover: rgba(0,0,0,.12); --focus: rgba(10,124,255,.5) }
@media (prefers-color-scheme: dark) { :root { --page: ${aboutBackground.dark}; --text: #f5f5f7; --muted: #c7c7cc; --button: rgba(255,255,255,.12); --button-hover: rgba(255,255,255,.18) } }
html, body { margin: 0; height: 100%; background: var(--page); color: var(--text); font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; -webkit-user-select: none; user-select: none; cursor: default }
main { box-sizing: border-box; height: 100%; display: flex; flex-direction: column; align-items: center; padding: 30px 28px 22px; text-align: center }
img { width: 64px; height: 64px }
h1 { margin: 14px 0 10px; font-size: 17px; font-weight: 600 }
p { margin: 0; color: var(--muted); font-size: 13px }
.released { margin-top: 12px }
.actions { margin-top: auto; display: flex; flex-direction: column; gap: 8px; width: 100% }
button { height: 30px; border: 0; border-radius: 15px; font: inherit; color: var(--text); background: var(--button) }
button:hover { background: var(--button-hover) }
button:focus-visible { outline: 3px solid var(--focus); outline-offset: 1px }
</style></head><body><main>
<img src="${icon}" alt="">
<h1>Fig Desktop</h1>
<p>${lines.powered}</p>
<p>${lines.version}</p>
${lines.released ? `<p class="released">${lines.released}</p>` : ''}
<div class="actions">
<button type="button" id="licenses">${escapeHtml(tr('查看第三方许可证…', 'View Third-Party Licenses…'))}</button>
<button type="button" id="ok">${escapeHtml(tr('好', 'OK'))}</button>
</div></main>
<script>
document.getElementById('ok').addEventListener('click', () => window.close())
document.getElementById('licenses').addEventListener('click', () => window.open(${JSON.stringify(licensesRequest)}))
// Return answers 好 as the default button did; Escape closes too.
addEventListener('keydown', event => {
  if (event.key === 'Escape' || (event.key === 'Enter' && !(document.activeElement instanceof HTMLButtonElement))) window.close()
})
</script></body></html>`
}

/** Shows the About window, or brings the open one forward; its licenses button opens the local license list. */
export async function showAbout({ dshRelease }: { dshRelease: string }): Promise<void> {
  if (aboutWindow && !aboutWindow.isDestroyed()) {
    aboutWindow.show()
    aboutWindow.focus()
    return
  }
  const about = new BrowserWindow({
    title: tr('关于 Fig Desktop', 'About Fig Desktop'), width: 400, height: 330, useContentSize: true, show: false,
    resizable: false, minimizable: false, maximizable: false, fullscreenable: false, autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? aboutBackground.dark : aboutBackground.light,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  aboutWindow = about
  about.on('closed', () => { if (aboutWindow === about) aboutWindow = undefined })
  about.on('page-title-updated', event => event.preventDefault())
  about.webContents.on('will-navigate', event => event.preventDefault())
  about.webContents.setWindowOpenHandler(({ url }) => {
    if (url === licensesRequest) {
      about.close()
      void showLicenses()
    }
    return { action: 'deny' }
  })
  about.once('ready-to-show', () => about.show())
  const icon = nativeImage.createFromPath(appIcon).resize({ width: 128, height: 128, quality: 'best' }).toDataURL()
  const html = aboutPage({ icon, version: app.getVersion(), dshRelease, released: releaseDateText(__FIG_RELEASE_DATE__, uiLanguage()) })
  await about.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
}

async function showLicenses(): Promise<void> {
  if (licenseWindow && !licenseWindow.isDestroyed()) {
    licenseWindow.show()
    return
  }
  const viewer = new BrowserWindow({
    title: tr('第三方许可证', 'Third-Party Licenses'), width: 850, height: 700, show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  licenseWindow = viewer
  viewer.on('closed', () => { licenseWindow = undefined })
  viewer.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  viewer.webContents.on('will-navigate', (event, url) => {
    const local = url.startsWith('file:') && new URL(url)
    if (!local || !fileURLToPath(local).startsWith(licenseFolder + sep)) event.preventDefault()
  })
  try {
    await viewer.loadFile(join(licenseFolder, 'index.html'))
    viewer.show()
  } catch {
    if (!viewer.isDestroyed()) viewer.close()
    dialog.showErrorBox(tr('关于 Fig Desktop', 'About Fig Desktop'), tr('无法打开本地许可证清单。', 'The local license list could not be opened.'))
  }
}
