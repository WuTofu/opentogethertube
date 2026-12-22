/**
 * Rewrites a WebVTT file into the subset movi-player's parser reads: LF line endings, and hours in
 * every timestamp. Both CRLF and "MM:SS.mmm" are valid WebVTT, but movi runs all cues of a CRLF
 * file together and drops cues without hours.
 */
export function normalizeVtt(vtt: string): string {
	return vtt
		.replace(/\r\n?/g, "\n")
		.replace(/^.*-->.*$/gm, line =>
			line.replace(
				/(^|[\s>])(\d{2}:\d{2}\.\d{3})/g,
				(_, before, time) => `${before}00:${time}`,
			),
		);
}
