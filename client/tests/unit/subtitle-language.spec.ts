import { describe, expect, it } from "vitest";
import { pickSubtitleTrackForLanguages } from "../../src/util/subtitle-language";

const tracks = (...languages: (string | undefined)[]) => languages.map(language => ({ language }));

describe("pickSubtitleTrackForLanguages", () => {
	it("matches the ISO 639-2 codes video containers use against browser language tags", () => {
		// MKV tags tracks "eng"/"ger"; browsers report "en-US"/"de"
		expect(pickSubtitleTrackForLanguages(tracks("jpn", "eng"), ["en-US"])).toBe(1);
		expect(pickSubtitleTrackForLanguages(tracks("eng", "ger"), ["de"])).toBe(1);
	});

	it("follows the user's order of preference, not the track order", () => {
		expect(pickSubtitleTrackForLanguages(tracks("eng", "fre"), ["fr-FR", "en-US"])).toBe(1);
	});

	it("falls back to the next preferred language when the first has no track", () => {
		expect(pickSubtitleTrackForLanguages(tracks("jpn", "eng"), ["ko", "en"])).toBe(1);
	});

	it("picks nothing when no track is in a preferred language", () => {
		// showing a language the user didn't ask for would be worse than showing none
		expect(pickSubtitleTrackForLanguages(tracks("jpn", "kor"), ["en-US"])).toBe(-1);
	});

	it("never treats unknown or missing languages as a match", () => {
		// "und" would otherwise maximize to English and be picked for English users
		expect(pickSubtitleTrackForLanguages(tracks("und", undefined, ""), ["en-US"])).toBe(-1);
	});

	it("prefers the track whose stated script matches the user's", () => {
		// zh-TW reads Traditional Chinese, so the Hant track wins even though it comes second
		expect(pickSubtitleTrackForLanguages(tracks("zh-Hans", "zh-Hant"), ["zh-TW"])).toBe(1);
		expect(pickSubtitleTrackForLanguages(tracks("zh-Hant", "zh-Hans"), ["zh-CN"])).toBe(1);
	});

	it("prefers a track with no stated script over one stating the wrong script", () => {
		// a bare "chi" may well be Traditional; a "zh-Hans" tag definitely isn't
		expect(pickSubtitleTrackForLanguages(tracks("zh-Hans", "chi"), ["zh-TW"])).toBe(1);
	});

	it("still picks a same-language track when every one states another script", () => {
		expect(pickSubtitleTrackForLanguages(tracks("jpn", "zh-Hans"), ["zh-TW"])).toBe(1);
	});

	it("ignores malformed tags instead of throwing", () => {
		expect(pickSubtitleTrackForLanguages(tracks("not a tag!", "eng"), ["??", "en"])).toBe(1);
	});
});
