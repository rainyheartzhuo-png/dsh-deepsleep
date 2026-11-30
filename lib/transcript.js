/**
 * Session transcript reading and the deterministic "light sleep" harvest.
 *
 * Reading prefers the live-preferred Session corpus the Host already owns, so a
 * running Session is observed exactly as the model saw it, and a finished one is
 * read from its log. Nothing here writes to a Session.
 */
import { tokenize, makeId, clamp01, similarity, MERGE_THRESHOLD } from './memory.js'

/** Text of one content block list. */
export function blockText(blocks) {
  const parts = []
  for (const block of blocks ?? []) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[image]')
    else if (block.type === 'file') parts.push(`[file ${block.attachment?.name ?? ''}]`)
  }
  return parts.join('\n').trim()
}

/**
 * Read one Session's complete log.
 * @param ctx - Host context; `sessionQuery` is optional.
 * @param sessionId - the Session to read.
 * @returns `{ title, events }`, or undefined when the Session cannot be read.
 */
export async function readSessionLog(ctx, sessionId) {
  const query = ctx.get('sessionQuery')
  if (query !== undefined && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId)
      const title = snapshot.events.findLast(event => event.type === 'session/title')?.data?.title
      return { title: typeof title === 'string' ? title : '', events: snapshot.events ?? [] }
    } catch {
      // Fall through to the live store: a Session created but not yet persisted
      // is still readable in memory.
    }
  }
  const sessions = ctx.get('sessions')
  const live = sessions?.get?.(sessionId)
  if (live !== undefined) {
    const events = typeof live.snapshotEvents === 'function' ? live.snapshotEvents() : (live.events ?? [])
    const title = events.findLast(event => event.type === 'session/title')?.data?.title
    return { title: typeof title === 'string' ? title : '', events }
  }
  return undefined
}

/**
 * Flatten a log into the conversational turns a human would remember.
 * @param events - committed Session events in order.
 * @returns `{ title, turns, stats }` with `turns: [{ role, text, at }]`.
 */
export function flattenTranscript(events) {
  const turns = []
  let title = ''
  let toolCalls = 0
  let firstAt
  let lastAt
  for (const event of events ?? []) {
    if (event?.type === 'session/title' && typeof event.data?.title === 'string') title = event.data.title
    if (typeof event?.time === 'number') {
      if (firstAt === undefined) firstAt = event.time
      lastAt = event.time
    }
    if (event?.type === 'tool/call') toolCalls += 1
    if (event?.type === 'user/message') {
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
      const source = event.data?.source?.kind
      if (source !== undefined && source !== 'user') continue
      const text = blockText(event.data?.content)
      if (text === '') continue
      turns.push({ role: 'user', text, at: event.time ?? 0 })
      continue
    }
    if (event?.type === 'assistant/message') {
      if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
      const message = event.data?.message
      const text = blockText(message?.content)
      const onlyTools = (message?.content ?? []).every(block => block?.type === 'tool-call' || block?.type === 'reasoning')
      if (text === '' || onlyTools) continue
      turns.push({ role: 'assistant', text, at: event.time ?? 0 })
    }
  }
  return { title, turns, stats: { toolCalls, firstAt, lastAt, turns: turns.length } }
}

/** Weight a user message suggests, before any model opinion. */
const WEIGHT_HINTS = [
  { pattern: /(必须|一定要|永远|绝不|不要|别再|禁止|always|never|must|do not|don't)/iu, weight: 0.84, tag: 'rule' },
  { pattern: /(决定|采用|改成|就用|定位到|方案是|最终|决定用|decided|let's use|go with|switch to)/iu, weight: 0.78, tag: 'decision' },
  { pattern: /(喜欢|偏好|风格|习惯|prefer|i like|my style|tone)/iu, weight: 0.7, tag: 'preference' },
  { pattern: /(记住|记得|别忘了|remember|keep in mind|note that)/iu, weight: 0.86, tag: 'explicit' },
  { pattern: /(报错|错误|失败|崩|bug|error|exception|traceback)/iu, weight: 0.62, tag: 'problem' },
  { pattern: /(路径|目录|端口|版本|地址|path|port|version|directory|repo)/iu, weight: 0.58, tag: 'environment' },
]

/** Lines that carry no lasting meaning on their own. */
const NOISE = /^(\s*[\W_]*\s*|\/(clear|compact|export|help)\s*|ok(ay)?|好的?|嗯+|谢谢|thanks?[!.]?|继续|go on|continue)\s*$/iu

/**
 * Harvest a fact key from the wording itself.
 *
 * Word overlap cannot tell "the same fact, updated" from "a different fact that
 * happens to share words", so the deterministic pass only claims a key when the
 * sentence states it outright — `X 是/改成/固定为 Y` and its English forms. The
 * model pass supplies keys for everything else; a fragment with no key simply
 * skips the correction chain, which costs a little precision and no correctness.
 * @param text - one harvested sentence.
 * @returns a `subject.aspect` key, or undefined.
 */
export function factKeyOf(text) {
  const body = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (body === '' || body.length > 200) return undefined
  // A question states nothing that can be updated later: "is the port 8080?"
  // must not create a key that a later answer would silently retire.
  if (/[?？]\s*$/u.test(body)) return undefined
  // `把 A 改成 B` / `A 固定为 B` / `A 是 B` — the subject is what precedes the verb.
  const patterns = [
    /^(?:请)?(?:把|将)?\s*(.{2,24}?)\s*(?:改成|改为|换成|设为|设置为|固定为|固定是|定为|统一用|统一使用|用|使用)\s*\S/u,
    /^(.{2,24}?)\s*(?:是|为|在|位于)\s*\S/u,
    /^(?:please\s+)?(?:set|change|switch|use|pin)\s+(.{2,40}?)\s+(?:to|as)\s+\S/iu,
    /^(.{2,40}?)\s+(?:is|are|must be|should be)\s+\S/iu,
  ]
  for (const pattern of patterns) {
    const match = pattern.exec(body)
    if (match === null) continue
    const subject = match[1]
      .replace(/^(?:这个|那个|该|本)\s*/u, '')
      .replace(/\s*(?:永远|绝对|一定)?\s*(?:不要|别|禁止|不许)/u, '')
      .replace(/[^\p{L}\p{N}._-]+/gu, ' ')
      .trim()
      .toLowerCase()
    if (subject === '' || subject.length > 24) continue
    // The aspect is what kind of property the sentence pins down, not its value:
    // "port is 8080" and "port is 9090" must share a key, or the update is lost.
    const aspect = /端口|port/iu.test(body) ? 'port'
      : /路径|目录|path|dir/iu.test(body) ? 'path'
      : /版本|version/iu.test(body) ? 'version'
      : /锁文件|包管理|pnpm|npm|yarn/iu.test(body) ? 'toolchain'
      : /地址|host|域名|domain/iu.test(body) ? 'host'
      : /名字|名称|name/iu.test(body) ? 'name'
      : 'value'
    return `${subject.replace(/\s+/gu, '_')}.${aspect}`
  }
  return undefined
}

/**
 * Score one user message as a memory candidate.
 * @param text - the message text.
 * @returns `{ weight, tags }` or undefined when it carries nothing worth keeping.
 */
export function scoreMessage(text) {
  const body = String(text ?? '').trim()
  if (body.length < 6) return undefined
  if (NOISE.test(body)) return undefined
  // A pasted wall of code or a stack trace is an artifact, not a memory.
  if (body.length > 4000) return undefined
  let weight = 0.36
  const tags = []
  for (const hint of WEIGHT_HINTS) {
    if (hint.pattern.test(body)) {
      weight = Math.max(weight, hint.weight)
      tags.push(hint.tag)
    }
  }
  // Questions and one-off requests fade faster than statements of intent.
  if (/[?？]\s*$/u.test(body)) weight -= 0.1
  if (body.length > 240) weight -= 0.06
  if (/```/u.test(body)) weight -= 0.12
  if (tags.length === 0) tags.push('context')
  return { weight: clamp01(weight, 0.36), tags }
}

/** A short, readable title for a message. */
export function titleOf(text, limit = 72) {
  const line = String(text ?? '')
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/[#>*`]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (line.length <= limit) return line
  return `${line.slice(0, limit - 1)}…`
}

/**
 * Harvest candidate fragments from a transcript: the user's own statements,
 * the assistant's final answers to questions worth remembering, and the
 * environment facts the session established.
 * @param transcript - output of {@link flattenTranscript}.
 * @param options - harvest bounds.
 * @returns candidate fragments with keys, tags, and weights.
 */
export function harvest(transcript, options = {}) {
  const maxCandidates = Number(options.maxCandidates ?? 90)
  const minWeight = Number(options.minWeight ?? 0.3)
  const sessionId = String(options.sessionId ?? '')
  const now = Number(options.now ?? Date.now())
  const candidates = []
  const seen = new Map()
  const turns = transcript.turns ?? []

  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]
    if (turn.role !== 'user') continue
    const scored = scoreMessage(turn.text)
    if (scored === undefined || scored.weight < minWeight) continue
    const candidate = candidateOf({
      sessionId, text: turn.text, weight: scored.weight, tags: scored.tags, at: turn.at, now, index,
    }, seen)
    if (candidate !== undefined) candidates.push(candidate)
  }

  // The assistant's answer right after a decision- or rule-weighted question is
  // the resolution: keep its gist, not the whole reasoning.
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]
    if (turn.role !== 'assistant') continue
    const question = [...turns.slice(Math.max(0, index - 6), index)].reverse().find(item => item.role === 'user')
    if (question === undefined) continue
    const scored = scoreMessage(question.text)
    if (scored === undefined) continue
    if (!scored.tags.some(tag => tag === 'decision' || tag === 'rule' || tag === 'explicit' || tag === 'problem')) continue
    if (turn.text.length < 40) continue
    const candidate = candidateOf({
      sessionId,
      text: `结论：${turn.text}`,
      weight: Math.min(0.8, scored.weight + 0.02),
      tags: [...new Set([...scored.tags, 'resolution'])],
      at: turn.at,
      now,
      index: index + 10000,
    }, seen)
    if (candidate !== undefined) candidates.push(candidate)
  }

  candidates.sort((left, right) => right.weight - left.weight || left.createdAt - right.createdAt)
  return candidates.slice(0, maxCandidates)
}

/** Build one candidate fragment, folding a restatement into the first copy. */
function candidateOf(input, seen) {
  const text = String(input.text ?? '').trim()
  const keys = [...tokenize(text)].slice(0, 180)
  const id = makeId('f', `${keys.slice(0, 40).join(' ')}`)
  // A restatement is the same content said again: keep one copy and record that
  // it came back, which is exactly the signal the forgetting curve needs.
  let previous = seen.get(id)
  if (previous === undefined) {
    for (const fact of seen.values()) {
      if (similarity(keys, new Set(fact.keys)) < MERGE_THRESHOLD) continue
      previous = fact
      break
    }
  }
  if (previous !== undefined) {
    previous.hits += 1
    previous.reinforcements += 1
    previous.weight = Math.max(previous.weight, input.weight)
    previous.tags = [...new Set([...previous.tags, ...input.tags])]
    previous.lastSeenAt = Math.max(previous.lastSeenAt, input.at > 0 ? input.at : input.now)
    const variant = titleOf(text)
    if (variant !== previous.title && !previous.variantTitles.includes(variant)) previous.variantTitles.push(variant)
    return undefined
  }
  const fact = {
    id,
    kind: input.tags.includes('decision') ? 'decision' : input.tags.includes('rule') ? 'rule' : 'note',
    title: titleOf(text),
    body: text.slice(0, 1600),
    summary: titleOf(text, 120),
    tags: [...new Set(input.tags)],
    keys,
    factKey: factKeyOf(text),
    weight: input.weight,
    hits: 1,
    repeats: 0,
    reinforcements: 0,
    createdAt: input.at > 0 ? input.at : input.now,
    updatedAt: input.now,
    lastSeenAt: input.at > 0 ? input.at : input.now,
    stage: 'candidate',
    sources: [input.sessionId],
    sessionIds: [input.sessionId],
    variantTitles: [],
  }
  seen.set(id, fact)
  return fact
}

/**
 * Render one transcript as Markdown, shaped like the export a reader expects.
 * @param transcript - output of {@link flattenTranscript}.
 * @param meta - export metadata.
 * @returns Markdown ending in one newline.
 */
export function toMarkdown(transcript, meta = {}) {
  const title = String(meta.title ?? transcript.title ?? '').trim() || 'Untitled Session'
  const lines = [`# ${title}`, '']
  const facts = [`Session: \`${String(meta.sessionId ?? '')}\``]
  if (meta.exportedAt !== undefined) facts.push(`Exported: ${new Date(meta.exportedAt).toISOString()}`)
  facts.push(`Turns: ${String(transcript.turns.length)}`)
  lines.push(facts.join('  \n'), '')
  for (const turn of transcript.turns) {
    const who = turn.role === 'user' ? '**User**' : '**Assistant**'
    lines.push(who, '')
    lines.push(turn.text.replace(/\r\n?/gu, '\n').trimEnd(), '')
  }
  return `${lines.join('\n').trimEnd()}\n`
}
