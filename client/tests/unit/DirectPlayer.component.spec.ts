import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlayerStatus } from "ott-common/models/types";
import type { QueueItem } from "ott-common/models/video";
import { type MediaPlayer, useCaptions, useQualities } from "@/components/composables";
// loaded up front so OmniPlayer's async import of it resolves at once
import DirectPlayer from "@/components/players/DirectPlayer.vue";
import OmniPlayer from "@/components/players/OmniPlayer.vue";
import { mountComponent } from "./component-test-utils";

vi.mock("movi-player/element/slim", () => ({ MoviPlayer: {} }));
vi.mock("movi-player/movi.wasm?url", () => ({ default: "movi.wasm" }));

const { renderers } = vi.hoisted(() => ({ renderers: [] as unknown[] }));
vi.mock("@/components/players/jassub-subtitle-renderer", () => ({
	JassubSubtitleRenderer: class {
		constructor() {
			renderers.push(this);
		}
	},
}));

class FakeMovi extends HTMLElement {
	src = "";
	paused = true;
	currentTime = 0;
	startat = 0;
	isHDRContent = false;
	embedded: { id: number; codec: string; language?: string }[] = [];
	source = vi.fn((value: { video: { src: string } }) => {
		this.src = value.video.src;
		this.currentTime = 0;
		// a play() made before this microtask is lost
		queueMicrotask(() => {
			this.paused = true;
		});
	});
	selectSubtitleLang = vi.fn(async () => true);
	setSubtitleRenderer = vi.fn();
	player = {
		getSubtitleTracks: () => this.embedded,
		selectSubtitleTrack: vi.fn(async () => true),
		addSubtitleTrack: vi.fn(),
	};
	async play() {
		this.paused = false;
	}
	pause() {
		this.paused = true;
	}
}
customElements.define("movi-player", FakeMovi);

const settle = async () => {
	for (let i = 0; i < 5; i++) {
		await flushPromises();
	}
};
const direct = (id: string, extra: Partial<QueueItem> = {}) =>
	({ service: "direct", id, mime: "video/mp4", ...extra } as QueueItem);
const manifestItem = (id: string) => direct(id, { mime: "application/json" });
const manifestResponse = (id: string) => ({
	ok: true,
	json: async () => ({
		sources: [
			{ url: `${id}-1080`, quality: 1080 },
			{ url: `${id}-720`, quality: 720 },
		],
	}),
});

async function mountPlayer(source: QueueItem) {
	const mounted = mountComponent(OmniPlayer, { props: { source } });
	await vi.waitFor(() => expect(document.querySelector("movi-player")).not.toBeNull());
	await settle();
	const movi = document.querySelector<FakeMovi>("movi-player")!;
	const fire = async (event: string) => {
		if (event === "loadeddata") {
			// movi ends every load by seeking to startat, whatever was set on currentTime before
			movi.currentTime = movi.startat;
		}
		movi.dispatchEvent(new Event(event));
		await settle();
	};
	const directPlayer = mounted.wrapper.findComponent(DirectPlayer).vm.$
		.exposed as unknown as MediaPlayer;
	return { ...mounted, movi, fire, directPlayer };
}

describe("DirectPlayer", () => {
	beforeEach(() => {
		renderers.length = 0;
		useQualities().currentVideoTrack.value = -1;
		useCaptions().currentTrack.value = null;
		useCaptions().isCaptionsEnabled.value = false;
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("stops movi from restoring its own remembered settings over OTT's", async () => {
		// without the attribute movi puts back the last volume, speed and subtitle by itself
		const { movi } = await mountPlayer(direct("a.mp4"));
		expect(movi.getAttribute("persist")).toBe("");
	});

	it("loads a manifest's video once", async () => {
		vi.stubGlobal("fetch", async (url: string) => manifestResponse(url));
		const { movi } = await mountPlayer(manifestItem("a"));
		expect(movi.source.mock.calls.map(([v]) => v.video.src)).toEqual(["a-1080"]);
	});

	it("ignores a manifest that arrives after the video has changed", async () => {
		let answerSlow: (() => void) | undefined;
		vi.stubGlobal("fetch", (url: string) =>
			url === "slow"
				? new Promise(resolve => {
						answerSlow = () => resolve(manifestResponse(url));
				  })
				: Promise.resolve(manifestResponse(url)),
		);
		const { movi, wrapper } = await mountPlayer(manifestItem("slow"));
		await wrapper.setProps({ source: manifestItem("fast") });
		await settle();
		answerSlow?.();
		await settle();
		expect(movi.src).toBe("fast-1080");
	});

	it("keeps the position when the quality changes again before the first change loaded", async () => {
		vi.stubGlobal("fetch", async (url: string) => manifestResponse(url));
		const { movi, fire } = await mountPlayer(manifestItem("a"));
		await fire("loadeddata");
		movi.currentTime = 100;
		useQualities().currentVideoTrack.value = 1;
		await settle();
		useQualities().currentVideoTrack.value = 0;
		await settle();
		await fire("loadeddata");
		expect(movi.src).toBe("a-1080");
		expect(movi.currentTime).toBe(100);
	});

	it("keeps a position that was set while the video was still loading", async () => {
		// a paused room sets its position only once, usually before the video has loaded
		const { movi, fire, directPlayer } = await mountPlayer(direct("a.mp4"));
		directPlayer.setPosition(30);
		await fire("loadeddata");
		expect(movi.currentTime).toBe(30);
		directPlayer.setPosition(40);
		expect(movi.currentTime).toBe(40);
	});

	it("starts the next video from the beginning", async () => {
		const { movi, wrapper, fire, directPlayer } = await mountPlayer(direct("a.mp4"));
		directPlayer.setPosition(30);
		await fire("loadeddata");
		await wrapper.setProps({ source: direct("b.mp4") });
		await settle();
		await fire("loadeddata");
		expect(movi.currentTime).toBeLessThan(1);
	});

	it("never seeks to before the first keyframe", async () => {
		// HEVC files with B-frames typically have it at 0.083; movi shows black when sent to 0
		const { movi, fire, directPlayer } = await mountPlayer(direct("a.mkv"));
		await fire("loadeddata");
		expect(movi.currentTime).toBeGreaterThan(0.083);
		directPlayer.setPosition(0);
		expect(movi.currentTime).toBeGreaterThan(0.083);
	});

	it("plays the next video by itself", async () => {
		const { movi, wrapper, fire } = await mountPlayer(direct("a.mp4"));
		await fire("loadeddata");
		await wrapper.setProps({ source: direct("b.mp4") });
		await settle();
		await fire("loadeddata");
		expect(movi.paused).toBe(false);
	});

	it("stays paused when the room pauses while the video is loading", async () => {
		const { movi, fire, directPlayer } = await mountPlayer(direct("a.mp4"));
		directPlayer.pause();
		await fire("loadeddata");
		expect(movi.paused).toBe(true);
	});

	it.each(["play", "pause"] as const)("stays in %s across a quality change", async action => {
		vi.stubGlobal("fetch", async (url: string) => manifestResponse(url));
		const { movi, fire, directPlayer } = await mountPlayer(manifestItem("a"));
		await fire("loadeddata");
		directPlayer[action]();
		useQualities().currentVideoTrack.value = 1;
		await settle();
		await fire("loadeddata");
		expect(movi.src).toBe("a-720");
		expect(movi.paused).toBe(action === "pause");
	});

	it("leaves the buffering status once playback recovers from a stall", async () => {
		const { store, wrapper, fire } = await mountPlayer(direct("a.mp4"));
		await fire("waiting");
		expect(store.state.playerStatus).toBe(PlayerStatus.buffering);
		await fire("playing");
		expect(store.state.playerStatus).toBe(PlayerStatus.ready);
		expect(wrapper.emitted("playing")).toHaveLength(1);
	});

	it("turns the automatically picked subtitle on only once", async () => {
		// every extra round starts another JASSUB worker and loses the packets already read
		const { movi, fire } = await mountPlayer(direct("a.mkv"));
		movi.embedded = [{ id: 7, codec: "ass", language: "eng" }];
		await fire("loadeddata");
		expect(movi.player.selectSubtitleTrack).toHaveBeenLastCalledWith(7);
		expect(renderers).toHaveLength(1);
	});

	it("turns the subtitle on again for the new file after a quality change", async () => {
		const { movi, fire } = await mountPlayer(direct("a.mkv"));
		movi.embedded = [{ id: 7, codec: "subrip", language: "eng" }];
		await fire("loadeddata");
		movi.player.selectSubtitleTrack.mockClear();
		await fire("loadeddata");
		expect(movi.player.selectSubtitleTrack).toHaveBeenLastCalledWith(7);
	});

	it("doesn't hold up the next video while an old subtitle is still downloading", async () => {
		vi.stubGlobal(
			"fetch",
			(_url: string, { signal }: RequestInit) =>
				new Promise((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(signal.reason));
				}),
		);
		const { movi, wrapper, fire } = await mountPlayer(
			direct("a.mp4", { subtitleUrl: "https://example.com/a.vtt" }),
		);
		await fire("loadeddata");
		await wrapper.setProps({ source: direct("b.mp4") });
		await settle();
		expect(movi.src).toBe("b.mp4");
	});
});
