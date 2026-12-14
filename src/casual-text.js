const FORMAL_PUNCTUATION = /[,،.。:：;؛()（）]/g;

export function filterCasualPunctuation(value) {
  return String(value ?? "")
    .replace(FORMAL_PUNCTUATION, " ")
    .replace(/[\\t\\r\\n]+/g, " ")
    .replace(/\\s{2,}/g, " ")
    .trim();
}
