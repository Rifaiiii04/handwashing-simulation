<script setup lang="ts">
import { ref } from 'vue'
import type * as THREE from 'three'
import type { HandwashingCameraView } from '~/lib/handwashing/config/handwashingCameraViews'
import type { HandwashingSequenceController } from '~/lib/handwashing/controllers/HandwashingSequenceController'
import HandwashingCamera from './HandwashingCamera.vue'
import WaterSystem from '~/components/handwashing/effects/WaterSystem.vue'
import HandwashingCameraControls from '~/components/handwashing/ui/HandwashingCameraControls.vue'

defineProps<{
  /** Loaded GLB scene (sink, faucet, hands). */
  modelScene?: THREE.Object3D
  controller: HandwashingSequenceController
  orbitEnabled?: boolean
  orbitReset?: { mode: 'studio' | 'hands'; seq: number }
}>()

const CLEAR_COLOR = '#cbd9d8'
const cameraView = ref<HandwashingCameraView>('front')
</script>

<template>
  <TresCanvas :clear-color="CLEAR_COLOR">
    <HandwashingCamera :view="cameraView" :orbit-enabled="orbitEnabled" :orbit-reset="orbitReset" />

    <!-- Studio lighting. The warm key light must stay first: the cel shaders read directionalLights[0]. -->
    <TresDirectionalLight :position="[4.2, 5.0, 2.6]" :intensity="1.55" color="#FFF2E4" />
    <TresAmbientLight :intensity="0.6" color="#E0E7FF" />
    <TresDirectionalLight :position="[-3.5, 3.5, 2.0]" :intensity="0.45" color="#C7D2FE" />
    <TresDirectionalLight :position="[-2.8, 4.6, -3.8]" :intensity="0.55" color="#E2E8F0" />

    <primitive v-if="modelScene" :object="modelScene" />
    <WaterSystem :controller="controller" />
  </TresCanvas>
  <HandwashingCameraControls v-if="!orbitEnabled" :view="cameraView" @change-view="cameraView = $event" />
</template>
