import { deviceStatusKey, t } from './client-locale.js'
import { accountPieces, button, colors, label, note, row } from '../shared/page-ui.js'
import { devicesBridge, devicesSettingsSection } from '../shared/page-contract.ts'

// 设置 › 设备 (multi-device sessions plan, phase 2): the user's other Macs, reached over SSH by Fig's main process
// (app/main/devices.ts) through the workbench preload's __FIG_DEVICES__ bridge. The page sees names, SSH hosts and
// a status, never a remote address or credential. Desktop personal Profile only (installDevicesSettings). Moved here from
// fig-skin in code review 14, so the whole multi-device feature turns on and off with this plugin.

/** @typedef {import('../shared/page-contract.ts').DeviceView} DeviceView */
/** @typedef {import('../shared/page-contract.ts').FigDevicesBridge} FigDevicesBridge */

const statusColor = {
  online: 'var(--dsw-alias-label-success, #2f9e5b)', connecting: colors.secondary,
  offline: colors.secondary, error: 'var(--dsw-alias-label-danger, #d33)'
}

/** @param {typeof import('react')} react */
export function devicesSection({ createElement: h, useEffect, useState }) {
  const { heading } = accountPieces(h)
  const intro = { ...note, margin: '0 0 16px' }
  const card = { border: '.5px solid ' + colors.border, borderRadius: 12, background: colors.layer, padding: '0 16px', marginBottom: 16 }
  const input = { ...button, cursor: 'text', minWidth: 0, flex: 1 }

  function DeviceRow({ device, last, onError }) {
    // Rendered only by DevicesSection, which shows these when the bridge is there.
    const bridge = /** @type {FigDevicesBridge} */ (devicesBridge())
    const [busy, setBusy] = useState(false)
    const act = run => { setBusy(true); onError(''); Promise.resolve(run()).catch(() => onError(t('devices.actionFailed'))).finally(() => setBusy(false)) }
    return h('div', { style: { ...row, ...(last ? { borderBottom: 'none' } : {}) }, 'data-fig-device': device.host },
      h('div', { style: { flex: 1, minWidth: 0 } },
        h('div', { style: label }, device.name, device.name !== device.host && h('span', { style: { ...note, marginLeft: 8 } }, device.host)),
        h('div', { style: { ...note, color: statusColor[device.status], overflowWrap: 'anywhere' }, 'data-fig-device-status': device.status },
          t(deviceStatusKey[device.status] ?? 'devices.status.error'), device.message ? ' · ' + device.message : '')),
      h('div', { style: { display: 'flex', gap: 8, flexShrink: 0 } },
        h('button', { type: 'button', style: button, disabled: busy || device.status === 'connecting', onClick: () => act(() => bridge.reconnect(device.id)) }, t('devices.reconnect')),
        h('button', { type: 'button', style: button, disabled: busy, onClick: () => act(() => bridge.remove(device.id)) }, t('devices.remove'))))
  }

  function AddDevice({ hosts, taken, onError }) {
    const bridge = /** @type {FigDevicesBridge} */ (devicesBridge())
    const [host, setHost] = useState('')
    const [name, setName] = useState('')
    const [busy, setBusy] = useState(false)
    const choices = hosts.filter(item => !taken.includes(item))
    const add = () => {
      const value = host.trim()
      if (!value) return
      setBusy(true); onError('')
      bridge.add(name.trim(), value).then(() => { setHost(''); setName('') },
        error => onError(String(error?.message).includes('DUPLICATE_HOST') ? t('devices.duplicate') : String(error?.message).includes('INVALID_HOST') ? t('devices.invalidHost') : t('devices.actionFailed')))
        .finally(() => setBusy(false))
    }
    return h('div', { style: { ...row, borderBottom: 'none', flexWrap: 'wrap' } },
      h('input', { style: input, list: 'fig-ssh-hosts', value: host, placeholder: t('devices.hostPlaceholder'), 'aria-label': t('devices.host'),
        onChange: event => setHost(/** @type {HTMLInputElement} */ (event.target).value), onKeyDown: event => { if (event.key === 'Enter') add() } }),
      h('datalist', { id: 'fig-ssh-hosts' }, choices.map(item => h('option', { key: item, value: item }))),
      h('input', { style: input, value: name, placeholder: t('devices.namePlaceholder'), 'aria-label': t('devices.name'),
        onChange: event => setName(/** @type {HTMLInputElement} */ (event.target).value), onKeyDown: event => { if (event.key === 'Enter') add() } }),
      h('button', { type: 'button', style: button, disabled: busy || !host.trim(), onClick: add }, t('devices.add')))
  }

  function DevicesSection() {
    const bridge = devicesBridge()
    const [state, setState] = useState(/** @type {{ devices: DeviceView[], hosts: string[] } | undefined} */ (undefined))
    const [error, setError] = useState('')
    useEffect(() => {
      if (!bridge) return
      let active = true
      bridge.read().then(value => { if (active) setState(value) }, () => { if (active) setError(t('devices.unavailable')) })
      const stop = bridge.subscribe(devices => { if (active && Array.isArray(devices)) setState(current => ({ hosts: current?.hosts ?? [], devices })) })
      return () => { active = false; stop() }
    }, [])
    if (!bridge) return h('div', null, heading(t('devices.title')), h('p', { style: intro }, t('devices.unavailable')))
    const devices = state?.devices ?? []
    return h('div', { 'data-fig-devices-settings': '' },
      heading(t('devices.title')),
      h('p', { style: intro }, t('devices.intro')),
      devices.length > 0 && h('div', { style: card }, devices.map((device, index) =>
        h(DeviceRow, { key: device.id, device, last: index === devices.length - 1, onError: setError }))),
      h('h3', { style: { color: colors.primary, margin: '8px 0 0', fontSize: 14, fontWeight: 500, lineHeight: '22px' } }, t('devices.addTitle')),
      h('p', { style: { ...note, margin: '4px 0 0' } }, t('devices.addHint')),
      h(AddDevice, { hosts: state?.hosts ?? [], taken: devices.map(device => device.host), onError: setError }),
      error && h('p', { role: 'alert', style: { ...intro, color: 'var(--dsw-alias-label-danger, #d33)' } }, error))
  }

  return { DevicesSection }
}

/**
 * Registers 设备 in the settings dialog once fig-skin's Profile (`figProfile`) is read: the desktop's personal Profile
 * only, where the preload offers the bridge. Returns the removal.
 * @param {any} ctx @param {{ ready: Promise<any> }} profile @param {(props: any) => any} DevicesSection
 */
export function installDevicesSettings(ctx, profile, DevicesSection) {
  if (!devicesBridge()) return
  let remove
  let live = true
  void profile.ready.then(value => {
    if (!live || value?.host === 'cloud' || value?.edition === 'team') return
    remove = ctx.slots.inject('settings.section', () => ctx.slots.register({
      name: 'settings.section', id: devicesSettingsSection, order: 12, label: () => t('main.devices')
    }, DevicesSection))
  })
  return () => { live = false; remove?.() }
}
