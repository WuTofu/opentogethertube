import JASSUB from "jassub";
import jassubWorkerUrl from "jassub/dist/worker/worker.js?worker&url";
import jassubWasmUrl from "jassub/dist/wasm/jassub-worker.wasm?url";
import jassubModernWasmUrl from "jassub/dist/wasm/jassub-worker-modern.wasm?url";
import type { Packet, SubtitleRenderer, SubtitleTrack } from "movi-player/element";

// JASSUB's default font has no CJK glyphs, so fonts a subtitle asks for but can't be found would
// render as empty boxes. This is the single full WOFF from Google Fonts: its CSS API only gives
// modern browsers ~100 unicode-range slices, and JASSUB can't assemble those. Only downloaded
// (about 4 MB) once a subtitle actually needs the fallback.
const SUBTITLE_FALLBACK_FONT = "Noto Sans Tc";
const SUBTITLE_FALLBACK_FONT_URL =
	"https://fonts.gstatic.com/s/notosanstc/v40/-nFuOG829Oofr2wohFbTp9ifNAn722rq0MXz76Cy_Ck.woff";

// JASSUB needs some track to start with; an embedded track replaces this in configure()
const EMPTY_ASS = "[Script Info]\nScriptType: v4.00+\n\n[Events]\n";

export interface JassubSubtitleRendererOptions {
	/** An external .ass/.ssa file to render. Omit to render the player's embedded track. */
	externalUrl?: string;
}

/**
 * Plugs JASSUB (libass) into movi-player's SubtitleRenderer hook, for full ASS/SSA styling.
 *
 * movi drives it on every animation frame with the media time, which is all an external file
 * needs. For an embedded track, movi also hands over the codec header and each demuxed packet,
 * which map onto libass's Matroska chunk API.
 */
export class JassubSubtitleRenderer implements SubtitleRenderer {
	private readonly externalUrl: string | undefined;
	private jassub: JASSUB | null = null;
	private canvas: HTMLCanvasElement | null = null;
	private ready = false;
	private destroyed = false;
	private delay = 0;
	private header: string | null = null;
	/** What the last render() drew, or "" when it has to draw again regardless. */
	private lastFrame = "";
	// keeps header/packet calls in the order movi made them, across the async ready wait
	private queue: Promise<void> = Promise.resolve();

	constructor(opts: JassubSubtitleRendererOptions = {}) {
		this.externalUrl = opts.externalUrl;
	}

	private get isEmbedded(): boolean {
		return this.externalUrl === undefined;
	}

	mount(container: HTMLElement): void {
		if (this.destroyed) {
			return;
		}
		// The canvas goes next to movi's subtitle overlay, not inside it: movi sets the overlay to
		// display:none on every frame it has no cue of its own (always, while this renderer owns the
		// track) and empties it whenever subtitles are cleared, which would hide or delete the canvas.
		// movi mounts again on the new overlay after a source change; JASSUB already owns this
		// canvas (it was transferred to its worker), so move it instead of making a new one
		if (this.canvas) {
			container.after(this.canvas);
			return;
		}
		const canvas = document.createElement("canvas");
		canvas.style.position = "absolute";
		canvas.style.inset = "0";
		canvas.style.width = "100%";
		canvas.style.height = "100%";
		// JASSUB sizes the canvas to the video's aspect ratio, so this fits it over the picture
		// the same way movi fits the video (objectfit="contain"), clear of the letterbox bars
		canvas.style.objectFit = "contain";
		canvas.style.pointerEvents = "none";
		// same stacking level as movi's own subtitle overlay
		canvas.style.zIndex = "5";
		container.after(canvas);
		this.canvas = canvas;

		const common = {
			canvas,
			workerUrl: jassubWorkerUrl,
			wasmUrl: jassubWasmUrl,
			modernWasmUrl: jassubModernWasmUrl,
			// fall back to remote font queries so styles using fonts not installed locally
			// (e.g. CJK/decorative fonts) still render instead of falling back to the default font
			queryFonts: "localandremote" as const,
			availableFonts: { [SUBTITLE_FALLBACK_FONT]: SUBTITLE_FALLBACK_FONT_URL },
			defaultFont: SUBTITLE_FALLBACK_FONT,
		};
		const jassub =
			this.externalUrl !== undefined
				? new JASSUB({ ...common, subUrl: this.externalUrl })
				: new JASSUB({ ...common, subContent: this.header ?? EMPTY_ASS });
		this.jassub = jassub;
		this.enqueue(async () => {
			await jassub.ready;
			this.ready = true;
		});
	}

	configure(_track: SubtitleTrack, extradata?: Uint8Array): Promise<void> {
		if (!this.isEmbedded) {
			return Promise.resolve();
		}
		this.header = extradata ? new TextDecoder().decode(extradata) : EMPTY_ASS;
		const header = this.header;
		return this.enqueue(async jassub => {
			await jassub.renderer.setTrack(header);
		});
	}

	pushPacket(packet: Packet): Promise<void> {
		if (!this.isEmbedded) {
			return Promise.resolve();
		}
		const text = new TextDecoder().decode(packet.data);
		// movi times packets in seconds; libass's ass_process_chunk takes milliseconds
		const timecodeMs = Math.round(packet.timestamp * 1000);
		const durationMs = Math.round(packet.duration * 1000);
		return this.enqueue(async jassub => {
			await jassub.renderer.processChunk(text, timecodeMs, durationMs);
		});
	}

	render(mediaTime: number, videoWidth: number, videoHeight: number): void {
		const jassub = this.jassub;
		if (!jassub || !this.ready || this.destroyed || !videoWidth || !videoHeight) {
			return;
		}
		const time = mediaTime + this.delay;
		// movi calls this every animation frame, also while paused; skip frames that would
		// draw exactly what's already on screen
		const frame = `${time} ${videoWidth}x${videoHeight}`;
		if (frame === this.lastFrame) {
			return;
		}
		this.lastFrame = frame;
		jassub
			.manualRender({
				mediaTime: time,
				width: videoWidth,
				height: videoHeight,
				expectedDisplayTime: performance.now(),
			})
			.catch(e => {
				console.error("JassubSubtitleRenderer: render failed:", e);
			});
	}

	setDelay(seconds: number): void {
		this.delay = seconds;
		this.lastFrame = "";
	}

	clear(): void {
		this.lastFrame = "";
		// an external file is loaded whole, so a seek keeps every event; an embedded track only
		// holds the packets demuxed so far, and movi re-sends them from the seek point
		if (!this.isEmbedded) {
			return;
		}
		const header = this.header ?? EMPTY_ASS;
		this.enqueue(async jassub => {
			await jassub.renderer.freeTrack();
			await jassub.renderer.setTrack(header);
		});
	}

	async destroy(): Promise<void> {
		this.destroyed = true;
		const jassub = this.jassub;
		this.jassub = null;
		this.ready = false;
		this.canvas?.remove();
		this.canvas = null;
		if (jassub) {
			try {
				await jassub.destroy();
			} catch (e) {
				console.error("JassubSubtitleRenderer: error destroying jassub:", e);
			}
		}
	}

	/** Runs `fn` after every earlier call, once JASSUB is ready; dropped if not mounted. */
	private enqueue(fn: (jassub: JASSUB) => Promise<void>): Promise<void> {
		this.queue = this.queue
			.then(async () => {
				const jassub = this.jassub;
				if (!jassub || this.destroyed) {
					return;
				}
				await jassub.ready;
				if (this.jassub !== jassub) {
					return;
				}
				await fn(jassub);
				// the subtitles changed, so redraw even if the video is paused on the same frame
				this.lastFrame = "";
			})
			.catch(e => {
				// caught here so one failed call doesn't reject the chain and skip the rest
				console.error("JassubSubtitleRenderer: subtitle operation failed:", e);
			});
		return this.queue;
	}
}
