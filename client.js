/**
 * dsh-deepsleep — browser half.
 *
 * One entry in the Session header's utilities: a moon button that opens the
 * sleep panel. From there the user exports the conversation, runs a sleep
 * cycle, and reads what the bank kept, what it merged, and what has faded to a
 * tag.
 *
 * The panel is a portal because the header clips its overflow; it is styled
 * with theme tokens only, so it follows light and dark themes.
 */
window.__ModuleLoader__.load({
  id: 'dsh-deepsleep',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement

    const BASE = '/plugins/dsh-deepsleep'
    const NS = 'deepsleep'

    const ZH = {
      trigger: '深度睡眠',
      triggerOne: '深度睡眠：{count} 条长期记忆',
      title: '深度睡眠',
      subtitle: '跨会话长期记忆',
      segmentLabel: '人格（鱼格）',
      segmentNone: '（不导入任何人格）',
      segmentUnbound: '本会话没有导入人格 —— 插件对它不产生任何影响。',
      segmentBound: '本会话已导入人格「{name}」，读到的是它梦醒后压缩过的记忆。',
      segmentNewPlaceholder: '新人格的名字',
      segmentCreate: '新建人格',
      renameSegment: '改名',
      renameSave: '保存',
      renameCancel: '取消',
      renamePlaceholder: '新的人格名字',
      importSegment: '导入到本会话',
      unimportSegment: '解除导入',
      close: '关闭',
      sleep: '开始做梦',
      sleeping: '做梦进行中…',
      brief: '生成醒来简报',
      briefing: '正在做梦整理…',
      briefTitle: '醒来简报 · {tokens} 字元',
      briefHint: '复制它，贴到新对话的第一条消息里，就能接着上次继续。',
      copyBrief: '复制简报',
      copied: '已复制',
      copyFailed: '复制失败，请手动选中',
      exportOnly: '导出对话',
      refresh: '刷新',
      running: '正在做梦整理，请稍候',
      phaseRead: '入梦：回看会话',
      phaseHarvest: '浅睡：萃取片段',
      phaseConsolidate: '深睡：合并重复',
      phaseWrite: 'REM：写入记忆',
      tabMemories: '记忆',
      tabTags: '标签',
      tabFaded: '遗忘',
      emptyMemories: '还没有记忆。点「开始做梦」整理已有会话。',
      emptyTags: '还没有标签。重复出现的内容合并后会生成标签。',
      emptyFaded: '还没有淡出的记忆。',
      active: '条活跃',
      faded: '条仅存标签',
      tags: '个标签',
      weight: '重要度',
      retention: '留存',
      hits: '被提到 {count} 次',
      pin: '置顶',
      forget: '淡出',
      pinned: '已置顶',
      fadedNote: '这些记忆只剩标签，正文已释放。',
      report: '本轮结果',
      reportSessions: '{count} 个会话',
      reportHarvest: '{count} 个片段',
      reportMerged: '合并 {count} 次重复',
      reportConsolidated: '提炼 {count} 条',
      reportArchived: '淡出 {count} 条',
      reportTokens: '{count} 词元',
      reportErrors: '提示',
      exported: '已导出 {count} 个文件',
      store: '记忆文件',
      unavailable: '记忆服务不可用。',
      modelOff: '未使用模型，仅做本地整理。',
      noRoute: '还没有模型路由：先发一条消息，或在本插件配置里指定 provider 与 model。',
      cycleNever: '尚未做过梦。',
      cycleLast: '上次做梦：{when}',
    }

    const EN = {
      trigger: 'Deep sleep',
      triggerOne: 'Deep sleep: {count} long-term memories',
      title: 'Deep sleep',
      subtitle: 'Cross-session long-term memory',
      segmentLabel: 'Persona (fish self)',
      segmentNone: '(import no persona)',
      segmentUnbound: 'This session imported no persona — the plugin has no effect on it.',
      segmentBound: 'This session imported persona "{name}"; it reads that persona\'s condensed memory.',
      segmentNewPlaceholder: 'New persona name',
      segmentCreate: 'New persona',
      renameSegment: 'Rename',
      renameSave: 'Save',
      renameCancel: 'Cancel',
      renamePlaceholder: 'New persona name',
      importSegment: 'Import into this session',
      unimportSegment: 'Unimport',
      close: 'Close',
      sleep: 'Start dreaming',
      sleeping: 'Dreaming…',
      brief: 'Build wake-up brief',
      briefing: 'Dreaming…',
      briefTitle: 'Wake-up brief · {tokens} tokens',
      briefHint: 'Copy this and paste it as the first message of a new conversation to pick the work back up.',
      copyBrief: 'Copy brief',
      copied: 'Copied',
      copyFailed: 'Copy failed — select it manually',
      exportOnly: 'Export chat',
      refresh: 'Refresh',
      running: 'Consolidating, please wait',
      phaseRead: 'Falling asleep: reviewing',
      phaseHarvest: 'Light sleep: harvesting',
      phaseConsolidate: 'Deep sleep: merging',
      phaseWrite: 'REM: writing memory',
      tabMemories: 'Memories',
      tabTags: 'Tags',
      tabFaded: 'Faded',
      emptyMemories: 'No memories yet. Press Start dreaming to consolidate your sessions.',
      emptyTags: 'No tags yet. A tag appears when repeated content is merged.',
      emptyFaded: 'Nothing has faded yet.',
      active: 'active',
      faded: 'tag-only',
      tags: 'tags',
      weight: 'Weight',
      retention: 'Retention',
      hits: 'Seen {count} times',
      pin: 'Pin',
      forget: 'Let it fade',
      pinned: 'Pinned',
      fadedNote: 'Only the tag remains; the body was released.',
      report: 'This cycle',
      reportSessions: '{count} sessions',
      reportHarvest: '{count} fragments',
      reportMerged: '{count} repeats merged',
      reportConsolidated: '{count} consolidated',
      reportArchived: '{count} faded',
      reportTokens: '{count} tokens',
      reportErrors: 'Notes',
      exported: 'Exported {count} files',
      store: 'Memory file',
      unavailable: 'The memory service is unavailable.',
      modelOff: 'No model was used; this was a local pass only.',
      noRoute: 'No model route yet: send one message first, or set a provider and model in this plugin’s config.',
      cycleNever: 'No sleep cycle has run yet.',
      cycleLast: 'Last dream: {when}',
    }

    const FALLBACK = ZH

    /**
     * Fill `{name}` placeholders in one template.
     * @param template - localized text.
     * @param params - values by placeholder name.
     * @returns the filled text.
     */
    function interpolate(template, params) {
      if (params === undefined) return template
      return template.replace(/\{(\w+)\}/gu, (match, name) => (
        params[name] === undefined ? match : String(params[name])
      ))
    }

    /* ---------------------------------------------------------------- */
    /* data                                                             */
    /* ---------------------------------------------------------------- */

    async function requestJson(path, options) {
      const response = await fetch(`${BASE}${path}`, {
        credentials: 'same-origin',
        headers: options?.body === undefined ? undefined : { 'content-type': 'application/json' },
        ...options,
      })
      const text = await response.text()
      let value
      try {
        value = text === '' ? {} : JSON.parse(text)
      } catch {
        throw new Error(text.slice(0, 200) || `HTTP ${String(response.status)}`)
      }
      if (!response.ok) throw new Error(String(value?.error ?? `HTTP ${String(response.status)}`))
      return value
    }

    const api = {
      state: (sessionId) => requestJson(`/state${sessionId === undefined ? '' : `?sessionId=${encodeURIComponent(sessionId)}`}`),
      sleep: (sessionId, segment) => requestJson('/sleep', {
        method: 'POST',
        body: JSON.stringify({ sessionId, segment, export: true }),
      }),
      exportSession: (sessionId, segment) => requestJson('/export', {
        method: 'POST',
        body: JSON.stringify({ sessionId, segment }),
      }),
      brief: (segment, tokens) => requestJson('/brief', {
        method: 'POST',
        body: JSON.stringify({ segment, ...(tokens === undefined ? {} : { tokens }) }),
      }),
      forget: (id, segment) => requestJson('/forget', { method: 'POST', body: JSON.stringify({ id, segment }) }),
      pin: (id, segment) => requestJson('/pin', { method: 'POST', body: JSON.stringify({ id, segment }) }),
      segments: () => requestJson('/segments'),
      segmentOp: (op, payload) => requestJson('/segments', {
        method: 'POST',
        body: JSON.stringify({ op, ...payload }),
      }),
    }

    /**
     * Put text on the clipboard, falling back to a hidden textarea when the
     * async clipboard API is unavailable (it needs a secure context).
     */
    async function copyText(text) {
      try {
        if (navigator.clipboard?.writeText !== undefined) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {
        // fall through to the legacy path
      }
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.append(area)
        area.select()
        const ok = document.execCommand('copy')
        area.remove()
        return ok
      } catch {
        return false
      }
    }

    /* ---------------------------------------------------------------- */
    /* icons                                                            */
    /* ---------------------------------------------------------------- */

    function MoonIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true,
      },
      h('path', {
        d: 'M20.4 14.6A8.6 8.6 0 0 1 9.4 3.6a8.6 8.6 0 1 0 11 11Z',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round',
      }),
      h('circle', { cx: 17.4, cy: 6.2, r: 1.05, fill: 'currentColor' }))
    }

    /* ---------------------------------------------------------------- */
    /* styles                                                           */
    /* ---------------------------------------------------------------- */

    const CSS = `
.ds-root { position: relative; display: inline-flex; }
.ds-trigger {
  display: inline-flex; flex: none; align-items: center; justify-content: center; gap: 4px;
  height: 28px; min-width: 28px; padding: 0 7px; border: 0; border-radius: 28px;
  background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer;
  font: inherit; font-size: 11px; line-height: 1;
}
.ds-trigger:focus-visible { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover); outline: none; }
.ds-trigger[data-open='true'] { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
@media (hover: hover) { .ds-trigger:hover { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover); } }
.ds-badge { font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-tertiary); }
.ds-trigger[data-awake='true'] .ds-badge { color: var(--dsw-alias-brand-primary); }

.ds-panel {
  position: fixed; z-index: 1000; box-sizing: border-box;
  display: flex; flex-direction: column; width: 392px; max-width: calc(100vw - 24px);
  max-height: min(560px, calc(100vh - 96px)); overflow: hidden;
  border-radius: 16px; background: var(--dsw-specific-menu);
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  box-shadow: var(--dsw-elevation-prominent);
  color: var(--dsw-alias-label-primary); font-size: 13px;
}
.ds-head { display: flex; align-items: flex-start; gap: 10px; padding: 14px 14px 10px; }
.ds-head-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.ds-title { font-size: 14px; font-weight: 600; line-height: 20px; }
.ds-subtitle { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.ds-close {
  display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; flex: none;
  border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer;
}
@media (hover: hover) { .ds-close:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); } }
.ds-actions { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 14px 10px; }

.ds-seg { padding: 0 14px 8px; display: flex; flex-direction: column; gap: 6px; }
.ds-seg-line { display: flex; align-items: center; gap: 8px; }
.ds-seg-label { font-size: 11.5px; color: var(--dsw-alias-label-tertiary); flex: none; }
.ds-seg-select {
  flex: 1; min-width: 0; height: 26px; padding: 0 6px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 12px; cursor: pointer;
}
.ds-seg-hint { font-size: 10.5px; line-height: 15px; color: var(--dsw-alias-label-tertiary); }
.ds-seg-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.ds-seg-rename { display: flex; align-items: center; gap: 5px; }
.ds-btn-small { height: 24px; padding: 0 8px; font-size: 11px; }
.ds-seg-input {
  flex: 1; min-width: 80px; height: 24px; padding: 0 7px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 11px;
}
.ds-seg-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.ds-btn {
  display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 11px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: transparent;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; cursor: pointer;
}
@media (hover: hover) { .ds-btn:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.ds-btn[disabled] { opacity: .55; cursor: default; }
.ds-btn-primary { border-color: transparent; background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }
@media (hover: hover) { .ds-btn-primary:hover { background: var(--dsw-alias-brand-primary); filter: brightness(1.06); } }

.ds-progress { padding: 0 14px 10px; display: flex; flex-direction: column; gap: 6px; }.ds-bar { position: relative; height: 4px; border-radius: 4px; background: var(--dsw-alias-interactive-bg-hover); overflow: hidden; }
.ds-bar-fill { position: absolute; inset: 0 auto 0 0; border-radius: 4px; background: var(--dsw-alias-brand-primary); transition: width 320ms ease; }
.ds-phase { font-size: 11px; color: var(--dsw-alias-label-tertiary); display: flex; justify-content: space-between; gap: 8px; }

.ds-counts { display: flex; gap: 14px; padding: 0 14px 10px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.ds-counts b { color: var(--dsw-alias-label-primary); font-weight: 600; font-variant-numeric: tabular-nums; }

.ds-tabs { display: flex; gap: 2px; padding: 0 10px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.ds-tab {
  padding: 7px 10px; border: 0; border-bottom: 2px solid transparent; background: transparent;
  color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 12px; cursor: pointer;
}
.ds-tab[data-active='true'] { color: var(--dsw-alias-label-primary); border-bottom-color: var(--dsw-alias-brand-primary); }

.ds-body { flex: 1; min-height: 80px; overflow: auto; padding: 8px;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2); }
.ds-row { display: flex; flex-direction: column; gap: 4px; padding: 9px 10px; border-radius: 10px; }
@media (hover: hover) { .ds-row:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.ds-row-head { display: flex; align-items: baseline; gap: 6px; }
.ds-row-title { flex: 1; min-width: 0; font-size: 12.5px; line-height: 17px; overflow-wrap: anywhere; }
.ds-row-body { font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.ds-row-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 10px; color: var(--dsw-alias-label-tertiary); }
.ds-meter { display: inline-flex; align-items: center; gap: 4px; }
.ds-meter-track { width: 44px; height: 3px; border-radius: 3px; background: var(--dsw-alias-interactive-bg-hover); overflow: hidden; }
.ds-meter-fill { height: 100%; border-radius: 3px; background: var(--dsw-alias-brand-primary); }
.ds-row-actions { display: flex; gap: 4px; margin-left: auto; }
.ds-icon-btn {
  display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px;
  border: 0; border-radius: 5px; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; font-size: 11px;
}
@media (hover: hover) { .ds-icon-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); } }
.ds-chip {
  display: inline-flex; align-items: center; height: 16px; padding: 0 6px; border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary);
  font-size: 10px; line-height: 1;
}
.ds-pinned { color: var(--dsw-alias-brand-primary); }
.ds-empty { padding: 26px 14px; text-align: center; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.ds-note { padding: 0 14px 10px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.ds-alert { margin: 0 14px 10px; padding: 7px 9px; border-radius: 8px; font-size: 11px; line-height: 16px;
  background: var(--dsw-alias-state-warn-tertiary); color: var(--dsw-alias-state-warn-label); }
.ds-foot { padding: 8px 14px 12px; border-top: 1px solid var(--dsw-alias-border-l1); font-size: 10px; color: var(--dsw-alias-label-tertiary);
  display: flex; flex-direction: column; gap: 3px; }
.ds-report { display: flex; flex-wrap: wrap; gap: 8px; padding: 0 14px 10px; font-size: 10.5px; color: var(--dsw-alias-label-secondary); }

.ds-btn-brief { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
@media (hover: hover) { .ds-btn-brief:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.ds-btn-copied { border-color: transparent; background: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary)); color: var(--dsw-alias-bg-base); }
.ds-brief {
  margin: 0 14px 10px; border-radius: 10px; overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-base);
  display: flex; flex-direction: column; min-height: 0; max-height: 260px;
}
.ds-brief-head { display: flex; align-items: center; gap: 6px; padding: 6px 8px 6px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-interactive-bg-hover); }
.ds-brief-title { flex: 1; min-width: 0; font-size: 11.5px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.ds-brief-hint { padding: 5px 10px 0; font-size: 10.5px; line-height: 15px; color: var(--dsw-alias-label-tertiary); }
.ds-brief-body {
  margin: 0; padding: 8px 10px 10px; overflow: auto; min-height: 0;
  font-family: var(--dsh-font-family-mono, ui-monospace, monospace); font-size: 11px; line-height: 17px;
  color: var(--dsw-alias-label-primary); white-space: pre-wrap; overflow-wrap: anywhere;
  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.ds-tagrow { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-radius: 8px; font-size: 12px; }
@media (hover: hover) { .ds-tagrow:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.ds-tagname { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.ds-tagsub { font-size: 10px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
`

    function StyleSheet() {
      return h('style', { 'data-plugin': 'dsh-deepsleep' }, CSS)
    }

    /* ---------------------------------------------------------------- */
    /* panel                                                            */
    /* ---------------------------------------------------------------- */

    const PHASES = ['phaseRead', 'phaseHarvest', 'phaseConsolidate', 'phaseWrite']

    function formatTime(value, t) {
      if (value === undefined || value === null) return t('cycleNever')
      try {
        return new Date(value).toLocaleString()
      } catch {
        return String(value)
      }
    }

    function SleepPanel({ sessionId, t, onClose, anchor }) {
      const [tab, setTab] = React.useState('memories')
      const [state, setState] = React.useState(undefined)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [progress, setProgress] = React.useState(0)
      const [report, setReport] = React.useState(undefined)
      const [exported, setExported] = React.useState(0)
      const [brief, setBrief] = React.useState(undefined)
      const [briefBusy, setBriefBusy] = React.useState(false)
      const [copied, setCopied] = React.useState('')
      /** The segment the panel is inspecting. Null means "this session's own". */
      const [viewSegment, setViewSegment] = React.useState(null)
      /** Where the next cycle should land, chosen before or after running it. */
      const [sleepTarget, setSleepTarget] = React.useState('')
      const [segmentDraft, setSegmentDraft] = React.useState('')
      const [renaming, setRenaming] = React.useState(false)
      const [renameDraft, setRenameDraft] = React.useState('')
      const [segmentOp, setSegmentOp] = React.useState(false)
      const mounted = React.useRef(true)

      React.useEffect(() => () => { mounted.current = false }, [])

      const refresh = React.useCallback(async () => {
        try {
          const next = await api.state(sessionId)
          if (mounted.current) {
            setState(next)
            setError('')
          }
        } catch (failure) {
          if (mounted.current) setError(failure instanceof Error ? failure.message : t('unavailable'))
        }
      }, [t, sessionId])

      React.useEffect(() => { void refresh() }, [refresh])

      // The panel keeps its own view target so the user can browse a segment
      // before importing it. Re-reading follows whichever target is active.
      const segments = state?.segments ?? []
      const boundSegment = state?.bound ?? null
      const activeSegment = viewSegment ?? boundSegment ?? segments[0]?.id ?? null
      const activeName = segments.find(row => row.id === activeSegment)?.name ?? ''

      const reloadFor = React.useCallback(async (segmentId) => {
        try {
          const next = await api.state(sessionId)
          if (mounted.current) {
            setState(next)
            setViewSegment(segmentId ?? null)
          }
        } catch (failure) {
          if (mounted.current) setError(failure instanceof Error ? failure.message : t('unavailable'))
        }
      }, [sessionId])

      // The sleep request is one round trip, so the bar is driven by elapsed
      // time against the phase boundaries of a real cycle: read, harvest,
      // consolidate (the slow one), write.
      React.useEffect(() => {
        if (!busy) return undefined
        const startedAt = Date.now()
        const timer = setInterval(() => {
          const seconds = (Date.now() - startedAt) / 1000
          const estimate = 9
          const ratio = 1 - Math.exp(-seconds / estimate)
          setProgress(Math.min(0.96, ratio))
        }, 220)
        return () => { clearInterval(timer) }
      }, [busy])

      const phaseIndex = progress < 0.2 ? 0 : progress < 0.42 ? 1 : progress < 0.82 ? 2 : 3

      const runSleep = async () => {
        setBusy(true)
        setError('')
        setReport(undefined)
        setProgress(0.03)
        try {
          const result = await api.sleep(sessionId, sleepTarget === '' ? undefined : sleepTarget)
          if (!mounted.current) return
          setProgress(1)
          setReport(result)
          setExported(Array.isArray(result?.exported) ? result.exported.length : 0)
          if (typeof result?.segmentId === 'string') setViewSegment(result.segmentId)
          await refresh()
        } catch (failure) {
          if (mounted.current) setError(failure instanceof Error ? failure.message : t('unavailable'))
        } finally {
          if (mounted.current) setBusy(false)
        }
      }

      /** Create a segment from the draft name, then target it for the next cycle. */
      const createSegmentFromDraft = async () => {
        if (segmentOp) return
        setSegmentOp(true)
        setError('')
        try {
          const result = await api.segmentOp('create', { name: segmentDraft.trim() })
          if (!mounted.current) return
          setSegmentDraft('')
          setSleepTarget(result?.segment?.id ?? '')
          setRenaming(false)
          setRenameDraft('')
          await reloadFor(result?.segment?.id ?? null)
        } catch (failure) {
          if (mounted.current) setError(failure instanceof Error ? failure.message : t('unavailable'))
        } finally {
          if (mounted.current) setSegmentOp(false)
        }
      }

      /** Open the inline editor for the persona currently selected in the panel. */
      const startRename = () => {
        if (activeSegment === null) return
        setError('')
        setRenameDraft(activeName)
        setRenaming(true)
      }

      const cancelRename = () => {
        setRenaming(false)
        setRenameDraft('')
      }

      const saveRename = async () => {
        if (segmentOp || activeSegment === null || !renaming) return
        const next = renameDraft.trim()
        if (next === '' || next === activeName) return
        setSegmentOp(true)
        setError('')
        try {
          await api.segmentOp('update', { id: activeSegment, name: next })
          if (!mounted.current) return
          setRenaming(false)
          setRenameDraft('')
          await reloadFor(activeSegment)
        } catch (failure) {
          if (mounted.current) setError(failure instanceof Error ? failure.message : t('unavailable'))
        } finally {
          if (mounted.current) setSegmentOp(false)
        }
      }

      /** Bind this session to a segment; that is what makes its memory visible. */
      const importSegment = async (id) => {
        if (segmentOp) return
        setSegmentOp(true)
        setError('')
        try {
          await api.segmentOp('bind', { id, sessionId })
          if (!mounted.current) return
          await reloadFor(id)
        } catch (failure) {
          if (mounted.current) setError(failure instanceof Error ? failure.message : t('unavailable'))
        } finally {
          if (mounted.current) setSegmentOp(false)
        }
      }

      const unimportSegment = async () => {
        if (segmentOp) return
        setSegmentOp(true)
        setError('')
        try {
          await api.segmentOp('unbind', { sessionId })
          if (!mounted.current) return
          await reloadFor(null)
        } catch (failure) {
          if (mounted.current) setError(failure instanceof Error ? failure.message : t('unavailable'))
        } finally {
          if (mounted.current) setSegmentOp(false)
        }
      }

      const runExport = async () => {
        setBusy(true)
        setError('')
        try {
          const result = await api.exportSession(sessionId, activeSegment ?? undefined)
          if (!mounted.current) return
          setExported(Array.isArray(result?.written) ? result.written.length : 0)
          await refresh()
        } catch (failure) {
          if (mounted.current) setError(failure instanceof Error ? failure.message : t('unavailable'))
        } finally {
          if (mounted.current) setBusy(false)
        }
      }

      const runBrief = async () => {
        setBriefBusy(true)
        setError('')
        try {
          const result = await api.brief(activeSegment ?? undefined)
          if (!mounted.current) return
          setBrief(result)
        } catch (failure) {
          if (mounted.current) setError(failure instanceof Error ? failure.message : t('unavailable'))
        } finally {
          if (mounted.current) setBriefBusy(false)
        }
      }

      const copyBrief = async () => {
        if (brief?.text === undefined) return
        const ok = await copyText(brief.text)
        if (!mounted.current) return
        setCopied(ok ? 'ok' : 'fail')
        setTimeout(() => { if (mounted.current) setCopied('') }, 2200)
      }

      const act = async (fn, id) => {
        try {
          await fn(id, activeSegment ?? undefined)
          await refresh()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : t('unavailable'))
        }
      }

      const counts = state?.counts ?? { active: 0, archived: 0, tags: 0 }
      const memories = state?.memories ?? []
      const tags = state?.tags ?? []
      const faded = state?.faded ?? []

      const header = h('div', { className: 'ds-head' },
        h('div', { className: 'ds-head-text' },
          h('span', { className: 'ds-title' }, t('title')),
          h('span', { className: 'ds-subtitle' },
            state === undefined ? t('subtitle') : t('cycleLast', { when: formatTime(state.lastCycle?.at, t) }))),
        h('button', {
          type: 'button', className: 'ds-close', 'aria-label': t('close'), onClick: onClose,
        }, '✕'))

      /* Segment bar: what this session reads, and where a cycle lands. */
      const renameRow = renaming
        ? h('div', { className: 'ds-seg-rename' },
          h('input', {
            type: 'text',
            className: 'ds-seg-input',
            placeholder: t('renamePlaceholder'),
            value: renameDraft,
            maxLength: 80,
            autoFocus: true,
            onChange: (event) => { setRenameDraft(event.target.value) },
            onKeyDown: (event) => {
              if (event.key === 'Enter') { event.preventDefault(); void saveRename() }
              if (event.key === 'Escape') { event.preventDefault(); cancelRename() }
            },
          }),
          h('button', {
            type: 'button',
            className: 'ds-btn ds-btn-small',
            disabled: segmentOp || renameDraft.trim() === '' || renameDraft.trim() === activeName,
            onClick: () => { void saveRename() },
          }, t('renameSave')),
          h('button', {
            type: 'button',
            className: 'ds-btn ds-btn-small',
            disabled: segmentOp,
            onClick: cancelRename,
          }, t('renameCancel')))
        : null

      const segmentRow = h('div', { className: 'ds-seg' },
        h('div', { className: 'ds-seg-line' },
          h('span', { className: 'ds-seg-label' }, t('segmentLabel')),
          h('select', {
            className: 'ds-seg-select',
            value: activeSegment ?? '',
            onChange: (event) => {
              const next = event.target.value
              setViewSegment(next === '' ? null : next)
              setSleepTarget(next)
              setRenaming(false)
              setRenameDraft('')
            },
          },
            h('option', { value: '' }, t('segmentNone')),
            segments.map(row => h('option', { key: row.id, value: row.id },
              `${row.name}${row.id === boundSegment ? ' ✓' : ''}`)))),
        h('div', { className: 'ds-seg-hint' },
          boundSegment === null
            ? t('segmentUnbound')
            : t('segmentBound', { name: segments.find(row => row.id === boundSegment)?.name ?? boundSegment })),
        h('div', { className: 'ds-seg-actions' },
          h('button', {
            type: 'button',
            className: 'ds-btn ds-btn-small',
            disabled: segmentOp || activeSegment === null || activeSegment === boundSegment,
            onClick: () => { if (activeSegment !== null) void importSegment(activeSegment) },
          }, t('importSegment')),
          h('button', {
            type: 'button',
            className: 'ds-btn ds-btn-small',
            disabled: segmentOp || boundSegment === null,
            onClick: () => { void unimportSegment() },
          }, t('unimportSegment')),
          h('button', {
            type: 'button',
            className: 'ds-btn ds-btn-small',
            disabled: segmentOp || activeSegment === null || renaming,
            onClick: startRename,
          }, t('renameSegment')),
          h('input', {
            type: 'text',
            className: 'ds-seg-input',
            placeholder: t('segmentNewPlaceholder'),
            value: segmentDraft,
            onChange: (event) => { setSegmentDraft(event.target.value) },
            onKeyDown: (event) => {
              if (event.key === 'Enter' && segmentDraft.trim() !== '') { event.preventDefault(); void createSegmentFromDraft() }
            },
          }),
          h('button', {
            type: 'button',
            className: 'ds-btn ds-btn-small',
            disabled: segmentOp || segmentDraft.trim() === '',
            onClick: () => { void createSegmentFromDraft() },
          }, t('segmentCreate'))),
        renameRow)

      const actions = h('div', { className: 'ds-actions' },
        h('button', {
          type: 'button',
          className: 'ds-btn ds-btn-primary',
          disabled: busy || state === undefined,
          onClick: () => { void runSleep() },
        }, h(MoonIcon, { size: 13 }), busy ? t('sleeping') : t('sleep')),
        h('button', {
          type: 'button', className: 'ds-btn ds-btn-brief', disabled: briefBusy || state === undefined,
          onClick: () => { void runBrief() },
        }, briefBusy ? t('briefing') : t('brief')),
        h('button', {
          type: 'button', className: 'ds-btn', disabled: busy || state === undefined,
          onClick: () => { void runExport() },
        }, t('exportOnly')),
        h('button', {
          type: 'button', className: 'ds-btn', disabled: busy,
          onClick: () => { void refresh() },
        }, t('refresh')))

      // The brief is the thing the user carries out of this panel, so it gets its
      // own block with one copy button rather than living behind a tab.
      const briefBlock = brief === undefined ? null : h('div', { className: 'ds-brief' },
        h('div', { className: 'ds-brief-head' },
          h('span', { className: 'ds-brief-title' },
            t('briefTitle', { tokens: brief.tokens ?? 0 })),
          h('button', {
            type: 'button',
            className: copied === 'ok' ? 'ds-btn ds-btn-copied' : 'ds-btn',
            onClick: () => { void copyBrief() },
          }, copied === 'ok' ? t('copied') : copied === 'fail' ? t('copyFailed') : t('copyBrief')),
          h('button', {
            type: 'button', className: 'ds-icon-btn', title: t('close'), 'aria-label': t('close'),
            onClick: () => { setBrief(undefined); setCopied('') },
          }, '✕')),
        h('div', { className: 'ds-brief-hint' }, t('briefHint')),
        h('pre', { className: 'ds-brief-body' }, brief.text))

      const progressBlock = busy
        ? h('div', { className: 'ds-progress' },
          h('div', { className: 'ds-bar' },
            h('div', { className: 'ds-bar-fill', style: { width: `${String(Math.round(progress * 100))}%` } })),
          h('div', { className: 'ds-phase' },
            h('span', null, t(PHASES[phaseIndex])),
            h('span', null, t('running'))))
        : null

      const alerts = []
      if (error !== '') alerts.push(h('div', { className: 'ds-alert', role: 'alert' }, error))
      if (state !== undefined && state.llm === false) alerts.push(h('div', { className: 'ds-note' }, t('modelOff')))
      if (state !== undefined && state.llm !== false && state.route === null && state.settings?.useModel !== false) {
        alerts.push(h('div', { className: 'ds-note' }, t('noRoute')))
      }

      const countsRow = h('div', { className: 'ds-counts' },
        h('span', null, h('b', null, String(counts.active)), ` ${t('active')}`),
        h('span', null, h('b', null, String(counts.archived)), ` ${t('faded')}`),
        h('span', null, h('b', null, String(counts.tags)), ` ${t('tags')}`))

      const reportRow = report === undefined ? null : h('div', { className: 'ds-report' },
        h('span', null, t('reportSessions', { count: report.sessions?.length ?? 0 })),
        h('span', null, t('reportHarvest', { count: report.harvested ?? 0 })),
        h('span', null, t('reportMerged', { count: report.merged ?? 0 })),
        h('span', null, t('reportConsolidated', { count: report.consolidated ?? 0 })),
        h('span', null, t('reportArchived', { count: report.archived ?? 0 })),
        (report.tokens ?? 0) > 0 ? h('span', null, t('reportTokens', { count: report.tokens })) : null)

      const tabs = h('div', { className: 'ds-tabs', role: 'tablist' },
        ['memories', 'tags', 'faded'].map(key => h('button', {
          key,
          type: 'button',
          role: 'tab',
          className: 'ds-tab',
          'data-active': String(tab === key),
          'aria-selected': tab === key,
          onClick: () => { setTab(key) },
        }, t(key === 'memories' ? 'tabMemories' : key === 'tags' ? 'tabTags' : 'tabFaded'))))

      const memoryRows = memories.length === 0
        ? h('div', { className: 'ds-empty' }, t('emptyMemories'))
        : memories.map(memory => h('div', { key: memory.id, className: 'ds-row' },
          h('div', { className: 'ds-row-head' },
            h('span', { className: 'ds-row-title' }, memory.title),
            h('span', { className: 'ds-row-actions' },
              h('button', {
                type: 'button',
                className: memory.pinned ? 'ds-icon-btn ds-pinned' : 'ds-icon-btn',
                title: memory.pinned ? t('pinned') : t('pin'),
                'aria-label': t('pin'),
                onClick: () => { void act(api.pin, memory.id) },
              }, '⌖'),
              h('button', {
                type: 'button', className: 'ds-icon-btn', title: t('forget'), 'aria-label': t('forget'),
                onClick: () => { void act(api.forget, memory.id) },
              }, '⌫'))),
          memory.body === '' ? null : h('div', { className: 'ds-row-body' }, memory.body),
          h('div', { className: 'ds-row-meta' },
            (memory.tags ?? []).slice(0, 4).map(tag => h('span', { key: tag, className: 'ds-chip' }, tag)),
            h('span', { className: 'ds-meter' },
              h('span', null, `${t('retention')} ${String(Math.round((memory.retention ?? 0) * 100))}%`),
              h('span', { className: 'ds-meter-track' },
                h('span', {
                  className: 'ds-meter-fill',
                  style: { width: `${String(Math.max(2, Math.round((memory.retention ?? 0) * 100)))}%` },
                }))),
            h('span', null, t('hits', { count: memory.hits ?? 1 })),
            h('span', null, memory.age))))

      const tagRows = tags.length === 0
        ? h('div', { className: 'ds-empty' }, t('emptyTags'))
        : tags.map(row => h('div', { key: row.tag, className: 'ds-tagrow' },
          h('span', { className: 'ds-chip' }, row.tag),
          h('span', { className: 'ds-tagsub' },
            `${String(row.count)} · ${String(Math.round((row.retention ?? 0) * 100))}%${row.archived > 0 ? ` · ${String(row.archived)} ${t('faded')}` : ''}`)))

      const fadedRows = faded.length === 0
        ? h('div', { className: 'ds-empty' }, t('emptyFaded'))
        : [h('div', { key: 'note', className: 'ds-note' }, t('fadedNote')),
          ...faded.map(row => h('div', { key: row.id, className: 'ds-tagrow' },
            h('span', { className: 'ds-tagname' }, row.title),
            h('span', { className: 'ds-tagsub' }, (row.tags ?? []).slice(0, 3).join(', ')),
            h('span', { className: 'ds-tagsub' }, row.age)))]

      const body = h('div', { className: 'ds-body', role: 'tabpanel' },
        tab === 'memories' ? memoryRows : tab === 'tags' ? tagRows : fadedRows)

      const foot = h('div', { className: 'ds-foot' },
        h('span', null, `${t('store')}: ${String(state?.store ?? '—')}`),
        exported > 0 ? h('span', null, t('exported', { count: exported })) : null)

      const style = {}
      if (anchor !== undefined) {
        const width = 392
        const right = Math.max(12, Math.min(window.innerWidth - width - 12, anchor.right - width))
        const top = anchor.bottom + 6
        style.right = `${String(Math.max(12, window.innerWidth - right - width))}px`
        style.top = `${String(Math.min(top, Math.max(12, window.innerHeight - 200)))}px`
        style.left = 'auto'
      } else {
        style.top = '64px'
        style.right = '16px'
      }

      return createPortal(h('div', {
        className: 'ds-panel',
        role: 'dialog',
        'aria-modal': 'false',
        'aria-label': t('title'),
        style,
        onKeyDown: (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
          }
        },
      }, header, segmentRow, actions, briefBlock, progressBlock, countsRow, reportRow, alerts, tabs, body, foot), document.body)
    }

    /* ---------------------------------------------------------------- */
    /* entry                                                            */
    /* ---------------------------------------------------------------- */

    function DeepSleepAction(props) {
      const { sessionId, t } = props
      const [open, setOpen] = React.useState(false)
      const [count, setCount] = React.useState(undefined)
      const triggerRef = React.useRef(null)
      const rootRef = React.useRef(null)
      const [anchor, setAnchor] = React.useState(undefined)

      // A cheap count read keeps the chip informative without opening the panel.
      React.useEffect(() => {
        let alive = true
        const read = async () => {
          try {
            const value = await api.state()
            if (alive) setCount(value?.counts?.active ?? 0)
          } catch {
            if (alive) setCount(undefined)
          }
        }
        void read()
        const timer = setInterval(() => { void read() }, 120_000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])

      React.useEffect(() => {
        if (!open) return undefined
        const onPointer = (event) => {
          const node = event.target
          if (rootRef.current?.contains(node)) return
          if (node instanceof Element && node.closest('.ds-panel') !== null) return
          setOpen(false)
        }
        document.addEventListener('pointerdown', onPointer, true)
        return () => { document.removeEventListener('pointerdown', onPointer, true) }
      }, [open])

      const toggle = () => {
        if (!open && triggerRef.current !== null) setAnchor(triggerRef.current.getBoundingClientRect())
        setOpen(current => !current)
      }

      const label = count === undefined ? t('trigger') : t('triggerOne', { count })

      return h('div', { ref: rootRef, className: 'ds-root' },
        h(StyleSheet),
        h('button', {
          ref: triggerRef,
          type: 'button',
          className: 'ds-trigger',
          'data-open': String(open),
          'data-awake': String(open),
          'aria-label': label,
          'aria-expanded': open,
          title: label,
          onClick: toggle,
        },
        h(MoonIcon, { size: 15 }),
        count === undefined || count === 0 ? null : h('span', { className: 'ds-badge' }, String(count))),
        open
          ? h(SleepPanel, { sessionId, t, anchor, onClose: () => { setOpen(false) } })
          : null)
    }

    /* ---------------------------------------------------------------- */
    /* plugin                                                           */
    /* ---------------------------------------------------------------- */

    function apply(ctx) {
      let t = (key, params) => interpolate(FALLBACK[key] ?? key, params)
      const locale = ctx.get('locale')
      if (locale !== undefined) {
        try {
          ctx.effect(() => locale.register(NS, { zh: ZH, en: EN }), 'dsh-deepsleep: dictionaries')
          const bound = locale.bind(NS)
          t = (key, params) => {
            const value = bound(key, params)
            // The bound translator answers with the key itself when a locale has
            // no entry, so the local dictionary is the safety net.
            if (value === undefined || value === key) return interpolate(FALLBACK[key] ?? key, params)
            return value
          }
        } catch {
          t = (key, params) => interpolate(FALLBACK[key] ?? key, params)
        }
      }

      ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'deepsleep',
        order: 40,
        label: () => t('trigger'),
        inject: () => ({ t }),
      }, DeepSleepAction))
    }

    return { inject: ['slots'], apply, name: 'dsh-deepsleep' }
  },
})
