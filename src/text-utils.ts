/**
 * Split text into lines matching standard text line semantics (handles CRLF/CR/LF and omits trailing empty slot after final newline).
 */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * Deduplicate string items while preserving insertion order.
 */
export function uniqueStrings(items: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Lexicographical UTF-16 code point sort (deterministic across locales).
 */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortedStrings(items: Iterable<string>): string[] {
  return Array.from(items).sort(compareStrings);
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function collapseWhitespace(text: string): string {
  return text.trim().split(/\s+/).filter(Boolean).join(" ");
}
