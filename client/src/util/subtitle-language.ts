interface ParsedTag {
	language: string;
	/** Only set when the tag itself says so ("zh-Hant", "zh-TW"), never guessed from the language. */
	script: string | undefined;
}

// Canonicalizes both BCP 47 tags ("en-US") and the ISO 639-2 codes video containers use
// ("eng", "chi", "ger"), which Intl maps to their two-letter form.
function parseTag(tag: string | undefined): ParsedTag | null {
	if (!tag) {
		return null;
	}
	let locale: Intl.Locale;
	try {
		locale = new Intl.Locale(tag);
	} catch {
		return null;
	}
	// "und" is the container's way of saying the language is unknown
	if (!locale.language || locale.language === "und") {
		return null;
	}
	const explicit = locale.script !== undefined || locale.region !== undefined;
	return {
		language: locale.language,
		script: explicit ? locale.maximize().script : undefined,
	};
}

/**
 * Picks the subtitle track that best matches the user's preferred languages, in order of
 * preference. A track in the same language counts as a match; among those, one whose tag states
 * the same script wins, so a zh-TW user gets a track tagged "zh-Hant" over one tagged "zh-Hans".
 *
 * @returns the index into `tracks`, or -1 when no track is in any preferred language.
 */
export function pickSubtitleTrackForLanguages(
	tracks: readonly { language?: string }[],
	preferredLanguages: readonly string[],
): number {
	const parsedTracks = tracks.map(t => parseTag(t.language));
	for (const preferred of preferredLanguages) {
		const language = parseTag(preferred)?.language;
		if (!language) {
			continue;
		}
		const script = new Intl.Locale(preferred).maximize().script;
		const sameLanguage = parsedTracks.filter(t => t?.language === language);
		// a track whose tag names a different script is a worse match than an untagged one
		const best =
			sameLanguage.find(t => t?.script === script) ??
			sameLanguage.find(t => t?.script === undefined) ??
			sameLanguage[0];
		if (best) {
			return parsedTracks.indexOf(best);
		}
	}
	return -1;
}
