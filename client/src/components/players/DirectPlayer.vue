<template>
	<div class="direct">
		<movi-player
			ref="moviElem"
			:wasmurl="moviWasmUrl"
			fallback="native"
			persist=""
			nohotkeys
			objectfit="contain"
			@canplay="onCanPlay"
			@loadeddata="onLoadedData"
			@playing="onPlaying"
			@pause="onPaused"
			@waiting="onBuffering"
			@loadstart="onBuffering"
			@progress="onProgress"
			@trackschange="onTracksChange"
			@ended="onEnd"
			@error="onError"
		/>
	</div>
</template>

<script lang="ts" setup>
import { computed, onMounted, ref, shallowRef, toRefs, watch } from "vue";
import { useI18n } from "vue-i18n";
// The slim build loads its WASM as a separate file instead of carrying it base64'd in the JS.
// Its URL is passed explicitly (wasmurl) because Vite's dev pre-bundling moves the JS away from
// the movi.wasm it would otherwise look for next to itself. Setting wasmurl also turns off movi's
// default hand-off to a native <video> when it can't play a file, so fallback="native" restores it.
// The empty persist stops movi from remembering volume, speed, HDR, subtitles etc. by itself and
// putting them back over OTT's own settings (and the room's speed) after a video loads.
import "movi-player/element/slim";
import moviWasmUrl from "movi-player/movi.wasm?url";
import type { MoviElement, SubtitleTrack } from "movi-player/element";
import type { CaptionTrack, VideoTrack } from "@/models/media-tracks";
import type { CustomMediaManifest } from "ott-common/models/zod-schemas.js";
import { getSubtitleFormatFromUrl, type SubtitleFormat } from "ott-common/subtitles.js";
import type {
	MediaPlayerWithAudioBoost,
	MediaPlayerWithCaptions,
	MediaPlayerWithHdr,
	MediaPlayerWithPlaybackRate,
	MediaPlayerWithQuality,
	MediaPlayerWithStableVolume,
} from "../composables";
import { useCaptions, useHdr, useQualities } from "../composables";
import { pickSubtitleTrackForLanguages } from "@/util/subtitle-language";
import { normalizeVtt } from "@/util/vtt";
import { JassubSubtitleRenderer } from "./jassub-subtitle-renderer";
import { applyMoviWorkarounds } from "./movi-workarounds";

applyMoviWorkarounds();

interface Props {
	service: string;
	videoUrl: string;
	videoMime: string;
	thumbnail?: string;
	subtitleUrl?: string;
}

interface SubtitleSource {
	url: string;
	format: SubtitleFormat;
	name?: string;
	srclang?: string;
	default?: boolean;
}

/** One entry of the captions menu: a subtitle file from the manifest, or a track inside the video. */
type CaptionEntry =
	| { kind: "external"; source: SubtitleSource }
	| { kind: "embedded"; track: SubtitleTrack };

const props = defineProps<Props>();
const { videoUrl, videoMime, thumbnail, subtitleUrl } = toRefs(props);
const { t } = useI18n();
const moviElem = ref<MoviElement | undefined>();
const captions = useCaptions();
const qualities = useQualities();
const hdr = useHdr();
const manifest = ref<CustomMediaManifest | null>(null);
const embeddedTracks = shallowRef<SubtitleTrack[]>([]);

// kept outside subtitleSources's computed() factory to dodge a noVueRefAsOperand false
// positive: biome's nursery rule flags property access on nested callback params when the
// callback lives directly inside a computed(), mistaking plain manifest data for a ref
function textTracksToSubtitleSources(
	tracks: NonNullable<CustomMediaManifest["textTracks"]>,
): SubtitleSource[] {
	return tracks.map(track => ({
		url: track.url,
		format: track.contentType === "text/x-ssa" ? "ass" : "vtt",
		name: track.name,
		srclang: track.srclang,
		default: track.default,
	}));
}

// unifies manifest text tracks and the single legacy subtitleUrl prop into one list
const subtitleSources = computed<SubtitleSource[]>(() => {
	if (videoMime.value === "application/json") {
		return textTracksToSubtitleSources(manifest.value?.textTracks ?? []);
	}
	if (!subtitleUrl.value) {
		return [];
	}
	return [
		{
			url: subtitleUrl.value,
			format: getSubtitleFormatFromUrl(subtitleUrl.value) ?? "vtt",
			default: true,
		},
	];
});

// movi selects external subtitles by language, but manifest tracks may share or leave out srclang,
// so each source gets its own made-up language key instead
function subtitleKey(idx: number): string {
	return `sub-${idx}`;
}

// Manifest tracks always come first: embedded tracks only appear once the video has loaded,
// and appending them keeps every manifest track's index (and so captions.currentTrack) stable.
const captionEntries = computed<CaptionEntry[]>(() => [
	...subtitleSources.value.map(source => ({ kind: "external" as const, source })),
	...embeddedTracks.value.map(track => ({ kind: "embedded" as const, track })),
]);

function isAssCodec(codec: string): boolean {
	return codec === "ass" || codec === "ssa";
}

/** Set per video when no subtitle file is marked default; spent once embedded tracks are known. */
let autoPickPending = false;

/** The caption asked for last, as an index into captionEntries, or -1 for none. */
let wantedCaption = -1;

/** The caption movi is showing (-1 for none), or null when that isn't known: a new file has
 * loaded, or a switch is under way or failed. Tracked here rather than asked of movi, which
 * doesn't count a track drawn through jassub as active. */
let appliedCaption: number | null = null;

// every caption change is chained onto this promise, so switches never race on the async movi
// calls below. Each one applies whatever is wanted by the time it runs, so asking for the same
// caption several times (OmniPlayer's watchers repeat our own changes) only applies it once.
let captionQueue: Promise<void> = Promise.resolve();
let subtitleFetch = new AbortController();

function applyCaption(idx: number): Promise<void> {
	if (idx !== wantedCaption) {
		wantedCaption = idx;
		// don't let a slow download of a subtitle nobody wants any more hold up the queue
		subtitleFetch.abort();
		subtitleFetch = new AbortController();
	}
	// caught here (not left to the caller) so a failed switch doesn't reject the shared chain
	// and skip every switch queued after it
	captionQueue = captionQueue.then(doApplyCaption).catch(e => {
		if ((e as Error)?.name !== "AbortError") {
			console.error("DirectPlayer: failed to apply subtitle track:", e);
		}
	});
	return captionQueue;
}

async function doApplyCaption() {
	const el = moviElem.value;
	const idx = wantedCaption;
	if (!el || idx === appliedCaption) {
		return;
	}
	const entry = idx >= 0 ? captionEntries.value[idx] : undefined;

	// Turn everything off first. Picking an external track makes movi drop an embedded one, but
	// picking an embedded track leaves an external one running, so both would show.
	appliedCaption = null;
	await el.selectSubtitleLang(null);
	await el.player?.selectSubtitleTrack(null);
	el.setSubtitleRenderer(null);

	if (entry?.kind === "external") {
		if (entry.source.format === "ass") {
			el.setSubtitleRenderer(new JassubSubtitleRenderer({ externalUrl: entry.source.url }));
		} else {
			await showVtt(el, entry.source, subtitleKey(idx));
		}
	} else if (entry) {
		// movi hands the whole selected embedded stream to a registered renderer, whatever its
		// codec, so only register jassub for ASS and let movi draw SRT/PGS itself
		if (isAssCodec(entry.track.codec)) {
			el.setSubtitleRenderer(new JassubSubtitleRenderer());
		}
		await el.player?.selectSubtitleTrack(entry.track.id);
	}
	appliedCaption = idx;
}

async function showVtt(el: MoviElement, source: SubtitleSource, key: string) {
	const { player } = el;
	// The native <video> fallback has no addSubtitleTrack, and doesn't need it: there the browser
	// parses the file. movi's own parser needs the file normalized first.
	if (player && "addSubtitleTrack" in player) {
		const response = await fetch(source.url, { signal: subtitleFetch.signal });
		if (!response.ok) {
			throw new Error(`HTTP ${response.status} for ${source.url}`);
		}
		const vtt = normalizeVtt(await response.text());
		player.addSubtitleTrack({
			url: `data:text/vtt;charset=utf-8,${encodeURIComponent(vtt)}`,
			lang: key,
			label: source.name ?? key,
			format: "vtt",
		});
	}
	if (!(await el.selectSubtitleLang(key))) {
		throw new Error(`movi could not show ${source.url}`);
	}
}

const emit = defineEmits<{
	"apiready": [];
	"ready": [];
	"playing": [];
	"paused": [];
	"buffering": [];
	"error": [];
	"end": [];
	"buffer-progress": [progress: number];
	"buffer-spans": [spans: TimeRanges];
}>();

function play() {
	if (!moviElem.value) {
		console.error("player not ready");
		return;
	}
	playOnLoad = true;
	return moviElem.value.play();
}

function pause() {
	if (!moviElem.value) {
		console.error("player not ready");
		return;
	}
	playOnLoad = false;
	moviElem.value.pause();
}

let volume = 100;
let audioBoost = 100;

// movi's volume goes above 1 to boost audio, and clamps to its own maximum (200%)
function applyVolume() {
	if (!moviElem.value) {
		return;
	}
	moviElem.value.volume = (volume / 100) * (audioBoost / 100);
}

function setVolume(v: number) {
	volume = v;
	applyVolume();
}

function setAudioBoost(boost: number): void {
	audioBoost = boost;
	applyVolume();
}

function getPosition() {
	if (!moviElem.value) {
		console.error("player not ready");
		return 0;
	}
	return moviElem.value.currentTime;
}

function setPosition(position: number) {
	if (!moviElem.value) {
		console.error("player not ready");
		return;
	}
	const target = Math.max(position, MIN_POSITION);
	if (isLoaded) {
		moviElem.value.currentTime = target;
	} else {
		moviElem.value.startat = target;
	}
}

function isCaptionsSupported(): boolean {
	return true;
}

function setCaptionsEnabled(enabled: boolean): void {
	if (!moviElem.value || captions.currentTrack.value === null) {
		return;
	}
	if (captionEntries.value.length === 0) {
		return;
	}
	if (!enabled) {
		applyCaption(-1);
		return;
	}
	let idx = captions.currentTrack.value;
	if (idx === -1) {
		idx = 0;
		captions.currentTrack.value = 0;
	}
	if (idx >= captionEntries.value.length) {
		console.warn("DirectPlayer: invalid captions track index:", idx);
		return;
	}
	applyCaption(idx);
}

function isCaptionsEnabled(): boolean {
	return (appliedCaption ?? -1) !== -1;
}

function getCaptionsTracks(): CaptionTrack[] {
	let embeddedCount = 0;
	return captionEntries.value.map(entry => {
		if (entry.kind === "external") {
			return {
				kind: "subtitles",
				label: entry.source.name,
				srclang: entry.source.srclang,
				default: entry.source.default,
			};
		}
		embeddedCount++;
		return {
			kind: "subtitles",
			label:
				entry.track.label ??
				(entry.track.language
					? undefined
					: t("room.embedded-subtitle", { n: embeddedCount })),
			srclang: entry.track.language,
		};
	});
}

function setCaptionsTrack(track: number): void {
	if (!moviElem.value) {
		console.error("player not ready");
		return;
	}
	console.log("DirectPlayer: setCaptionsTrack:", track);
	captions.currentTrack.value = track;
	applyCaption(track);
}

function isQualitySupported(): boolean {
	return manifest.value !== null && manifest.value.sources.length > 1;
}

function getVideoTracks(): VideoTrack[] {
	if (!manifest.value) {
		return [];
	}
	return manifest.value.sources.map(s => ({
		label: s.quality,
		width: 0,
		height: s.quality,
	}));
}

/** The earliest position to seek to, in seconds. The first keyframe is often slightly after 0 (B-frame
 * delay). A seek to before it makes movi search the whole file over the network, and then skip that
 * keyframe and everything up to the next one, so the picture stays black for a long time. */
const MIN_POSITION = 0.1;

/** Whether the current file has loaded. Until then a position has to go through movi's startat:
 * movi ends a load by seeking there (0 by default), which overrides any earlier seek. */
let isLoaded = false;

/** Whether to play once the current file has loaded. movi drops a play() made right after
 * source(), because it only starts loading a microtask later. */
let playOnLoad = false;

function setSource(url: string, startAt = MIN_POSITION) {
	if (!moviElem.value) {
		return;
	}
	isLoaded = false;
	moviElem.value.startat = startAt;
	// subtitles go in with the source: movi only reads <track> children on first connect, so
	// they couldn't follow OTT reusing this element across videos
	const subtitles = subtitleSources.value
		.map((s, i) => ({
			src: s.url,
			lang: subtitleKey(i),
			label: s.name ?? subtitleKey(i),
			format: s.format,
		}))
		// ASS is drawn by jassub through setSubtitleRenderer; movi drawing it too would double it
		.filter(s => s.format !== "ass");
	moviElem.value.source({ video: { src: url }, subtitles });
}

function setVideoTrack(idx: number): void {
	const el = moviElem.value;
	if (!manifest.value || !el) {
		return;
	}
	const source = manifest.value.sources[idx];
	if (!source) {
		return;
	}
	qualities.currentVideoTrack.value = idx;
	// OmniPlayer also calls this when loadVideoSource picks the first quality, which is loading
	if (el.src === source.url) {
		return;
	}
	// while an earlier switch is still loading, the player is paused at 0, so keep what that
	// switch was going to resume
	if (isLoaded) {
		playOnLoad = !el.paused;
	}
	setSource(source.url, isLoaded ? el.currentTime : el.startat);
}

function isAutoQualitySupported(): boolean {
	return false;
}

function getCurrentActiveQuality(): number | null {
	if (!moviElem.value || !manifest.value) {
		return null;
	}
	return manifest.value.sources.findIndex(s => s.url === moviElem.value?.src) ?? -1;
}

function getAvailablePlaybackRates(): number[] {
	return [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
}

function getPlaybackRate(): number {
	if (!moviElem.value) {
		console.error("player not ready");
		return 1;
	}
	return moviElem.value.playbackRate;
}

async function setPlaybackRate(rate: number): Promise<void> {
	if (!moviElem.value) {
		console.error("player not ready");
		return;
	}
	moviElem.value.playbackRate = rate;
}

function setHdrEnabled(enabled: boolean): void {
	if (moviElem.value) {
		moviElem.value.hdr = enabled;
	}
}

function setStableVolumeEnabled(enabled: boolean): void {
	if (moviElem.value) {
		moviElem.value.stableVolume = enabled;
	}
}

let latestLoad = 0;

async function loadVideoSource() {
	console.log("DirectPlayer: loading video source:", videoUrl.value, videoMime.value);
	const el = moviElem.value;
	if (!el) {
		console.error("player not ready");
		return;
	}
	// a newer call takes over from this one, which must then stop at its next await
	const load = ++latestLoad;
	// Fix for captions from previous video still showing after source change; queued so it
	// runs after any switch already in flight
	await applyCaption(-1);
	if (load !== latestLoad) {
		return;
	}
	manifest.value = null;
	embeddedTracks.value = [];
	hdr.isHdrSupported.value = false;

	let url = videoUrl.value;
	if (videoMime.value === "application/json") {
		let loaded: CustomMediaManifest | undefined;
		try {
			const response = await fetch(videoUrl.value);
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}`);
			}
			loaded = (await response.json()) as CustomMediaManifest;
		} catch (e) {
			console.error("DirectPlayer: failed to fetch manifest:", e);
		}
		if (load !== latestLoad) {
			return;
		}
		if (!loaded) {
			emit("error");
			return;
		}
		manifest.value = loaded;
		const firstSource = manifest.value.sources[0];
		if (!firstSource) {
			console.error("DirectPlayer: manifest has no sources");
			emit("error");
			return;
		}
		url = firstSource.url;

		qualities.videoTracks.value = getVideoTracks();
		qualities.currentVideoTrack.value = 0;
	} else {
		qualities.videoTracks.value = [];
		qualities.currentVideoTrack.value = -1;
	}

	captions.captionsTracks.value = getCaptionsTracks();
	const defaultTrackIdx = subtitleSources.value.findIndex(s => s.default);
	captions.currentTrack.value = defaultTrackIdx;
	autoPickPending = defaultTrackIdx === -1;
	captions.isCaptionsEnabled.value = defaultTrackIdx !== -1;

	el.poster = thumbnail.value ?? "";
	setSource(url);
	// this is needed to get the player to keep playing after the previous video has ended
	playOnLoad = true;

	console.log("DirectPlayer: current subtitle track:", captions.currentTrack.value);
	console.log("DirectPlayer: current video track:", qualities.currentVideoTrack.value);

	emit("apiready");
}

function onCanPlay() {
	emit("ready");
}

function onLoadedData() {
	const el = moviElem.value;
	if (!el) {
		return;
	}
	isLoaded = true;
	if (playOnLoad) {
		el.play().catch(e => {
			console.warn("DirectPlayer: autoplay failed:", e);
		});
	}
	// only known once the video has loaded, not yet when apiready fires
	hdr.isHdrSupported.value = el.isHDRContent;

	// A new file (first load or quality switch) starts with no subtitle selected, and its
	// embedded track ids may differ, so (re)apply the chosen track now. The embedded list comes
	// from the new file.
	captionQueue = captionQueue.then(() => {
		appliedCaption = null;
	});
	refreshEmbeddedTracks();
	if (autoPickEmbeddedTrack()) {
		return;
	}
	const idx = captions.isCaptionsEnabled.value ? captions.currentTrack.value ?? -1 : -1;
	if (idx >= captionEntries.value.length) {
		captions.currentTrack.value = -1;
		captions.isCaptionsEnabled.value = false;
		applyCaption(-1);
		return;
	}
	applyCaption(idx);
}

function refreshEmbeddedTracks() {
	embeddedTracks.value = moviElem.value?.player?.getSubtitleTracks() ?? [];
	// OmniPlayer only reads the track list on apiready, which is before embedded tracks exist
	captions.captionsTracks.value = getCaptionsTracks();
}

function onTracksChange() {
	refreshEmbeddedTracks();
	autoPickEmbeddedTrack();
}

/**
 * With no default subtitle, turns on the embedded track in the user's language, if there is one.
 * Runs once per video: embedded tracks only appear after load (on loadeddata or trackschange,
 * whichever comes first), and a later run would override a track the user picked since.
 */
function autoPickEmbeddedTrack(): boolean {
	if (!autoPickPending || embeddedTracks.value.length === 0) {
		return false;
	}
	autoPickPending = false;
	// something is already showing, picked by the user while the video loaded
	if (captions.isCaptionsEnabled.value) {
		return false;
	}
	const embeddedIdx = pickSubtitleTrackForLanguages(
		embeddedTracks.value,
		navigator.languages?.length ? navigator.languages : [navigator.language],
	);
	if (embeddedIdx === -1) {
		return false;
	}
	// embedded entries come after the manifest ones in captionEntries
	const idx = subtitleSources.value.length + embeddedIdx;
	captions.currentTrack.value = idx;
	captions.isCaptionsEnabled.value = true;
	applyCaption(idx);
	return true;
}

function onPlaying() {
	emit("playing");
	// movi only fires canplay after a load or a seek, not when it recovers from a stall, so
	// without this the player status would stay "buffering"
	emit("ready");
}

function onPaused() {
	emit("paused");
}

function onBuffering() {
	emit("buffering");
}

function onProgress() {
	const el = moviElem.value;
	if (!el) {
		return;
	}
	const buffered = el.buffered;
	emit("buffer-spans", buffered);
	const duration = el.duration;
	let bufferedTotal = 0;
	for (let i = 0; i < buffered.length; i++) {
		bufferedTotal += buffered.end(i) - buffered.start(i);
	}
	const bufferedPercentage = duration > 0 ? bufferedTotal / duration : 0;
	emit("buffer-progress", bufferedPercentage);
}

function onEnd() {
	emit("end");
}

function onError(err: Event) {
	emit("error");
	console.error("DirectPlayer: error:", (err as CustomEvent).detail ?? err);
}

onMounted(() => {
	loadVideoSource();
});

// no unmount cleanup: removing <movi-player> from the DOM tears down its player, decoders,
// AudioContext and the registered subtitle renderer

watch([videoUrl, subtitleUrl], () => {
	console.log("DirectPlayer: videoUrl or subtitleUrl changed");
	loadVideoSource();
});

defineExpose({
	play,
	pause,
	setVolume,
	getPosition,
	setPosition,
	isCaptionsSupported,
	setCaptionsEnabled,
	isCaptionsEnabled,
	getCaptionsTracks,
	setCaptionsTrack,
	isQualitySupported,
	getVideoTracks,
	setVideoTrack,
	isAutoQualitySupported,
	getCurrentActiveQuality,
	getAvailablePlaybackRates,
	getPlaybackRate,
	setPlaybackRate,
	setAudioBoost,
	setHdrEnabled,
	setStableVolumeEnabled,
} satisfies MediaPlayerWithCaptions & MediaPlayerWithPlaybackRate & MediaPlayerWithAudioBoost & MediaPlayerWithQuality & MediaPlayerWithHdr & MediaPlayerWithStableVolume);
</script>

<!-- biome-ignore lint/suspicious/useScopedStyles: biome migration -->
<style lang="scss">
.direct {
	position: relative;
	display: flex;
	align-items: center;
	justify-content: center;
	max-width: 100%;
	max-height: 100%;
	width: 100%;
	height: 100%;
}

.direct movi-player {
	display: block;
	width: 100%;
	height: 100%;
}
</style>
