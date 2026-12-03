<script setup lang="ts">
import { computed } from 'vue'
import type { HandwashingCameraView } from '~/lib/handwashing/config/handwashingCameraViews'

const props = defineProps<{ view: HandwashingCameraView }>()
const emit = defineEmits<{ changeView: [view: HandwashingCameraView] }>()

const labels: Record<HandwashingCameraView, string> = {
  left: 'Lihat dari kiri',
  front: 'Kembali ke tampilan depan',
  right: 'Lihat dari kanan',
}
const destinations = computed(() => ({
  left: props.view === 'right' ? 'front' : 'left',
  right: props.view === 'left' ? 'front' : 'right',
} as const))
</script>

<template>
  <div class="camera-controls" role="group" aria-label="Sudut pandang wastafel">
    <button
      v-for="(destination, side) in destinations"
      :key="side"
      type="button"
      class="camera-button"
      :aria-label="labels[destination]"
      :title="labels[destination]"
      :disabled="view === destination"
      @click="emit('changeView', destination)"
    >
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path :d="side === 'left' ? 'm15 5-7 7 7 7' : 'm9 5 7 7-7 7'" />
      </svg>
    </button>
  </div>
</template>

<style scoped>
.camera-controls {
  --button-size: clamp(3rem, 6dvh, 3.5rem);
  --side-inset: calc(50% - 41dvh - var(--button-size) / 2);
  position: fixed;
  z-index: 10;
  top: 50%;
  left: max(var(--side-inset), calc(.75rem + env(safe-area-inset-left)));
  right: max(var(--side-inset), calc(.75rem + env(safe-area-inset-right)));
  display: flex;
  justify-content: space-between;
  transform: translateY(-50%);
  pointer-events: none;
}

.camera-button {
  display: grid;
  place-items: center;
  width: var(--button-size);
  height: var(--button-size);
  border: 1px solid rgb(113 142 140 / 50%);
  border-radius: 50%;
  background: rgb(255 255 255 / 88%);
  box-shadow: 0 3px 12px rgb(31 65 64 / 12%);
  color: #245b58;
  cursor: pointer;
  pointer-events: auto;
}

.camera-button:focus-visible {
  outline: 3px solid #11665f;
  outline-offset: 3px;
}
.camera-button:disabled {
  opacity: .45;
  cursor: default;
}
@media (hover: hover) {
  .camera-button:hover:enabled { background: #fff; color: #075d54; }
}
@media (prefers-reduced-motion: no-preference) {
  .camera-button { transition: background-color 150ms, transform 150ms; }
  .camera-button:active:enabled { transform: scale(.95); }
}
/* On narrow screens the fingertips reach both edges around the middle of the sink. */
@media (orientation: portrait) {
  .camera-controls { top: clamp(5.5rem, 15dvh, 8rem); }
}
@media (orientation: landscape) and (max-height: 540px) {
  .camera-controls { top: max(4.75rem, calc(50% - 5rem)); }
}
</style>
