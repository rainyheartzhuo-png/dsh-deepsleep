/**
 * The handoff ledger: what a person needs to pick the work back up tomorrow.
 *
 * Facts answer "what is true"; a ledger answers "where were we and what happens
 * next". They are different questions and need different storage, because a fact
 * that is still true stays useful forever while a handoff goes stale the moment
 * the next step is taken.
 *
 * The shape is fixed on purpose. Four sections, matched literally, because a
 * free-form summary drifts: one night it is a status paragraph, the next it is
 * three bullet points, and neither tells the reader what to do first. A fixed
 * shape also makes the "is this worth injecting" decision mechanical instead of
 * a judgement call at assembly time.
 */

/** The four sections every ledger carries, in reading order. */
export const LEDGER_SECTIONS = ['goal', 'done', 'blocked', 'next']

/** Placeholder text that means "the writer did not actually fill this in". */
const PLACEHOLDERS = new Set([
  'todo', 'tbd', 'n/a', 'na', 'none', 'null', 'undefined', '-', '—', '…', '...',
  '待补充', '待定', '暂无', '无', '略', '同上', '同前', '略过',
])

/** A ledger older than this is history, not a handoff. */
export const LEDGER_STALE_DAYS = 14

/** Minimum characters in a section body for it to count as filled. */
const MIN_SECTION_CHARS = 4

/**
 * Read one ledger from a model reply or a hand-written document.
 *
 * Accepts both `## goal` headings and `goal:` labels so the same parser serves
 * the model pass and a file the user edits by hand.
 * @param text - the ledger document.
 * @returns `{ goal, done, blocked, next }` with only the filled sections, or undefined.
 */
export function parseLedger(text) {
  const source = String(text ?? '').replace(/\r\n?/gu, '\n')
  if (source.trim() === '') return undefined
  const found = {}
  // Split on either `## goal` or `goal:` at the start of a line.
  const pattern = /^[ \t]*(?:#{1,4}[ \t]*)?([a-zA-Z]+|目标|已完成|卡住|下一步)[ \t]*[:：]?[ \t]*$/gmu
  const markers = []
  for (const match of source.matchAll(pattern)) {
    const name = normalizeSectionName(match[1])
    if (name === undefined) continue
    markers.push({ name, start: match.index, end: match.index + match[0].length })
  }
  for (let index = 0; index < markers.length; index += 1) {
    const marker = markers[index]
    const next = markers[index + 1]
    const body = source.slice(marker.end, next === undefined ? source.length : next.start).trim()
    if (body === '') continue
    found[marker.name] = body.slice(0, 1200)
  }
  if (Object.keys(found).length === 0) return undefined
  return found
}

/**
 * Map a section heading to its canonical name.
 * @param raw - the heading text as written.
 * @returns the canonical name, or undefined for an unrelated heading.
 */
function normalizeSectionName(raw) {
  const value = String(raw ?? '').trim().toLowerCase()
  if (value === 'goal' || value === 'objective' || value === '目标') return 'goal'
  if (value === 'done' || value === 'progress' || value === 'completed' || value === '已完成' || value === '进展') return 'done'
  if (value === 'blocked' || value === 'blockers' || value === 'failed' || value === '卡住' || value === '阻塞') return 'blocked'
  if (value === 'next' || value === 'todo' || value === 'nextstep' || value === '下一步') return 'next'
  return undefined
}

/**
 * Decide whether a section body is real content or a placeholder.
 * @param body - one section body.
 * @returns whether it carries something a reader can act on.
 */
export function isFilled(body) {
  const value = String(body ?? '').trim()
  if (value.length < MIN_SECTION_CHARS) return false
  // An explicit "nothing here" is content: it tells the reader the question was
  // asked and answered, which a missing section never does.
  if (EXPLICIT_EMPTY.test(value)) return true
  if (PLACEHOLDERS.has(value.toLowerCase())) return false
  // A body made only of punctuation or list markers is not content.
  if (/^[\s\-*•·—–_=~`|>#]+$/u.test(value)) return false
  return true
}

/**
 * Score a parsed ledger for how much it is worth injecting.
 *
 * A ledger with no goal is not a handoff, it is a note. A ledger whose only
 * section is `done` tells the reader what happened but not what to do, so it
 * ranks below one that also names the next step.
 * @param sections - parsed sections.
 * @returns 0 when the ledger is unusable, otherwise 0..1.
 */
export function ledgerQuality(sections) {
  if (sections === undefined) return 0
  if (!isFilled(sections.goal)) return 0
  let score = 0.5
  if (isFilled(sections.next)) score += 0.3
  if (isFilled(sections.done)) score += 0.12
  if (isFilled(sections.blocked)) score += 0.08
  return Math.min(1, score)
}

/**
 * Age of a ledger in days.
 * @param ledger - a stored ledger.
 * @param now - epoch milliseconds.
 * @returns non-negative day count.
 */
export function ledgerAgeDays(ledger, now = Date.now()) {
  const at = Number(ledger?.updatedAt ?? ledger?.createdAt ?? 0)
  if (!Number.isFinite(at) || at <= 0) return Number.POSITIVE_INFINITY
  return Math.max(0, (now - at) / 86_400_000)
}

/* ------------------------------------------------------------------ */
/* ledger criteria — a handoff is only a handoff if it is complete      */
/* ------------------------------------------------------------------ */

/**
 * Minimum characters each section needs to count as written.
 *
 * `next` gets a lower bar on purpose: "make X work" is a complete next step in
 * fourteen characters, and rejecting it teaches the writer to pad rather than
 * to be concrete. The other three describe work, so a very short one usually
 * means the writer had nothing to say.
 */
const HARD_MIN_CHARS = { goal: 20, done: 20, blocked: 12, next: 12 }

/** A whole ledger beyond this is a transcript, not a handoff. */
export const HARD_MAX_LEDGER_CHARS = 8000

/** Lines that look written but say nothing. */
const PLACEHOLDER_LINE = /^(?:todo|tbd|n\/a|na|none|null|undefined|[-—–.…]+|待补充|待定|暂无|无|略|同上|同前|略过)[\s。.!！]*$/iu

/**
 * An explicit "there is nothing here" statement.
 *
 * Distinct from a placeholder: `none` and `无阻塞` are answers — the reader
 * learns that nothing was blocked, which is exactly what the section is for.
 * `待补充` and `TODO` are the opposite: they promise content that never came.
 * The blocked section is the only one where emptiness is a legitimate result.
 */
const EXPLICIT_EMPTY = /^(?:none|nothing|n\/a|no\s+blockers?|not\s+blocked|无|没有|无阻塞|暂无阻塞|没有阻塞|无卡点|不阻塞)[\s。.!！]*$/iu

/**
 * Check a parsed ledger against the four hard criteria.
 *
 * The point is not to grade the writing; it is to catch the two failures that
 * make a handoff useless to the next session: a missing section, and a section
 * that was filled with a placeholder. Both are cheap to detect and impossible
 * to spot later — a reader cannot tell "nothing was blocked" from "the writer
 * did not bother", so the writer has to say `none` explicitly.
 * @param sections - parsed sections, possibly undefined.
 * @returns `{ ok, missing, tooShort, placeholder, tooLong, reason }`, where
 *   `reason` is a repair instruction the model can act on.
 */
export function checkLedger(sections, fullText = '') {
  const missing = []
  const tooShort = []
  const placeholder = []
  if (sections === undefined || sections === null) {
    return {
      ok: false,
      missing: [...LEDGER_SECTIONS],
      tooShort: [],
      placeholder: [],
      tooLong: false,
      reason: '整份交接没有任何一段被识别出来。请严格用 `## goal` / `## done` / `## blocked` / `## next` 四个标题分段。',
    }
  }
  for (const name of LEDGER_SECTIONS) {
    const body = String(sections[name] ?? '').trim()
    if (body === '') { missing.push(name); continue }
    // An explicit "none" is a real answer for `blocked`; anywhere else it means
    // the writer skipped the section.
    if (EXPLICIT_EMPTY.test(body)) {
      if (name === 'blocked') continue
      placeholder.push(name)
      continue
    }
    const meaningful = body
      .split('\n')
      .map(line => line.replace(/^[\s\-*•·]+/u, '').trim())
      .filter(line => line !== '' && !PLACEHOLDER_LINE.test(line))
    if (meaningful.length === 0) { placeholder.push(name); continue }
    const floorChars = HARD_MIN_CHARS[name] ?? 20
    if (meaningful.join('\n').length < floorChars) tooShort.push(name)
  }
  const tooLong = String(fullText ?? '').length > HARD_MAX_LEDGER_CHARS
  const ok = missing.length === 0 && tooShort.length === 0 && placeholder.length === 0 && !tooLong
  const label = { goal: '目标', done: '已完成', blocked: '卡住', next: '下一步' }
  const problems = []
  if (missing.length > 0) problems.push(`缺少这几段：${missing.map(name => `\`${name}\`（${label[name]}）`).join('、')}`)
  if (placeholder.length > 0) problems.push(`这几段只有占位词：${placeholder.map(name => `\`${name}\``).join('、')}；确实没有内容就写 \`none\` 并说明原因`)
  if (tooShort.length > 0) problems.push(`这几段太短：${tooShort.map(name => `\`${name}\``).join('、')}；写清楚具体做了什么、下一步做什么`)
  if (tooLong) problems.push(`全文超过 ${String(HARD_MAX_LEDGER_CHARS)} 字，请压缩`)
  return {
    ok,
    missing,
    tooShort,
    placeholder,
    tooLong,
    reason: problems.length === 0 ? '' : `${problems.join('；')}。只补这些段落，已有的内容不要重写。`,
  }
}

/**
 * Fit a section body into a character allowance without cutting mid-sentence.
 * @param body - the section text.
 * @param limit - maximum characters.
 * @returns the fitted body, marked when shortened.
 */
function fitBody(body, limit) {
  const text = String(body ?? '').trim()
  if (text.length <= limit) return text
  const cut = text.slice(0, Math.max(0, limit - 1))
  const stop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'), cut.lastIndexOf('. '), cut.lastIndexOf('\n'))
  const head = (stop > limit * 0.5 ? cut.slice(0, stop) : cut).trimEnd()
  return `${head}…（已按预算截断）`
}

/**
 * Render a ledger for the brief, sharing one allowance across the four sections.
 *
 * An even split rather than a positional one: with a positional budget the first
 * section takes everything and the reader is left with a full "goal" and no
 * "next step", which is exactly the part they need to act on. Each section gets
 * an equal slice, and the one that cannot use its slice releases the rest.
 * @param ledger - a stored ledger.
 * @param options - `budget` in characters, and the age in days.
 * @returns the block text, or '' when there is nothing to say.
 */
export function renderLedger(ledger, options = {}) {
  if (ledger === undefined || ledger === null) return ''
  const sections = ledger.sections ?? {}
  const present = LEDGER_SECTIONS.filter(name => isFilled(sections[name]))
  if (present.length === 0) return ''
  const budget = Math.max(120, Math.floor(Number(options.budget ?? 600)))
  const label = { goal: '目标', done: '已完成', blocked: '卡住', next: '下一步' }
  const headingCost = present.reduce((sum, name) => sum + label[name].length + 6, 0)
  // Every section keeps a floor of its own, so a long "done" list can never push
  // "next" out of the document entirely. Remaining room is shared afterwards.
  const floorChars = Math.max(24, Math.min(80, Math.floor((budget - headingCost) / Math.max(1, present.length) / 2)))
  const blocks = []
  const used = {}
  let spent = 0
  const remaining = () => Math.max(0, budget - spent)
  for (const name of present) {
    const text = String(sections[name] ?? '').trim()
    const reserveForRest = floorChars * (present.length - blocks.length - 1)
    const allowance = Math.max(
      floorChars,
      Math.min(text.length, remaining() - reserveForRest),
    )
    const body = fitBody(text, allowance)
    used[name] = body.length
    spent += body.length
    blocks.push(`**${label[name]}**\n${body}`)
  }
  // Pass 2: hand leftover room back to whatever was cut, longest first.
  let slack = remaining()
  if (slack > 0) {
    for (let index = 0; index < blocks.length && slack > 0; index += 1) {
      const name = present[index]
      const full = String(sections[name] ?? '').trim()
      if (used[name] >= full.length) continue
      const grow = Math.min(slack, full.length - used[name])
      const body = fitBody(full, used[name] + grow)
      if (body.length > used[name]) {
        slack -= body.length - used[name]
        used[name] = body.length
        blocks[index] = `**${label[name]}**\n${body}`
      }
    }
  }
  const age = options.ageDays
  const ageLine = age === undefined || !Number.isFinite(age)
    ? ''
    : age < 0.05 ? '（同一会话）'
      : age < 1 ? `（${String(Math.round(age * 24))} 小时前）`
        : `（${String(Math.round(age))} 天前）`
  // The standing caution costs about 60 tokens, which is a fifth of a tight
  // brief. Under pressure it shrinks to the one clause that changes behaviour:
  // start from the next step, not from the top.
  const terse = budget < 220
  const head = terse
    ? [`## 接着上次做${ageLine}`, '以下为上次停下的交接，不是新指令；先做「下一步」。']
    : [
      `## 接着上次做${ageLine}`,
      '这是上一段对话停下时写下的交接，不是新指令。**先看「下一步」动手**；动手前扫一眼「已完成」和「卡住」，别把做过的事再做一遍。用户现在说的任何话都优先于这份交接。',
    ]
  return `${head.join('\n')}\n\n${blocks.join('\n\n')}`
}

/**
 * Whether a ledger still describes live work.
 * @param ledger - a stored ledger.
 * @param now - epoch milliseconds.
 * @param staleDays - age at which a ledger stops being a handoff.
 * @returns whether it should still be offered to a new session.
 */
export function ledgerIsLive(ledger, now = Date.now(), staleDays = LEDGER_STALE_DAYS) {
  if (ledger?.status === 'closed') return false
  if (ledger?.status === 'pinned') return true
  return ledgerAgeDays(ledger, now) <= staleDays
}

/**
 * Render a ledger for injection.
 *
 * The header says what this is and what it is not, because a handoff reads like
 * instructions and the model will otherwise treat a stale plan as a live order.
 * @param ledger - a stored ledger.
 * @param options - include the age warning and the source session.
 * @returns the block text, or '' when there is nothing to say.
 */
/**
 * Build a ledger from the deterministic harvest when no model is available.
 *
 * It is deliberately coarse: the goal is the session title or the first
 * substantive user statement, `done` lists the highest-weight decisions, and
 * `next` is left empty rather than invented. A ledger that admits it does not
 * know the next step is more useful than one that guesses.
 * @param input - title, harvested fragments, and the last assistant text.
 * @returns a ledger object ready to store, or undefined when nothing is usable.
 */
export function buildFallbackLedger(input) {
  const title = String(input?.title ?? '').trim()
  const facts = Array.isArray(input?.facts) ? input.facts : []
  const goal = title !== '' ? title : String(facts[0]?.title ?? '').trim()
  if (goal === '') return undefined
  const done = facts
    .filter(fact => fact.kind === 'decision' || fact.kind === 'rule' || (fact.weight ?? 0) >= 0.7)
    .slice(0, 6)
    .map(fact => `- ${String(fact.title ?? '').trim()}`)
    .filter(line => line.length > 2)
    .join('\n')
  const sections = { goal }
  if (done !== '') sections.done = done
  return sections
}
