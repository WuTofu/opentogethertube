import { describe, expect, it } from "vitest";
import { normalizeVtt } from "../../src/util/vtt";

describe("normalizeVtt", () => {
	it("adds the hours movi-player's parser requires", () => {
		// movi silently drops cues whose timestamps have no hours
		expect(normalizeVtt("WEBVTT\n\n00:01.000 --> 00:04.500 line:0\nhi\n")).toBe(
			"WEBVTT\n\n00:00:01.000 --> 00:00:04.500 line:0\nhi\n",
		);
	});

	it("converts CRLF, which movi would read as one single cue", () => {
		expect(normalizeVtt("WEBVTT\r\n\r\n00:00:01.000 --> 00:00:02.000\r\na\r\n")).toBe(
			"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\na\n",
		);
	});

	it("leaves complete timestamps and cue text alone", () => {
		const vtt = "WEBVTT\n\n01:00:01.000 --> 01:00:02.000\nmeet at 10:30.500\n";
		expect(normalizeVtt(vtt)).toBe(vtt);
	});
});
