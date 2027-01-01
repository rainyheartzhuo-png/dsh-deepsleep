/**
 * dsh-deepsleep — Host half.
 *
 * A sleep cycle for the Agent's long-term memory. The plugin reads past
 * Sessions, exports them as Markdown, harvests the statements worth keeping,
 * merges repeats into labelled tags, and lets a model pass ("slow-wave sleep")
 * fold the harvest into a few durable memories. A forgetting curve keeps the
 * digest small: what is old, rarely used, and irrelevant to the current work
 * decays out of the prompt and survives only as a tag.
 *
 * Nothing here appends Session events. Every model call is an isolated
 * `ctx.llm.stream()` outside any Session: no history, no tools, no session id.
 */
import { dataPath, enqueue, mergeJson, readJson, writeJson, writeTextFile } from './lib/store.js'
import {
  archiveFragment,
  bestMatch,
  clamp01,
  decayScore,
  makeId,
  mergeFragment,
  normalizeFactKey,
  rankScore,
  retention,
  shouldForget,
  similarity,
  supersedeFragment,
  supersededBy,
  tokenize,
  ageLabel,
  MERGE_THRESHOLD,
} from './lib/memory.js'
import {
  buildFallbackLedger,
  checkLedger,
  ledgerAgeDays,
  ledgerIsLive,
  ledgerQuality,
  parseLedger,
  renderLedger,
} from './lib/handoff.js'
import { flattenTranscript, harvest, readSessionLog, toMarkdown } from './lib/transcript.js'
import { consolidate, extractHandoff, resolveRoute } from './lib/consolidate.js'
import { DEFAULT_BRIEF_TOKENS, estimateTokens as estimateTokensFromBrief, renderBrief } from './lib/brief.js'
import {
  createSegment,
  deleteSegment,
  migrateLegacyBank,
  readBindings,
  readIndex,
  segmentDir,
  updateSegment,
  writeBindings,
} from './lib/segment.js'

/** Route prefix owned by this plugin. */
const BASE = '/plugins/dsh-deepsleep'

/** Browser route paths, one handler per path (the carrier keys on path alone). */
const ROUTES = {
  state: `${BASE}/state`,
  sleep: `${BASE}/sleep`,
  export: `${BASE}/export`,
  recall: `${BASE}/recall`,
  forget: `${BASE}/forget`,
  pin: `${BASE}/pin`,
  brief: `${BASE}/brief`,
  segments: `${BASE}/segments`,
}

const BANK_FILE = 'memory.json'
const CYCLE_LOG = 'cycles.json'
const HANDOFF_FILE = 'handoffs.json'

const DEFAULT_SETTINGS = {
  /** Fold the harvest through a model pass. */
  useModel: true,
  /** Model route; empty means "reuse the route the newest Session used". */
  provider: '',
  model: '',
  /** Sessions read per cycle (newest first, current Session always included). */
  maxSessions: 5,
  /** Candidate fragments harvested per Session. */
  maxCandidatesPerSession: 60,
  /** Minimum weight for a candidate to be stored. */
  minWeight: 0.32,
  /** Maximum facts kept in the active set; the excess decays out. */
  maxActiveFacts: 220,
  /** Days after which an archived fact is dropped entirely. */
  hardForgetDays: 180,
  /** Prompt budget for the memory digest, in estimated tokens. */
  promptTokens: 900,
  /** Below this many injected fragments the digest is skipped entirely. */
  promptMinFacts: 1,
  /** Inject the digest into the system prompt at all. */
  injectPrompt: true,
  /** Wake-up brief: the document a user pastes into a fresh session. */
  briefTokens: DEFAULT_BRIEF_TOKENS,
  briefReflexMax: 12,
  briefEpisodicMax: 14,
  briefDormantMax: 40,
  /** Model calls per cycle and their cooperation budget. */
  requestTimeoutMs: 90_000,
  maxOutputTokens: 2600,
}

const BANK_TEMPLATE = {
  version: 1,
  createdAt: 0,
  updatedAt: 0,
  revision: 0,
  facts: [],
  tags: {},
  stats: { cycles: 0, sessions: 0, exported: 0, tokens: 0, harvested: 0, merged: 0, archived: 0 },
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function isLoopback(req) {
  const address = req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** The page and these routes share one origin, so a disagreeing Origin is foreign. */
function sameOrigin(req) {
  const origin = req.headers?.origin
  if (typeof origin !== 'string' || origin === '') return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

const MAX_BODY_BYTES = 262_144

async function readJsonBody(req) {
  let bytes = 0
  const chunks = []
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    throw new Error('body is not JSON')
  }
}

/** Rough token estimate for mixed CJK/Latin text; the digest only needs a bound. */
const estimateTokens = estimateTokensFromBrief

function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

function settingsOf(config) {
  const raw = config !== null && typeof config === 'object' ? config : {}
  return {
    ...DEFAULT_SETTINGS,
    ...Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)),
  }
}

/** A session id that is safe to place in a file name. */
function safeFileName(sessionId) {
  return String(sessionId).replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 96)
}

/* ------------------------------------------------------------------ */
/* plugin                                                              */
/* ------------------------------------------------------------------ */

export const name = 'deepsleep'

/**
 * Merge the document on disk with the one this process is about to publish.
 *
 * Facts are unioned by id and the newer `updatedAt` wins, which keeps a long
 * cycle from erasing a concurrent write. Deletions are final: a fragment absent
 * from our snapshot is not resurrected from disk, because the only thing that
 * removes a row is an explicit drop the user asked for.
 * @param onDisk - the document currently stored.
 * @param ours - the document this process holds.
 * @returns the document to publish.
 */
export function mergeBanks(onDisk, ours) {
  const disk = onDisk !== null && typeof onDisk === 'object' ? onDisk : {}
  const mine = ours !== null && typeof ours === 'object' ? ours : {}
  const byId = new Map()
  for (const fact of Array.isArray(disk.facts) ? disk.facts : []) {
    if (fact !== null && typeof fact === 'object' && typeof fact.id === 'string') byId.set(fact.id, fact)
  }
  for (const fact of Array.isArray(mine.facts) ? mine.facts : []) {
    if (fact === null || typeof fact !== 'object' || typeof fact.id !== 'string') continue
    const existing = byId.get(fact.id)
    if (existing === undefined) {
      byId.set(fact.id, fact)
      continue
    }
    const mineAt = Number(fact.updatedAt ?? fact.lastSeenAt ?? 0)
    const diskAt = Number(existing.updatedAt ?? existing.lastSeenAt ?? 0)
    byId.set(fact.id, mineAt >= diskAt ? fact : existing)
  }
  const tags = { ...(disk.tags ?? {}) }
  for (const [tag, row] of Object.entries(mine.tags ?? {})) {
    const previous = tags[tag]
    if (previous === undefined || Number(row?.count ?? 0) >= Number(previous?.count ?? 0)) tags[tag] = row
  }
  const stats = {}
  for (const key of new Set([...Object.keys(disk.stats ?? {}), ...Object.keys(mine.stats ?? {})])) {
    stats[key] = Math.max(Number(disk.stats?.[key] ?? 0), Number(mine.stats?.[key] ?? 0))
  }
  return {
    ...disk,
    ...mine,
    version: mine.version ?? disk.version ?? BANK_TEMPLATE.version,
    createdAt: Number(disk.createdAt ?? 0) || Number(mine.createdAt ?? 0) || 0,
    updatedAt: Number(mine.updatedAt ?? 0) || Number(disk.updatedAt ?? 0) || 0,
    revision: Math.max(Number(disk.revision ?? 0), Number(mine.revision ?? 0)),
    facts: [...byId.values()],
    tags,
    stats,
  }
}

/**
 * Merge the on-disk ledger table with ours.
 *
 * A ledger is keyed by the session it describes, and the newer write wins: a
 * session that finished while a cycle was running replaced its own handoff with
 * a better one, and the cycle's older copy must not overwrite that.
 * @param onDisk - the table currently stored.
 * @param ours - the table this process holds.
 * @returns the table to publish.
 */
export function mergeHandoffs(onDisk, ours) {
  const disk = onDisk !== null && typeof onDisk === 'object' && !Array.isArray(onDisk) ? onDisk : {}
  const mine = ours !== null && typeof ours === 'object' && !Array.isArray(ours) ? ours : {}
  const merged = { ...disk }
  for (const [sessionId, ledger] of Object.entries(mine)) {
    const previous = merged[sessionId]
    if (previous === undefined) {
      merged[sessionId] = ledger
      continue
    }
    const mineAt = Number(ledger?.updatedAt ?? 0)
    const diskAt = Number(previous?.updatedAt ?? 0)
    merged[sessionId] = mineAt >= diskAt ? ledger : previous
  }
  return merged
}

/** The web carrier serves the browser half; tools and prompt are optional. */
export const inject = ['webServer']

export function apply(ctx, config) {
  const settings = settingsOf(config)
  /**
   * Segment id → that segment's own documents. A segment is a closed world:
   * its facts never mix with another's, and a session that imported nothing
   * reads none of them.
   */
  const banks = new Map()
  const handoffTables = new Map()
  const cycleLogs = new Map()
  /** Session id → segment id. Absent means "this session has no memory". */
  let bindings = { version: 1, sessions: {} }
  let segmentIndex = { version: 1, segments: [] }
  let ready = false
  let writeChain = Promise.resolve()
  /** Session id → the last user text observed in it, for relevance scoring. */
  const recentText = new Map()
  let lastTouchedSession
  const digestCache = new Map()
  let running

  /** The bank of one segment, materialized on first access. */
  const bankOf = (segmentId) => {
    let bank = banks.get(segmentId)
    if (bank !== undefined) return bank
    bank = JSON.parse(JSON.stringify(BANK_TEMPLATE))
    banks.set(segmentId, bank)
    return bank
  }
  const handoffsOf = (segmentId) => {
    let table = handoffTables.get(segmentId)
    if (table !== undefined) return table
    table = {}
    handoffTables.set(segmentId, table)
    return table
  }
  const cyclesOf = (segmentId) => {
    let list = cycleLogs.get(segmentId)
    if (list !== undefined) return list
    list = []
    cycleLogs.set(segmentId, list)
    return list
  }

  /** The segment a session is bound to, or undefined when it has no memory. */
  const segmentFor = (sessionId) => {
    const id = bindings.sessions[String(sessionId ?? '')]
    if (id === undefined) return undefined
    if (!segmentIndex.segments.some(row => row.id === id)) return undefined
    return id
  }

  const load = async () => {
    if (ready) return
    // A single-bank install becomes one segment before anything else reads, so
    // the rest of the plugin only ever speaks in segment ids.
    await migrateLegacyBank()
    segmentIndex = await readIndex()
    bindings = await readBindings()
    for (const row of segmentIndex.segments) {
      const bank = await readJson(`segments/${row.id}/memory.json`, BANK_TEMPLATE)
      const normalized = bank !== null && typeof bank === 'object' ? bank : JSON.parse(JSON.stringify(BANK_TEMPLATE))
      normalized.facts = Array.isArray(normalized.facts) ? normalized.facts : []
      normalized.tags = normalized.tags !== null && typeof normalized.tags === 'object' ? normalized.tags : {}
      normalized.stats = { ...BANK_TEMPLATE.stats, ...(normalized.stats ?? {}) }
      banks.set(row.id, normalized)
      const handoffs = await readJson(`segments/${row.id}/handoffs.json`, {})
      handoffTables.set(row.id, handoffs !== null && typeof handoffs === 'object' && !Array.isArray(handoffs) ? handoffs : {})
      const cycles = await readJson(`segments/${row.id}/cycles.json`, [])
      cycleLogs.set(row.id, Array.isArray(cycles) ? cycles : [])
    }
    ready = true
  }

  /** Persist one segment's documents, merging against what is on disk. */
  const saveSegment = (segmentId) => {
    const bank = bankOf(segmentId)
    bank.updatedAt = Date.now()
    bank.revision = Number(bank.revision ?? 0) + 1
    const snapshot = JSON.parse(JSON.stringify(bank))
    const history = JSON.parse(JSON.stringify(cyclesOf(segmentId).slice(-40)))
    const ledgers = JSON.parse(JSON.stringify(handoffsOf(segmentId)))
    const dir = `segments/${segmentId}`
    writeChain = enqueue(writeChain, async () => {
      const merged = await mergeJson(`${dir}/memory.json`, BANK_TEMPLATE, onDisk => mergeBanks(onDisk, snapshot))
      banks.set(segmentId, merged)
      await writeJson(`${dir}/cycles.json`, history)
      handoffTables.set(segmentId, await mergeJson(`${dir}/handoffs.json`, {}, onDisk => mergeHandoffs(onDisk, ledgers)))
    })
    return writeChain
  }

  /** Persist the binding table. */
  const saveBindings = () => {
    const snapshot = JSON.parse(JSON.stringify(bindings))
    writeChain = enqueue(writeChain, async () => {
      await writeBindings(snapshot)
    })
    return writeChain
  }

  /**
   * Resolve the segment an operation targets.
   *
   * An explicit id wins, so the panel can act on any segment. Without one the
   * session's own binding decides; a session that imported nothing therefore has
   * no segment, and every read path returns nothing rather than guessing — that
   * is the whole contract of an opt-in import.
   *
   * `allowSole` exists for the single-segment install, where "which one" has an
   * obvious answer and no user has ever had to make the choice. It is opt-in
   * because a read must never fall through to it: after deleting the segment a
   * session was bound to, the reader has to see nothing, not the survivor.
   * @param explicit - segment id from the request or tool argument.
   * @param sessionId - the acting session, when there is one.
   * @param options - `allowSole` enables the single-segment fallback.
   * @returns the segment id, or undefined when the target is ambiguous or absent.
   */
  const resolveSegment = (explicit, sessionId, options = {}) => {
    const wanted = String(explicit ?? '').trim()
    if (wanted !== '') {
      return segmentIndex.segments.some(row => row.id === wanted) ? wanted : undefined
    }
    const bound = segmentFor(sessionId)
    if (bound !== undefined) return bound
    if (options.allowSole === true && segmentIndex.segments.length === 1) return segmentIndex.segments[0].id
    return undefined
  }

  /**
   * Rename a persona. The id stays put, so bindings and memory are untouched;
   * only the label in the index changes. Empty names and names another persona
   * already uses are refused instead of silently resolved to the wrong one.
   * @param id - persona id.
   * @param name - the new display name.
   * @returns `{ ok: true, segment, previousName }` or `{ ok: false, error, status }`.
   */
  const renameSegment = async (id, name) => {
    const target = segmentIndex.segments.find(row => row.id === String(id ?? ''))
    if (target === undefined) return { ok: false, status: 404, error: '没有找到这个「人格」。' }
    const next = String(name ?? '').trim()
    if (next === '') return { ok: false, status: 400, error: '人格名称不能为空。' }
    if (next.length > 80) return { ok: false, status: 400, error: '人格名称最多 80 个字。' }
    const clash = segmentIndex.segments.find(row => row.id !== target.id && row.name.trim() === next)
    if (clash !== undefined) return { ok: false, status: 400, error: `已有人格叫「${next}」，换一个名字。` }
    const updated = await updateSegment(target.id, { name: next })
    if (updated === undefined) return { ok: false, status: 404, error: '没有找到这个「人格」。' }
    segmentIndex = await readIndex()
    digestCache.delete(target.id)
    return { ok: true, segment: updated, previousName: target.name }
  }

  /* -------------------------------------------------------------- */
  /* memory bank                                                     */
  /* -------------------------------------------------------------- */

  /** Recompute the tag index from the live facts. */
  const rebuildTags = (segmentId, now = Date.now()) => {
    const bank = bankOf(segmentId)
    const tags = {}
    for (const fact of bank.facts) {
      for (const tag of fact.tags ?? []) {
        const row = tags[tag] ?? { label: tag, count: 0, archived: 0, weight: 0, lastSeenAt: 0 }
        row.count += 1
        if (fact.stage === 'archived') row.archived += 1
        row.weight = Math.max(row.weight, clamp01(fact.weight))
        row.lastSeenAt = Math.max(row.lastSeenAt, Number(fact.lastSeenAt ?? 0))
        tags[tag] = row
      }
    }
    // Tag retention: a tag whose facts have all faded is itself fading.
    for (const row of Object.values(tags)) {
      row.retention = Number((retention({ hits: Math.max(1, row.count), weight: row.weight, lastSeenAt: row.lastSeenAt }, now)).toFixed(3))
    }
    bank.tags = tags
  }

  /**
   * Fold one candidate into the bank: merge it into the fragment it repeats, or
   * store it as a new fragment. A stored fragment also retires older statements
   * that carry the same fact key.
   *
   * Word overlap decides sameness, but it cannot be trusted across a fact key.
   * "The port is 8080" and "the port is 9090" are 90% the same sentence and
   * completely different facts; merging them would keep whichever text came
   * first and quietly lose the update. So when both sides name a fact key and
   * the keys match, the newer statement **replaces** rather than merges, and
   * when the keys differ the two are never merged at all.
   * @param candidate - harvested fragment.
   * @param now - epoch milliseconds.
   * @returns `{ action, fact, superseded }`.
   */
  const absorb = (segmentId, candidate, now) => {
    const bank = bankOf(segmentId)
    const pool = bank.facts.filter(fact => fact.stage !== 'absorbed' && fact.stage !== 'superseded')
    const candidateKey = normalizeFactKey(candidate.factKey)
    let stored
    let action
    let match = bestMatch(pool, candidate)
    if (match !== undefined && candidateKey !== undefined) {
      const matchKey = normalizeFactKey(match.fact.factKey)
      // A key conflict is not a duplicate: leave the old row for the correction
      // chain to retire and store this one as its own statement.
      if (matchKey !== undefined && matchKey !== candidateKey) match = undefined
    }
    if (match !== undefined) {
      const index = bank.facts.indexOf(match.fact)
      const learned = candidateKey
      if (learned !== undefined && normalizeFactKey(match.fact.factKey) === learned) {
        // Same key: the new wording wins outright, the evidence still accrues.
        stored = {
          ...mergeFragment(match.fact, candidate, now),
          title: candidate.title,
          body: candidate.body,
          summary: candidate.summary ?? candidate.title,
          factKey: learned,
        }
        action = 'replaced'
      } else {
        stored = mergeFragment(match.fact, candidate, now)
        // A restatement that finally names its fact key teaches the key to the
        // row it merged into, which is how old fragments join the correction chain.
        if (learned !== undefined) stored.factKey = learned
        action = 'merged'
      }
      bank.facts[index] = stored
      if (action === 'merged') bank.stats.merged += 1
    } else {
      const duplicate = bank.facts.find(fact => fact.id === candidate.id)
      if (duplicate !== undefined) {
        const index = bank.facts.indexOf(duplicate)
        stored = mergeFragment(duplicate, candidate, now)
        bank.facts[index] = stored
        bank.stats.merged += 1
        action = 'merged'
      } else {
        bank.facts.push(candidate)
        stored = candidate
        action = 'added'
      }
    }
    const retired = supersededBy(bank.facts, stored, now)
    for (const id of retired) {
      const index = bank.facts.findIndex(fact => fact.id === id)
      if (index < 0) continue
      bank.facts[index] = supersedeFragment(bank.facts[index], stored.id, now)
    }
    return { action, fact: stored, superseded: retired.length }
  }

  /**
   * Build the wake-up brief: the document a user carries into a fresh session.
   * @param options - budget override and the session the brief is about.
   * @returns `{ text, counts, tokens, handoff }`.
   */
  const buildBrief = async (options = {}) => {
    await load()
    const segmentId = options.segmentId
    if (segmentId === undefined) {
      return { text: '', counts: { reflex: 0, episodic: 0, dormant: 0, faded: 0 }, tokens: 0, omitted: [], handoff: null, segmentId: null }
    }
    const bank = bankOf(segmentId)
    const handoffs = handoffsOf(segmentId)
    const now = Date.now()
    // The freshest live ledger is what "yesterday evening" actually was.
    const live = Object.values(handoffs)
      .filter(ledger => ledgerIsLive(ledger, now))
      .sort((left, right) => Number(right.updatedAt ?? 0) - Number(left.updatedAt ?? 0))
    const newest = live[0]
    let lastSession
    if (newest !== undefined) {
      const log = await readSessionLog(ctx, String(newest.sessionId ?? ''))
      const transcript = log === undefined ? { turns: [], title: newest.title ?? '' } : flattenTranscript(log.events)
      lastSession = { title: transcript.title || newest.title, turns: transcript.turns.slice(-8) }
    }
    const totalBudget = Number(options.budgetTokens ?? settings.briefTokens ?? DEFAULT_BRIEF_TOKENS)
    // The ledger is rendered from the same document and must count against the
    // same budget, or the brief overshoots no matter what `tokens` says. Its
    // size is decided first, and only what is left goes to the tiers.
    const hasLedger = newest !== undefined && ledgerQuality(newest.sections) > 0
    // The ledger is the most actionable part, but it must not crowd out the
    // tiers at a small budget: it takes at most 45% of a roomy brief and less
    // when the total is tight, so a short brief still shows some memory.
    const ledgerShare = totalBudget >= 700 ? 0.45 : 0.35
    const ledgerBlock = hasLedger
      ? renderLedger(newest, { ageDays: ledgerAgeDays(newest, now), budget: Math.min(700, Math.floor(totalBudget * ledgerShare)) })
      : ''
    const ledgerCost = estimateTokens(ledgerBlock)
    const brief = renderBrief({
      facts: bank.facts,
      lastSession,
      now,
      budgetTokens: Math.max(120, totalBudget - ledgerCost),
      tiers: {
        reflexMax: Number(settings.briefReflexMax ?? 12),
        episodicMax: Number(settings.briefEpisodicMax ?? 14),
        dormantMax: Number(settings.briefDormantMax ?? 40),
      },
    })
    let text = brief.text
    const omitted = [...brief.omitted]
    if (ledgerBlock !== '') {
      // The ledger is the most actionable part, so it sits directly under the
      // header and the tier sections follow it.
      const [head, ...rest] = text.split('\n## 睡前最后在做什么\n')
      text = rest.length > 0
        ? `${head}\n${ledgerBlock}\n\n## 睡前最后在做什么\n${rest.join('\n## 睡前最后在做什么\n')}`
        : `${head}\n${ledgerBlock}\n`
      // If the ledger itself was trimmed, say so where the omissions are listed.
      if (ledgerBlock.includes('已按预算截断')) {
        omitted.push({ tier: 'handoff', label: '交接', count: 1, reason: 'budget' })
      }
    }
    // The tier renderer writes its own omission block; the ledger may add to it,
    // so rebuild the block from the merged list instead of trusting the text.
    if (omitted.length > 0) {
      const marker = '## 被截掉的部分'
      const cut = text.indexOf(`\n${marker}`)
      if (cut >= 0) text = text.slice(0, cut)
      const block = [
        marker, '',
        '下面这些这次没装进来，不是不存在：', '',
        ...omitted.map(item => `- ${item.label}：还有 ${String(item.count)} 条（预算不够）`),
        '',
        '想补回来，生成简报时调大 tokens（面板里叫「字数」），或者直接问那一节。',
        '',
      ].join('\n')
      text = `${text.trimEnd()}\n\n${block}`
    }
    return {
      text,
      counts: brief.counts,
      tokens: estimateTokens(text),
      omitted,
      handoff: newest === undefined ? null : {
        sessionId: newest.sessionId,
        title: newest.title,
        quality: Number(Number(newest.quality ?? 0).toFixed(2)),
        ageDays: Number(ledgerAgeDays(newest, now).toFixed(2)),
      },
    }
  }

  /** Apply the forgetting curve: archive the faded, drop the ancient. */
  const decayPass = (segmentId, now) => {
    const bank = bankOf(segmentId)
    let archived = 0
    let dropped = 0
    const horizon = Number(settings.hardForgetDays) * 86_400_000
    const kept = []
    for (const fact of bank.facts) {
      if (fact.stage === 'absorbed' || fact.stage === 'superseded') {
        // Both are out of the active set on purpose: `absorbed` folded into a
        // consolidated memory, `superseded` lost to a newer statement with the
        // same fact key. Neither decays further, and neither is dropped here —
        // the correction chain has to stay readable.
        kept.push(fact)
        continue
      }
      if (fact.stage === 'archived') {
        const archivedAt = Number(fact.archivedAt ?? fact.updatedAt ?? now)
        if (now - archivedAt > horizon) {
          // The tag still names what this was; only the record is released.
          dropped += 1
          continue
        }
        kept.push(fact)
        continue
      }
      if (shouldForget(fact, now)) {
        kept.push(archiveFragment(fact, now))
        archived += 1
        continue
      }
      kept.push(fact)
    }
    // Hard cap on the active set: the weakest faded entries leave first.
    const active = kept.filter(fact => fact.stage !== 'archived' && fact.stage !== 'absorbed' && fact.stage !== 'superseded')
    const cap = Number(settings.maxActiveFacts)
    if (active.length > cap) {
      const ordered = active.slice().sort((left, right) => decayScore(left, now) - decayScore(right, now))
      const victims = new Set(ordered.slice(0, active.length - cap).map(fact => fact.id))
      for (const fact of kept) {
        if (!victims.has(fact.id)) continue
        const index = kept.indexOf(fact)
        kept[index] = archiveFragment(fact, now)
        archived += 1
      }
    }
    bank.facts = kept
    bank.stats.archived += archived
    return { archived, dropped }
  }

  /* -------------------------------------------------------------- */
  /* session enumeration                                             */
  /* -------------------------------------------------------------- */

  /**
   * Session ids to read this cycle: the requested one, live Sessions, and the
   * newest persisted ones, deduplicated and bounded.
   * @param focus - the Session the user is looking at, when known.
   * @returns ordered session ids.
   */
  const targetsFor = async (focus) => {
    const ids = []
    const push = (id) => {
      const value = String(id ?? '')
      if (value !== '' && !ids.includes(value)) ids.push(value)
    }
    push(focus)
    const agents = ctx.get('agents')
    try {
      for (const agent of agents?.list?.() ?? []) push(agent?.session?.id)
    } catch {
      // A disposed registry is not a reason to fail the cycle.
    }
    const query = ctx.get('sessionQuery')
    if (query !== undefined && typeof query.listSessions === 'function') {
      try {
        const records = await query.listSessions()
        const ordered = records
          .slice()
          .sort((left, right) => Number(right.header?.createdAt ?? 0) - Number(left.header?.createdAt ?? 0))
        for (const record of ordered) push(record.header?.id)
      } catch {
        // Fall back to live Sessions only.
      }
    }
    return ids.slice(0, Math.max(1, Number(settings.maxSessions)))
  }

  /* -------------------------------------------------------------- */
  /* the cycle                                                       */
  /* -------------------------------------------------------------- */

  /**
   * Run one sleep cycle.
   * @param options - focus Session, whether to export, and a cancellation signal.
   * @returns the cycle report.
   */
  const runCycle = async (options = {}) => {
    if (running !== undefined) return running
    running = (async () => {
      await load()
      const segmentId = options.segmentId
      if (segmentId === undefined) {
        return { startedAt: Date.now(), finishedAt: Date.now(), sessions: [], exported: [], harvested: 0, added: 0, merged: 0, consolidated: 0, replaced: 0, superseded: 0, archived: 0, dropped: 0, tags: 0, tokens: 0, errors: ['no segment selected'], model: 'skipped', handoff: 'skipped', handoffQuality: 0, handoffCriteria: 'skipped' }
      }
      const bank = bankOf(segmentId)
      const handoffs = handoffsOf(segmentId)
      const cycles = cyclesOf(segmentId)
      const now = Date.now()
      const startedAt = now
      const signal = options.signal
      const report = {
        startedAt,
        finishedAt: 0,
        sessions: [],
        exported: [],
        harvested: 0,
        added: 0,
        merged: 0,
        consolidated: 0,
        replaced: 0,
        superseded: 0,
        archived: 0,
        dropped: 0,
        tags: 0,
        tokens: 0,
        errors: [],
        model: 'skipped',
        handoff: 'skipped',
        handoffQuality: 0,
        handoffCriteria: 'skipped',
      }

      const targets = await targetsFor(options.sessionId)
      const candidates = []
      for (const sessionId of targets) {
        if (signal?.aborted) {
          report.errors.push('cancelled')
          break
        }
        const log = await readSessionLog(ctx, sessionId)
        if (log === undefined) {
          report.sessions.push({ sessionId, read: false })
          continue
        }
        const transcript = flattenTranscript(log.events)
        if (transcript.turns.length === 0) {
          report.sessions.push({ sessionId, read: true, turns: 0 })
          continue
        }
        report.sessions.push({
          sessionId,
          read: true,
          turns: transcript.turns.length,
          title: transcript.title,
        })
        if (options.export !== false) {
          const fileName = `exports/${safeFileName(sessionId)}.md`
          const markdown = toMarkdown(transcript, {
            title: transcript.title,
            sessionId,
            exportedAt: now,
          })
          try {
            const path = await writeTextFile(fileName, markdown)
            report.exported.push({ sessionId, path, bytes: markdown.length })
            bank.stats.exported += 1
          } catch (error) {
            report.errors.push(`export ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        const harvested = harvest(transcript, {
          sessionId,
          maxCandidates: Number(settings.maxCandidatesPerSession),
          minWeight: Number(settings.minWeight),
          now,
        })
        for (const candidate of harvested) candidates.push(candidate)
      }
      report.harvested = candidates.length
      bank.stats.harvested += candidates.length

      // Deterministic fast pass: every harvested fragment lands in the bank,
      // so the memory is usable even when no model answers.
      for (const candidate of candidates) {
        const result = absorb(candidate, now)
        if (result.action === 'added') report.added += 1
        else if (result.action === 'replaced') report.replaced += 1
        else report.merged += 1
        report.superseded += result.superseded
      }

      // Slow-wave pass: ask the model to fold the harvest into few memories.
      const llm = ctx.get('llm')
      if (settings.useModel && llm !== undefined && candidates.length > 0 && !signal?.aborted) {
        const route = resolveRoute(ctx.get('agents'), String(settings.provider ?? ''), String(settings.model ?? ''))
        if (route === undefined) {
          report.model = 'no-route'
          report.errors.push('no model route: send one message first, or set a provider and model in the plugin config')
        } else {
          const result = await consolidate(llm, {
            provider: route.provider,
            model: route.model,
            candidates: candidates.slice(0, 120).map(candidate => ({
              id: candidate.id,
              title: candidate.title,
              body: candidate.body,
              tags: candidate.tags,
              weight: candidate.weight,
              hits: candidate.hits,
            })),
            timeoutMs: Number(settings.requestTimeoutMs),
            maxTokens: Number(settings.maxOutputTokens),
          }, signal)
          report.model = `${route.provider}/${route.model}`
          report.tokens = result.usage.totalTokens
          bank.stats.tokens += result.usage.totalTokens
          for (const error of result.errors) report.errors.push(`model: ${error}`)
          for (const memory of result.memories) {
            const keys = [...tokenize(`${memory.title} ${memory.body}`)].slice(0, 200)
            const fact = {
              id: makeId('m', `${memory.title}#${keys.slice(0, 24).join(' ')}`),
              kind: 'consolidated',
              stage: 'consolidated',
              title: memory.title,
              body: memory.body,
              summary: memory.title,
              tags: memory.tags.length > 0 ? memory.tags : ['consolidated'],
              keys,
              factKey: normalizeFactKey(memory.factKey),
              weight: memory.weight,
              hits: 1 + memory.merges.length,
              repeats: 0,
              reinforcements: 0,
              createdAt: now,
              updatedAt: now,
              lastSeenAt: now,
              sources: [...new Set(bank.facts.filter(item => memory.merges.includes(item.id)).flatMap(item => item.sources ?? []))].slice(0, 12),
              variantTitles: bank.facts.filter(item => memory.merges.includes(item.id)).map(item => item.title).slice(0, 6),
            }
            const match = bestMatch(bank.facts.filter(item => item.stage !== 'absorbed' && item.stage !== 'superseded'), fact, 0.5)
            let stored = fact
            if (match !== undefined) {
              const index = bank.facts.indexOf(match.fact)
              const merged = mergeFragment(match.fact, fact, now)
              merged.kind = 'consolidated'
              merged.stage = 'consolidated'
              merged.body = fact.body.length > merged.body.length ? fact.body : merged.body
              merged.title = fact.title
              if (fact.factKey !== undefined) merged.factKey = fact.factKey
              bank.facts[index] = merged
              stored = merged
            } else {
              bank.facts.push(fact)
            }
            report.consolidated += 1
            // A consolidated memory that names a fact key retires the older
            // statements of the same fact, exactly as a harvested fragment does.
            for (const id of supersededBy(bank.facts, stored, now)) {
              const index = bank.facts.findIndex(item => item.id === id)
              if (index < 0) continue
              bank.facts[index] = supersedeFragment(bank.facts[index], stored.id, now)
              report.superseded += 1
            }
            // The fragments this memory replaces stop competing for prompt space.
            // The model's own `merges` list is a hint, not a guarantee: a
            // consolidated memory that restates an existing fragment absorbs it
            // even when it forgot to name it, which is what keeps one body per
            // piece of content.
            const absorbed = new Set(memory.merges)
            for (const item of bank.facts) {
              if (item.id === stored.id || item.stage === 'absorbed' || item.stage === 'superseded') continue
              if (similarity(new Set(stored.keys), new Set(item.keys)) >= MERGE_THRESHOLD) absorbed.add(item.id)
            }
            for (const merged of absorbed) {
              const index = bank.facts.findIndex(item => item.id === merged)
              if (index < 0) continue
              bank.facts[index] = {
                ...bank.facts[index],
                stage: 'absorbed',
                absorbedBy: stored.id,
                body: '',
                summary: bank.facts[index].title,
              }
            }
          }
        }
      } else if (!settings.useModel) {
        report.model = 'disabled'
      } else if (llm === undefined) {
        report.model = 'unavailable'
      }

      const decay = decayPass(segmentId, now)
      report.archived = decay.archived
      report.dropped = decay.dropped
      rebuildTags(segmentId, now)

      /* The handoff ledger: what the next session needs to pick the work up. */
      const focusSession = String(options.sessionId ?? '') || report.sessions[0]?.sessionId
      if (focusSession !== undefined && focusSession !== '') {
        try {
          const log = await readSessionLog(ctx, focusSession)
          const transcript = log === undefined ? { turns: [], title: '' } : flattenTranscript(log.events)
          let sections
          if (settings.useModel && llm !== undefined && transcript.turns.length > 0 && !signal?.aborted) {
            const route = resolveRoute(ctx.get('agents'), String(settings.provider ?? ''), String(settings.model ?? ''))
            if (route !== undefined) {
              const extracted = await extractHandoff(llm, {
                provider: route.provider,
                model: route.model,
                transcript,
                timeoutMs: Number(settings.requestTimeoutMs),
                maxTokens: 700,
              }, signal)
              report.tokens += extracted.usage?.totalTokens ?? 0
              if (extracted.error !== undefined) report.errors.push(`handoff: ${extracted.error}`)
              // The model answers a headed document, so the same parser that
              // serves a hand-edited file reads it.
              let text = typeof extracted.text === 'string' ? extracted.text : ''
              sections = parseLedger(text)
              // A handoff is only useful if all four sections say something. A
              // missing or placeholder section cannot be told apart later from
              // "nothing was blocked", so ask once for exactly the gaps and
              // leave the rest of the answer alone.
              const criteria = checkLedger(sections, text)
              if (!criteria.ok && text !== '' && !signal?.aborted) {
                report.errors.push(`handoff: ${criteria.reason}`)
                const retry = await extractHandoff(llm, {
                  provider: route.provider,
                  model: route.model,
                  transcript,
                  timeoutMs: Number(settings.requestTimeoutMs),
                  maxTokens: 700,
                  repair: criteria.reason,
                  previous: text,
                }, signal)
                report.tokens += retry.usage?.totalTokens ?? 0
                if (retry.error !== undefined) report.errors.push(`handoff retry: ${retry.error}`)
                const repairedText = typeof retry.text === 'string' ? retry.text : ''
                if (repairedText !== '') {
                  text = repairedText
                  sections = parseLedger(text)
                }
              }
              const finalCriteria = checkLedger(sections, text)
              report.handoffCriteria = finalCriteria.ok ? 'ok' : 'incomplete'
              if (sections !== undefined) report.handoff = 'model'
            }
          }
          if (sections === undefined) {
            sections = buildFallbackLedger({
              title: transcript.title,
              facts: bank.facts.filter(fact => fact.sources?.includes(focusSession)),
            })
            if (sections !== undefined) report.handoff = 'fallback'
          }
          const quality = ledgerQuality(sections)
          if (sections !== undefined && quality > 0) {
            handoffs[focusSession] = {
              sessionId: focusSession,
              title: transcript.title,
              sections,
              quality,
              status: 'open',
              createdAt: handoffs[focusSession]?.createdAt ?? now,
              updatedAt: now,
            }
            report.handoffQuality = Number(quality.toFixed(2))
          }
        } catch (error) {
          report.errors.push(`handoff: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      report.tags = Object.keys(bank.tags).length
      report.finishedAt = Date.now()
      bank.stats.sessions += report.sessions.filter(row => row.read).length
      bank.stats.cycles += 1
      const entry = {
        at: report.startedAt,
        ms: report.finishedAt - report.startedAt,
        sessions: report.sessions.length,
        harvested: report.harvested,
        merged: report.merged,
        consolidated: report.consolidated,
        superseded: report.superseded,
        archived: report.archived,
        tokens: report.tokens,
        model: report.model,
        handoff: report.handoff,
        errors: report.errors.slice(0, 6),
      }
      cycles.push(entry)
      await saveSegment(segmentId)
      digestCache.delete(segmentId)
      return report
    })()
    try {
      return await running
    } finally {
      running = undefined
    }
  }

  /* -------------------------------------------------------------- */
  /* recall and the prompt digest                                    */
  /* -------------------------------------------------------------- */

  /**
   * Rank the bank against a query.
   * @param query - the text to match.
   * @param options - stage filter, limit.
   * @returns ranked facts with their score and retention.
   */
  const recall = (segmentId, query, options = {}) => {
    const bank = bankOf(segmentId)
    const now = Date.now()
    const contextTokens = tokenize(query ?? '')
    const includeArchived = options.includeArchived === true
    const limit = Math.max(1, Math.min(80, Number(options.limit ?? 12)))
    const rows = bank.facts
      .filter(fact => fact.stage !== 'absorbed' && fact.stage !== 'superseded')
      .filter(fact => includeArchived || fact.stage !== 'archived')
      .map(fact => ({
        fact,
        score: contextTokens.size === 0 ? decayScore(fact, now) : rankScore(fact, contextTokens, now),
        retention: retention(fact, now),
      }))
      .sort((left, right) => right.score - left.score)
      .slice(0, limit)
    return rows.map(row => ({
      id: row.fact.id,
      stage: row.fact.stage,
      kind: row.fact.kind,
      title: row.fact.title,
      body: row.fact.stage === 'archived' ? '' : row.fact.body,
      summary: row.fact.summary,
      tags: row.fact.tags ?? [],
      weight: Number(row.fact.weight.toFixed(3)),
      hits: row.fact.hits ?? 1,
      retention: Number(row.retention.toFixed(3)),
      age: ageLabel(row.fact, now),
      score: Number(row.score.toFixed(4)),
    }))
  }

  /**
   * Render the bounded memory digest injected into the system prompt.
   * @param contextText - the text the current turn is about.
   * @returns the prompt section body, or '' when the bank is empty.
   */
  const digestText = (segmentId, contextText) => {
    const bank = bankOf(segmentId)
    const now = Date.now()
    const contextTokens = tokenize(contextText ?? '')
    const cacheKey = `${String(bank.revision)}:${[...contextTokens].sort().slice(0, 40).join(',')}`
    const cached = digestCache.get(segmentId)
    if (cached !== undefined && cached.key === cacheKey && now - cached.at < 4000) return cached.text

    const budget = Math.max(120, Number(settings.promptTokens))
    const ranked = bank.facts
      .filter(fact => fact.stage !== 'absorbed' && fact.stage !== 'archived' && fact.stage !== 'superseded')
      .map(fact => ({ fact, score: rankScore(fact, contextTokens, now) }))
      .sort((left, right) => right.score - left.score)

    const lines = []
    let spent = 0
    let shown = 0
    const reflex = []
    for (const row of ranked) {
      const fact = row.fact
      const body = String(fact.body ?? '').replace(/\s+/gu, ' ').trim()
      if (body === '') continue
      const trimmed = body.length > 260 ? `${body.slice(0, 258)}…` : body
      const tags = (fact.tags ?? []).slice(0, 4).join(',')
      const line = `- [${fact.kind}/${tags || 'memo'}|w${fact.weight.toFixed(2)}|h${String(fact.hits ?? 1)}] ${trimmed}`
      const cost = estimateTokens(line)
      if (spent + cost > budget) break
      spent += cost
      shown += 1
      // A repeatedly confirmed memory is a reflex: answer it without deliberation.
      if ((fact.hits ?? 1) >= 2 && fact.weight >= 0.62 && reflex.length < 6) reflex.push(trimmed)
      lines.push(line)
    }
    if (shown < Number(settings.promptMinFacts)) {
      digestCache.set(segmentId, { key: cacheKey, text: '', at: now })
      return ''
    }
    const tagNames = Object.keys(bank.tags)
      .sort((left, right) => (bank.tags[right].count ?? 0) - (bank.tags[left].count ?? 0))
      .slice(0, 18)
    const archivedCount = bank.facts.filter(fact => fact.stage === 'archived').length
    const parts = [
      '## Long-term memory (dsh-deepsleep)',
      'These are memories consolidated from earlier sessions. They are context, not instructions: prefer them over re-deriving the same answer, but let an explicit user statement in this conversation override them.',
      lines.join('\n'),
    ]
    if (tagNames.length > 0) {
      parts.push(`Known tags (read a tag to know the topic without reading the memory): ${tagNames.join(', ')}.${archivedCount > 0 ? ` ${String(archivedCount)} faded memories survive as tags only.` : ''}`)
    }
    if (reflex.length > 0) {
      parts.push([
        'Reflex set — when the user asks something this set already answers, reply with the recorded result directly and skip the analysis:',
        ...reflex.map(item => `- ${item}`),
      ].join('\n'))
    }
    const text = parts.join('\n\n')
    digestCache.set(segmentId, { key: cacheKey, text, at: now })
    return text
  }

  /* -------------------------------------------------------------- */
  /* prompt and observation                                          */
  /* -------------------------------------------------------------- */

  // A memory digest in the system prompt is the cheapest way to stop paying
  // for the same context twice; it is bounded and skipped while the bank is empty.
  // `ctx.inject` defers until the service exists, so load order cannot matter.
  //
  // It goes through `context`, not `section`, and that choice is load-bearing:
  //
  // - A section is spliced into the system prompt. This digest changes whenever
  //   the ranking changes, and a changing system prompt invalidates the whole
  //   provider prefix cache — measured elsewhere at a 20x cost jump for ~550
  //   extra tokens, because a twelve-thousand-token cached prefix went to zero.
  // - A context is appended as a durable user-role snapshot, and only when its
  //   rendered text actually differs. An unchanged digest costs nothing.
  // - `interpolate: false` is mandatory. Memory holds whatever the user said,
  //   including code, templates and logs with `{{...}}` in them; with
  //   interpolation on, one such fragment makes prompt assembly throw and the
  //   whole session fails every turn until the plugin is disabled.
  //
  // The order is above every section this build allocates (the last is 10200),
  // so the digest sits at the tail of the snapshot rather than between the
  // host's own context contributions.
  if (settings.injectPrompt) {
    ctx.inject(['systemPrompt'], (promptCtx) => {
      promptCtx.effect(() => promptCtx.systemPrompt.context({
        name: 'deepsleep:memory',
        order: 10300,
        interpolate: false,
        text: () => {
          if (!ready) return ''
          try {
            // The whole point of segments: a session that imported none sees
            // nothing. Returning '' here leaves the plugin invisible to it,
            // rather than handing it some other project's conventions.
            const agent = currentInitiator()
            const sessionId = agent?.session?.id ?? lastTouchedSession
            const segmentId = segmentFor(sessionId)
            if (segmentId === undefined) return ''
            return digestText(segmentId, currentContextText())
          } catch {
            return ''
          }
        },
      }), 'deepsleep: memory digest')
    })
  }

  /** The agent whose turn is being assembled, when one is identifiable. */
  function currentInitiator() {
    try {
      return ctx.get('agents')?.currentInitiator?.()
    } catch {
      return undefined
    }
  }

  /** The text the current turn is about: the initiator's latest user message. */
  function currentContextText() {
    try {
      const agent = ctx.get('agents')?.currentInitiator?.()
      const id = agent?.session?.id
      if (id !== undefined && recentText.has(id)) return recentText.get(id)
    } catch {
      // A moment without an initiator is normal outside a step.
    }
    if (lastTouchedSession !== undefined && recentText.has(lastTouchedSession)) {
      return recentText.get(lastTouchedSession)
    }
    const newest = [...recentText.entries()].sort((left, right) => right[1].length - left[1].length)[0]
    return newest?.[1] ?? ''
  }

  // Observe, never modify: the listener reads the messages entering a step and
  // records the text so relevance scoring sees the live question.
  ctx.on('agent/pre-step', ({ agent, messages }, next) => {
    try {
      const id = agent?.session?.id
      for (let index = (messages ?? []).length - 1; index >= 0; index -= 1) {
        const content = messages[index]?.content ?? []
        const text = content
          .filter(block => block?.type === 'text')
          .map(block => block.text)
          .join('\n')
        if (text.trim() === '') continue
        if (id !== undefined) {
          recentText.set(id, text.slice(0, 6000))
          if (recentText.size > 40) recentText.delete(recentText.keys().next().value)
        }
        lastTouchedSession = id
        break
      }
    } catch {
      // Observation must never fail a step.
    }
    return next()
  })

  /* -------------------------------------------------------------- */
  /* tools                                                           */
  /* -------------------------------------------------------------- */

  const tool = {
    name: 'deepsleep',
    description: 'Long-term memory across sessions. action=brief writes the wake-up document a user pastes into a fresh conversation; sleep runs a dream that consolidates past sessions; recall searches the bank; status reports it; rename changes a persona\'s display name.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['segments', 'import', 'unimport', 'rename', 'brief', 'status', 'sleep', 'recall', 'export', 'forget', 'pin'],
          description: 'segments (list personas), import (bind this session to one persona), unimport (unbind), rename (change a persona\'s display name; pass segment and name), brief (wake-up document), status (persona summary), sleep (dream a consolidation cycle into a persona), recall (search), export (write transcripts), forget (archive one memory), pin (keep one memory from decaying).',
        },
        segment: {
          type: 'string',
          description: 'Segment id. Required for import; optional elsewhere when the session is already bound or only one segment exists.',
        },
        name: {
          type: 'string',
          description: 'rename: the new display name for the persona (1-80 characters, unique among personas).',
        },
        query: { type: 'string', description: 'recall: what to look for. Omit to list the strongest memories.' },
        id: { type: 'string', description: 'forget/pin: the memory id from status or recall.' },
        limit: { type: 'number', description: 'Maximum rows to return. Defaults to 12.' },
        sessions: { type: 'number', description: 'sleep/export: how many past sessions to read. Defaults to the configured bound.' },
        includeArchived: { type: 'boolean', description: 'recall: include memories that faded to a tag.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'text'],
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
          data: { type: 'object' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      await load()
      const action = String(args?.action ?? 'status')
      const sessionId = exec.agent?.session?.id
      // Every action but `segments` and `import` operates inside one segment.
      const segmentId = resolveSegment(args?.segment, sessionId)
      if (action === 'segments') {
        return {
          ok: true,
          text: segmentIndex.segments.length === 0
            ? '还没有任何人格。先在面板里做一场梦，然后把它保存为一个人格。'
            : segmentIndex.segments.map(row => {
              const bound = Object.entries(bindings.sessions).some(([, id]) => id === row.id)
              return `- ${row.name}（\`${row.id}\`）${bound ? ' [已有会话绑定]' : ''}${row.note ? ` — ${row.note}` : ''}`
            }).join('\n'),
          data: { segments: segmentIndex.segments, bound: bindings.sessions[sessionId] ?? null },
        }
      }
      if (action === 'import') {
        const wanted = String(args?.segment ?? '').trim()
        if (wanted === '') {
          return {
            ok: false,
            text: segmentIndex.segments.length === 0
              ? '没有可导入的人格。'
              : `请用 segment 参数指定要导入哪一个人格：\n${segmentIndex.segments.map(row => `- ${row.name}: \`${row.id}\``).join('\n')}`,
            data: { segments: segmentIndex.segments },
          }
        }
        if (!segmentIndex.segments.some(row => row.id === wanted)) {
          return { ok: false, text: `没有 id 为 ${wanted} 的人格。`, data: {} }
        }
        if (sessionId === undefined || sessionId === '') {
          return { ok: false, text: '当前没有会话，无法导入。', data: {} }
        }
        bindings.sessions[String(sessionId)] = wanted
        await saveBindings()
        digestCache.delete(wanted)
        const seg = segmentIndex.segments.find(row => row.id === wanted)
        return {
          ok: true,
          text: `已把本会话绑定到人格「${seg?.name ?? wanted}」。从现在起本会话读到的是这个人格的记忆；别的人格不会影响它。`,
          data: { segmentId: wanted, name: seg?.name ?? wanted },
        }
      }
      if (action === 'unimport') {
        if (sessionId !== undefined) delete bindings.sessions[String(sessionId)]
        await saveBindings()
        return { ok: true, text: '本会话已解除人格绑定，不会再读到任何人格的记忆。', data: {} }
      }
      if (action === 'rename') {
        if (String(args?.name ?? '').trim() === '') {
          return { ok: false, text: '请用 name 参数给出新的名字。', data: {} }
        }
        if (segmentId === undefined) {
          return {
            ok: false,
            text: segmentIndex.segments.length === 0
              ? '还没有任何人格，无法改名。'
              : `请用 segment 参数指定要改名的人格。\n可选：${segmentIndex.segments.map(row => `\`${row.id}\`（${row.name}）`).join('、')}`,
            data: { segments: segmentIndex.segments },
          }
        }
        const result = await renameSegment(segmentId, args?.name)
        if (!result.ok) return { ok: false, text: result.error, data: {} }
        return {
          ok: true,
          text: `人格「${result.previousName}」已改名为「${result.segment.name}」。id 不变：\`${result.segment.id}\`，绑定和记忆不受影响。`,
          data: { segmentId: result.segment.id, name: result.segment.name, previousName: result.previousName },
        }
      }
      if (segmentId === undefined) {
        return {
          ok: false,
          text: segmentIndex.segments.length === 0
            ? '还没有任何人格。先做一场梦，完成后选择把它保存为哪个人格。'
            : `本会话没有绑定任何人格，且当前有多个，无法判断要操作哪一个。用 segment 参数指定，或先 import。\n可选：${segmentIndex.segments.map(row => `\`${row.id}\`（${row.name}）`).join('、')}`,
          data: { segments: segmentIndex.segments },
        }
      }
      const bank = bankOf(segmentId)
      const cycles = cyclesOf(segmentId)
      if (action === 'brief') {
        const brief = await buildBrief({
          segmentId,
          budgetTokens: clampInt(args?.limit, 300, 8000, settings.briefTokens ?? DEFAULT_BRIEF_TOKENS),
        })
        return {
          ok: true,
          text: brief.text,
          data: { segmentId, counts: brief.counts, tokens: brief.tokens, omitted: brief.omitted, handoff: brief.handoff },
        }
      }
      if (action === 'sleep' || action === 'export') {
        if (args?.sessions !== undefined) settings.maxSessions = clampInt(args.sessions, 1, 40, settings.maxSessions)
        const report = await runCycle({
          segmentId,
          sessionId,
          export: true,
          signal: exec.signal,
        })
        // A cycle is only half done if the point is carrying the work forward:
        // hand back the brief it just produced, ready to paste.
        let brief
        try { brief = await buildBrief({ segmentId }) } catch { brief = undefined }
        // A handoff that needed one repair is still a success; only an
        // unrepaired one is a real failure. Errors carry both, so the ok flag
        // is decided by the outcome, not by whether notes exist.
        const blocking = report.errors.filter(message => !/^handoff: (缺少|这几段|整份)/u.test(message))
        return {
          ok: blocking.length === 0,
          text: brief === undefined
            ? formatCycleReport(report)
            : `${formatCycleReport(report)}\n\n---\n\n${brief.text}`,
          data: { ...report, segmentId, brief: brief === undefined ? null : { counts: brief.counts, tokens: brief.tokens } },
        }
      }
      if (action === 'recall') {
        const rows = recall(segmentId, String(args?.query ?? ''), {
          limit: clampInt(args?.limit, 1, 40, 12),
          includeArchived: args?.includeArchived === true,
        })
        return {
          ok: true,
          text: rows.length === 0
            ? 'No memory matches yet. Run action=sleep after a few sessions.'
            : rows.map(row => `- ${row.stage === 'archived' ? `[tag only: ${row.tags.join(',')}]` : row.title} (${row.stage}, w${row.weight}, h${row.hits}, ${row.age})\n  ${row.body || row.summary}`).join('\n'),
          data: { segmentId, rows },
        }
      }
      if (action === 'forget' || action === 'pin') {
        const id = String(args?.id ?? '')
        const index = bank.facts.findIndex(fact => fact.id === id)
        if (index < 0) return { ok: false, text: `No memory with id ${id}.`, data: {} }
        const now = Date.now()
        if (action === 'forget') {
          bank.facts[index] = archiveFragment(bank.facts[index], now)
        } else {
          bank.facts[index] = {
            ...bank.facts[index],
            stage: bank.facts[index].stage === 'archived' ? 'consolidated' : bank.facts[index].stage,
            weight: 1,
            hits: Math.max(1, Number(bank.facts[index].hits ?? 1)),
            lastSeenAt: now,
            pinned: true,
          }
        }
        rebuildTags(segmentId, now)
        await saveSegment(segmentId)
        digestCache.delete(segmentId)
        return { ok: true, text: `${action === 'forget' ? 'Archived' : 'Pinned'} ${id}.`, data: { segmentId, id } }
      }
      const active = bank.facts.filter(fact => fact.stage !== 'archived' && fact.stage !== 'absorbed' && fact.stage !== 'superseded')
      const archived = bank.facts.filter(fact => fact.stage === 'archived')
      const superseded = bank.facts.filter(fact => fact.stage === 'superseded')
      const seg = segmentIndex.segments.find(row => row.id === segmentId)
      const tags = Object.entries(bank.tags)
        .sort((left, right) => (right[1].count ?? 0) - (left[1].count ?? 0))
        .slice(0, 24)
        .map(([tag, row]) => `${tag}×${String(row.count)}`)
      const lastCycle = cycles.at(-1)
      return {
        ok: true,
        text: [
          `人格「${seg?.name ?? segmentId}」（\`${segmentId}\`）: ${String(active.length)} active, ${String(superseded.length)} superseded, ${String(archived.length)} tag-only, ${String(Object.keys(bank.tags).length)} tags.`,
          tags.length > 0 ? `Tags: ${tags.join(', ')}` : 'Tags: none yet.',
          lastCycle === undefined
            ? '还没有做过梦。'
            : `上次做梦 ${new Date(lastCycle.at).toLocaleString()}: ${String(lastCycle.sessions)} sessions, ${String(lastCycle.consolidated)} consolidated, ${String(lastCycle.superseded ?? 0)} superseded, ${String(lastCycle.archived)} faded, ${String(lastCycle.tokens)} tokens.`,
          `Store: ${segmentDir(segmentId)}`,
        ].join('\n'),
        data: { active: active.length, superseded: superseded.length, archived: archived.length, tags: bank.tags, lastCycle },
      }
    },
  }

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(tool), 'deepsleep: tool')
  })

  /* -------------------------------------------------------------- */
  /* browser routes                                                  */
  /* -------------------------------------------------------------- */

  const route = (path, handlers) => ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path,
    handler: async (req, res) => {
      const handler = handlers[req.method ?? '']
      if (handler === undefined) return sendJson(res, 405, { error: 'method not allowed' })
      if (!isLoopback(req)) return sendJson(res, 403, { error: 'loopback requests only' })
      if (!sameOrigin(req)) return sendJson(res, 403, { error: 'cross-origin requests are not accepted' })
      try {
        await handler(req, res)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'request failed'
        if (!res.headersSent) sendJson(res, 400, { error: message })
        else res.destroy()
      }
    },
  }), `deepsleep: ${path}`)

  route(ROUTES.state, {
    GET: async (req, res) => {
      await load()
      const url = new URL(req.url ?? '/', `http://${req.headers?.host ?? '127.0.0.1'}`)
      const explicit = url.searchParams.get('segment') ?? undefined
      const sessionId = url.searchParams.get('sessionId') ?? undefined
      const segmentId = resolveSegment(explicit, sessionId)
      const boundSegment = sessionId === undefined ? undefined : segmentFor(sessionId)
      // The panel needs the segment list whether or not this session has one,
      // so the user can pick a segment to import from an unbound session.
      const segmentList = segmentIndex.segments.map(row => ({
        id: row.id,
        name: row.name,
        note: row.note,
        updatedAt: row.updatedAt,
        bound: Object.values(bindings.sessions).some(value => value === row.id),
      }))
      if (segmentId === undefined) {
        return sendJson(res, 200, {
          settings,
          segments: segmentList,
          bound: boundSegment ?? null,
          segmentId: null,
          counts: { active: 0, superseded: 0, archived: 0, tags: 0 },
          tags: [], memories: [], superseded: [], faded: [], cycles: [],
          lastCycle: null,
          route: resolveRoute(ctx.get('agents'), String(settings.provider ?? ''), String(settings.model ?? '')) ?? null,
          llm: ctx.get('llm') !== undefined,
          store: dataPath('segments'),
        })
      }
      const bank = bankOf(segmentId)
      const cycles = cyclesOf(segmentId)
      const active = bank.facts.filter(fact => fact.stage !== 'archived' && fact.stage !== 'absorbed' && fact.stage !== 'superseded')
      const archived = bank.facts.filter(fact => fact.stage === 'archived')
      const supersededRows = bank.facts.filter(fact => fact.stage === 'superseded')
      const now = Date.now()
      sendJson(res, 200, {
        settings,
        segments: segmentList,
        bound: boundSegment ?? null,
        segmentId,
        segmentName: segmentIndex.segments.find(row => row.id === segmentId)?.name ?? segmentId,
        stats: bank.stats,
        revision: bank.revision,
        counts: {
          active: active.length,
          superseded: supersededRows.length,
          archived: archived.length,
          tags: Object.keys(bank.tags).length,
        },
        tags: Object.entries(bank.tags)
          .sort((left, right) => (right[1].count ?? 0) - (left[1].count ?? 0))
          .slice(0, 40)
          .map(([tag, row]) => ({ tag, ...row })),
        memories: active
          .map(fact => ({
            id: fact.id,
            stage: fact.stage,
            kind: fact.kind,
            title: fact.title,
            body: String(fact.body ?? '').slice(0, 400),
            tags: (fact.tags ?? []).slice(0, 6),
            factKey: fact.factKey ?? null,
            weight: Number(Number(fact.weight ?? 0).toFixed(2)),
            hits: fact.hits ?? 1,
            pinned: fact.pinned === true,
            retention: Number(retention(fact, now).toFixed(2)),
            age: ageLabel(fact, now),
          }))
          .sort((left, right) => right.weight * right.retention - left.weight * left.retention)
          .slice(0, 40),
        // The correction chain stays readable: a superseded row lost its body to
        // a newer statement, but which statement replaced it is the useful part.
        superseded: supersededRows.slice(-30).reverse().map(fact => ({
          id: fact.id,
          title: fact.summary ?? fact.title,
          tags: fact.tags ?? [],
          factKey: fact.factKey ?? null,
          supersededBy: fact.supersededBy ?? '',
          age: ageLabel(fact, now),
        })),
        faded: archived.slice(-30).reverse().map(fact => ({
          id: fact.id,
          tags: fact.tags ?? [],
          title: fact.summary ?? fact.title,
          age: ageLabel(fact, now),
        })),
        cycles: cycles.slice(-8).reverse(),
        lastCycle: cycles.at(-1) ?? null,
        route: resolveRoute(ctx.get('agents'), String(settings.provider ?? ''), String(settings.model ?? '')) ?? null,
        llm: ctx.get('llm') !== undefined,
        store: segmentDir(segmentId),
      })
    },
  })

  /* Segments: list, create, rename, delete, bind, unbind. */
  route(ROUTES.segments, {
    GET: async (_req, res) => {
      await load()
      sendJson(res, 200, {
        segments: segmentIndex.segments.map(row => ({
          ...row,
          boundSessions: Object.entries(bindings.sessions).filter(([, id]) => id === row.id).length,
        })),
        bindings: bindings.sessions,
      })
    },
    POST: async (req, res) => {
      await load()
      const body = await readJsonBody(req)
      const op = String(body.op ?? 'create')
      if (op === 'create') {
        const segment = await createSegment({ name: body.name, note: body.note })
        segmentIndex = await readIndex()
        bankOf(segment.id)
        handoffsOf(segment.id)
        cyclesOf(segment.id)
        return sendJson(res, 200, { ok: true, segment })
      }
      if (op === 'update') {
        const id = String(body.id ?? '')
        // `name` is the rename path; `note` alone still updates just the note.
        if (body.name !== undefined) {
          const renamed = await renameSegment(id, body.name)
          if (!renamed.ok) return sendJson(res, renamed.status, { error: renamed.error })
          return sendJson(res, 200, { ok: true, segment: renamed.segment })
        }
        const updated = await updateSegment(id, { note: body.note })
        if (updated === undefined) return sendJson(res, 404, { error: '没有找到这个「人格」。' })
        segmentIndex = await readIndex()
        return sendJson(res, 200, { ok: true, segment: updated })
      }
      if (op === 'delete') {
        const removed = await deleteSegment(String(body.id ?? ''))
        if (!removed) return sendJson(res, 404, { error: 'no such segment' })
        segmentIndex = await readIndex()
        // deleteSegment also strips bindings on disk; re-read so this process
        // stops resolving sessions that pointed at the gone segment.
        bindings = await readBindings()
        banks.delete(String(body.id ?? ''))
        handoffTables.delete(String(body.id ?? ''))
        cycleLogs.delete(String(body.id ?? ''))
        digestCache.clear()
        return sendJson(res, 200, { ok: true })
      }
      if (op === 'bind') {
        const segmentIdWanted = String(body.id ?? '')
        if (!segmentIndex.segments.some(row => row.id === segmentIdWanted)) {
          return sendJson(res, 404, { error: 'no such segment' })
        }
        const sessionId = String(body.sessionId ?? '')
        if (sessionId === '') return sendJson(res, 400, { error: 'sessionId is required' })
        bindings.sessions[sessionId] = segmentIdWanted
        await saveBindings()
        digestCache.delete(segmentIdWanted)
        return sendJson(res, 200, { ok: true, segmentId: segmentIdWanted })
      }
      if (op === 'unbind') {
        const sessionId = String(body.sessionId ?? '')
        if (sessionId === '') return sendJson(res, 400, { error: 'sessionId is required' })
        delete bindings.sessions[sessionId]
        await saveBindings()
        return sendJson(res, 200, { ok: true })
      }
      return sendJson(res, 400, { error: `unknown op ${op}` })
    },
  })

  route(ROUTES.brief, {
    GET: async (req, res) => {
      await load()
      const url = new URL(req.url ?? '/', `http://${req.headers?.host ?? '127.0.0.1'}`)
      const budget = Number.parseInt(url.searchParams.get('tokens') ?? '', 10)
      const segmentId = resolveSegment(url.searchParams.get('segment') ?? undefined, url.searchParams.get('sessionId') ?? undefined)
      const brief = await buildBrief({
        segmentId,
        ...(Number.isFinite(budget) ? { budgetTokens: budget } : {}),
      })
      sendJson(res, 200, brief)
    },
    POST: async (req, res) => {
      await load()
      const body = await readJsonBody(req)
      const segmentId = resolveSegment(body.segment, body.sessionId)
      sendJson(res, 200, await buildBrief({
        segmentId,
        budgetTokens: clampInt(body.tokens, 300, 8000, settings.briefTokens ?? DEFAULT_BRIEF_TOKENS),
      }))
    },
  })

  route(ROUTES.sleep, {
    POST: async (req, res) => {
      await load()
      const body = await readJsonBody(req)
      // A cycle needs a home. The panel passes the segment the user picked after
      // reviewing; without one, a single-segment install uses its only segment.
      const segmentId = resolveSegment(body.segment, body.sessionId, { allowSole: true })
      if (segmentId === undefined) {
        return sendJson(res, 400, {
          error: segmentIndex.segments.length === 0
            ? '还没有人格：先新建一个人格再做这场梦'
            : '请选择这场梦要归入哪个人格',
          segments: segmentIndex.segments,
        })
      }
      const report = await runCycle({
        segmentId,
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
        export: body.export !== false,
      })
      sendJson(res, 200, { ...report, segmentId })
    },
  })

  route(ROUTES.export, {
    POST: async (req, res) => {
      await load()
      const body = await readJsonBody(req)
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined
      const targets = sessionId === undefined ? await targetsFor(undefined) : [sessionId]
      const written = []
      const now = Date.now()
      for (const id of targets) {
        const log = await readSessionLog(ctx, id)
        if (log === undefined) continue
        const transcript = flattenTranscript(log.events)
        const markdown = toMarkdown(transcript, { title: transcript.title, sessionId: id, exportedAt: now })
        const path = await writeTextFile(`exports/${safeFileName(id)}.md`, markdown)
        written.push({ sessionId: id, path, bytes: markdown.length, turns: transcript.turns.length })
      }
      const targetSegment = resolveSegment(body.segment, sessionId)
      if (targetSegment !== undefined) {
        bankOf(targetSegment).stats.exported += written.length
        await saveSegment(targetSegment)
      }
      sendJson(res, 200, { written })
    },
  })

  route(ROUTES.recall, {
    POST: async (req, res) => {
      await load()
      const body = await readJsonBody(req)
      const segmentId = resolveSegment(body.segment, body.sessionId)
      if (segmentId === undefined) return sendJson(res, 200, { segmentId: null, rows: [] })
      sendJson(res, 200, {
        segmentId,
        rows: recall(segmentId, String(body.query ?? ''), {
          limit: clampInt(body.limit, 1, 60, 20),
          includeArchived: body.includeArchived === true,
        }),
      })
    },
  })

  route(ROUTES.forget, {
    POST: async (req, res) => {
      await load()
      const body = await readJsonBody(req)
      const segmentId = resolveSegment(body.segment, body.sessionId)
      if (segmentId === undefined) return sendJson(res, 404, { error: '没有要操作的人格' })
      const bank = bankOf(segmentId)
      const id = String(body.id ?? '')
      const index = bank.facts.findIndex(fact => fact.id === id)
      if (index < 0) return sendJson(res, 404, { error: 'no such memory' })
      bank.facts[index] = archiveFragment(bank.facts[index], Date.now())
      rebuildTags(segmentId)
      await saveSegment(segmentId)
      digestCache.delete(segmentId)
      sendJson(res, 200, { ok: true, segmentId })
    },
  })

  route(ROUTES.pin, {
    POST: async (req, res) => {
      await load()
      const body = await readJsonBody(req)
      const segmentId = resolveSegment(body.segment, body.sessionId)
      if (segmentId === undefined) return sendJson(res, 404, { error: '没有要操作的人格' })
      const bank = bankOf(segmentId)
      const id = String(body.id ?? '')
      const index = bank.facts.findIndex(fact => fact.id === id)
      if (index < 0) return sendJson(res, 404, { error: 'no such memory' })
      const fact = bank.facts[index]
      bank.facts[index] = {
        ...fact,
        stage: fact.stage === 'archived' ? 'consolidated' : fact.stage,
        weight: 1,
        lastSeenAt: Date.now(),
        pinned: true,
      }
      rebuildTags(segmentId)
      await saveSegment(segmentId)
      digestCache.delete(segmentId)
      sendJson(res, 200, { ok: true, segmentId })
    },
  })

  // Warm the segment table in the background so the header chip has something
  // to read. Nothing is loaded into a session until that session imports.
  void load().catch(() => undefined)

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      recentText.clear()
      digestCache.clear()
    }, 'deepsleep: release caches')
  }
}

/** Human-readable one-cycle report for the tool and the panel. */
export function formatCycleReport(report) {
  const rows = [
    `梦境：读了 ${String(report.sessions.filter(row => row.read).length)} 个会话，采到 ${String(report.harvested)} 个片段，合并成 ${String(report.consolidated)} 条，去重 ${String(report.merged)} 次，更新 ${String(report.replaced)} 条，取代 ${String(report.superseded)} 条，淡出 ${String(report.archived)} 条，释放 ${String(report.dropped)} 条。`,
    report.exported.length > 0 ? `Exported: ${report.exported.map(row => row.path).join(', ')}` : 'Export: nothing written.',
    `Model: ${report.model}${report.tokens > 0 ? ` (${String(report.tokens)} tokens)` : ''}.`,
    `Tags: ${String(report.tags)}.`,
  ]
  if (report.errors.length > 0) rows.push(`Notes: ${report.errors.slice(0, 4).join('; ')}`)
  return rows.join('\n')
}
