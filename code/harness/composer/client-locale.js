import { pageLocale } from '../shared/page-locale.js'

// This plugin's page text in DSH's locale service (see shared/page-locale.js); en carries exactly zh's keys.

const zh = {
  'queue.stopEndsThisTurnQueued': '停止本轮，已排队消息保留，后续可能继续。'
}

/** @type {{ [K in keyof typeof zh]: string }} */
const en = {
  'queue.stopEndsThisTurnQueued': 'Stop ends this turn. Queued messages are kept and may run later.'
}

export const { t, install } = pageLocale('fig.composer', zh, en)
