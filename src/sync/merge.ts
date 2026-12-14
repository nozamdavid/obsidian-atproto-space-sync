/**
 * Zero-dependency 3-way line merge against a common ancestor (`base`).
 *
 * Non-overlapping edits from `local` and `remote` merge cleanly.
 * True overlapping edits (where both sides changed the same lines differently)
 * return `{ clean: false }` — conflict markers (`<<<<<<<`) are NEVER emitted.
 */

export type MergeOutcome =
  | { clean: true; content: string }
  | { clean: false };

interface DiffHunk {
  /** Start line index in base (inclusive). */
  baseStart: number;
  /** End line index in base (exclusive). */
  baseEnd: number;
  /** Replacement lines in the modified side. */
  lines: string[];
}

/**
 * Computes line-level edit hunks transforming `base` into `target` using LCS.
 * Falls back to a single whole-file hunk if the matrix would be too large.
 */
function diffLines(base: string[], target: string[]): DiffHunk[] {
  // Trim common prefix and suffix first so small edits in large notes stay tiny.
  let prefix = 0;
  while (
    prefix < base.length &&
    prefix < target.length &&
    base[prefix] === target[prefix]
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < base.length - prefix &&
    suffix < target.length - prefix &&
    base[base.length - 1 - suffix] === target[target.length - 1 - suffix]
  ) {
    suffix++;
  }

  const baseMid = base.slice(prefix, base.length - suffix);
  const targetMid = target.slice(prefix, target.length - suffix);

  if (baseMid.length === 0 && targetMid.length === 0) {
    return [];
  }

  const m = baseMid.length;
  const n = targetMid.length;

  // Guard memory/CPU for huge diffs (e.g. > 2,000 changed lines on each side).
  if (m * n > 4_000_000) {
    return [
      {
        baseStart: prefix,
        baseEnd: prefix + m,
        lines: targetMid
      }
    ];
  }

  // Standard bottom-up LCS length table (flat Int32Array for speed & low GC).
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (baseMid[i] === targetMid[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
      } else {
        const down = dp[nextRowOffset + j];
        const right = dp[rowOffset + j + 1];
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  // Walk LCS to collect maximal changed hunks relative to `base`.
  const hunks: DiffHunk[] = [];
  let i = 0;
  let j = 0;
  while (i < m || j < n) {
    if (i < m && j < n && baseMid[i] === targetMid[j]) {
      i++;
      j++;
      continue;
    }

    const startI = i;
    const startJ = j;
    while (i < m || j < n) {
      if (i < m && j < n && baseMid[i] === targetMid[j]) {
        break;
      }
      if (
        i < m &&
        (j === n || dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)])
      ) {
        i++;
      } else {
        j++;
      }
    }

    hunks.push({
      baseStart: prefix + startI,
      baseEnd: prefix + i,
      lines: targetMid.slice(startJ, j)
    });
  }

  return hunks;
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function hunksOverlap(a: DiffHunk, b: DiffHunk): boolean {
  // Pure insertions at the exact same base offset overlap.
  if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) {
    return a.baseStart === b.baseStart;
  }
  // An insertion strictly inside a replacement overlaps; an insertion at the
  // boundary of a replacement also overlaps conservatively to avoid mangling.
  if (a.baseStart === a.baseEnd) {
    return a.baseStart >= b.baseStart && a.baseStart <= b.baseEnd;
  }
  if (b.baseStart === b.baseEnd) {
    return b.baseStart >= a.baseStart && b.baseStart <= a.baseEnd;
  }
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}

export function merge3(
  base: string,
  local: string,
  remote: string
): MergeOutcome {
  if (local === remote) return { clean: true, content: local };
  if (local === base) return { clean: true, content: remote };
  if (remote === base) return { clean: true, content: local };

  // Normalize CRLF consistently if all inputs share it; otherwise operate on \n
  const hasCrlf =
    base.includes("\r\n") && local.includes("\r\n") && remote.includes("\r\n");
  const sep = hasCrlf ? "\r\n" : "\n";

  const baseLines = base.split(sep);
  const localLines = local.split(sep);
  const remoteLines = remote.split(sep);

  const localHunks = diffLines(baseLines, localLines);
  const remoteHunks = diffLines(baseLines, remoteLines);

  const out: string[] = [];
  let baseCursor = 0;
  let li = 0;
  let ri = 0;

  while (li < localHunks.length || ri < remoteHunks.length) {
    const lh = localHunks[li];
    const rh = remoteHunks[ri];

    if (lh && rh) {
      if (hunksOverlap(lh, rh)) {
        // Identical overlapping change on both sides -> converge cleanly!
        if (
          lh.baseStart === rh.baseStart &&
          lh.baseEnd === rh.baseEnd &&
          arraysEqual(lh.lines, rh.lines)
        ) {
          out.push(...baseLines.slice(baseCursor, lh.baseStart));
          out.push(...lh.lines);
          baseCursor = lh.baseEnd;
          li++;
          ri++;
          continue;
        }
        return { clean: false };
      }

      if (
        lh.baseStart < rh.baseStart ||
        (lh.baseStart === rh.baseStart && lh.baseEnd < rh.baseEnd)
      ) {
        out.push(...baseLines.slice(baseCursor, lh.baseStart));
        out.push(...lh.lines);
        baseCursor = lh.baseEnd;
        li++;
      } else {
        out.push(...baseLines.slice(baseCursor, rh.baseStart));
        out.push(...rh.lines);
        baseCursor = rh.baseEnd;
        ri++;
      }
    } else if (lh) {
      out.push(...baseLines.slice(baseCursor, lh.baseStart));
      out.push(...lh.lines);
      baseCursor = lh.baseEnd;
      li++;
    } else if (rh) {
      out.push(...baseLines.slice(baseCursor, rh.baseStart));
      out.push(...rh.lines);
      baseCursor = rh.baseEnd;
      ri++;
    }
  }

  out.push(...baseLines.slice(baseCursor));
  return { clean: true, content: out.join(sep) };
}
