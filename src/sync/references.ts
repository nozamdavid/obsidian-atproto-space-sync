import { normalizePath } from "obsidian";

/**
 * Extracts attachment / file reference targets from Markdown note content:
 * - Obsidian wiki embeds & links: `![[photo.png]]`, `![[folder/clip.mp4|400]]`, `[[doc.pdf#page=2]]`
 * - Standard Markdown embeds & links: `![alt](assets/image.png)`, `[pdf](docs/file.pdf "title")`
 */
export function extractNoteReferences(markdown: string): string[] {
  const refs = new Set<string>();

  // Wiki links & embeds: [[target]] or ![[target|alias]] or [[target#heading]]
  const wikiRegex = /!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
  for (const match of markdown.matchAll(wikiRegex)) {
    const raw = match[1]?.trim();
    if (raw) {
      refs.add(raw);
    }
  }

  // Standard Markdown links & embeds: ![alt](target) or [label](<target with spaces>)
  const mdRegex = /!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+["'][^"']*["'])?\)/g;
  for (const match of markdown.matchAll(mdRegex)) {
    const raw = (match[1] ?? match[2])?.trim();
    if (!raw || /^(?:https?:|mailto:|obsidian:|at:|#)/i.test(raw)) {
      continue;
    }
    const withoutFragment = raw.split("#")[0]?.split("?")[0] ?? "";
    if (!withoutFragment) continue;
    try {
      refs.add(decodeURIComponent(withoutFragment));
    } catch {
      refs.add(withoutFragment);
    }
  }

  return Array.from(refs);
}

function resolveRelativePath(notePath: string, refTarget: string): string {
  const normRef = refTarget.replace(/\\/g, "/");
  if (!normRef.startsWith("./") && !normRef.startsWith("../")) {
    return normalizePath(normRef);
  }
  const noteDir = normalizePath(notePath).split("/").slice(0, -1);
  const segments = [...noteDir];
  for (const part of normRef.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return normalizePath(segments.join("/"));
}

/**
 * Matches extracted note references against a list of deferred vault paths.
 * Supports exact vault-relative paths, relative `./`/`../` paths, and Obsidian's
 * shortest-path basename matching (e.g. `![[clip.mp4]]` matching `Attachments/clip.mp4`).
 */
export function matchDeferredReferences(
  notePath: string,
  markdown: string,
  deferredPaths: Iterable<string>
): string[] {
  const refs = extractNoteReferences(markdown);
  if (refs.length === 0) return [];

  const deferredList = Array.from(deferredPaths, (p) => normalizePath(p));
  const deferredLower = new Map<string, string>();
  const byBasename = new Map<string, string[]>();

  for (const p of deferredList) {
    const lower = p.toLowerCase();
    deferredLower.set(lower, p);
    const basename = lower.split("/").pop() ?? lower;
    const arr = byBasename.get(basename);
    if (arr) arr.push(p);
    else byBasename.set(basename, [p]);
  }

  const matched = new Set<string>();
  for (const ref of refs) {
    const resolved = resolveRelativePath(notePath, ref).toLowerCase();
    const exact = deferredLower.get(resolved);
    if (exact) {
      matched.add(exact);
      continue;
    }
    // Basename / suffix match (Obsidian shortest-link resolution)
    const refNorm = normalizePath(ref).toLowerCase();
    const exactNorm = deferredLower.get(refNorm);
    if (exactNorm) {
      matched.add(exactNorm);
      continue;
    }
    if (!refNorm.includes("/")) {
      const candidates = byBasename.get(refNorm);
      if (candidates) {
        for (const c of candidates) matched.add(c);
      }
    } else {
      for (const p of deferredList) {
        if (p.toLowerCase().endsWith(`/${refNorm}`)) {
          matched.add(p);
        }
      }
    }
  }

  return Array.from(matched);
}
