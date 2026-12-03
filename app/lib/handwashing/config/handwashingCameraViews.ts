export type HandwashingCameraView = 'left' | 'front' | 'right'

type Coordinates = [number, number, number]

interface CameraPreset {
  position: Coordinates
  target: Coordinates
  maxZoom: number
  // Extents of the animated hands at 45° FOV, measured in viewport heights.
  handWidth: number
  handHeight: number
  wristBelowCenter: number
}

export const HANDWASHING_CAMERA_VIEWS: Record<HandwashingCameraView, CameraPreset> = {
  front: {
    // Calibrated against the basin and faucet in the reference image.
    position: [-0.01125, 4.17013, 1.1788],
    target: [0.00823, 1.64468, -0.60293],
    maxZoom: 1,
    handWidth: 0.66,
    handHeight: 0.64,
    wristBelowCenter: 0.265,
  },
  left: {
    position: [-2.21282, 3.43397, 0.27404],
    target: [0, 1.7, -0.62],
    maxZoom: 1,
    handWidth: 0.66,
    handHeight: 0.59,
    wristBelowCenter: 0.25,
  },
  right: {
    // Include the reach to the dispenser on the near side of the sink.
    position: [2.26282, 3.43397, 0.08404],
    target: [0.05, 1.7, -0.81],
    // The nearer hand crosses a wider arc here; keep the camera arrows clear.
    maxZoom: 0.85,
    handWidth: 0.88,
    handHeight: 0.52,
    wristBelowCenter: 0.18,
  },
}
