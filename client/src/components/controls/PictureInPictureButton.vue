<template>
	<!-- biome-ignore lint/nursery/noVueRootVIf: the button hides itself when the browser doesn't support PiP -->
	<Tooltip v-if="isBrowserSupported">
		<TooltipTrigger as-child>
			<Button
				variant="ghost"
				size="icon"
				class="media-control"
				:disabled="!isVideoSupported"
				:aria-label="$t('room.pip')"
				@click="togglePictureInPicture()"
			>
				<Icon
					:icon="
						isActive
							? mdiPictureInPictureBottomRight
							: mdiPictureInPictureBottomRightOutline
					"
					class="size-5"
				/>
			</Button>
		</TooltipTrigger>
		<TooltipContent side="bottom">{{ $t("room.pip") }}</TooltipContent>
	</Tooltip>
</template>

<script lang="ts" setup>
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { computed, onMounted, onUnmounted, ref, shallowRef } from "vue";
import { mdiPictureInPictureBottomRight, mdiPictureInPictureBottomRightOutline } from "@mdi/js";
import type { MoviElement } from "movi-player/element";

// Direct videos play in <movi-player>, which draws to a canvas instead of a <video>. Its own
// Picture-in-Picture moves that canvas into a Document Picture-in-Picture window, and it fires the
// same enter/leave events as a <video>.
type PipTarget = HTMLVideoElement | MoviElement;

const isActive = ref(false);
const target = shallowRef<PipTarget | null>(null);
let mutationObserver: MutationObserver | null = null;

const isBrowserSupported = "pictureInPictureElement" in document;
// Document Picture-in-Picture is Chromium-only (Chrome/Edge 116+)
const isDocumentPipSupported = "documentPictureInPicture" in window;
// Using target.value to make this reactive to video element changes. iframe videos never become
// the target, so they are not supported.
const isVideoSupported = computed(
	() => target.value instanceof HTMLVideoElement || (!!target.value && isDocumentPipSupported),
);

function handlePipEnter() {
	isActive.value = true;
	// movi only reports leaving PiP when it closes the window itself, not when the user closes
	// it with the window's own close button, so watch the window too
	const { documentPictureInPicture } = window as Window & {
		documentPictureInPicture?: { window: Window | null };
	};
	documentPictureInPicture?.window?.addEventListener("pagehide", handlePipLeave, { once: true });
}

function handlePipLeave() {
	isActive.value = false;
}

function setTarget(newTarget: PipTarget | null) {
	if (newTarget === target.value) {
		return;
	}
	target.value?.removeEventListener("enterpictureinpicture", handlePipEnter);
	target.value?.removeEventListener("leavepictureinpicture", handlePipLeave);
	newTarget?.addEventListener("enterpictureinpicture", handlePipEnter);
	newTarget?.addEventListener("leavepictureinpicture", handlePipLeave);
	isActive.value = !!newTarget && document.pictureInPictureElement === newTarget;
	target.value = newTarget;
}

function findTarget() {
	setTarget(document.querySelector<PipTarget>("video, movi-player"));
}

onMounted(() => {
	findTarget();
	// Observe the entire document for added/removed video elements
	mutationObserver = new MutationObserver(findTarget);
	mutationObserver.observe(document.body, {
		childList: true,
		subtree: true,
	});
});

onUnmounted(() => {
	mutationObserver?.disconnect();
	setTarget(null);
});

async function togglePictureInPicture() {
	const el = target.value;
	try {
		if (el instanceof HTMLVideoElement) {
			if (document.pictureInPictureElement) {
				await document.exitPictureInPicture();
			} else {
				await el.requestPictureInPicture();
			}
		} else if (el) {
			// movi 0.4.1's requestPictureInPicture() always rejects: it calls a
			// togglePictureInPicture method that doesn't exist. togglePiP() is what movi's own PiP
			// button calls; it opens the window, or closes it when one is open.
			await (el as unknown as { togglePiP(): Promise<void> }).togglePiP();
		}
	} catch (error) {
		console.error("Failed to toggle Picture-in-Picture:", error);
	}
}
</script>

<style scoped>
.media-control {
	color: var(--foreground);
}
</style>
