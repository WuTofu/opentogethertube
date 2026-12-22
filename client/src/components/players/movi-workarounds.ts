import { MoviPlayer } from "movi-player/element/slim";

const NO_CODEC = /(?!)/;

/**
 * Keep movi 0.4.1 from getting stuck on a black screen with TrueHD or DTS sound.
 *
 * For those codecs, movi only starts playing with over 2s of sound buffered, but it stops reading
 * once the video queue is full, which can be just short of that. Matching no codec gives them the
 * 0.5s that every other software-decoded codec needs.
 *
 * This sets a private constant, so check whether it's still needed when upgrading movi.
 */
export function applyMoviWorkarounds(): void {
	(MoviPlayer as unknown as { HEAVY_SOFTWARE_AUDIO: RegExp }).HEAVY_SOFTWARE_AUDIO = NO_CODEC;
}
