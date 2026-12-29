import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { log } from "../log";

/**
 * Keeps finished translations on disk, so that a restart does not mean paying
 * for them again. There is one small file per piece of a film, and nothing is
 * ever removed: a whole film takes well under 1 MB.
 *
 * A problem with the disk never stops a translation. It is only logged.
 */

/** An empty TRANSLATIONS_DIR switches the storage off. */
export function storageFolder(): string | undefined {
  const dir = (process.env.TRANSLATIONS_DIR ?? "translations").trim();
  return dir === "" ? undefined : path.resolve(dir);
}

/** The stored texts, or undefined when there are none that can be used. */
export async function loadTexts(key: string, count: number): Promise<string[] | undefined> {
  const dir = storageFolder();
  if (!dir) return undefined;

  const file = path.join(dir, `${key}.json`);
  try {
    const texts: unknown = JSON.parse(await fs.readFile(file, "utf8"));
    if (isListOfTexts(texts) && texts.length === count) return texts;
    log.warn(`${file} is damaged, translating again`);
  } catch (error) {
    const notStoredYet = (error as NodeJS.ErrnoException).code === "ENOENT";
    if (!notStoredYet) log.warn(`could not read ${file}: ${messageOf(error)}`);
  }
  return undefined;
}

export async function saveTexts(key: string, texts: string[]): Promise<void> {
  await writeStoredFile(`${key}.json`, JSON.stringify(texts));
}

/** Writes a file in the storage folder. The name may contain a subfolder. */
export async function writeStoredFile(name: string, content: string): Promise<void> {
  const dir = storageFolder();
  if (!dir) return;

  const file = path.join(dir, name);
  // Written under another name first, so a crash cannot leave half a file.
  const unfinished = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(unfinished, content, "utf8");
    await fs.rename(unfinished, file);
  } catch (error) {
    log.warn(`could not write ${file}: ${messageOf(error)}`);
  }
}

function isListOfTexts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((text) => typeof text === "string");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
