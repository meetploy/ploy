/**
 * Search terms are plain substrings, so LIKE metacharacters have to be escaped
 * before they get wrapped in wildcards — an unescaped "%" would otherwise turn
 * the filter into a match-everything pattern.
 */
export function escapeLikePattern(value: string): string {
	return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}
