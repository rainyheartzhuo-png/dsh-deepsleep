/**
 * Slow-wave sleep: the model-assisted pass that turns raw harvested fragments
 * into a few well-written memory entries.
 *
 * Like REM sleep this is the expensive part, so it is bounded: one call per
 * chunk of candidates, a hard candidate cap, no tools, no Session, and a
 * deadline. If the model is unavailable or answers badly, the deterministic
 * harvest survives on its own — the bank is always writable without a model.
 */

/** Chunk size for one consolidation request. */
export const CHUNK_SIZE = 26

/** System prompt: the sleep cycle is a summarizer, never a conversationalist. */
const SYSTEM = [
  'You are the slow-wave-sleep consolidator of a local memory store.',
  'You receive raw fragments harvested from previous coding sessions with an AI agent.',
  'Merge them into at most N durable memories. Prefer rules, decisions, preferences, environment facts, and recurring problems.',
  'Drop anything that only made sense inside one conversation, one-off requests, and restatements of the same thing.',
  'Every output memory must be one self-contained sentence a future reader can act on without the original session.',
  'Reply with JSON only: {"memories":[{"title":"...","body":"...","tags":["..."],"weight":0.0,"merges":["<input id>"],"factKey":"subject.aspect"}]}',
  'weight is 0..1 where 1 means it must never be forgotten. merges lists the input ids this memory replaces.',
  'factKey names WHICH fact this is, never its value: "project.port" for "the port is 8080", so a later "the port is 9090" replaces it. Omit factKey when the memory is not a single updatable fact.',
  'Never invent facts that are not in the input. If nothing deserves keeping, reply {"memories":[]}.',
].join('\n')

/**
 * Build the user turn for one chunk.
 * @param candidates - fragments with `id`, `title`, `body`, `tags`, `weight`.
 * @param limit - maximum memories to return.
 * @returns the request text.
 */
export function chunkPrompt(candidates, limit) {
  const rows = candidates.map(candidate => ({
    id: candidate.id,
    title: candidate.title,
    text: candidate.body,
    tags: candidate.tags,
    weight: Math.round(candidate.weight * 100) / 100,
    seen: candidate.hits ?? 1,
  }))
  return [
    `Merge these ${String(rows.length)} fragments into at most ${String(limit)} memories.`,
    'A fragment whose "seen" count is above 1 has already come up repeatedly: keep it.',
    JSON.stringify(rows),
  ].join('\n\n')
}

/* ------------------------------------------------------------------ */
/* the handoff ledger                                                  */
/* ------------------------------------------------------------------ */

const HANDOFF_SYSTEM = [
  'You write a handoff note so the same person can pick this work up tomorrow in a fresh session with no memory of today.',
  'You are given the tail of a conversation: what the user asked for, what was decided, what failed, and where it stopped.',
  'Write four sections and nothing else. Use exactly these headings, each on its own line, in this order:',
  '## goal',
  'One or two sentences: what the work is for and what "finished" looks like. Not a list of tasks.',
  '## done',
  'What is actually finished and verified, as short bullets. Only state what the transcript supports; omit anything unconfirmed.',
  '## blocked',
  'What is stuck, what was tried and failed, and why. Write "none" when nothing is blocked.',
  '## next',
  'The single next action, concrete enough to start without re-reading anything. If the next step is unclear, say what needs to be decided first.',
  '',
  'Rules:',
  '- Write in the language the user wrote in.',
  '- Never invent progress. If the transcript does not show something finished, it is not done.',
  '- Do not describe the conversation ("the user asked me to..."). Describe the work.',
  '- No preamble, no closing remarks, no code fences around the whole answer.',
].join('\n')

/**
 * Build the handoff request for one session.
 * @param transcript - the session's flattened turns.
 * @param options - how much of the tail to send.
 * @returns the request text.
 */
export function handoffPrompt(transcript, options = {}) {
  const maxChars = Number(options.maxChars ?? 9000)
  const turns = Array.isArray(transcript?.turns) ? transcript.turns : []
  // The tail is what a handoff is about: the beginning is usually superseded.
  const picked = []
  let spent = 0
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    const text = String(turn.text ?? '').trim()
    if (text === '') continue
    const body = text.length > 1500 ? `${text.slice(0, 1500)}…` : text
    const line = `${turn.role === 'user' ? 'User' : 'Assistant'}: ${body}`
    if (spent + line.length > maxChars) break
    spent += line.length
    picked.unshift(line)
  }
  const title = String(transcript?.title ?? '').trim()
  return [
    title === '' ? '' : `Session title: ${title}`,
    `Here is the tail of the session (${String(picked.length)} of ${String(turns.length)} turns):`,
    picked.join('\n\n'),
  ].filter(part => part !== '').join('\n\n')
}

/**
 * Extract a handoff from one session.
 * @param llm - Host `llm` service.
 * @param request - route, transcript, and limits.
 * @param signal - cancellation.
 * @returns `{ text, usage }` or `{ error }`.
 */
export async function extractHandoff(llm, request, signal) {
  const controller = new AbortController()
  const forward = () => { controller.abort() }
  if (signal !== undefined) {
    if (signal.aborted) return { error: 'cancelled' }
    signal.addEventListener('abort', forward, { once: true })
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, request.timeoutMs)
  try {
    let text = ''
    let usage
    let terminal
    // A repair pass sends the previous answer plus the exact gaps, so the model
    // fixes structure instead of rewriting a handoff that is already mostly
    // right — which is what makes the retry cheap and keeps its content.
    const repairing = typeof request.repair === 'string' && request.repair !== ''
    const userText = repairing
      ? [
        'Your previous handoff cannot be used yet.',
        '',
        'What is wrong:',
        request.repair,
        '',
        'Here it is again. Answer with the corrected document only — keep every',
        'section that is already fine exactly as it is.',
        '',
        '-----',
        String(request.previous ?? ''),
      ].join('\n')
      : handoffPrompt(request.transcript, { maxChars: request.maxChars })
    for await (const chunk of llm.stream({
      provider: request.provider,
      model: request.model,
      system: HANDOFF_SYSTEM,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: userText }],
      }],
      maxTokens: request.maxTokens,
      signal: controller.signal,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'usage') usage = chunk.usage
      else if (chunk.type === 'finish') {
        terminal = chunk.reason
        break
      } else if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')) {
        return { error: 'the model called a tool instead of writing a handoff' }
      }
    }
    if (timedOut) return { error: `timeout after ${String(request.timeoutMs)} ms` }
    if (terminal === undefined) return { error: 'stream ended without a finish chunk' }
    if (terminal.kind === 'error') return { error: terminal.failure?.message ?? 'model request failed' }
    if (terminal.kind === 'aborted') return { error: 'cancelled' }
    if (terminal.kind !== 'stop') return { error: `model ended with ${String(terminal.kind)}` }
    const body = String(text ?? '').trim()
    if (body === '') return { error: 'the model returned an empty handoff' }
    const inputTokens = usage?.inputTokens ?? 0
    const outputTokens = usage?.outputTokens ?? 0
    return {
      text: body,
      usage: { inputTokens, outputTokens, totalTokens: usage?.totalTokens ?? inputTokens + outputTokens },
    }
  } catch (error) {
    if (timedOut) return { error: `timeout after ${String(request.timeoutMs)} ms` }
    return { error: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
    if (signal !== undefined) signal.removeEventListener('abort', forward)
  }
}

/**
 * Read a JSON object out of a model reply that may be fenced or padded.
 * @param text - raw reply text.
 * @returns parsed object, or undefined.
 */
export function parseReply(text) {
  const source = String(text ?? '').trim()
  if (source === '') return undefined
  const fenced = /```(?:json)?\s*([\s\S]*?)```/u.exec(source)
  const body = fenced?.[1] ?? source
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = JSON.parse(body.slice(start, end + 1))
    return typeof value === 'object' && value !== null ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Normalize one model-produced memory.
 * @param raw - one element of `memories`.
 * @param known - ids present in the chunk, for validating `merges`.
 * @returns a memory object, or undefined when unusable.
 */
export function normalizeMemory(raw, known) {
  if (raw === null || typeof raw !== 'object') return undefined
  const title = String(raw.title ?? '').replace(/\s+/gu, ' ').trim().slice(0, 120)
  const body = String(raw.body ?? '').replace(/\r\n?/gu, '\n').trim().slice(0, 1200)
  if (title === '' && body === '') return undefined
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map(tag => String(tag).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff_-]/gu, '').slice(0, 24))
      .filter(tag => tag !== '')
    : []
  const weight = Number(raw.weight)
  const merges = Array.isArray(raw.merges)
    ? raw.merges.map(String).filter(id => known.has(id))
    : []
  // The key is validated by the caller against the same rules the harvest uses;
  // a malformed key is dropped rather than repaired, because a wrong key silently
  // retires a correct memory.
  const factKey = typeof raw.factKey === 'string' ? raw.factKey.trim().slice(0, 140) : ''
  return {
    title: title === '' ? body.slice(0, 80) : title,
    body: body === '' ? title : body,
    tags: [...new Set(tags)].slice(0, 8),
    weight: Number.isFinite(weight) ? Math.min(1, Math.max(0, weight)) : 0.5,
    merges,
    ...factKey === '' ? {} : { factKey },
  }
}

/**
 * Choose the model route for a consolidation call: the configured route when
 * set, otherwise the route the newest request in this process used.
 * @param agents - Host agents service, when mounted.
 * @param configuredProvider - configured provider id, possibly empty.
 * @param configuredModel - configured model id, possibly empty.
 * @returns `{ provider, model }` or undefined.
 */
export function resolveRoute(agents, configuredProvider, configuredModel) {
  if (configuredProvider !== '' && configuredModel !== '') {
    return { provider: configuredProvider, model: configuredModel, source: 'config' }
  }
  if (agents === undefined) return undefined
  let list
  try {
    list = agents.list()
  } catch {
    return undefined
  }
  for (let index = list.length - 1; index >= 0; index -= 1) {
    let events
    try {
      const session = list[index]?.session
      events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    } catch {
      continue
    }
    for (let cursor = events.length - 1; cursor >= 0; cursor -= 1) {
      const event = events[cursor]
      if (event?.type !== 'request/header') continue
      const config = event.data?.header?.config
      if (typeof config?.provider === 'string' && config.provider !== ''
        && typeof config?.model === 'string' && config.model !== '') {
        return { provider: config.provider, model: config.model, source: 'session' }
      }
    }
  }
  return undefined
}

/**
 * Run one consolidation request.
 * @param llm - Host `llm` service.
 * @param request - route, candidates, limits.
 * @param signal - cancellation.
 * @returns `{ memories, usage }` or `{ error }`.
 */
async function consolidateOnce(llm, request, signal) {
  const controller = new AbortController()
  const forward = () => { controller.abort() }
  if (signal !== undefined) {
    if (signal.aborted) return { error: 'cancelled' }
    signal.addEventListener('abort', forward, { once: true })
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, request.timeoutMs)
  try {
    const known = new Set(request.candidates.map(candidate => candidate.id))
    let text = ''
    let usage
    let terminal
    for await (const chunk of llm.stream({
      provider: request.provider,
      model: request.model,
      system: SYSTEM,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: chunkPrompt(request.candidates, request.limit) }],
      }],
      maxTokens: request.maxTokens,
      signal: controller.signal,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'usage') usage = chunk.usage
      else if (chunk.type === 'finish') {
        terminal = chunk.reason
        break
      } else if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')) {
        return { error: 'the model called a tool instead of consolidating' }
      }
    }
    if (timedOut) return { error: `timeout after ${String(request.timeoutMs)} ms` }
    if (terminal === undefined) return { error: 'stream ended without a finish chunk' }
    if (terminal.kind === 'error') return { error: terminal.failure?.message ?? 'model request failed' }
    if (terminal.kind === 'aborted') return { error: 'cancelled' }
    if (terminal.kind !== 'stop') return { error: `model ended with ${String(terminal.kind)}` }
    const parsed = parseReply(text)
    if (parsed === undefined) return { error: 'reply is not JSON' }
    const list = Array.isArray(parsed.memories) ? parsed.memories : []
    const memories = []
    for (const raw of list.slice(0, request.limit)) {
      const memory = normalizeMemory(raw, known)
      if (memory !== undefined) memories.push(memory)
    }
    const inputTokens = usage?.inputTokens ?? 0
    const outputTokens = usage?.outputTokens ?? 0
    return {
      memories,
      usage: { inputTokens, outputTokens, totalTokens: usage?.totalTokens ?? inputTokens + outputTokens },
    }
  } catch (error) {
    if (timedOut) return { error: `timeout after ${String(request.timeoutMs)} ms` }
    return { error: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
    if (signal !== undefined) signal.removeEventListener('abort', forward)
  }
}

/**
 * Consolidate every chunk, tolerating individual failures.
 * @param llm - Host `llm` service.
 * @param request - route, chunks, limits.
 * @param signal - cancellation.
 * @returns `{ memories, usage, errors }`.
 */
export async function consolidate(llm, request, signal) {
  const memories = []
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  const errors = []
  for (const chunk of chunked(request.candidates, CHUNK_SIZE)) {
    if (signal?.aborted) {
      errors.push('cancelled')
      break
    }
    const limit = Math.max(3, Math.ceil(chunk.length / 3))
    const result = await consolidateOnce(llm, { ...request, candidates: chunk, limit }, signal)
    if (result.error !== undefined) {
      errors.push(result.error)
      continue
    }
    memories.push(...result.memories)
    usage.inputTokens += result.usage.inputTokens
    usage.outputTokens += result.usage.outputTokens
    usage.totalTokens += result.usage.totalTokens
  }
  return { memories, usage, errors }
}

/** Split an array into fixed-size chunks. */
export function chunked(items, size) {
  const out = []
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size))
  return out
}
