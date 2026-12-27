// Atomic file writes shared by config.ts, profile-runtime.ts, and tombstones.ts.
// Writes to a unique sibling temp file with `flag: "wx"`, renames it into place
// (with a bounded retry for transient Windows replace races), and removes the
// temp file on failure.

import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type RenameFn = (oldPath: string, newPath: string) => Promise<void>;

/** Rename with a bounded retry. On Windows, replacing a file that was itself
 *  JUST replaced (a concurrent save racing to the same target) can transiently
 *  fail with EPERM/EACCES/ENOTEMPTY while the previous replacement settles
 *  into the delete-pending state. A short backoff clears it; every other
 *  error (and errors that persist) propagates. */
export async function renameRetry(
  tmp: string,
  path: string,
  tries = 3,
  renameFn: RenameFn = rename,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFn(tmp, path);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt < tries && (code === "EPERM" || code === "EACCES" || code === "ENOTEMPTY")) {
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

/** Write `body` to `path` atomically: ensure parent dir, create a unique
 *  exclusive temp file, rename into place (with Windows retry), and clean up
 *  the temp file on failure. */
export async function writeFileAtomic(
  path: string,
  body: string,
  renameFn: RenameFn = rename,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  // Unique + exclusive temp name: two concurrent writers must never share a tmp
  // file — the loser would truncate the winner's content or rename it away
  // mid-write. "wx" fails loudly on collision instead of corrupting.
  const tmp = `${path}.tmp-${randomUUID().slice(0, 8)}`;
  try {
    await writeFile(tmp, body, { encoding: "utf8", flag: "wx" });
    await renameRetry(tmp, path, 3, renameFn);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}
