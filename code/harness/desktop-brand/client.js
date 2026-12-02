window.__ModuleLoader__.load({
  id: '@local/dsh-desktop-brand',
  factory(require) {
    const { createElement, useLayoutEffect, useRef } = require('react')
    const icon = __FIG_BRAND_ICON__
    const darkIcon = __FIG_BRAND_ICON_DARK__

    function renderMark({ src, size, className }, placement, ref) {
      return createElement('img', { src, width: size, height: size, className, ref, alt: '', 'data-fig-brand': placement })
    }

    // The title sits in the top bar, outside the sidebar: on the desktop the shell (app/main/window.css) owns its
    // traffic-light spacing and hides it while the sidebar is collapsed or the window is full screen; in the cloud
    // workbench fig-skin places it (client-cloud-css.js) and it reads Fig Cowork (Profile `host: cloud`, from figProfile).
    let product = 'Desktop'
    const titles = new Set()
    function setProduct(next) {
      product = next
      for (const span of titles) span.textContent = next
    }
    function DesktopTitle({ subscribeTheme, getTheme }) {
      useLayoutEffect(() => {
        const title = document.createElement('span')
        title.dataset.figProductTitle = ''
        const name = document.createElement('strong')
        // 「F i g」 with the 「i」 marked: the cloud workbench colors it as its brand row does (client-cloud-css.js).
        const letter = document.createElement('span')
        letter.dataset.figBrandLetter = ''
        letter.textContent = 'i'
        name.append('F', letter, 'g')
        const edition = document.createElement('span')
        edition.textContent = product
        titles.add(edition)
        title.append(name, document.createTextNode(' '), edition)
        let offTheme
        if (globalThis.__FIG_WINDOWS_WINDOW__ === true) {
          const mark = document.createElement('img')
          mark.width = 16; mark.height = 16; mark.alt = ''
          mark.dataset.figBrand = 'window-mark'
          const refresh = () => { mark.src = getTheme().active.colorScheme === 'dark' ? darkIcon : icon }
          refresh()
          offTheme = subscribeTheme(refresh)
          title.prepend(mark)
        }
        document.body.append(title)
        return () => { offTheme?.(); titles.delete(edition); title.remove() }
      }, [getTheme, subscribeTheme])
      return null
    }

    function WelcomeMark({ size, className, t, brandText, useTheme }) {
      const scheme = useTheme(snapshot => snapshot.active.colorScheme)
      const mark = useRef(/** @type {HTMLImageElement | null} */ (null))
      const variant = useRef(/** @type {number | null} */ (null))
      if (variant.current === null) variant.current = Math.random() < 0.5 ? 0 : 1

      useLayoutEffect(() => {
        // DSH exposes a mark slot but renders the headline itself.
        const titleGroup = mark.current?.closest('span')?.nextElementSibling
        if (titleGroup?.children.length !== 2) return

        const headline = titleGroup.firstElementChild
        if (!headline || headline.textContent !== t('hero.headline')) return
        let appliedHeadline
        const subtitle = document.createElement('span')
        subtitle.dataset.figWelcomeSubtitle = ''
        subtitle.textContent = brandText(`welcomeSubtitle${variant.current}`)
        titleGroup.append(subtitle)
        titleGroup.setAttribute('data-fig-welcome', String(variant.current))
        headline.setAttribute('data-fig-welcome-headline', '')

        const replaceHeadline = () => {
          const text = headline.firstChild
          if (!(text instanceof Text)) return
          if (text.data !== t('hero.headline') && text.data !== appliedHeadline) return
          appliedHeadline = brandText(`welcomeHeadline${variant.current}`)
          if (text.data !== appliedHeadline) text.data = appliedHeadline
        }

        replaceHeadline()
        const observer = new MutationObserver(replaceHeadline)
        observer.observe(headline, { childList: true, characterData: true, subtree: true })
        return () => {
          observer.disconnect()
          subtitle.remove()
          titleGroup.removeAttribute('data-fig-welcome')
          headline.removeAttribute('data-fig-welcome-headline')
          const text = headline.firstChild
          if (text instanceof Text && text.data === appliedHeadline) text.data = t('hero.headline')
        }
      }, [t, brandText])

      return renderMark({ src: scheme === 'dark' ? darkIcon : icon, size, className }, 'hero-mark', mark)
    }

    return {
      inject: ['slots', 'locale', 'theme'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('fig.brand', {
          zh: {
            welcomeHeadline0: '今天，从哪件事开始？',
            welcomeSubtitle0: '继续手头的项目，或开始一件新事。',
            welcomeHeadline1: '有个想法？一起试试。',
            welcomeSubtitle1: '从一个问题、一份材料或一个项目开始。'
          },
          en: {
            welcomeHeadline0: 'Where would you like to start today?',
            welcomeSubtitle0: 'Pick up a project, or start something new.',
            welcomeHeadline1: 'Have an idea? Let’s try it out.',
            welcomeSubtitle1: 'Start with a question, a document, or a project.'
          }
        }))
        const brandText = ctx.locale.bind('fig.brand')
        ctx.inject(['figProfile'], scope => {
          const update = () => setProduct(scope.figProfile.getSnapshot()?.host === 'cloud' ? 'Cowork' : 'Desktop')
          update()
          scope.effect(() => scope.figProfile.subscribe(update))
        })

        // Branding moves to the desktop title bar; neither sidebar slot draws a logo.
        ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register(
          { name: 'sidebar.brand.mark', priority: -100 },
          () => null
        ))
        const titleTheme = { getTheme: () => ctx.theme.getTheme(), subscribeTheme: listener => ctx.on('theme/change', listener) }
        ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register(
          { name: 'sidebar.brand.name', priority: -100, inject: () => titleTheme },
          DesktopTitle
        ))
        ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register(
          {
            name: 'conversation.hero.brand.mark',
            priority: -100,
            locale: 'conversation',
            inject: () => ({
              brandText,
              hooks: {
                theme: {
                  getSnapshot: () => ctx.theme.getTheme(),
                  subscribe: listener => ctx.on('theme/change', listener)
                }
              }
            })
          },
          WelcomeMark
        ))
      }
    }
  }
})
