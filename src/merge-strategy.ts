import type { ContentVersion } from "./version-store";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const nodeDiff3 = require("node-diff3") as {
  diff3Merge(
    ancestor: string[],
    ours: string[],
    theirs: string[],
    options?: { excludeFalseConflicts?: boolean },
  ): Array<
    | { ok: string[] }
    | { conflict: { a: string[]; o: string[]; b: string[] } }
  >;
};
const { diff3Merge } = nodeDiff3;

export type Diff3Region = ReturnType<typeof diff3Merge>[number];

export interface MergeParams {
  /** Last common ancestor version, or null if no shared history */
  ancestor: ContentVersion | null;
  /** Local tip version */
  ours: ContentVersion;
  /** Incoming tip version */
  theirs: ContentVersion;
  /** File content at the LCA, or null if no common ancestor */
  ancestorContent: string | null;
  /** File content at the local tip */
  oursContent: string;
  /** File content at the incoming tip */
  theirsContent: string;
}

export interface MergeStrategy {
  /** Resolve a three-way merge and return the merged content string. */
  merge(params: MergeParams): string;
}

/**
 * Split text into lines without their newlines, so that a last line matches
 * whether or not a newline follows it. Rejoin with "\n".
 */
function splitLines(text: string): string[] {
  return text === "" ? [] : text.split("\n");
}

const isBlank = (lines: string[]): boolean => lines.every((line) => line.trim() === "");

/**
 * Combine lines that both sides added at the same spot. Lines that both
 * additions start or end with are kept once.
 */
function joinAdditions(first: string[], second: string[], atEndOfFile: boolean): string[] {
  if (isBlank(first)) return second;
  if (isBlank(second)) return first;

  const shorter = Math.min(first.length, second.length);
  let start = 0;
  while (start < shorter && first[start] === second[start]) start++;
  let end = 0;
  while (end < shorter - start && first[first.length - 1 - end] === second[second.length - 1 - end]) end++;

  const firstOnly = first.slice(start, first.length - end);
  // At the end of a file, a last empty string is the final newline, not a blank line.
  if (atEndOfFile && end === 0 && firstOnly[firstOnly.length - 1] === "") firstOnly.pop();
  return [...first.slice(0, start), ...firstOnly, ...second.slice(start)];
}

/**
 * An "unsafe" auto-merge strategy that uses three-way merge via `node-diff3`.
 *
 * - Non-conflicting hunks apply cleanly from both sides.
 * - Text both sides added at the same spot is kept from both, earlier edit first.
 * - Other conflicting hunks resolve by last-writer-wins (LWW) on timestamps.
 * - No conflict markers are ever emitted.
 * - When no common ancestor exists, falls back to LWW on the full content.
 *
 * This is "unsafe" because overlapping edits from the earlier-timestamp side
 * are silently discarded. Designed to be replaced with a CRDT-based strategy.
 */
export class UnsafeAutoMerge implements MergeStrategy {
  merge(params: MergeParams): string {
    const { ancestorContent, oursContent, theirsContent, ours, theirs } = params;

    // No common ancestor: LWW on full content
    if (ancestorContent === null) {
      return ours.timestamp >= theirs.timestamp ? oursContent : theirsContent;
    }

    const ancestorLines = splitLines(ancestorContent);
    const oursLines = splitLines(oursContent);
    const theirsLines = splitLines(theirsContent);

    // diff3Merge(a, o, b) — a=ours, o=ancestor, b=theirs
    const regions: Diff3Region[] = diff3Merge(oursLines, ancestorLines, theirsLines) as Diff3Region[];

    const oursIsNewer = ours.timestamp >= theirs.timestamp;
    const resolvedLines: string[] = [];
    regions.forEach((region, index) => {
      if ("ok" in region && region.ok) {
        resolvedLines.push(...region.ok);
      } else if ("conflict" in region && region.conflict) {
        // conflict.a = ours, conflict.o = ancestor, conflict.b = theirs
        const { a, o, b } = region.conflict;
        const [older, newer] = oursIsNewer ? [b, a] : [a, b];
        const bothAdded = isBlank(o);
        resolvedLines.push(
          ...(bothAdded ? joinAdditions(older, newer, index === regions.length - 1) : newer),
        );
      }
    });

    return resolvedLines.join("\n");
  }
}
