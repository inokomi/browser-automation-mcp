export interface Truncated {
  text: string;
  truncated: boolean;
  totalChars: number;
}

/** Cut text to `max` characters, marking the cut so the model knows content is missing. */
export function truncate(text: string, max: number): Truncated {
  if (text.length <= max) return { text, truncated: false, totalChars: text.length };
  return {
    text: `${text.slice(0, max)}\n…[truncated ${text.length - max} of ${text.length} characters]`,
    truncated: true,
    totalChars: text.length,
  };
}

/** Collapse runs of blank lines / trailing spaces that bloat innerText output. */
export function normalizeWhitespace(text: string): string {
  return text
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
