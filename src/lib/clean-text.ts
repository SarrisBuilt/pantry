/**
 * One line of plain text out of something another program sent: valid Unicode,
 * single spaces, no control characters and none that hide, join or reorder text.
 */
export function cleanText(s: string, max = Infinity): string {
  return s
    .replace(/[\t-\r\x85]/g, " ")
    // Before the spaces: \s also matches the byte order mark, which separates nothing.
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .toWellFormed();
}
