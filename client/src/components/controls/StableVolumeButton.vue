<template>
	<!-- biome-ignore lint/nursery/noVueRootVIf: the button only shows for players that support it -->
	<Tooltip v-if="stableVolume.isStableVolumeSupported.value">
		<TooltipTrigger as-child>
			<Button
				variant="ghost"
				size="icon"
				class="media-control"
				:aria-label="label"
				:aria-pressed="enabled"
				@click="toggle()"
			>
				<Icon :icon="enabled ? mdiEqualizer : mdiEqualizerOutline" class="size-5" />
			</Button>
		</TooltipTrigger>
		<TooltipContent side="bottom">{{ label }}</TooltipContent>
	</Tooltip>
</template>

<script lang="ts" setup>
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import { mdiEqualizer, mdiEqualizerOutline } from "@mdi/js";
import { useStore } from "@/store";
import { useStableVolume } from "../composables";

const store = useStore();
const { t } = useI18n();
const stableVolume = useStableVolume();
const enabled = computed(() => store.state.settings.stableVolume);
const label = computed(() =>
	enabled.value ? t("room.stable-volume") : t("room.stable-volume-off"),
);

function toggle() {
	store.commit("settings/UPDATE", { stableVolume: !enabled.value });
}
</script>

<style scoped>
.media-control {
	color: var(--foreground);
}
</style>
