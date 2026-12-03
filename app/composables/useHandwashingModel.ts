import { onUnmounted, watch } from 'vue'
import { useGLTF } from '@tresjs/cientos'
import type { HandwashingSequenceController } from '~/lib/handwashing/controllers/HandwashingSequenceController'
import { applyNeoBrutalistStyle } from '~/lib/handwashing/rendering/applySceneStyle'

const MODEL_URL = 'models/washand.glb'

/**
 * Loads the handwashing GLB, applies the visual style, binds the hand rig to the
 * controller and starts playback once the model is ready.
 */
export function useHandwashingModel(controller: HandwashingSequenceController) {
  const motionPreference = typeof window !== 'undefined'
    ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
  const syncMotionPreference = () => {
    const reduced = motionPreference?.matches ?? false
    controller.setReducedMotion(reduced)
    if (reduced) controller.pause()
  }
  syncMotionPreference()
  motionPreference?.addEventListener('change', syncMotionPreference)

  const { state: model, isLoading } = useGLTF(MODEL_URL)

  watch(
    () => model.value,
    (loaded) => {
      if (!loaded?.scene) return
      applyNeoBrutalistStyle(loaded.scene)
      controller.bindScene(loaded.scene)
      // Start the demonstration as soon as the model is ready. The motion
      // preference still controls secondary gestures during playback.
      controller.restart(true)
    },
    { immediate: true },
  )

  onUnmounted(() => {
    motionPreference?.removeEventListener('change', syncMotionPreference)
    const faucet = model.value?.scene?.getObjectByName('faucet')
    if (faucet) faucet.visible = true
    controller.dispose()
  })

  return { model, isLoading }
}
