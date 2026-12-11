import { realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * The real paths of a workspace (M1-3).
 *
 * A session may only touch its own workspace, and a word check on the path
 * is not that check: a junction or a symlink inside the workspace points
 * somewhere else, and a path that leaves through it is still a path that
 * leaves.
 *
 * The paths are therefore resolved before they are compared. The resolution
 * follows the links the operating system knows, so a junction that points
 * out of the workspace is seen as what it is.
 */

/**
 * Resolves one path that exists.
 *
 * The native resolution is used where the platform has it: on Windows it
 * follows junctions, which the plain resolution may leave alone.
 */
export function realPath(target: string): string {
  const native = (realpathSync as { native?: (path: string) => string }).native;
  if (typeof native === 'function') return native.call(realpathSync, target);
  return realpathSync(target);
}

/**
 * Resolves a path that may not exist yet.
 *
 * A file that is about to be written does not exist, so the nearest
 * existing ancestor is resolved and the rest of the path is appended to it.
 * A link in the middle of the path is therefore still followed.
 */
export function resolveRealPath(target: string): string {
  const absolute = path.resolve(target);
  let current = absolute;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realPath(current);
      return tail.length === 0 ? real : path.join(real, ...tail);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * True when the candidate lies inside the root.
 *
 * The root and the candidate are both resolved by the caller, so the
 * comparison is between real paths and not between words.
 */
export function isInside(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * A path without the prefix the operating system adds for the raw form.
 *
 * The raw form is the right one for the file system and the wrong one for
 * a message a human reads.
 */
export function displayPath(value: string): string {
  return value.startsWith('\\\\?\\') ? value.slice(4) : value;
}
