<template>
	<!-- biome-ignore lint/nursery/noVueRootVIf: the button only shows for HDR videos -->
	<Tooltip v-if="hdr.isHdrSupported.value">
		<TooltipTrigger as-child>
			<Button
				variant="ghost"
				size="icon"
				class="media-control"
				:aria-label="label"
				:aria-pressed="enabled"
				@click="toggle()"
			>
				<Icon :icon="enabled ? mdiHdr : mdiHdrOff" class="size-5" />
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
import { mdiHdr, mdiHdrOff } from "@mdi/js";
import { useStore } from "@/store";
import { useHdr } from "../composables";

const store = useStore();
const { t } = useI18n();
const hdr = useHdr();
const enabled = computed(() => store.state.settings.hdr);
const label = computed(() => (enabled.value ? t("room.hdr") : t("room.hdr-off")));

function toggle() {
	store.commit("settings/UPDATE", { hdr: !enabled.value });
}
</script>

<style scoped>
.media-control {
	color: var(--foreground);
}
</style>
