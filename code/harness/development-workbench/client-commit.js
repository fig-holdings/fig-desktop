import { t } from './client-locale.js'
import { language } from './client-store.js'
import { alertText, colors, dialogButton, ellipsis, mono, muted, rowStyle } from './client-theme.js'

const inline = { ...rowStyle, flexWrap: 'wrap', gap: 6 }
const box = { border: '1px solid ' + colors.border, borderRadius: 8, overflow: 'auto' }
const small = { ...dialogButton, fontSize: 12, padding: '4px 8px', borderRadius: 6 }

export function commitDialog({ h, react: { useEffect, useState }, ui: { DialogShell }, store, call }) {
  function Patch({ text }) {
    return h('pre', { 'data-fig-commit-patch': '', style: { ...box, margin: 0, maxHeight: '34vh', paddingBlock: 6,
      font: `12px/19px ${mono}`, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
    text.split('\n').filter(line => !/^index [0-9a-f]+\.\.[0-9a-f]+/.test(line)).map((line, i) => {
      const header = line.startsWith('diff --git ')
      const background = line.startsWith('+') ? colors.addedBg : line.startsWith('-') ? colors.deletedBg : header ? colors.layer : undefined
      return h('span', { key: i, style: { display: 'block', paddingInline: 10, background, fontWeight: header ? 600 : 400,
        color: line.startsWith('@@') ? colors.secondary : colors.primary } }, line)
    }))
  }
  return function CommitDialog({ sessionId: session }) {
    const [list, setList] = useState(null), [revision, refresh] = useState(0)
    const [mode, setMode] = useState('files'), [picked, setPicked] = useState([])
    const [preview, setPreview] = useState(null), [whole, setWhole] = useState(false)
    const [onlyTouched, filter] = useState(false), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false)
    const close = () => store.setState({ ...store.state, commitFor: undefined })
    const reset = () => { setPreview(null); setWhole(false); setNotice('') }
    const reload = () => { reset(); setList(null); filter(false); refresh(revision + 1) }
    useEffect(() => {
      let live = true
      call('commit-files', { session }).then(result => {
        if (!live) return
        setList(result); setMode(result.files.some(file => file.staged) ? 'staged' : 'files'); setPicked([])
      }).catch(() => { if (live) setNotice(t('dialogs.couldNotReadTheChanges')) })
      return () => { live = false }
    }, [session, revision])
    const files = list?.files ?? [], staged = files.filter(f => f.staged), unstaged = files.filter(f => f.worktree !== ' ')
    const index = mode === 'staged', inspecting = mode === 'unstaged'
    const rows = index ? staged : inspecting ? unstaged : files.filter(f => !onlyTouched || f.touched)
    useEffect(() => {
      if (!list || list.blocked || (!index && !picked.length)) return
      let live = true
      const timer = setTimeout(() => {
        call('commit-preview', { session, mode, token: list.token, files: index ? [] : picked }).then(value => {
          if (!live) return
          if (value.refused || !value.text) setNotice(t(value.refused === 'changed' ? 'dialogs.filesChangedSinceYouOpened' : 'commit.unsafe'))
          else setPreview(value)
        }, () => { if (live) setNotice(t('dialogs.couldNotReadTheChanges')) })
      }, 120)
      return () => { live = false; clearTimeout(timer) }
    }, [list, mode, picked, session])
    const send = async () => {
      if (busy || !preview?.token || inspecting || preview.partial && !whole) return
      setBusy(true)
      try {
        const result = await call('commit', { session, language: language(), token: preview.token, whole })
        if (result.sent) { close(); store.statuses.load(session); return }
        reset(); setNotice(t(result.refused === 'running' ? 'dialogs.theSessionIsRunningCommit' : 'dialogs.filesChangedSinceYouOpened'))
      } catch { reset(); setNotice(t('commit.uncertain')) } finally { setBusy(false) }
    }
    const tab = (id, label, count) => h('button', { type: 'button', 'data-fig-commit-mode': id, 'aria-pressed': mode === id,
      style: { ...small, background: id === mode ? colors.hover : 'transparent', color: id === mode ? colors.primary : colors.secondary,
        fontWeight: id === mode ? 600 : 400 }, disabled: busy || !count, onClick: () => {
        if (id === mode) return
        reset(); filter(false); setMode(id); setPicked(id === 'unstaged' ? [unstaged[0].path] : [])
      } }, `${t(label)} · ${count}`)
    const toggle = path => {
      reset(); setPicked(inspecting ? [path] : picked.includes(path) ? picked.filter(p => p !== path) : [...picked, path])
    }
    return h(DialogShell, { attributes: { 'data-fig-commit-dialog': '' }, title: t('dialogs.commitChanges'), width: 670, maxHeight: 'calc(100dvh - 32px)', busy, close },
      h('div', { style: { overflowY: 'auto', minHeight: 0, display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 10 } },
        list?.root && h('div', { style: { ...muted, overflowWrap: 'anywhere' }, title: list.root },
          h('strong', { style: { color: colors.primary } }, list.root.split('/').pop(), ' / ', list.branch || 'HEAD'), ' · ', list.head?.slice(0, 8) ?? t('commit.initial'),
          h('div', { style: { ...ellipsis, direction: 'rtl', textAlign: 'left' } }, h('bdi', null, list.root))),
        !list ? !notice && h('div', { style: muted }, t('dialogs.readingChanges')) : list.blocked ? h('div', { role: 'alert', style: alertText }, t('commit.blocked'))
          : !files.length ? h('div', { style: muted }, t('dialogs.nothingToCommit')) : [
            h('div', { key: 'tabs', style: inline }, tab('staged', 'commit.index', staged.length), tab('unstaged', 'commit.unstaged', unstaged.length), tab('files', 'commit.files', files.length)),
            h('div', { key: 'guide', style: { ...inline, ...muted, justifyContent: 'space-between' } },
              t(index ? 'commit.indexHint' : inspecting ? 'commit.viewHint' : 'commit.fileHint'),
              !index && !inspecting && h('label', { style: inline }, h('input', { type: 'checkbox', checked: onlyTouched, disabled: busy, onChange: () => filter(!onlyTouched) }), t('diff.touched'))),
            h('div', { key: 'paths', style: { ...box, maxHeight: '21vh' } }, !rows.length && h('div', { style: { ...muted, padding: 8 } }, t('diff.noMatches')),
              rows.map(file => h('label', { key: file.path, 'data-fig-commit-file': file.path, title: file.path,
                style: { ...rowStyle, padding: '5px 10px', cursor: index ? 'default' : 'pointer' } },
              !index && h('input', { type: inspecting ? 'radio' : 'checkbox', disabled: busy, checked: picked.includes(file.path), onChange: () => toggle(file.path) }),
              h('span', { style: { flex: 1, overflowWrap: 'anywhere', fontFamily: mono, fontSize: 12.5 } }, file.from ? `${file.from} → ${file.path}` : file.path),
              h('span', { style: muted }, t(file.partial ? 'dialogs.partlyStaged' : file.renamed ? 'dialogs.renamed' : file.deleted ? 'dialogs.deleted' : file.untracked ? 'dialogs.new' : file.staged ? 'dialogs.staged' : 'commit.unstaged'))))),
            !notice && (index || picked.length > 0) && h('div', { key: 'diff' },
              h('div', { style: { ...inline, fontWeight: 600, marginBottom: 5 } }, t(inspecting ? 'commit.unstaged' : 'commit.preview'),
                !inspecting && h('span', { style: muted }, t('dialogs.picked', { size: index ? staged.length : picked.length }))),
              onlyTouched && picked.some(path => !rows.some(row => row.path === path)) && h('div', { style: muted }, t('commit.hiddenPicks')),
              preview ? h(Patch, { text: preview.text }) : h('div', { style: muted }, t('dialogs.readingChanges'))),
            preview?.partial && h('label', { key: 'whole', style: { ...rowStyle, fontSize: 12.5 }, 'data-fig-commit-partial': '' },
              h('input', { type: 'checkbox', checked: whole, disabled: busy, onChange: () => setWhole(!whole) }), t('commit.includeWhole')),
            !inspecting && h('div', { key: 'hint', style: { ...muted, lineHeight: '18px' } }, t('commit.agent'))],
        notice && h('div', { role: 'alert', style: alertText }, notice)),
      h('div', { style: { ...inline, justifyContent: 'flex-end' } },
        h('button', { type: 'button', style: { ...small, marginRight: 'auto' }, disabled: busy, onClick: reload }, t('diff.refresh')),
        h('button', { type: 'button', style: dialogButton, disabled: busy, onClick: close }, t('dialogs.cancel')),
        !inspecting && h('button', { type: 'button', 'data-fig-commit-send': '', style: { ...dialogButton, background: colors.layer, fontWeight: 600 },
          disabled: busy || !preview?.token || preview.partial && !whole, onClick: send }, busy ? t('dialogs.sending') : t('dialogs.askTheAgentToCommit', { size: index ? staged.length : picked.length }))))
  }
}
