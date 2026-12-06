import * as THREE from 'three'
import type { MappedHandRig } from './handRigMapping'

// Distance along the bare forearm, circumference multiplier, cloth color.
// The lip starts just inside the skin so the rolled opening has a visible thickness.
const cuff = [
  { at: 0.664, width: 0.99, color: '#486e6b' },
  { at: 0.665, width: 1.047, color: '#698f8b' },
  { at: 0.675, width: 1.097, color: '#85a7a2' },
  { at: 0.711, width: 1.105, color: '#85a7a2' },
  { at: 0.726, width: 1.080, color: '#719792' },
  { at: 0.730, width: 1.048, color: '#638782' },
  { at: 0.745, width: 1.052, color: '#749994' },
]
// Keep bare-arm extension to the anatomical elbow on sideways reaches so sleeves bend smoothly
// right behind the cuff instead of protruding into a 90° box, while keeping forward poses straight.
const baseSleeveRows = [0.76, 0.79, 0.84, 0.90, 0.96]
const compactBaseRows = [0.75, 0.77, 0.79, 0.82, 0.85]
const extendedSleeveRows = [1.48, 2.08]
const compactSleeveRows = [0.88, 0.91]
const straightSleeveRows = [...baseSleeveRows, ...extendedSleeveRows]
const elbowCurveT = [0.22, 0.50, 0.78, 1.0]
const upperArmFractions = [0.30, 0.65, 1.00]

export function createForearmSleeve(forearm: THREE.Mesh, hand: MappedHandRig) {
  const { ringSize, ringDistances, forearmLength, wristCenter, forearmAxis } = forearm.userData as {
    ringSize: number; ringDistances: number[]; forearmLength: number; wristCenter: number[]; forearmAxis: number[]
  }
  const rowCount = cuff.length + straightSleeveRows.length + elbowCurveT.length + upperArmFractions.length
  const geometry = new THREE.BufferGeometry()
  const position = new THREE.Float32BufferAttribute(rowCount * ringSize * 3, 3).setUsage(THREE.DynamicDrawUsage)
  const normal = new THREE.Float32BufferAttribute(rowCount * ringSize * 3, 3).setUsage(THREE.DynamicDrawUsage)
  const color = new THREE.Float32BufferAttribute(rowCount * ringSize * 3, 3)
  const indices: number[] = []
  for (let row = 0; row < rowCount; row++) {
    const tint = new THREE.Color(cuff[row]?.color ?? '#749994')
    for (let col = 0; col < ringSize; col++) {
      const i = row * ringSize + col
      color.setXYZ(i, tint.r, tint.g, tint.b)
      if (row === rowCount - 1) continue
      const next = row * ringSize + (col + 1) % ringSize
      indices.push(next, i, i + ringSize, next, i + ringSize, next + ringSize)
    }
  }
  geometry.setIndex(indices)
  geometry.setAttribute('position', position)
  geometry.setAttribute('normal', normal)
  geometry.setAttribute('color', color)
  const material = new THREE.MeshLambertMaterial({ vertexColors: true })
  const sleeve = new THREE.Mesh(geometry, material)
  sleeve.name = hand.side === 'right' ? 'RightSleeve' : 'LeftSleeve'
  sleeve.frustumCulled = false
  forearm.add(sleeve)

  const cuffSamples = cuff.map(row => {
    const distance = row.at * forearmLength
    const upper = ringDistances.findIndex(d => d >= distance)
    const lower = upper - 1
    return { upper, lower, mix: (distance - ringDistances[lower]!) / (ringDistances[upper]! - ringDistances[lower]!) }
  })
  const innerSkinSamples = straightSleeveRows.map(fraction => {
    if (fraction > 1) return null
    const distance = fraction * forearmLength
    const upper = ringDistances.findIndex(d => d >= distance)
    if (upper <= 0) return null
    const lower = upper - 1
    return { upper, lower, mix: (distance - ringDistances[lower]!) / (ringDistances[upper]! - ringDistances[lower]!) }
  })
  const fallbackAxis = new THREE.Vector3().fromArray(forearmAxis).normalize()

  const cuffCenters = cuffSamples.map(() => new THREE.Vector3())
  const shape = Array.from({ length: ringSize }, () => new THREE.Vector3())
  const lastCuffRow = cuff.length - 1
  const side: 1 | -1 = hand.side === 'right' ? 1 : -1
  const wristLocal = new THREE.Vector3().fromArray(wristCenter)
  const wristModel = new THREE.Vector3()
  const shoulder = new THREE.Vector3()
  const elbow = new THREE.Vector3()
  const elbowStart = new THREE.Vector3()
  const elbowEnd = new THREE.Vector3()
  const armAxis = new THREE.Vector3()
  const worldArmAxis = new THREE.Vector3()
  const upperDir = new THREE.Vector3()
  const prevTangent = new THREE.Vector3()
  const tangent = new THREE.Vector3()
  const center = new THREE.Vector3()
  const point = new THREE.Vector3()
  const other = new THREE.Vector3()
  const across = new THREE.Vector3()
  const stepRot = new THREE.Quaternion()
  const frameRot = new THREE.Quaternion()

  function update() {
    const skin = forearm.geometry.getAttribute('position')
    for (let row = 0; row < cuffSamples.length; row++) {
      const { upper, lower, mix } = cuffSamples[row]!
      const middle = cuffCenters[row]!.set(0, 0, 0)
      for (let col = 0; col < ringSize; col++) {
        point.fromBufferAttribute(skin, lower * ringSize + col)
        other.fromBufferAttribute(skin, upper * ringSize + col)
        point.lerp(other, mix)
        middle.add(point)
        position.setXYZ(row * ringSize + col, point.x, point.y, point.z)
      }
      middle.divideScalar(ringSize)
      for (let col = 0; col < ringSize; col++) {
        const vertex = row * ringSize + col
        point.fromBufferAttribute(position, vertex).sub(middle)
        if (row === lastCuffRow) shape[col]!.copy(point)
        point.multiplyScalar(cuff[row]!.width).add(middle)
        position.setXYZ(vertex, point.x, point.y, point.z)
      }
    }

    // Follow the exact skeletal bone axis of the forearm shaft (0° muscle-bulge centroid drift).
    const lastCuffCenter = cuffCenters[lastCuffRow]!
    const liveAxis = forearm.userData.currentShaftAxis as THREE.Vector3 | undefined
    armAxis.copy(liveAxis ?? fallbackAxis).normalize()
    worldArmAxis.copy(armAxis).transformDirection(forearm.matrixWorld).normalize()
    // Forward postures (steps 1-3) keep long straight sleeves off-screen; sideways grips curve at ~1.05x.
    const straightBlend = THREE.MathUtils.smoothstep(worldArmAxis.z, 0.55, 0.82)

    let outRow = cuffSamples.length
    for (let i = 0; i < straightSleeveRows.length; i++, outRow++) {
      const targetAt = i < baseSleeveRows.length
        ? THREE.MathUtils.lerp(compactBaseRows[i]!, baseSleeveRows[i]!, straightBlend)
        : THREE.MathUtils.lerp(compactSleeveRows[i - baseSleeveRows.length]!, extendedSleeveRows[i - baseSleeveRows.length]!, straightBlend)
      const distFromCuff = (targetAt - cuff[lastCuffRow]!.at) * forearmLength
      center.copy(lastCuffCenter).addScaledVector(armAxis, distFromCuff)
      if (i === straightSleeveRows.length - 1) elbowStart.copy(center)
      const width = 1.065 + 0.020 * (i + 1)
      const skinSample = innerSkinSamples[i]
      for (let col = 0; col < ringSize; col++) {
        point.copy(shape[col]!).multiplyScalar(width)
        if (skinSample) {
          // Ensure the hidden proximal forearm mesh never pokes through the straight cloth tube.
          across.fromBufferAttribute(skin, skinSample.lower * ringSize + col)
          other.fromBufferAttribute(skin, skinSample.upper * ringSize + col)
          across.lerp(other, skinSample.mix).sub(center)
          const baseLen = point.length()
          if (baseLen > 1e-6) {
            const skinProj = across.dot(point) / baseLen
            if (skinProj + 0.16 > baseLen) {
              point.multiplyScalar((skinProj + 0.16) / baseLen)
            }
          }
        }
        point.add(center)
        position.setXYZ(outRow * ringSize + col, point.x, point.y, point.z)
      }
    }

    // Anatomical elbow sits right at the end of the forearm shaft; bend naturally toward shoulder.
    const curveReach = THREE.MathUtils.lerp(0.08, 0.14, straightBlend)
    elbow.copy(elbowStart).addScaledVector(armAxis, curveReach * forearmLength)
    const model = hand.armature.parent
    forearm.localToWorld(wristModel.copy(wristLocal))
    model?.worldToLocal(wristModel)
    const shoulderOutX = THREE.MathUtils.lerp(0.76, 0.74, straightBlend)
    const shoulderY = THREE.MathUtils.lerp(1.56, 1.80, straightBlend)
    const shoulderZ = THREE.MathUtils.lerp(2.35, 2.55, straightBlend)
    shoulder.set(side * shoulderOutX + 0.10 * wristModel.x, shoulderY + 0.12 * (wristModel.y - 1.75), shoulderZ)
    model?.localToWorld(shoulder)
    forearm.worldToLocal(shoulder)

    upperDir.subVectors(shoulder, elbow)
    const upperLen = Math.max(forearmLength * 0.75, upperDir.length())
    upperDir.normalize()
    if (upperDir.dot(armAxis) < 0.35) {
      upperDir.lerp(armAxis, THREE.MathUtils.lerp(0.24, 0.45, straightBlend)).normalize()
    }

    const curveExit = THREE.MathUtils.lerp(0.20, 0.22, straightBlend)
    elbowEnd.copy(elbow).addScaledVector(upperDir, curveExit * forearmLength)
    prevTangent.copy(armAxis)
    frameRot.identity()

    for (let i = 0; i < elbowCurveT.length; i++, outRow++) {
      const t = elbowCurveT[i]!
      const u = 1 - t
      center
        .copy(elbowStart).multiplyScalar(u * u)
        .addScaledVector(elbow, 2 * u * t)
        .addScaledVector(elbowEnd, t * t)
      tangent.subVectors(elbow, elbowStart).multiplyScalar(u)
      tangent.addScaledVector(other.subVectors(elbowEnd, elbow), t).normalize()

      stepRot.setFromUnitVectors(prevTangent, tangent)
      frameRot.premultiply(stepRot).normalize()
      prevTangent.copy(tangent)

      const width = 1.13 + 0.03 * t
      for (let col = 0; col < ringSize; col++) {
        point.copy(shape[col]!).applyQuaternion(frameRot).multiplyScalar(width).add(center)
        position.setXYZ(outRow * ringSize + col, point.x, point.y, point.z)
      }
    }

    stepRot.setFromUnitVectors(prevTangent, upperDir)
    frameRot.premultiply(stepRot).normalize()
    for (let i = 0; i < upperArmFractions.length; i++, outRow++) {
      const frac = upperArmFractions[i]!
      center.copy(elbowEnd).addScaledVector(upperDir, frac * upperLen)
      const width = 1.16 + 0.10 * Math.min(frac, 1.0)
      for (let col = 0; col < ringSize; col++) {
        point.copy(shape[col]!).applyQuaternion(frameRot).multiplyScalar(width).add(center)
        position.setXYZ(outRow * ringSize + col, point.x, point.y, point.z)
      }
    }

    for (let row = 0; row < rowCount; row++) {
      const before = Math.max(0, row - 1) * ringSize
      const after = Math.min(rowCount - 1, row + 1) * ringSize
      for (let col = 0; col < ringSize; col++) {
        tangent.fromBufferAttribute(position, after + col).sub(other.fromBufferAttribute(position, before + col))
        across.fromBufferAttribute(position, row * ringSize + (col + 1) % ringSize)
          .sub(other.fromBufferAttribute(position, row * ringSize + (col + ringSize - 1) % ringSize))
        point.crossVectors(tangent, across).normalize()
        normal.setXYZ(row * ringSize + col, point.x, point.y, point.z)
      }
    }
    position.needsUpdate = true
    normal.needsUpdate = true
  }

  return {
    update,
    dispose() {
      forearm.remove(sleeve)
      geometry.dispose()
      material.dispose()
    },
  }
}
