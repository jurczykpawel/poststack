/**
 * Length of a text the way the platform counts it toward its limit. Compose runs this same function
 * in the browser (its source goes into the page), so it must not use anything from outside itself.
 */
export function textLength(platform: string, text: string): number {
  if (platform === "discord") return Array.from(text).length;
  const x = platform === "x" || platform === "twitter";
  if (!x && platform !== "threads") return text.length;
  let total = 0;
  if (x) {
    // X shortens every link to 23 characters, also one written without https:// on a common domain.
    const link = /https?:\/\/(?:[\p{L}\p{N}_-]+\.)+\p{L}{2,}(?::\d+)?(?:[/#][!#-;=@-~\u{a1}-\u{24f}]*)?(?:\?[!-~]*)?|(?<![\p{L}\p{N}@_./-])(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|app|co|pl|eu|uk|de|me|tv|info|shop|academy)(?![\p{L}\p{N}@-])(?:[/#][!#-;=@-~\u{a1}-\u{24f}]*)?(?:\?[!-~]*)?/giu;
    text = text.normalize("NFC").replace(link, (match) => {
      const tail = /[.,:;!?'")\]}…]*$/.exec(match)![0];
      total += 23;
      return tail.includes(")") && match.includes("(") ? "" : tail;
    });
  }
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    if (/\p{Emoji_Presentation}|\p{Emoji}\uFE0F|\p{Regional_Indicator}/u.test(segment)) total += x ? 2 : new TextEncoder().encode(segment).length;
    else if (!x) total += segment.length;
    else for (const char of segment) {
      const code = char.codePointAt(0)!;
      total += code <= 4351 || (code >= 8192 && code <= 8205) || (code >= 8208 && code <= 8223) || (code >= 8242 && code <= 8247) ? 1 : 2;
    }
  }
  return total;
}
