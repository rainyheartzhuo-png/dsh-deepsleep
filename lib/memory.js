/**
 * Pure memory algebra: tokenization, dedupe similarity, the forgetting curve,
 * and the ranking the prompt uses. No I/O, no model calls — this module is the
 * part of the sleep cycle that must stay cheap and deterministic.
 *
 * The model is deliberately simple:
 * - every fact carries `keys`, a normalized token set that decides sameness;
 * - `weight` is how much the fact matters, `hits` how often it came back;
 * - retention follows Ebbinghaus: R = exp(-elapsedDays / stability), and
 *   stability grows with hits, weight and reinforcement;
 * - relevance is the overlap with the current context, so a fact about another
 *   project fades faster than one about the work in front of you.
 */

/** Days until a one-off, unimportant fact has decayed to `1/e` of its weight. */
export const BASE_STABILITY_DAYS = 1.6

/** Retention below which a fact leaves the active set and becomes a tag-only memory. */
export const FORGET_THRESHOLD = 0.14

/** Jaccard score at which two fragments are treated as the same content. */
export const MERGE_THRESHOLD = 0.46

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'has', 'had', 'was', 'were',
  'are', 'but', 'not', 'you', 'your', 'can', 'will', 'would', 'should', 'could', 'there',
  'their', 'then', 'than', 'them', 'they', 'what', 'when', 'which', 'while', 'into', 'also',
  'just', 'now', 'use', 'used', 'using', 'get', 'got', 'make', 'made', 'like', 'more', 'much',
  'some', 'any', 'all', 'one', 'two', 'out', 'off', 'our', 'its', 'it', 'is', 'be', 'to', 'of',
  'in', 'on', 'at', 'as', 'by', 'or', 'an', 'a', 'if', 'do', 'does', 'did', 'so', 'we', 'i',
  '的', '了', '是', '在', '和', '与', '就', '都', '而', '及', '或', '一个', '这个', '那个',
  '我们', '你们', '他们', '可以', '然后', '因为', '所以', '但是', '如果', '还是', '已经',
  '需要', '进行', '通过', '以及', '对于', '关于', '这样', '那样', '什么', '怎么', '现在',
])

/**
 * Normalize text into comparable tokens: Latin words of 2+ characters and CJK
 * bigrams, lowercased, with a small stopword list removed.
 * @param text - arbitrary text.
 * @returns a token set.
 */
export function tokenize(text) {
  const tokens = new Set()
  const source = String(text ?? '').toLowerCase()
  if (source === '') return tokens
  for (const match of source.matchAll(/[a-z0-9][a-z0-9_.#/-]*/gu)) {
    const word = match[0]
    if (word.length < 2 || STOPWORDS.has(word)) continue
    tokens.add(word)
  }
  const cjk = source.replace(/[^\u4e00-\u9fff]+/gu, ' ')
  for (const run of cjk.split(/\s+/u)) {
    if (run.length === 0) continue
    if (run.length === 1) {
      if (!STOPWORDS.has(run)) tokens.add(run)
      continue
    }
    for (let index = 0; index < run.length - 1; index += 1) {
      const bigram = run.slice(index, index + 2)
      if (STOPWORDS.has(bigram)) continue
      tokens.add(bigram)
    }
  }
  return tokens
}

/**
 * Jaccard overlap of two token sets.
 * @param left - first set.
 * @param right - second set.
 * @returns 0..1, with 0 for two empty sets.
 */
export function jaccard(left, right) {
  const a = left instanceof Set ? left : new Set(left ?? [])
  const b = right instanceof Set ? right : new Set(right ?? [])
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const token of small) if (large.has(token)) shared += 1
  return shared / (a.size + b.size - shared)
}

/**
 * Fraction of the smaller key set that the larger one already covers. Unlike
 * Jaccard this does not punish a long fact for restating a short one, which is
 * what "the same content said again" usually looks like.
 * @param left - first set.
 * @param right - second set.
 * @returns 0..1.
 */
export function containment(left, right) {
  const a = left instanceof Set ? left : new Set(left ?? [])
  const b = right instanceof Set ? right : new Set(right ?? [])
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const token of small) if (large.has(token)) shared += 1
  return shared / small.size
}

/**
 * How alike two memory fragments are, for dedupe.
 * @param left - token set or array.
 * @param right - token set or array.
 * @returns 0..1.
 */
export function similarity(left, right) {
  return Math.max(jaccard(left, right), containment(left, right) * 0.92)
}

/**
 * Stability in days: how long this fragment resists forgetting. Frequent,
 * heavy, and recently reinforced memories decay slower.
 * @param fact - one memory fragment.
 * @returns positive number of days.
 */
export function stabilityDays(fact) {
  const hits = Number(fact?.hits ?? 0)
  const weight = clamp01(Number(fact?.weight ?? 0.4))
  const reinforcements = Number(fact?.reinforcements ?? 0)
  return BASE_STABILITY_DAYS
    * (1 + 0.85 * hits)
    * (0.55 + 1.45 * weight)
    * (1 + 0.22 * reinforcements)
}

/**
 * Ebbinghaus retention of one fragment at a given time.
 * @param fact - one memory fragment.
 * @param now - epoch milliseconds.
 * @returns 0..1.
 */
export function retention(fact, now = Date.now()) {
  const last = Number(fact?.lastSeenAt ?? fact?.createdAt ?? now)
  const elapsedDays = Math.max(0, (now - last) / 86_400_000)
  const stability = stabilityDays(fact)
  return Math.exp(-elapsedDays / stability)
}

/**
 * Context-free importance score: weight times retention, nudged by hit count.
 * @param fact - one memory fragment.
 * @param now - epoch milliseconds.
 * @returns non-negative score.
 */
export function decayScore(fact, now = Date.now()) {
  const weight = clamp01(Number(fact?.weight ?? 0.4))
  const hits = Number(fact?.hits ?? 0)
  return weight * retention(fact, now) * (1 + 0.18 * Math.log1p(hits))
}

/**
 * Overlap between a fragment and the words in front of the model right now.
 * @param fact - one memory fragment.
 * @param contextTokens - tokens of the current context.
 * @returns 0..1.
 */
export function relevance(fact, contextTokens) {
  if (contextTokens === undefined || contextTokens.size === 0) return 0
  const keys = new Set(fact?.keys ?? [])
  const titleTokens = tokenize(`${fact?.title ?? ''} ${(fact?.tags ?? []).join(' ')}`)
  const direct = similarity(keys, contextTokens)
  const titled = containment(titleTokens, contextTokens) * 0.7
  return Math.min(1, Math.max(direct, titled))
}

/**
 * Final ranking score: relevance can lift a fading memory, but weight and
 * retention decide between two equally relevant ones.
 * @param fact - one memory fragment.
 * @param contextTokens - tokens of the current context, or undefined for no context.
 * @param now - epoch milliseconds.
 * @returns non-negative score.
 */
export function rankScore(fact, contextTokens, now = Date.now()) {
  const base = decayScore(fact, now)
  const relevant = relevance(fact, contextTokens)
  return base * 0.62 + (base * 0.5 + 0.5) * relevant * 0.38
}

/** Clamp a number into 0..1, mapping junk to the fallback. */
export function clamp01(value, fallback = 0) {
  if (!Number.isFinite(value)) return fallback
  return Math.min(1, Math.max(0, value))
}

/**
 * Pick the best existing fragment for a candidate, or undefined when the
 * candidate is genuinely new.
 * @param facts - the memory bank's fragments.
 * @param candidate - `{ keys, title }` of the incoming fragment.
 * @param threshold - minimum similarity to merge.
 * @returns `{ fact, score }` of the best match above the threshold.
 */
export function bestMatch(facts, candidate, threshold = MERGE_THRESHOLD) {
  const keys = new Set(candidate.keys ?? [])
  let best
  for (const fact of facts) {
    const score = similarity(keys, new Set(fact.keys ?? []))
    if (score < threshold) continue
    if (best === undefined || score > best.score) best = { fact, score }
  }
  return best
}

/**
 * Fold a repeated fragment into the fragment it repeats: the body stays, the
 * evidence grows, and the repeat is written down as a tag so a later reader
 * learns "this came up again" without re-reading the text.
 * @param existing - the fragment already in the bank.
 * @param incoming - the new fragment describing the same thing.
 * @param now - epoch milliseconds.
 * @returns the updated fragment (a new object).
 */
export function mergeFragment(existing, incoming, now = Date.now()) {
  const weight = Math.max(clamp01(existing.weight), clamp01(incoming.weight))
  const repeats = (existing.repeats ?? 0) + 1
  return {
    ...existing,
    weight,
    hits: Number(existing.hits ?? 0) + 1,
    repeats,
    lastSeenAt: now,
    updatedAt: now,
    // A repeat is fresh evidence: it lifts the fragment out of the archive.
    stage: existing.stage === 'archived' ? 'consolidated' : existing.stage,
    keys: [...new Set([...(existing.keys ?? []), ...(incoming.keys ?? [])])].slice(0, 220),
    tags: [...new Set([...(existing.tags ?? []), ...(incoming.tags ?? [])])].slice(0, 24),
    sources: [...new Set([...(existing.sources ?? []), ...(incoming.sources ?? [])])].slice(0, 40),
    variantTitles: [
      ...new Set([...(existing.variantTitles ?? []), String(incoming.title ?? '').trim()]),
    ].filter(title => title !== '' && title !== existing.title).slice(-6),
  }
}

/**
 * Compress a fragment that has faded: the body goes away and only its label and
 * tags survive. Reading the tag still tells you what it was about.
 * @param fact - the fragment leaving the active set.
 * @param now - epoch milliseconds.
 * @returns the archived fragment.
 */
export function archiveFragment(fact, now = Date.now()) {
  return {
    ...fact,
    stage: 'archived',
    archivedAt: now,
    body: '',
    summary: String(fact.summary ?? fact.title ?? '').slice(0, 200),
  }
}

/* ------------------------------------------------------------------ */
/* fact keys — "the same thing, said differently"                      */
/* ------------------------------------------------------------------ */

/**
 * Characters that separate the subject from the aspect in a fact key.
 * A key is `subject.aspect`, never `subject.aspect=value`.
 */
const FACT_KEY = /^[^\s.=]{1,60}\.[^\s.=]{1,60}$/u

/** Keys that would swallow unrelated facts if they were honoured. */
const FACT_KEY_BANNED = new Set([
  'user.info', 'user.state', 'user.thing', 'user.stuff',
  'project.info', 'project.state', 'project.thing', 'project.stuff',
  'misc.info', 'general.info', 'other.info', 'note.info',
])

/**
 * Decide whether a fact key may be stored.
 *
 * Two rules, both from watching this go wrong elsewhere:
 * - The key names an **aspect**, never a value. `user.height` is a key;
 *   `user.height=170` is a summary that can never match the next statement,
 *   because when the height changes the key changes with it.
 * - A key broad enough to cover unrelated facts (`user.info`) would silently
 *   retire every fact that touches the same subject, so it is refused.
 * @param key - candidate key, already trimmed.
 * @returns the normalized key, or undefined when it must be ignored.
 */
export function normalizeFactKey(key) {
  const value = String(key ?? '').trim().toLowerCase()
  if (value === '') return undefined
  if (!FACT_KEY.test(value)) return undefined
  if (FACT_KEY_BANNED.has(value)) return undefined
  // A bare numeric or date tail is a value smuggled into the key.
  const aspect = value.slice(value.indexOf('.') + 1)
  if (/^\d+(?:[.:-]\d+)*$/u.test(aspect)) return undefined
  return value
}

/**
 * Timestamp used to decide which of two facts sharing a key is newer.
 * `at` is when the thing was true, `createdAt` when we heard about it.
 * @param fact - one fragment.
 * @returns epoch milliseconds, or 0 when the fragment carries no time at all.
 */
function factTime(fact) {
  for (const value of [fact?.at, fact?.createdAt]) {
    const parsed = typeof value === 'number' ? value : Date.parse(String(value ?? ''))
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return 0
}

/**
 * Mark the fragments a newer statement retires.
 *
 * Word overlap cannot decide identity here: "height is 170" and "gained weight
 * to 55kg" look alike but are different facts, while "the group buy hasn't
 * opened" and "the group buy opened" are the same fact at two times and look
 * nothing alike. A fact key is the only reliable name for "the same thing".
 *
 * When two facts carry the same key but neither is clearly newer, **nothing is
 * retired**: silently picking one at random is worse than keeping both, because
 * the reader at least sees the conflict.
 * @param facts - every fragment in the bank.
 * @param incoming - the fragment just absorbed.
 * @param now - epoch milliseconds.
 * @returns ids of the fragments the incoming one supersedes.
 */
export function supersededBy(facts, incoming, now = Date.now()) {
  const key = normalizeFactKey(incoming?.factKey)
  if (key === undefined) return []
  const incomingTime = factTime(incoming) || now
  const retired = []
  for (const fact of facts) {
    if (fact.id === incoming.id) continue
    if (fact.stage === 'absorbed' || fact.stage === 'superseded') continue
    if (normalizeFactKey(fact.factKey) !== key) continue
    const otherTime = factTime(fact)
    // Only a strictly newer statement retires an older one.
    if (otherTime > 0 && otherTime >= incomingTime) continue
    retired.push(fact.id)
  }
  return retired
}

/**
 * Retire one fragment in favour of a newer statement, keeping it readable.
 *
 * This is a correction chain, not an overwrite: the old row leaves the active
 * set but `memory_get`-style reads and the panel still find it, and the
 * relationship is visible in both directions.
 * @param fact - the fragment being replaced.
 * @param byId - id of the fragment that replaces it.
 * @param now - epoch milliseconds.
 * @returns the retired fragment.
 */
export function supersedeFragment(fact, byId, now = Date.now()) {
  return {
    ...fact,
    stage: 'superseded',
    supersededBy: String(byId ?? ''),
    supersededAt: now,
    body: '',
    summary: String(fact.summary ?? fact.title ?? '').slice(0, 200),
  }
}

/**
 * Whether a fragment should now be archived.
 * @param fact - candidate fragment.
 * @param now - epoch milliseconds.
 * @param threshold - retention floor.
 * @returns whether it fades out.
 */
export function shouldForget(fact, now = Date.now(), threshold = FORGET_THRESHOLD) {
  if (fact.stage === 'archived') return false
  // A superseded row is already out of the active set; its body is gone on
  // purpose and the correction chain keeps it readable.
  if (fact.stage === 'superseded') return false
  // Anything the user keeps returning to stays, however old it is.
  if (Number(fact.hits ?? 0) >= 3) return false
  if (clamp01(fact.weight ?? 0) >= 0.82) return false
  return retention(fact, now) < threshold
}

/**
 * Human-facing age label for a fragment.
 * @param fact - one fragment.
 * @param now - epoch milliseconds.
 * @returns a compact label such as `3h` or `12d`.
 */
export function ageLabel(fact, now = Date.now()) {
  const then = Number(fact.lastSeenAt ?? fact.updatedAt ?? fact.createdAt ?? now)
  const minutes = Math.max(0, Math.round((now - then) / 60_000))
  if (minutes < 60) return `${String(minutes)}m`
  const hours = Math.round(minutes / 60)
  if (hours < 36) return `${String(hours)}h`
  const days = Math.round(hours / 24)
  if (days < 60) return `${String(days)}d`
  return `${String(Math.round(days / 30))}mo`
}

/**
 * A short stable id for a new fragment.
 * @param prefix - id family, such as `f` or `p`.
 * @param seed - text that decides the id.
 * @returns a short id string.
 */
export function makeId(prefix, seed) {
  let hash = 0x811c9dc5
  const text = String(seed ?? '')
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${prefix}_${hash.toString(36)}`
}
