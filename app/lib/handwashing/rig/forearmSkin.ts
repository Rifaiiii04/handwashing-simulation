import * as THREE from 'three'
import type { MappedHandRig } from './handRigMapping'
import { createForearmSleeve } from './forearmSleeve'

export interface ForearmSkin {
  mesh: THREE.Mesh
  update(): void
  dispose(): void
}

function forearmMesh(hand: MappedHandRig) {
  const name = hand.side === 'right' ? 'RightForearm' : 'LeftForearm'
  return hand.wristJoint.bone.getObjectByName(name) as THREE.Mesh | undefined
}

/**
 * Pose the forearm as a rigid radius/ulna bone extension of the hand.
 * Throughout natural postures (idle, wetting, soap, palm-rubbing, etc.) the
 * forearm stays 100% straight and unbent along the hand's own skeletal axis.
 * Only when an extreme crossed/dorsal grip would drive the rigid shaft across
 * the body midline does the anatomical wrist crease hinge laterally just enough
 * to keep each forearm in its own lane, while keeping 94% of the shaft rigid.
 */
export function bindForearm(hand: MappedHandRig): ForearmSkin | undefined {
  const mesh = forearmMesh(hand)
  if (!mesh?.isMesh) return

  const { ringSize, ringDistances, forearmLength, wristCenter, forearmAxis } = mesh.userData
  const original = mesh.geometry
  const restPosition = original.getAttribute('position')
  const restNormal = original.getAttribute('normal')
  if (!Array.isArray(ringDistances) || !restNormal || !restPosition
    || restPosition.count !== ringDistances.length * ringSize + 1) return

  const wrist = new THREE.Vector3().fromArray(wristCenter)
  const axis = new THREE.Vector3().fromArray(forearmAxis).normalize()
  const distances: number[] = [...ringDistances, forearmLength]
  const geometry = original.clone()
  const position = geometry.getAttribute('position') as THREE.BufferAttribute
  const normal = geometry.getAttribute('normal') as THREE.BufferAttribute
  position.setUsage(THREE.DynamicDrawUsage)
  normal.setUsage(THREE.DynamicDrawUsage)
  mesh.geometry = geometry

  const radial = new THREE.BufferAttribute(new Float32Array(restPosition.count * 3), 3)
  const point = new THREE.Vector3()
  const center = new THREE.Vector3()
  let radius = 0
  const rings = distances.map((distance, i) => {
    const start = i * ringSize
    const end = Math.min(start + ringSize, restPosition.count)
    // Center each shaft ring on its own cross-section centroid (keeping row 0 pinned
    // to wristCenter) so authored rest S-curves do not bow inward when forearms roll.
    if (i === 0) {
      center.copy(wrist)
    } else if (end - start === 1) {
      center.fromBufferAttribute(restPosition, start)
    } else {
      center.set(0, 0, 0)
      for (let v = start; v < end; v++) {
        center.add(point.fromBufferAttribute(restPosition, v))
      }
      center.divideScalar(end - start)
    }
    for (let v = start; v < end; v++) {
      point.fromBufferAttribute(restPosition, v).sub(center)
      radial.setXYZ(v, point.x, point.y, point.z)
      radius = Math.max(radius, distance + point.length())
    }
    return { start, end, distance, fraction: distance / forearmLength }
  })

  const worldScale = new THREE.Vector3()
  mesh.getWorldScale(worldScale)
  const worldForearmLen = forearmLength * ((Math.abs(worldScale.x) + Math.abs(worldScale.y) + Math.abs(worldScale.z)) / 3)

  geometry.boundingSphere = new THREE.Sphere(wrist.clone(), radius)
  geometry.boundingBox = geometry.boundingSphere.getBoundingBox(new THREE.Box3())
  const sleeve = createForearmSleeve(mesh, hand)

  const side: 1 | -1 = hand.side === 'right' ? 1 : -1
  const wristModel = new THREE.Vector3()
  const elbowModel = new THREE.Vector3()
  const targetDir = new THREE.Vector3()
  const bendAxis = new THREE.Vector3()
  const previousTangent = new THREE.Vector3()
  const tangent = new THREE.Vector3()
  const turn = new THREE.Quaternion()
  const swingRot = new THREE.Quaternion()
  const identity = new THREE.Quaternion()
  const currentShaftAxis = axis.clone()
  mesh.userData.currentShaftAxis = currentShaftAxis
  let wasBent = true

  return {
    mesh,
    update() {
      const model = hand.armature.parent
      mesh.localToWorld(wristModel.copy(wrist))
      mesh.localToWorld(elbowModel.copy(wrist).addScaledVector(axis, forearmLength))
      if (model) {
        model.worldToLocal(wristModel)
        model.worldToLocal(elbowModel)
      }

      // Check whether the rigid straight forearm already stays in its own lane
      // and comfortably above the basin floor. If so, keep 0° wrist bend!
      let needsHinge = false
      const minOutwardElbowX = Math.max(0.17, wristModel.x * side + 0.14)
      if (elbowModel.x * side < minOutwardElbowX) {
        elbowModel.x = side * minOutwardElbowX
        needsHinge = true
      }
      const minElbowZ = Math.abs(elbowModel.x) > 1.25 ? 0.30 : 0.15
      if (elbowModel.z < minElbowZ) {
        elbowModel.z = minElbowZ
        needsHinge = true
      }
      if (elbowModel.y < 1.52) {
        elbowModel.y = 1.52
        needsHinge = true
      }

      if (!needsHinge) {
        currentShaftAxis.copy(axis)
        if (wasBent) {
          position.array.set(restPosition.array)
          normal.array.set(restNormal.array)
          position.needsUpdate = true
          normal.needsUpdate = true
          wasBent = false
        }
        sleeve.update()
        return
      }

      wasBent = true
      elbowModel.sub(wristModel).normalize().multiplyScalar(worldForearmLen).add(wristModel)
      targetDir.copy(elbowModel)
      if (model) model.localToWorld(targetDir)
      mesh.worldToLocal(targetDir).sub(wrist).normalize()
      turn.setFromUnitVectors(axis, targetDir)
      const swing = axis.angleTo(targetDir)
      const maxSwing = THREE.MathUtils.degToRad(36)
      if (swing > 1e-6) {
        bendAxis.crossVectors(axis, targetDir)
        if (bendAxis.lengthSq() > 1e-12) {
          const capped = maxSwing * Math.tanh(swing / maxSwing)
          turn.setFromAxisAngle(bendAxis.normalize(), capped)
        }
      }
      currentShaftAxis.copy(axis).applyQuaternion(turn).normalize()

      // Hinge strictly at the wrist crease (0.09) so the forearm shaft remains rigid like bone.
      const bendLength = 0.09
      center.copy(wrist)
      previousTangent.copy(axis)
      for (let i = 1; i < rings.length; i++) {
        const ring = rings[i]!
        const t = THREE.MathUtils.smoothstep(ring.fraction, 0, bendLength)
        swingRot.slerpQuaternions(identity, turn, t)
        tangent.copy(axis).applyQuaternion(swingRot).normalize()
        point.addVectors(previousTangent, tangent).normalize()
        center.addScaledVector(point, ring.distance - rings[i - 1]!.distance)
        previousTangent.copy(tangent)
        for (let v = ring.start; v < ring.end; v++) {
          point.fromBufferAttribute(radial, v).applyQuaternion(swingRot).add(center)
          position.setXYZ(v, point.x, point.y, point.z)
          point.fromBufferAttribute(restNormal, v).applyQuaternion(swingRot)
          normal.setXYZ(v, point.x, point.y, point.z)
        }
      }

      position.needsUpdate = true
      normal.needsUpdate = true
      sleeve.update()
    },
    dispose() {
      sleeve.dispose()
      mesh.geometry = original
      geometry.dispose()
    },
  }
}
