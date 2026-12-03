<script setup lang="ts">
import { onMounted, watch } from 'vue'
import { useLoop, useTres } from '@tresjs/core'
import { MathUtils, PerspectiveCamera, Spherical, Vector3 } from 'three'
import { HANDWASHING_CAMERA_VIEWS, type HandwashingCameraView } from '~/lib/handwashing/config/handwashingCameraViews'

const props = defineProps<{ view: HandwashingCameraView }>()
const lens = new PerspectiveCamera(45)
const { sizes } = useTres()
const { onBeforeRender } = useLoop()
const motionPreference = typeof window !== 'undefined'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : null

function makeStop(view: HandwashingCameraView) {
  const preset = HANDWASHING_CAMERA_VIEWS[view]
  const focus = new Vector3(...preset.target)
  const offset = new Vector3(...preset.position).sub(focus)
  return { ...preset, focus, spherical: new Spherical().setFromVector3(offset) }
}

const front = makeStop('front')
const left = makeStop('left')
const right = makeStop('right')
const pathStops = { left: -1, front: 0, right: 1 } as const
const focus = new Vector3()
const offset = new Spherical()
let travel: number = pathStops[props.view]
let velocity = 0

function applyView() {
  const width = sizes.width.value
  const height = sizes.height.value
  if (width <= 0 || height <= 0) return

  const side = travel < 0 ? left : right
  const distance = Math.abs(travel)
  const blend = MathUtils.smoothstep(distance, 0, 1)
  const { lerp } = MathUtils
  focus.lerpVectors(front.focus, side.focus, blend)
  offset.set(
    lerp(front.spherical.radius, side.spherical.radius, blend),
    lerp(front.spherical.phi, side.spherical.phi, blend),
    lerp(front.spherical.theta, side.spherical.theta, distance),
  )
  lens.position.setFromSpherical(offset).add(focus)
  lens.lookAt(focus)

  // On short landscape screens the dock needs a little extra wrist clearance.
  const dock = Math.min(width > height && height < 500 ? 232 : 222, height * 0.7)
  const top = width >= 720 ? 20 : 72
  // The widest reaches occur between stops. Taper the measured margins to zero at each stop.
  const midArc = (4 * distance * (1 - distance)) ** 1.5
  const handWidth = lerp(front.handWidth, side.handWidth, blend) + (travel < 0 ? 0.015 * midArc : 0)
  const handHeight = lerp(front.handHeight, side.handHeight, blend) + (travel > 0 ? 0.008 * midArc : 0)
  lens.zoom = Math.min(
    lerp(front.maxZoom, side.maxZoom, blend),
    Math.max(1, width - 24) / (handWidth * height),
    Math.max(1, height - dock - top) / (handHeight * height),
  )
  // The wrist projects lowest partway around the right-hand arc.
  const extraClearance = travel > 0 ? 0.072 * midArc : 0
  const wristBelowCenter = lerp(front.wristBelowCenter, side.wristBelowCenter, blend) + extraClearance
  const lowestWrist = height / 2 + wristBelowCenter * height * lens.zoom
  const shiftUp = Math.max(0, lowestWrist - (height - dock))
  lens.setViewOffset(width, height, 0, shiftUp, width, height)
}

// Tres initializes a camera's transform when it attaches the primitive.
onMounted(applyView)
watch([sizes.width, sizes.height], applyView, { flush: 'post' })

// A critically damped spring preserves both position and speed when a click reverses direction.
const response = 9.5
onBeforeRender(({ delta }) => {
  const goal = pathStops[props.view]
  if (travel === goal && velocity === 0) return
  if (motionPreference?.matches) {
    travel = goal
    velocity = 0
  } else {
    const dt = Math.min(delta, 0.1)
    const remaining = travel - goal
    const slope = velocity + response * remaining
    const decay = Math.exp(-response * dt)
    travel = goal + (remaining + slope * dt) * decay
    velocity = (velocity - response * slope * dt) * decay
    if (Math.abs(travel - goal) < 0.0002 && Math.abs(velocity) < 0.002) {
      travel = goal
      velocity = 0
    }
  }
  applyView()
})
</script>

<template>
  <primitive :object="lens" />
</template>
