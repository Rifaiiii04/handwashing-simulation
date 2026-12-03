import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url, { fsCache: false });
const { HAND_CONTACT_CLIPS } = await jiti.import('../app/lib/handwashing/poses/handwashingContactCalibration.ts');
const { sampleContactRotation } = await jiti.import('../app/lib/handwashing/poses/contactRotationInterpolation.ts');
const rad = Math.PI / 180, sides = ['right', 'left'];
const scratchEuler = new THREE.Euler();
function key(clip, side, channel, index) {
  const n = clip.frames.length;
  const frame = clip.frames[clip.cyclic ? (index % n + n) % n : THREE.MathUtils.clamp(index, 0, n - 1)][side];
  if (channel === 0) return new THREE.Quaternion().setFromEuler(scratchEuler.set(...frame.root.slice(3).map(v => v * rad), 'ZXY'));
  const finger = channel < 4 ? 0 : Math.floor(channel / 4), joint = finger ? channel % 4 : channel - 1;
  const row = frame.fingers[finger];
  return new THREE.Quaternion().setFromEuler(scratchEuler.set(row[joint] * rad * (side === 'right' ? 1 : -1),
    row[8 + joint] * rad, -row[4 + joint] * rad, 'XYZ'));
}
function sample(clip, side, channel, cursor, smooth) {
  const index = Math.floor(cursor), t = cursor - index;
  return smooth ? sampleContactRotation(clip, side, channel, index, t, new THREE.Quaternion())
    : key(clip, side, channel, index).slerp(key(clip, side, channel, index + 1), t);
}
function angularDelta(from, to) {
  const q = from.clone().conjugate().multiply(to).normalize();
  if (q.w < 0) q.set(-q.x, -q.y, -q.z, -q.w);
  const length = Math.hypot(q.x, q.y, q.z);
  const scale = length > 1e-12 ? 2 * Math.atan2(length, q.w) / length : 2;
  return new THREE.Vector3(q.x * scale, q.y * scale, q.z * scale);
}
function jump(clip, side, channel, index, smooth, epsilon) {
  const center = sample(clip, side, channel, index, smooth);
  const left = angularDelta(center, sample(clip, side, channel, index - epsilon, smooth)).multiplyScalar(-1 / epsilon);
  const right = angularDelta(center, sample(clip, side, channel, index + epsilon, smooth)).multiplyScalar(1 / epsilon);
  return left.distanceTo(right) / rad;
}

let maxOld = 0, maxNew = 0, maxFine = 0, maxDeviation = 0, maxConstantSegmentMotion = 0, checks = 0;
const reports = [];
for (const [kind, pair] of Object.entries(HAND_CONTACT_CLIPS)) for (const [active, clip] of Object.entries(pair)) {
  let oldJump = 0, newJump = 0, fineJump = 0, deviation = 0;
  for (const side of sides) for (let channel = 0; channel < 20; channel++) {
    for (let index = 0; index < clip.frames.length; index++) {
      const expected = key(clip, side, channel, index);
      assert(expected.angleTo(sample(clip, side, channel, index, true)) < 1e-6, 'all authored quaternion keys remain exact');
      if (clip.cyclic || index > 0 && index < clip.frames.length - 1) {
        oldJump = Math.max(oldJump, jump(clip, side, channel, index, false, 1e-4));
        newJump = Math.max(newJump, jump(clip, side, channel, index, true, 1e-4));
        fineJump = Math.max(fineJump, jump(clip, side, channel, index, true, 5e-5));
        checks++;
      }
      if (!clip.cyclic && index === clip.frames.length - 1) continue;
      const next = key(clip, side, channel, index + 1), constant = angularDelta(expected, next).length() < 1e-8;
      for (let step = 0; step <= 20; step++) {
        const cursor = index + step / 20, actual = sample(clip, side, channel, cursor, true);
        assert(actual.toArray().every(Number.isFinite) && Math.abs(actual.length() - 1) < 1e-7, 'finite unit quaternion');
        deviation = Math.max(deviation, angularDelta(actual, sample(clip, side, channel, cursor, false)).length() / rad);
        if (constant) maxConstantSegmentMotion = Math.max(maxConstantSegmentMotion, angularDelta(expected, actual).length() / rad);
      }
    }
    if (!clip.cyclic) for (const endpoint of [0, clip.frames.length - 1]) {
      const q = key(clip, side, channel, endpoint), direction = endpoint ? -1 : 1;
      const epsilon = 1e-5;
      const velocity = angularDelta(q, sample(clip, side, channel, endpoint + direction * epsilon, true)).length() / epsilon / rad;
      assert(velocity < .01, 'clamped endpoints settle with zero angular velocity');
    }
  }
  reports.push({ kind, active, frames: clip.frames.length, cyclic: clip.cyclic,
    oldAngularVelocityJumpDegPerKey: oldJump, newAngularVelocityJumpDegPerKey: newJump,
    fineAngularVelocityJumpDegPerKey: fineJump, maxDeviationFromSlerpDeg: deviation });
  maxOld = Math.max(maxOld, oldJump); maxNew = Math.max(maxNew, newJump); maxFine = Math.max(maxFine, fineJump);
  maxDeviation = Math.max(maxDeviation, deviation);
}
assert(maxNew < .01, 'angular velocity is continuous at every real clip key including cyclic seams');
assert(maxFine < maxNew * .6, 'halving the sample interval halves the numerical velocity difference instead of hiding a corner');
assert(maxNew < maxOld * .01, 'removes the old key-to-key angular corners');
console.log(JSON.stringify({ checks, reports, maxDeviationFromSlerpDeg: maxDeviation, maxConstantSegmentMotionDeg: maxConstantSegmentMotion }, null, 2));
console.log('PASS: exact authored keys, finite normalized quaternion paths, C1 angular motion and cyclic seams, stationary clamped endpoints. Skin-contact validation remains separate.');
