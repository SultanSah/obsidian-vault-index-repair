// @ts-check
import { readFile, rename, writeFile } from 'node:fs/promises';

/**
 * Read a JSON state file. A missing file returns the fallback; a corrupt file is
 * kept aside as `<file>.corrupt-<ts>` so nothing is silently overwritten.
 * @template T
 * @param {string} file
 * @param {T} fallback
 * @param {{ onCorrupt?: (kept: string) => void }} [options]
 * @returns {Promise<T>}
 */
export async function readJsonState(file, fallback, options = {}) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return fallback;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    const kept = `${file}.corrupt-${Date.now()}`;
    await rename(file, kept).catch(() => undefined);
    options.onCorrupt?.(kept);
    return fallback;
  }
}

/**
 * @param {string} file
 * @param {unknown} value
 */
export async function writeJsonState(file, value) {
  await writeFileAtomic(file, Buffer.from(JSON.stringify(value), 'utf8'));
}

/**
 * @param {string} file
 * @param {Buffer} data
 */
export async function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, file);
}
