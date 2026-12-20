import { install, t } from './client-locale.js'
import { filePathAtGlobal, openSettingsEvent, openSettingsRequestGlobal } from '../shared/page-contract.ts'
import { extendMoreMenu } from './client-more-menu.js'
import { followLoginLanguage, limitLanguageMenu } from './client-languages.js'
import { remindOverlaps } from './client-plugin-overlaps.js'
import { installGeneralRows, installSettingsGroups, keepSettingsOpen, settingsSections } from './client-settings.js'
import { embedRequest, installEmbed } from './client-embed.js'
import { customPluginsTab, installedHideCss } from './client-custom-plugins.js'
import { teamPluginsCss, teamPluginsTab } from './client-team-plugins.js'
import { extensionGroups, extensionPackageNames, extensionPluginsCss, extensionPluginsTab } from './client-extension-plugins.js'
import { installBrand } from './client-brand.js'
import { installSidebarIcons } from './client-sidebar-icons.js'
import { installRailToggle } from './client-rail-toggle.js'
import { installProcessDefault } from './client-process.js'
import { installPageNavigation } from './client-navigation.js'
import { subagentHeader } from './client-subagents.js'
import { installTeamModels } from './client-team-models.js'
import { installEdition } from './client-edition.js'
import { installScheduleNote, scheduleNoteCss } from './client-schedule-note.js'
import { pageCss } from './client-page-css.js'
import { captionlessCss } from './client-cloud-css.js'
import { installCloudPage } from './client-cloud.js'
import { pageAttributes } from '../shared/page-contract.ts'
import { sessionMenuComponent } from './client-session-menu.js'
import { applyPins, foldPlugins, lockRequired, profileComponents, profileStore, relayStore } from './client-profile.js'
import { installWorkspacePicker, workspacePickerSections } from './client-workspace-picker.js'
import { installTeamFileActions, teamFileActions } from './client-team-files.js'
import { teamSessions } from './client-team-sessions.js'
import { sidebarNoticeCss, sidebarNoticeHost, sidebarNoticeSlot } from './client-sidebar-notice.js'

// Fig's page shell over the DSH page, in both desktop editions and in Fig Cowork's cloud workbench. Everything here either fits DSH's internal structure to Fig's layout
// (the page look in client-page-css.js, the settings dialog's section groups, the collapsed rail's toggle, one … menu in
// the top bar) or is a Fig product choice (the Runtime settings section, Chinese and English only, reminders about
// plugins that duplicate a Fig feature), plus the page globals Fig's main process calls for its menus and settings.
// The Electron window's own chrome stays with main (app/main/window.css). Checked first on a DSH upgrade.
window.__ModuleLoader__.load({
  id: '@local/dsh-fig-skin',
  factory(require) {
    const react = require('react')
    const { createElement: h } = react
    // DSH packages come from the factory's loader. Through this name the type checker does not try to resolve them.
    const loadModule = require
    const primitives = loadModule('@deepseek-ai/dsh-client-ui-primitives')
    const { Switch } = primitives
    const { RuntimeSection, SettingsHeader, openSettings } = settingsSections(react, { Switch })
    const { CustomPlugins, css: customPluginsCss } = customPluginsTab(react, { Switch })
    // This Profile's edition and look (client-profile.js), read once per page.
    const profile = profileStore()
    // The Plugins panel's fold (foldPlugins), filled in once the plugin applies.
    const pluginsPanel = relayStore()
    const { PanelRows, FoldedViews, RequiredNotice } = profileComponents(react, primitives, profile, pluginsPanel)
    // Other plugins' sections in the new session's workspace picker (client-workspace-picker.js).
    const pickerSections = workspacePickerSections()
    const fileActions = teamFileActions()

    function SidebarSettings({ ctx, t }) {
      const label = t('trigger')
      const { IconSettingsOutlineMedium } = primitives
      return h('button', {
        type: 'button', 'data-fig-sidebar-settings': '', 'aria-label': label, title: label,
        'aria-haspopup': 'dialog', onClick: () => openSettings(ctx)
      }, h(IconSettingsOutlineMedium, { size: 16 }))
    }

    // The top bar keeps one … menu: DSH's views menu moves to where the session header's own … was
    // (client-page-css.js), and this row set adds that header's actions (copy, Session log, open in an
    // application, feedback) to it through DSH's public context-menu service (client-session-menu.js).
    function SessionActionRows(ctx) {
      const SessionMenu = sessionMenuComponent(react, primitives, ctx)
      return function SessionActions(props) {
        return h(react.Fragment, null, h(FoldedViews, props), h(SessionMenu, { onDismiss: props.onDismiss }))
      }
    }

    // Fig's native context menu (app/main/index.ts) asks for the file under the pointer to offer
    // 复制路径. Changed-file cards carry the absolute path in their aria-describedby text. File
    // mentions and delivered cards have DSH's own 复制文件路径.
    function filePathAt(x, y) {
      const target = document.elementFromPoint(x, y)
      if (!target) return undefined
      const described = target.closest('[aria-describedby]')?.getAttribute('aria-describedby')
      const changed = described && document.getElementById(described)?.textContent
      return changed?.startsWith('/') ? changed : undefined
    }

    return {
      inject: ['slots', 'theme', 'locale', 'uiSession', 'uiSession.sessionStatus', 'layout', 'sessions', 'uiWorkspace', 'contextMenus'],
      apply(ctx) {
        install(ctx)
        const Subagents = subagentHeader(ctx, react)
        ctx.effect(() => ctx.slots.inject('conversation.session.panel.environment.row', () => ctx.slots.register({
          name: 'conversation.session.panel.environment.row', id: 'fig-panel-clearance', order: 51
        }, function PanelClearance({ presentation }) {
          const marker = react.useRef(/** @type {HTMLElement | null} */ (null))
          react.useLayoutEffect(() => {
            const panel = marker.current?.closest('[data-session-panel="docked"]')
            const region = panel?.closest('[data-conversation-session]')
            if (!panel || !region) return
            const measure = () => {
              const card = region.querySelector('[data-composer-card]')
              panel.toggleAttribute('data-fig-clear-composer', Boolean(card && card.getBoundingClientRect().right <= panel.getBoundingClientRect().left))
            }
            const observer = new ResizeObserver(measure)
            observer.observe(region); observer.observe(panel)
            const card = region.querySelector('[data-composer-card]')
            if (card) observer.observe(card)
            panel.addEventListener('animationend', measure)
            measure()
            return () => {
              observer.disconnect(); panel.removeEventListener('animationend', measure)
              panel.removeAttribute('data-fig-clear-composer')
            }
          }, [presentation])
          return h('span', { hidden: true, ref: marker })
        })))
        // Right after 标准模式 (agent-preset, order -10), where DSH placed it before 0.3 moved it into the session panel.
        ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions', id: 'fig-subagents', order: 10
        }, Subagents)))
        // Framed by Fig on another of the user's Macs for one Session (multi-device sessions, phase 4).
        const embed = embedRequest()
        if (embed) installEmbed(ctx, react, embed)
        ctx.provide('figProfile', profile)
        ctx.provide('figWorkspacePicker', pickerSections)
        ctx.provide('figTeamFileActions', fileActions.service)
        ctx.inject(['workspaces', 'conversation'], scope => {
          scope.provide('figTeamSessions', teamSessions(scope, profile))
        })
        ctx.inject(['remote', 'remote.workspaceFiles'], scope => {
          scope.effect(() => installTeamFileActions(scope, profile, fileActions))
        })
        ctx.effect(() => installWorkspacePicker(ctx, react, primitives, pickerSections))
        ctx.effect(() => applyPins(ctx, profile))
        ctx.effect(() => { const fold = foldPlugins(ctx, profile); pluginsPanel.attach(fold); return () => { pluginsPanel.attach(undefined); fold.dispose() } })
        ctx.effect(() => lockRequired(profile))
        // The team account's identity and actions (client-edition-source.js): shell-bridge provides it on the desktop,
        // Fig Cowork's base plugin in the cloud workbench.
        ctx.inject(['figEditionSource'], scope => {
          scope.effect(() => installEdition(scope, react, primitives, profile, openSettings, scope.figEditionSource))
        })
        ctx.effect(() => installTeamModels(ctx, profile, react))
        ctx.slots.inject('sidebar.panellist.actions', () => ctx.slots.register(
          { name: 'sidebar.panellist.actions', id: 'fig-panel-pins', order: -10 }, PanelRows
        ))
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
          { name: 'sidebar.footer.action', id: 'fig-required-plugins', order: 90 }, RequiredNotice
        ))
        // Other plugins' notices above the sidebar foot (client-sidebar-notice.js): a hidden footer action declares the list.
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action', id: 'fig-sidebar-notices', order: -1000,
          children: { [sidebarNoticeSlot]: { kind: 'list', scope: 'root' } }
        }, sidebarNoticeHost(react, loadModule('react-dom').createPortal, ctx)))
        ctx.effect(() => installBrand(ctx, profile))
        ctx.effect(() => installRailToggle())
        ctx.effect(() => installSidebarIcons())
        ctx.effect(() => installPageNavigation(ctx))
        ctx.effect(() => installScheduleNote(profile))
        ctx.effect(() => installProcessDefault(ctx))
        ctx.effect(() => installSettingsGroups(ctx, profile))
        ctx.effect(() => installGeneralRows(ctx))
        ctx.effect(() => keepSettingsOpen(ctx))
        // 运行环境 shows this Mac's folders, so the cloud workbench drops it once the Profile says `host: cloud`
        // (registered at once so the desktop keeps its timing; settings then open on DSH's first section).
        ctx.effect(() => {
          let remove = ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section', id: 'fig-runtime', order: 5, label: () => t('main.runtime')
          }, RuntimeSection))
          const drop = () => { remove?.(); remove = undefined }
          void profile.ready.then(value => { if (value?.host === 'cloud') drop() })
          return drop
        })
        ctx.slots.inject('conversation.session.header.views.actions', () => ctx.slots.register(
          { name: 'conversation.session.header.views.actions', id: 'fig-session-actions', order: 100 }, SessionActionRows(ctx)
        ))
        ctx.slots.inject('settings.header', () => ctx.slots.register(
          { name: 'settings.header', priority: -100 }, SettingsHeader
        ))
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
          { name: 'sidebar.footer.action', id: 'fig-sidebar-settings', order: 100, locale: 'settings' },
          ({ t }) => h(SidebarSettings, { ctx, t })
        ))
        ctx.slots.inject('plugins.tab', () => ctx.slots.register({
          name: 'plugins.tab', id: 'fig-custom-plugins', order: 100, label: () => t('main.customPlugins')
        }, props => h(CustomPlugins, { ...props, ctx })))
        // 「协作版插件」 to its right, team Profiles only.
        ctx.effect(() => {
          let active = true, dispose
          void profile.ready.then(value => {
            if (!active || value?.edition !== 'team') return
            const TeamPlugins = teamPluginsTab(react, { Switch }, profile)
            dispose = ctx.slots.inject('plugins.tab', () => ctx.slots.register({
              name: 'plugins.tab', id: 'fig-team-plugins', order: 110, label: () => t('main.teamPlugins')
            }, () => h(TeamPlugins)))
          })
          return () => { active = false; dispose?.() }
        })
        // 「扩展插件」 to the right of 个人版插件: personal Profiles with an external plugin group (client-extension-plugins.js).
        ctx.effect(() => {
          let active = true, dispose, style
          void profile.ready.then(value => {
            const groups = extensionGroups(value?.plugins)
            if (!active || value?.edition === 'team' || !groups.length) return
            const ExtensionPlugins = extensionPluginsTab(react, { Switch }, profile)
            style = document.createElement('style')
            style.textContent = installedHideCss(extensionPackageNames(groups)) + extensionPluginsCss
            document.head.append(style)
            dispose = ctx.slots.inject('plugins.tab', () => ctx.slots.register({
              name: 'plugins.tab', id: 'fig-extension-plugins', order: 105, label: () => t('main.extensionPlugins')
            }, props => h(ExtensionPlugins, { ...props, ctx })))
          })
          return () => { active = false; dispose?.(); style?.remove() }
        })
        ctx.effect(() => {
          const style = document.createElement('style')
          style.textContent = customPluginsCss + teamPluginsCss + scheduleNoteCss
          document.head.append(style)
          return () => style.remove()
        })
        // First in <head>, as main's insertCSS was: a rule that ties with DSH's on specificity keeps losing to it, as
        // before the move (the settings title at 760px is one). DSH 0.2.2 declares no cascade layers to rank against.
        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.figPageCss = ''
          style.textContent = pageCss + sidebarNoticeCss
          document.head.prepend(style)
          return () => style.remove()
        })
        // Cloud and Windows have no traffic lights in the workbench content area. Windows' host mark is shell-bridge's.
        ctx.effect(() => {
          const style = document.createElement('style')
          style.textContent = captionlessCss
          document.head.prepend(style)
          let active = true, disposeCloud
          void profile.ready.then(value => {
            if (!active || value?.host !== 'cloud') return
            document.documentElement.setAttribute(pageAttributes.host, 'cloud')
            disposeCloud = installCloudPage(ctx, value)
          })
          return () => {
            active = false; style.remove(); disposeCloud?.()
            if (document.documentElement.getAttribute(pageAttributes.host) === 'cloud') document.documentElement.removeAttribute(pageAttributes.host)
          }
        })
        ctx.effect(() => extendMoreMenu(ctx))
        ctx.effect(() => limitLanguageMenu(ctx))
        ctx.effect(() => followLoginLanguage(ctx, profile))
        ctx.effect(() => remindOverlaps(ctx))
        ctx.effect(() => {
          globalThis[filePathAtGlobal] = filePathAt
          return () => { delete globalThis[filePathAtGlobal] }
        })
        ctx.effect(() => {
          const open = () => { delete globalThis[openSettingsRequestGlobal]; openSettings(ctx) }
          window.addEventListener(openSettingsEvent, open)
          // A Settings… request from before this listener existed (page-contract.ts).
          if (Date.now() - (globalThis[openSettingsRequestGlobal] ?? 0) < 10_000) open()
          return () => window.removeEventListener(openSettingsEvent, open)
        })
      }
    }
  }
})
