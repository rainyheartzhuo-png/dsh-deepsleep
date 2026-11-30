/**
 * Memory segments: independent, named stores that a session opts into.
 *
 * A segment is a closed world. Facts, handoffs and cycle history of one segment
 * never mix with another, and a session that imported no segment behaves as if
 * the plugin were not installed. That isolation is the point: two unrelated
 * projects must not inherit each other's conventions, and a session that is
 * nothing but a quick question must not be handed yesterday's work.
 *
 * On disk:
 *
 * ```
 * plugin-data/dsh-deepsleep/
 *   segments.json                  index: id, name, note, stats
 *   segments/<id>/memory.json      the fact bank for that segment
 *   segments/<id>/handoffs.json    its ledger table
 *   segments/<id>/cycles.json      its sleep history
 *   bindings.json                  sessionId -> segmentId
 * ```
 *
 * A session binds to exactly one segment. Rebinding replaces it; nothing is
 * merged across segments, because a merge would be indistinguishable from
 * corruption the first time two projects disagree.
 */
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { dataDir, readJson, writeJson } from './store.js'

/** The index file listing every segment. */
export const SEGMENTS_INDEX = 'segments.json'

/** The session → segment binding table. */
export const BINDINGS_FILE = 'bindings.json'

/** Where one segment keeps its documents. */
export function segmentDir(id) {
  return join(dataDir(), 'segments', safeSegmentId(id))
}

/** Segments are addressed by an opaque id; never let one escape its directory. */
export function safeSegmentId(id) {
  return String(id ?? '').replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 64)
}

/** Default display name for a segment created without one. */
export function defaultSegmentName(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
}

/**
 * Read the segment index, repairing the shape of anything malformed.
 * @returns `{ version, segments: [...] }`.
 */
export async function readIndex() {
  const raw = await readJson(SEGMENTS_INDEX, { version: 1, segments: [] })
  const segments = Array.isArray(raw?.segments)
    ? raw.segments
      .filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string' && row.id !== '')
      .map(row => ({
        id: safeSegmentId(row.id),
        name: String(row.name ?? row.id).slice(0, 80),
        note: String(row.note ?? '').slice(0, 400),
        createdAt: Number(row.createdAt ?? 0) || Date.now(),
        updatedAt: Number(row.updatedAt ?? 0) || Date.now(),
        stats: row.stats !== null && typeof row.stats === 'object' ? row.stats : {},
      }))
    : []
  return { version: 1, segments }
}

/** Write the segment index back. */
export async function writeIndex(index) {
  await writeJson(SEGMENTS_INDEX, { version: 1, segments: index.segments ?? [] })
}

/**
 * Create a segment and its directory.
 * @param input - `{ name, note }`.
 * @returns the new segment record.
 */
export async function createSegment(input = {}) {
  const index = await readIndex()
  const now = Date.now()
  const id = `seg_${now.toString(36)}_${randomUUID().slice(0, 8)}`
  const segment = {
    id,
    name: String(input.name ?? '').trim().slice(0, 80) || defaultSegmentName(new Date(now)),
    note: String(input.note ?? '').trim().slice(0, 400),
    createdAt: now,
    updatedAt: now,
    stats: {},
  }
  index.segments.push(segment)
  await writeIndex(index)
  await mkdir(segmentDir(id), { recursive: true })
  // Materialize the empty documents so a later read cannot mistake "missing"
  // for "corrupt" and silently start over.
  await writeJson(join('segments', safeSegmentId(id), 'memory.json'), null)
  await writeJson(join('segments', safeSegmentId(id), 'handoffs.json'), {})
  await writeJson(join('segments', safeSegmentId(id), 'cycles.json'), [])
  return segment
}

/**
 * Rename or re-note a segment.
 * @param id - segment id.
 * @param patch - `{ name?, note? }`.
 * @returns the updated record, or undefined when the segment is gone.
 */
export async function updateSegment(id, patch = {}) {
  const index = await readIndex()
  const target = index.segments.find(row => row.id === safeSegmentId(id))
  if (target === undefined) return undefined
  if (patch.name !== undefined) target.name = String(patch.name).trim().slice(0, 80) || target.name
  if (patch.note !== undefined) target.note = String(patch.note).trim().slice(0, 400)
  target.updatedAt = Date.now()
  await writeIndex(index)
  return target
}

/**
 * Delete a segment, its directory and every binding that pointed at it.
 * @param id - segment id.
 * @returns whether anything was removed.
 */
export async function deleteSegment(id) {
  const safe = safeSegmentId(id)
  const index = await readIndex()
  const before = index.segments.length
  index.segments = index.segments.filter(row => row.id !== safe)
  if (index.segments.length === before) return false
  await writeIndex(index)
  try {
    await rm(segmentDir(safe), { recursive: true, force: true })
  } catch {
    // A locked directory leaves an orphan the index no longer references; that
    // is recoverable, while failing the delete is not.
  }
  const bindings = await readBindings()
  let changed = false
  for (const [sessionId, segmentId] of Object.entries(bindings.sessions)) {
    if (segmentId !== safe) continue
    delete bindings.sessions[sessionId]
    changed = true
  }
  if (changed) await writeBindings(bindings)
  return true
}

/** Read the binding table, tolerating a missing or malformed file. */
export async function readBindings() {
  const raw = await readJson(BINDINGS_FILE, { version: 1, sessions: {} })
  const sessions = raw?.sessions !== null && typeof raw?.sessions === 'object' && !Array.isArray(raw.sessions)
    ? raw.sessions
    : {}
  const clean = {}
  for (const [sessionId, segmentId] of Object.entries(sessions)) {
    if (typeof segmentId !== 'string' || segmentId === '') continue
    clean[String(sessionId)] = safeSegmentId(segmentId)
  }
  return { version: 1, sessions: clean }
}

/** Write the binding table back. */
export async function writeBindings(bindings) {
  await writeJson(BINDINGS_FILE, { version: 1, sessions: bindings.sessions ?? {} })
}

/**
 * Whether a segment's directory still holds a bank.
 * @param id - segment id.
 * @returns whether the directory exists.
 */
export async function segmentExists(id) {
  try {
    return (await stat(segmentDir(id))).isDirectory()
  } catch {
    return false
  }
}

/**
 * Move the legacy single-bank documents into a first segment.
 *
 * An existing install has `memory.json` and friends at the top level. They
 * become segment `seg_default`, and nothing is bound until the user imports it,
 * so upgrading never changes what a session sees.
 * @returns the migrated segment, or undefined when there is nothing to migrate.
 */
export async function migrateLegacyBank() {
  const index = await readIndex()
  if (index.segments.length > 0) return undefined
  let legacy
  try {
    legacy = JSON.parse(await readFile(join(dataDir(), 'memory.json'), 'utf8'))
  } catch {
    return undefined
  }
  const now = Date.now()
  const id = 'seg_default'
  const segment = {
    id,
    name: '默认人格（鱼格）',
    note: '由旧版单库自动迁移而来',
    createdAt: Number(legacy?.createdAt ?? 0) || now,
    updatedAt: now,
    stats: {},
  }
  index.segments.push(segment)
  await writeIndex(index)
  await mkdir(segmentDir(id), { recursive: true })
  await writeJson(join('segments', id, 'memory.json'), legacy)
  const handoffs = await readJson('handoffs.json', {})
  await writeJson(join('segments', id, 'handoffs.json'), handoffs ?? {})
  const cycles = await readJson('cycles.json', [])
  await writeJson(join('segments', id, 'cycles.json'), Array.isArray(cycles) ? cycles : [])
  return segment
}
