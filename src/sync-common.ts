import * as path from "path";
import { createHash } from "crypto";
import type { ContentVersion } from "./version-store";

/** SHA-256 of a text file's content, comparable to `VersionStore.hashFile`. */
export function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function tipOf(chain: ContentVersion[] | undefined): ContentVersion | undefined {
  return chain && chain.length > 0 ? chain[chain.length - 1] : undefined;
}

/**
 * Last-writer-wins comparison: true when `candidate` was edited after `current`.
 * Ties go to `current`. Client and server must both pass the server's version as
 * `current` so that they always agree on the winner.
 */
export function isNewer(
  candidate: ContentVersion | undefined,
  current: ContentVersion | undefined,
): boolean {
  const time = (v: ContentVersion | undefined): number => (v && Date.parse(v.timestamp)) || 0;
  return time(candidate) > time(current);
}

/**
 * Resolve a filename received over the network, refusing anything that is not a
 * markdown file inside `contentRoot`.
 */
export function resolveSyncPath(contentRoot: string, filename: string): string {
  const root = path.resolve(contentRoot);
  const resolved = path.resolve(root, filename);
  if (!resolved.startsWith(root + path.sep) || !resolved.endsWith(".md")) {
    throw new Error(`invalid sync filename: ${filename}`);
  }
  return resolved;
}

/** Runs async tasks one at a time, in the order they were added. */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
