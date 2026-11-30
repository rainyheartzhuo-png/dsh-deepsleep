/**
 * The wake-up brief.
 *
 * This is the plugin's actual product. A new conversation has no history, no
 * tools, and no way to ask what happened yesterday; the only thing that crosses
 * the boundary is a document the user pastes in. So the document has to be
 * self-contained, honest about what it dropped, and shaped like human memory
 * rather than like a dump of rows.
 *
 * Four tiers, and the tier a fact lands in is the whole design:
 *
 * - **reflex** — procedures, rules and habits. Full text. You do not think
 *   about these; you just do them right.
 * - **episodic** — what happened and where we stopped. Full text but compressed
 *   to one line, newest first, so the reader knows what was in flight.
 * - **dormant** — it is in there, but you would have to think to recall it.
 *   Title and tags only. The reader learns it exists and what to ask for.
 * - **faded** — the body is gone; only the label survives. Named so the reader
 *   knows the topic was once real, never expanded.
 *
 * Anything superseded, absorbed into a consolidated memory, or deliberately
 * forgotten does not appear at all: carrying a retired fact forward is worse
 * than carrying nothing.
 */

/** Default token budget for the whole brief. */
export const DEFAULT_BRIEF_TOKENS = 1400

/** Rough token estimate for mixed CJK/Latin text. */
export function estimateTokens(text) {
  const source = String(text ?? '')
  if (source === '') return 0
  const cjk = (source.match(/[\u3400-\u9fff\uf900-\ufaff]/gu) ?? []).length
  const rest = source.length - cjk
  return Math.ceil(cjk * 0.9 + rest / 3.6)
}

/**
 * How many characters of *this* text fit in a token budget.
 *
 * A flat `tokens * 4` conversion silently overshoots on Chinese by four to six
 * times: 250 "tokens" of pure hanzi is ~1000 characters but ~900 real tokens, so
 * a budget enforced that way is not enforced at all. The ratio is measured from
 * the content itself rather than assumed.
 * @param text - the content being fitted.
 * @param tokens - the budget for it.
 * @returns a character count that should stay under the budget.
 */
export function tokensToChars(text, tokens) {
  const budget = Math.max(0, Math.floor(Number(tokens) || 0))
  if (budget === 0) return 0
  const source = String(text ?? '')
  if (source === '') return 0
  const cjk = (source.match(/[\u3400-\u9fff\uf900-\ufaff]/gu) ?? []).length
  const density = cjk / Math.max(1, source.length)
  // tokens per character for this text, floored so a stray budget cannot divide by zero
  const perChar = Math.max(0.08, density * 0.9 + (1 - density) / 3.6)
  return Math.max(0, Math.floor(budget / perChar))
}

/**
 * Share of the budget each tier may claim before redistribution.
 *
 * A single sequential budget lets the first tier eat everything: with twelve
 * reflex entries at 240 characters each, nothing is left for the tiers below,
 * and the section a reader most needs ("what was in flight") is the one that
 * gets truncated. Every tier therefore gets a floor, and only genuine slack is
 * redistributed.
 */
export const TIER_SHARES = { reflex: 0.40, episodic: 0.30, dormant: 0.22, faded: 0.08 }

/** A tier may never grow past this multiple of its even share. */
const CEILING_FACTOR = 2

/** Tag names that read better in the user's language than as raw slugs. */
const TAG_LABELS = {
  rule: '规则', decision: '决定', preference: '偏好', explicit: '明确要求',
  environment: '环境', problem: '问题', resolution: '结论', context: '背景',
  toolchain: '工具链', lesson: '经验', consolidated: '已整理', procedure: '流程',
}

/** Render one tag in its display form. */
function tagLabel(tag) {
  return TAG_LABELS[String(tag ?? '').toLowerCase()] ?? String(tag ?? '')
}

/** Trim to a sentence-ish boundary so a cut never lands mid-word. */
function clip(text, limit) {
  const body = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (body.length <= limit) return body
  const cut = body.slice(0, limit)
  const stop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('，'), cut.lastIndexOf('. '), cut.lastIndexOf('; '))
  return `${(stop > limit * 0.5 ? cut.slice(0, stop) : cut).trimEnd()}…`
}

/** A compact relative day label: "今天" / "昨天" / "3 天前" / "2 周前". */
export function dayLabel(then, now) {
  if (!Number.isFinite(then) || then <= 0) return ''
  const startOf = (value) => {
    const date = new Date(value)
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  }
  const days = Math.round((startOf(now) - startOf(then)) / 86_400_000)
  if (days <= 0) return '今天'
  if (days === 1) return '昨天'
  if (days < 7) return `${String(days)} 天前`
  if (days < 30) return `${String(Math.round(days / 7))} 周前`
  if (days < 365) return `${String(Math.round(days / 30))} 个月前`
  return `${String(Math.round(days / 365))} 年前`
}

/**
 * Split the live bank into the tiers the brief renders.
 *
 * `reflex` is decided by evidence, not by kind: a rule stated once is a rule,
 * but a rule that keeps coming back is a habit, and habits are what a reader
 * should be able to apply without deliberation.
 * @param facts - every row in the bank.
 * @param options - bounds for each tier.
 * @returns the four tiers, each already ordered.
 */
export function tierFacts(facts, options = {}) {
  const reflexMax = Number(options.reflexMax ?? 12)
  const episodicMax = Number(options.episodicMax ?? 14)
  const dormantMax = Number(options.dormantMax ?? 40)
  const live = []
  const faded = []
  for (const fact of facts ?? []) {
    if (fact === null || typeof fact !== 'object') continue
    if (fact.stage === 'archived') { faded.push(fact); continue }
    if (fact.stage === 'absorbed' || fact.stage === 'superseded') continue
    live.push(fact)
  }
  const score = (fact) => Number(fact.weight ?? 0) * (1 + 0.18 * Math.log1p(Number(fact.hits ?? 0)))
  const at = (fact) => Number(fact.lastSeenAt ?? fact.createdAt ?? 0)
  const ordered = live.slice().sort((left, right) => score(right) - score(left) || at(right) - at(left))
  const isReflex = (fact) => (
    Number(fact.hits ?? 1) >= 2 && Number(fact.weight ?? 0) >= 0.62
  ) || Number(fact.weight ?? 0) >= 0.86
    || ((fact.kind === 'rule' || fact.kind === 'procedure') && Number(fact.weight ?? 0) >= 0.66)

  const reflex = []
  for (const fact of ordered) {
    if (reflex.length >= reflexMax) break
    if (isReflex(fact)) reflex.push(fact)
  }
  const reflexIds = new Set(reflex.map(fact => fact.id))
  const remaining = ordered.filter(fact => !reflexIds.has(fact.id))

  // Episodic is about time, not rank: what was in flight when the session ended.
  const byRecency = remaining.slice().sort((left, right) => at(right) - at(left))
  const episodic = byRecency.slice(0, episodicMax)
  const episodicIds = new Set(episodic.map(fact => fact.id))

  // Dormant is its own tier, not the leftover pile: these are facts that exist
  // and are findable by name, but whose body was never worth carrying. A fact
  // that is neither a habit nor recent work belongs here even when the brief is
  // short, because "I know this exists" is the whole point of the tier.
  const dormant = remaining
    .filter(fact => !episodicIds.has(fact.id))
    .sort((left, right) => score(right) - score(left))
    .slice(0, dormantMax)

  return {
    reflex,
    episodic,
    dormant,
    faded: faded.slice().sort((left, right) => (
      Number(right.archivedAt ?? 0) - Number(left.archivedAt ?? 0)
    )),
  }
}

/**
 * Split one budget across the tiers that actually have content.
 *
 * Three passes, in this order: every populated tier takes its declared share;
 * a tier that cannot use its share (short entries) releases the slack; the
 * released budget flows to tiers that still have entries waiting, capped at
 * twice an even share so one long tier cannot swallow the whole document.
 * @param tiers - the four tiers.
 * @param budgetTokens - the total for all of them.
 * @returns tokens per tier, and the entries that had to be left out.
 */
export function allocateTierBudget(tiers, budgetTokens) {
  const names = ['reflex', 'episodic', 'dormant', 'faded']
  const demand = {}
  const cost = {}
  for (const name of names) {
    const rows = Array.isArray(tiers[name]) ? tiers[name] : []
    demand[name] = rows.length
    // What this tier would cost if it rendered everything, estimated from the
    // entries themselves rather than assumed per-entry constants.
    cost[name] = rows.reduce((sum, row) => sum + estimateTokens(rowCostText(row, name)), 0)
  }
  const populated = names.filter(name => demand[name] > 0)
  const granted = Object.fromEntries(names.map(name => [name, 0]))
  if (populated.length === 0) return { granted, dropped: droppedOf(demand, granted) }

  const total = Math.max(0, Math.floor(budgetTokens))
  // Every populated tier gets at least one entry's worth before shares are
  // handed out. Without this floor a tight budget starves whichever tier sorts
  // last, and that is always the one the reader needs most (what was in flight).
  const firstRow = {}
  for (const name of populated) {
    const rows = tiers[name]
    firstRow[name] = rows.length > 0 ? estimateTokens(rowCostText(rows[0], name)) : 0
  }
  const floorTotal = populated.reduce((sum, name) => sum + firstRow[name], 0)
  if (floorTotal >= total) {
    // Not even one row each fits: give the cheapest tiers their first row and
    // let the rest report themselves as dropped.
    let left = total
    for (const name of populated.slice().sort((l, r) => firstRow[l] - firstRow[r])) {
      if (firstRow[name] <= left) { granted[name] = firstRow[name]; left -= firstRow[name] }
    }
    return { granted, dropped: droppedOf(demand, granted) }
  }
  for (const name of populated) granted[name] = firstRow[name]
  let pool = total - floorTotal
  const need = Object.fromEntries(populated.map(name => [name, TIER_SHARES[name] ?? 1 / populated.length]))
  const shareSum = populated.reduce((sum, name) => sum + need[name], 0) || 1

  // Pass 1: declared share of the remaining pool, capped by real demand.
  for (const name of populated) {
    const want = Math.floor(pool * (need[name] / shareSum))
    const take = Math.min(want, Math.max(0, cost[name] - granted[name]))
    granted[name] += take
    pool -= take
  }
  // Pass 2: give the slack to the tiers that still want more.
  const evenShare = Math.floor(total / populated.length)
  const ceiling = evenShare * CEILING_FACTOR
  let progress = true
  while (pool > 0 && progress) {
    progress = false
    // Tiers closest to their ceiling get served last, so a single greedy tier
    // cannot drain the pool in one step.
    const hungry = populated
      .filter(name => granted[name] < cost[name] && granted[name] < ceiling)
      .sort((left, right) => granted[left] - granted[right])
    for (const name of hungry) {
      if (pool <= 0) break
      const room = Math.min(pool, cost[name] - granted[name], ceiling - granted[name])
      if (room <= 0) continue
      granted[name] += room
      pool -= room
      progress = true
    }
  }
  return { granted, dropped: droppedOf(demand, granted) }
}

/** What one tier entry is expected to cost, mirroring how it renders. */
function rowCostText(row, tier) {
  if (tier === 'reflex') return `- [] ${row.body || row.title || ''}`
  if (tier === 'episodic') return `- 昨天：${row.body || row.title || ''}`
  if (tier === 'dormant') return `- ${row.title ?? ''}（昨天）— ${(row.tags ?? []).join('·')}`
  return String(row.title ?? '')
}

/** How many entries of each tier the allocation had to leave out. */
function droppedOf(demand, granted) {
  return {}
}

/**
 * Render the wake-up brief.
 *
 * The budget is spent per tier, never sequentially: an entry is dropped only
 * when its own tier is out of room, and every dropped block is named at the end
 * of the document. A brief that silently truncates is worse than a short one —
 * the reader cannot tell "nothing else happened" from "something was cut".
 * @param input - the bank, the last session's tail, and the budget.
 * @returns `{ text, counts, tokens, omitted }`.
 */
export function renderBrief(input) {
  const {
    facts = [],
    lastSession = undefined,
    now = Date.now(),
    budgetTokens = DEFAULT_BRIEF_TOKENS,
    assistantName = '助手',
    userName = '你',
  } = input ?? {}
  const tiers = tierFacts(facts, input?.tiers ?? {})
  const at = (fact) => Number(fact.lastSeenAt ?? fact.createdAt ?? 0)

  /* ---- fixed head: never counted against a tier, never truncated ---- */
  // The long form explains the tiers, which is only worth its tokens when the
  // brief is big enough to actually contain several tiers. Under pressure the
  // short form says the one thing that matters: this is memory, use it.
  const terseHead = Number(budgetTokens) < 500
  const head = terseHead
    ? [
      '# 醒来简报',
      '',
      `上一段对话睡前的整理（${new Date(now).toLocaleString()}）。当成${assistantName}自己的记忆，直接接着做事。`,
      '',
    ]
    : [
      '# 醒来简报',
      '',
      `这是上一段对话睡前的整理，生成于 ${new Date(now).toLocaleString()}。`,
      '',
      `**怎么用**：把它当成${assistantName}自己的记忆，直接接着做事。已经写在这里的不要再重新摸索或重新问一遍。`,
      '第三节只有标题和标签 —— 那些细节没带过来，需要时让用户说个关键词，或者回原会话查。第四节只剩标签，正文已经释放。',
      '',
    ]
  const headCost = estimateTokens(head.join('\n'))

  /* ---- where we stopped: the most concrete "yesterday evening" ---- */
  const tailTurns = Array.isArray(lastSession?.turns) ? lastSession.turns : []
  const tailLines = []
  if (tailTurns.length > 0) {
    tailLines.push('## 睡前最后在做什么', '')
    if (lastSession.title) tailLines.push(`会话：${clip(lastSession.title, 80)}`)
    const lastUser = [...tailTurns].reverse().find(turn => turn.role === 'user')
    const lastAssistant = [...tailTurns].reverse().find(turn => turn.role === 'assistant')
    if (lastUser !== undefined) tailLines.push(`- 用户最后说：${clip(lastUser.text, 220)}`)
    if (lastAssistant !== undefined) tailLines.push(`- ${assistantName}最后答：${clip(lastAssistant.text, 220)}`)
    if (lastUser?.at) tailLines.push(`- 时间：${dayLabel(lastUser.at, now)}`)
    tailLines.push('')
  }
  const tailCost = estimateTokens(tailLines.join('\n'))

  const sectionCost = {
    reflex: estimateTokens('## 一、不用想就记得\n\n'),
    episodic: estimateTokens('## 二、发生了什么\n\n'),
    // The prelude is guidance, not content: at a tight budget it is the first
    // thing to go, so it is deliberately excluded from the reservation.
    dormant: estimateTokens('## 三、要细想才想得起来\n\n'),
    faded: estimateTokens('## 四、只剩标签的\n\n'),
  }
  const overhead = headCost + tailCost + Object.values(sectionCost).reduce((sum, cost) => sum + cost, 0)
  const { granted } = allocateTierBudget(tiers, Math.max(0, budgetTokens - overhead))

  const omitted = []
  const lines = [...head]
  if (tailLines.length > 0) lines.push(...tailLines)

  /** Render one tier against its own allowance, recording what did not fit. */
  const renderTier = (name, title, heading, render) => {
    const rows = Array.isArray(tiers[name]) ? tiers[name] : []
    lines.push(heading, '')
    if (rows.length === 0) {
      lines.push(render.empty ?? '')
      lines.push('')
      return
    }
    const budget = Math.max(0, granted[name])
    // A tier that cannot fit even one full row still deserves a mention: the
    // compact form drops the date and tags and keeps only the title, which is
    // the part a reader needs to ask about it later. Silence would read as
    // "nothing was ever stored".
    const firstCost = estimateTokens(render.line(rows[0]))
    const compact = budget > 0 && budget < firstCost
    if (render.prelude !== undefined && !compact) lines.push(render.prelude, '')
    let spent = 0
    let placed = 0
    for (const fact of rows) {
      const line = compact ? render.compact(fact) : render.line(fact)
      const cost = estimateTokens(line)
      if (spent + cost > budget) {
        const rest = rows.length - placed
        if (rest > 0) omitted.push({ tier: name, label: title, count: rest, reason: 'budget' })
        break
      }
      spent += cost
      placed += 1
      lines.push(line)
    }
    lines.push('')
  }

  renderTier('reflex', '不用想就记得', '## 一、不用想就记得', {
    empty: '（还没有形成习惯性做法。这一节会随着同一件事被反复确认而长出来。）',
    line: (fact) => {
      const tag = (fact.tags ?? []).slice(0, 2).map(tagLabel).join('·') || tagLabel(fact.kind) || '备忘'
      return `- [${tag}] ${clip(fact.body || fact.title, 240)}`
    },
    compact: (fact) => `- ${clip(fact.title, 40)}`,
  })

  renderTier('episodic', '发生了什么', '## 二、发生了什么', {
    empty: '（没有带过来的近期记录。）',
    line: (fact) => {
      const when = dayLabel(at(fact), now)
      return `- ${when ? `${when}：` : ''}${clip(fact.body || fact.title, 200)}`
    },
    compact: (fact) => `- ${clip(fact.title, 40)}`,
  })

  renderTier('dormant', '要细想才想得起来', '## 三、要细想才想得起来', {
    empty: '（这次没有需要回忆的条目 —— 记下来的都已经写在上面了。）',
    // Shown only when there is room for both the hint and a row beneath it.
    prelude: granted.dormant > estimateTokens('需要哪条，让用户说个关键词，或者回原会话翻。') * 2
      ? '这些确实记过，但正文没跟过来。需要哪条，让用户说个关键词，或者回原会话翻。'
      : undefined,
    line: (fact) => {
      const tags = (fact.tags ?? []).slice(0, 3).map(tagLabel).join('·') || '—'
      const key = fact.factKey ? ` · \`${fact.factKey}\`` : ''
      const when = dayLabel(at(fact), now)
      return `- ${clip(fact.title, 70)}${when ? `（${when}）` : ''} — ${tags}${key}`
    },
    compact: (fact) => `- ${clip(fact.title, 40)}`,
  })

  /* ---- tier 4: only the label is left ---- */
  if (tiers.faded.length > 0) {
    lines.push('## 四、只剩标签的', '')
    const tagCount = new Map()
    for (const fact of tiers.faded) {
      for (const tag of fact.tags ?? []) tagCount.set(tag, (tagCount.get(tag) ?? 0) + 1)
    }
    const named = [...tagCount.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 24)
      .map(([tag, count]) => (count > 1 ? `${tagLabel(tag)}（${String(count)}）` : tagLabel(tag)))
    lines.push(named.length > 0
      ? `这些记得曾经有过，但正文已释放：${named.join('、')}。共 ${String(tiers.faded.length)} 条。`
      : `有 ${String(tiers.faded.length)} 条记忆已经淡出，正文已释放。`)
    lines.push('')
  }

  /* ---- never truncate silently ---- */
  if (omitted.length > 0) {
    const full = [
      '## 被截掉的部分', '',
      '下面这些这次没装进来，不是不存在：', '',
      ...omitted.map(item => `- ${item.label}：还有 ${String(item.count)} 条（预算不够）`),
      '',
      '想补回来，生成简报时调大 tokens（面板里叫「字数」），或者直接问那一节。',
      '',
    ].join('\n')
    // A one-line notice under its own heading would cost more than the content
    // it is apologising for, so a tight brief gets a single inline line instead.
    lines.push(...(estimateTokens(full) <= Math.max(60, budgetTokens * 0.15)
      ? full.split('\n')
      : [
        `> 另有 ${omitted.map(item => `${item.label} ${String(item.count)} 条`).join('、')}因预算未展开；调大 tokens 可补回。`,
        '',
      ]))
  }

  const counts = {
    reflex: tiers.reflex.length,
    episodic: tiers.episodic.length,
    dormant: tiers.dormant.length,
    faded: tiers.faded.length,
  }
  const text = `${lines.join('\n').replace(/\n{3,}/gu, '\n\n').trimEnd()}\n`
  return { text, counts, tokens: estimateTokens(text), omitted }
}
