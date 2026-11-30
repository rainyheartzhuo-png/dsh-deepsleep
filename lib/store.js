/**
 * Durable storage for the sleep-cycle memory.
 *
 * Everything lives under `$DSH_HOME/plugin-data/dsh-deepsleep/`.
 *
 * Two guarantees, both learned the hard way by other memory plugins:
 *
 * - **Atomic publish.** A write stages into a sibling file opened with `wx`,
 *   fsyncs, then renames over the target. A crash leaves either the complete
 *   old document or the complete new one, never a truncated file, and two
 *   writers racing on the same staged name fail loudly instead of truncating
 *   each other.
 * - **Read-before-write merge.** A cycle reads the whole bank, spends seconds
 *   on a model call, then writes it back. Anything another writer stored
 *   during that window would be lost by a blind overwrite, so every save
 *   merges against what is on disk first.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Root directory owned by this plugin inside the Harness home. */
export function dataDir() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'plugin-data', 'dsh-deepsleep')
}

/** One file inside {@link dataDir}. */
export function dataPath(name) {
  return join(dataDir(), name)
}

/**
 * Read one JSON document, falling back to a fresh copy of `fallback`.
 * A malformed or unreadable file is treated as absent rather than fatal: memory
 * is a derived cache, never the only copy of anything the user typed.
 * @param name - file name inside the data directory.
 * @param fallback - value used when the file is missing or invalid.
 * @returns the parsed document or the fallback.
 */
export async function readJson(name, fallback) {
  try {
    return JSON.parse(await readFile(dataPath(name), 'utf8'))
  } catch {
    return JSON.parse(JSON.stringify(fallback))
  }
}

/**
 * Atomically replace one text file.
 *
 * `wx` makes the staged name exclusive, so a concurrent writer cannot silently
 * reuse ours; `sync()` runs before the rename, so the rename cannot publish a
 * name whose content is still only in the page cache. The cleanup in `finally`
 * preserves the original failure instead of masking it with a cleanup error.
 * @param file - absolute target path.
 * @param text - complete file content.
 */
export async function writeTextAtomic(file, text) {
  await mkdir(dirname(file), { recursive: true })
  const staged = `${file}.${randomUUID()}.tmp`
  let mode = 0o600
  try {
    mode = (await stat(file)).mode & 0o777
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  let handle
  let created = false
  let committed = false
  try {
    handle = await open(staged, 'wx', mode)
    created = true
    // Windows has no POSIX mode bits; fchmod there throws.
    if (process.platform !== 'win32') await handle.chmod(mode)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(staged, file)
    committed = true
  } finally {
    if (handle !== undefined) {
      try { await handle.close() } catch { /* the original failure stands */ }
    }
    if (created && !committed) {
      try { await rm(staged, { force: true }) } catch { /* ditto */ }
    }
  }
}

/**
 * Atomically replace one JSON document.
 * @param name - file name inside the data directory.
 * @param value - JSON-serializable document.
 */
export async function writeJson(name, value) {
  await writeTextAtomic(dataPath(name), `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * Merge against what is on disk, then publish the merged document.
 *
 * The merge callback receives the document currently on disk (or `fallback`)
 * and returns the complete document to write. It must be total: it runs inside
 * the write chain, where a throw would silently drop the save.
 * @param name - file name inside the data directory.
 * @param fallback - value used when the file is missing or invalid.
 * @param merge - pure function from the on-disk document to the document to write.
 * @returns the merged document that was published.
 */
export async function mergeJson(name, fallback, merge) {
  const onDisk = await readJson(name, fallback)
  const merged = merge(onDisk)
  await writeJson(name, merged)
  return merged
}

/**
 * Write one text artifact (an export) beside the memory bank.
 * Exports are regenerable from the session log, so they skip the staging dance.
 * @param name - file name inside the data directory.
 * @param text - complete file content.
 * @returns the absolute path written.
 */
export async function writeTextFile(name, text) {
  const file = dataPath(name)
  await mkdir(dirname(file), { recursive: true })
  await writeTextAtomic(file, text)
  return file
}

/**
 * Serialize an async operation behind every operation already queued.
 * @param chain - current tail of the chain.
 * @param operation - work to run after the tail settles.
 * @returns the new tail, which never rejects.
 */
export function enqueue(chain, operation) {
  return chain.then(operation, operation).catch(() => undefined)
}
