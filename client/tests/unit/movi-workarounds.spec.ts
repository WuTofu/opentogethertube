import { describe, expect, it } from "vitest";
import { MoviPlayer } from "movi-player/element/slim";
import { applyMoviWorkarounds } from "@/components/players/movi-workarounds";

// Uses the real movi: the workaround sets a private constant, so an upgrade that renames it
// would otherwise bring the black screen back without any error.
describe("movi workarounds", () => {
	const isHeavy = (codec: string) =>
		(
			MoviPlayer.prototype as unknown as { activeAudioIsHeavySoftware(): boolean }
		).activeAudioIsHeavySoftware.call({
			audioDecoder: { usesSoftware: true },
			trackManager: { getActiveAudioTrack: () => ({ codec }) },
		});

	it("lifts the 2s sound requirement that keeps TrueHD and DTS from starting", () => {
		expect(isHeavy("truehd")).toBe(true);
		applyMoviWorkarounds();
		expect(isHeavy("truehd")).toBe(false);
		expect(isHeavy("dts")).toBe(false);
	});
});
