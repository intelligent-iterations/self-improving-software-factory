const ZERO_WIDTH = '\u200b';
/**
 * Issue, repository and model text shown on GitHub. It reads the same, but can no longer mention
 * people, close issues, hide text in HTML or put a link behind other words.
 */
export function plain(value: string): string {
  return value.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .replace(/[<@]|&(?=[#A-Za-z])|#(?=\d)|GH-(?=\d)|:\/\/|\bwww(?=\.)|\](?=\s*[([:])/gi, match => match + ZERO_WIDTH)
    // An unclosed code fence would swallow the warnings that follow it.
    .replace(/`{3,}|~{3,}/g, fence => [...fence].join(ZERO_WIDTH));
}
export const plainLine = (value: string): string => plain(value.replace(/\s+/g, ' ').trim());
