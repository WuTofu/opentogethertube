import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Packet, SubtitleTrack } from "movi-player/element";

interface FakeJassub {
	opts: Record<string, unknown>;
	ready: Promise<void>;
	renderer: {
		setTrack: ReturnType<typeof vi.fn>;
		processChunk: ReturnType<typeof vi.fn>;
		freeTrack: ReturnType<typeof vi.fn>;
	};
	manualRender: ReturnType<typeof vi.fn>;
	destroy: ReturnType<typeof vi.fn>;
}

const instances: FakeJassub[] = [];

vi.mock("jassub", () => ({
	default: class {
		opts: Record<string, unknown>;
		ready = Promise.resolve();
		renderer = {
			setTrack: vi.fn().mockResolvedValue(undefined),
			processChunk: vi.fn().mockResolvedValue(undefined),
			freeTrack: vi.fn().mockResolvedValue(undefined),
		};
		manualRender = vi.fn().mockResolvedValue(undefined);
		destroy = vi.fn().mockResolvedValue(undefined);
		constructor(opts: Record<string, unknown>) {
			this.opts = opts;
			instances.push(this as unknown as FakeJassub);
		}
	},
}));

const { JassubSubtitleRenderer } = await import(
	"../../src/components/players/jassub-subtitle-renderer"
);

const ASS_HEADER = "[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nStyle: Default,Arial\n";
const TRACK = { id: 2, type: "subtitle", codec: "ass", subtitleType: "text" } as SubtitleTrack;

function packet(text: string, timestamp: number, duration: number): Packet {
	return {
		streamIndex: 2,
		keyframe: true,
		timestamp,
		dts: timestamp,
		duration,
		data: new TextEncoder().encode(text),
		isIdr: false,
		isRasl: false,
		disposable: false,
	};
}

function mounted(opts?: { externalUrl?: string }) {
	const renderer = new JassubSubtitleRenderer(opts);
	renderer.mount(document.createElement("div"));
	const jassub = instances[instances.length - 1];
	return { renderer, jassub };
}

// lets the renderer's internal queue (ready wait, then the call) run
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe("JassubSubtitleRenderer", () => {
	beforeEach(() => {
		instances.length = 0;
	});

	describe("embedded track", () => {
		it("loads the track's styles from the codec header movi passes on configure", async () => {
			const { renderer, jassub } = mounted();
			await renderer.configure(TRACK, new TextEncoder().encode(ASS_HEADER));
			expect(jassub.renderer.setTrack).toHaveBeenCalledWith(ASS_HEADER);
		});

		it("converts packet times from movi's seconds to libass's milliseconds", async () => {
			// passing seconds through would put a line meant for 12.5s at 12.5ms
			const { renderer, jassub } = mounted();
			await renderer.pushPacket(packet("0,0,Default,,0,0,0,,Hello", 12.5, 2.25));
			expect(jassub.renderer.processChunk).toHaveBeenCalledWith(
				"0,0,Default,,0,0,0,,Hello",
				12500,
				2250,
			);
		});

		it("drops buffered events on clear but keeps the styles, since movi re-sends packets after a seek", async () => {
			const { renderer, jassub } = mounted();
			await renderer.configure(TRACK, new TextEncoder().encode(ASS_HEADER));
			jassub.renderer.setTrack.mockClear();

			renderer.clear();
			await flush();

			expect(jassub.renderer.freeTrack).toHaveBeenCalledOnce();
			expect(jassub.renderer.setTrack).toHaveBeenCalledWith(ASS_HEADER);
		});
	});

	describe("external file", () => {
		it("loads the file by URL", () => {
			const { jassub } = mounted({ externalUrl: "https://example.com/subs.ass" });
			expect(jassub.opts.subUrl).toBe("https://example.com/subs.ass");
		});

		it("ignores embedded packets, so they never mix into the external file", async () => {
			const { renderer, jassub } = mounted({ externalUrl: "https://example.com/subs.ass" });
			await renderer.configure(TRACK, new TextEncoder().encode(ASS_HEADER));
			await renderer.pushPacket(packet("0,0,Default,,0,0,0,,Hello", 1, 1));
			expect(jassub.renderer.setTrack).not.toHaveBeenCalled();
			expect(jassub.renderer.processChunk).not.toHaveBeenCalled();
		});

		it("keeps the file's events on clear, since it is never re-sent", async () => {
			const { renderer, jassub } = mounted({ externalUrl: "https://example.com/subs.ass" });
			renderer.clear();
			await flush();
			expect(jassub.renderer.freeTrack).not.toHaveBeenCalled();
		});
	});

	it("shifts render time by the subtitle delay", async () => {
		const { renderer, jassub } = mounted({ externalUrl: "https://example.com/subs.ass" });
		await flush();
		renderer.setDelay(-1.5);
		renderer.render(10, 1920, 1080);
		expect(jassub.manualRender).toHaveBeenCalledWith(
			expect.objectContaining({ mediaTime: 8.5, width: 1920, height: 1080 }),
		);
	});

	it("doesn't render before jassub is ready", () => {
		const { renderer, jassub } = mounted({ externalUrl: "https://example.com/subs.ass" });
		renderer.render(10, 1920, 1080);
		expect(jassub.manualRender).not.toHaveBeenCalled();
	});

	it("redraws a paused frame when its subtitle arrives late, but not otherwise", async () => {
		// after a seek while paused, movi renders the frame before it has demuxed the subtitle
		const { renderer, jassub } = mounted();
		await flush();
		renderer.render(10, 1920, 1080);
		renderer.render(10, 1920, 1080);
		expect(jassub.manualRender).toHaveBeenCalledTimes(1);

		await renderer.pushPacket(packet("0,0,Default,,0,0,0,,Hello", 9, 5));
		renderer.render(10, 1920, 1080);
		expect(jassub.manualRender).toHaveBeenCalledTimes(2);
	});

	it("puts its canvas beside movi's overlay, not inside it", () => {
		// movi hides its overlay (display:none) whenever it has no cue of its own, which is
		// always while this renderer owns the track, so a canvas inside it would never show
		const host = document.createElement("div");
		const shadow = host.attachShadow({ mode: "open" });
		const overlay = document.createElement("div");
		shadow.appendChild(overlay);

		const renderer = new JassubSubtitleRenderer({
			externalUrl: "https://example.com/subs.ass",
		});
		renderer.mount(overlay);

		expect(overlay.children).toHaveLength(0);
		expect(overlay.nextElementSibling?.tagName).toBe("CANVAS");
	});
});
