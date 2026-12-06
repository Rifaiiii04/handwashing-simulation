import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createJiti } from 'jiti';

// Run with: node scripts/verify-handwashing-motion.mjs
// Audit the visible skeleton rather than assuming a changing sine or Euler
// channel actually moves the mesh. Skin-contact checks live in the main suite.
const jiti = createJiti(import.meta.url, { fsCache: false });
const { HandwashingSequenceController } = await jiti.import('../app/lib/handwashing/controllers/HandwashingSequenceController.ts');
const { HANDWASHING_STAGES } = await jiti.import('../app/lib/handwashing/config/handwashingConfig.ts');
const { evaluateStagePose } = await jiti.import('../app/lib/handwashing/poses/handwashingPoses.ts');
const data = await readFile(new URL('../public/models/washand.glb', import.meta.url));
globalThis.self ??= globalThis;
const loader = new GLTFLoader();
loader.register(() => ({ name: 'motion-verification-textures', loadTexture: () => Promise.resolve(new THREE.Texture()) }));
const gltf = await loader.parseAsync(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), '');
gltf.scene.updateMatrixWorld(true);
const controller = new HandwashingSequenceController();
assert(controller.bindScene(gltf.scene));
const rig = controller.getRig();
const sides = ['right', 'left'];
const fingers = ['thumb', 'index', 'middle', 'ring', 'pinky'];
const degrees = 180 / Math.PI;

function angularVelocity(from, to, seconds) {
  const difference = from.clone().invert().multiply(to);
  if (difference.w < 0) {
    difference.x *= -1; difference.y *= -1; difference.z *= -1; difference.w *= -1;
  }
  const vector = new THREE.Vector3(difference.x, difference.y, difference.z);
  const length = vector.length();
  return length > 1e-14
    ? vector.multiplyScalar(2 * Math.atan2(length, difference.w) / length / seconds)
    : vector.set(0, 0, 0);
}

function snapshot() {
  return sides.map(side => {
    const hand = rig[side];
    return {
      palm: hand.currentPalmWorld.clone(),
      wrist: hand.wristJoint.bone.getWorldQuaternion(new THREE.Quaternion()).normalize(),
      bones: hand.skeleton.bones.map(bone => ({
        position: bone.position.clone(), quaternion: bone.quaternion.clone(),
        world: bone.getWorldPosition(new THREE.Vector3()),
      })),
      fingers: fingers.map(name => hand.fingers[name].joints.map(joint => joint.bone.quaternion.clone().normalize())),
    };
  });
}

function assertSamePose(a, b, label) {
  for (let side = 0; side < 2; side++) {
    assert(a[side].palm.distanceTo(b[side].palm) < 1e-6, `${label}: palm`);
    a[side].bones.forEach((bone, i) => {
      const other = b[side].bones[i];
      assert(bone.position.distanceTo(other.position) < 1e-6, `${label}: joint position`);
      assert(bone.world.distanceTo(other.world) < 1e-6, `${label}: world position (${bone.world.distanceTo(other.world)})`);
      const rotationError = bone.quaternion.clone().normalize().angleTo(other.quaternion.clone().normalize());
      assert(rotationError < 1e-6, `${label}: joint rotation (${rotationError})`);
    });
  }
}

function captureSkin() {
  return sides.flatMap(side => rig[side].skinnedMeshes.flatMap(mesh =>
    Array.from({ length: mesh.geometry.attributes.position.count }, (_, index) => {
      const point = new THREE.Vector3();
      mesh.getVertexPosition(index, point);
      return mesh.localToWorld(point);
    })));
}

function auditWindow(stage, start, end) {
  controller.goToStage(stage.id, false);
  controller.seek(start);
  const first = snapshot();
  const variation = sides.map(() => ({ palm: 0, wrist: 0, fingers: fingers.map(() => 0) }));
  for (let sample = 1; sample <= 160; sample++) {
    controller.seek(start + (end - start) * sample / 160);
    const pose = snapshot();
    for (let side = 0; side < 2; side++) {
      const v = variation[side];
      v.palm = Math.max(v.palm, first[side].palm.distanceTo(pose[side].palm));
      v.wrist = Math.max(v.wrist, first[side].wrist.angleTo(pose[side].wrist) * degrees);
      for (let finger = 0; finger < fingers.length; finger++) {
        // Metacarpals may stay rigid to preserve palm anatomy; each finger's
        // joint chain must still articulate independently of the whole hand.
        const angle = Math.max(...first[side].fingers[finger].map((q, joint) =>
          q.angleTo(pose[side].fingers[finger][joint]) * degrees));
        v.fingers[finger] = Math.max(v.fingers[finger], angle);
      }
      for (const bone of pose[side].bones) {
        assert(bone.world.toArray().every(Number.isFinite), `${stage.id}: finite bones`);
        // The source GLB rest quaternions are slightly non-unit. Animated
        // targets must satisfy SLERP's unit contract or the exact same target
        // can differ depending on its previous pose and interpolation branch.
        assert(Math.abs(bone.quaternion.lengthSq() - 1) < 1e-10,
          `${stage.id}: animated bone rotations remain unit quaternions`);
      }
      assert(Math.abs(rig[sides[side]].armature.quaternion.lengthSq() - 1) < 1e-10,
        `${stage.id}: animated hand orientation remains a unit quaternion`);
    }
  }
  return variation;
}

for (const stage of HANDWASHING_STAGES) {
  const variation = auditWindow(stage, .02, .98);
  for (let side = 0; side < 2; side++) {
    const v = variation[side];
    assert(v.palm > .005, `${stage.id}/${sides[side]}: hand travels visibly`);
    assert(v.wrist > .2, `${stage.id}/${sides[side]}: wrist participates in the gesture`);
    v.fingers.forEach((angle, finger) => assert(angle > .2,
      `${stage.id}/${sides[side]}/${fingers[finger]}: finger articulates instead of moving as a rigid hand`));
  }
  console.log(`MEASURE: ${stage.id}; wrist range ${variation.map(v => v.wrist.toFixed(2)).join('/')} deg; smallest finger range ${Math.min(...variation.flatMap(v => v.fingers)).toFixed(2)} deg.`);
}

// Seek through the entire sequence out of order. Neither local bone calibration,
// additive motion nor stage history may accumulate into subsequent evaluations.
for (const stage of HANDWASHING_STAGES) {
  controller.goToStage(stage.id, false);
  controller.seek(.37);
  const expected = snapshot();
  for (const other of [...HANDWASHING_STAGES].reverse()) {
    controller.goToStage(other.id, false);
    controller.seek(.83);
  }
  controller.goToStage(stage.id, false);
  controller.seek(.37);
  assertSamePose(expected, snapshot(), `${stage.id}: deterministic reverse seek`);
  controller.update(1 / 30);
  controller.update(120);
  assertSamePose(expected, snapshot(), `${stage.id}: paused skeleton stays stable`);
}
console.log('PASS: both wrists and all ten fingers participate across every stage; reverse/rapid seek is deterministic and pause is stable.');
for (let index = 1; index < HANDWASHING_STAGES.length; index++) {
  const previous = HANDWASHING_STAGES[index - 1], next = HANDWASHING_STAGES[index];
  controller.goToStage(previous.id, false);
  controller.seek(1);
  const end = snapshot();
  controller.goToStage(next.id, false);
  controller.seek(0);
  const start = snapshot();
  const gap = Math.max(...end.flatMap((hand, side) => hand.bones.map((bone, index) =>
    bone.world.distanceTo(start[side].bones[index].world))));
  assert(gap < 1e-6, `${previous.id} -> ${next.id}: handoff preserves every bone without a pose jump`);
  console.log(`HANDOFF: ${previous.id} -> ${next.id}; maximum bone discontinuity ${(gap * 1000).toFixed(5)} scene mm.`);
}
for (const [id, start, end] of [
  ['rubPalms', .2, .85], ['rubBacksOfHands', .17, .4], ['interlaceFingers', .38, .9],
  ['rubBacksOfFingers', .29, .44], ['rubThumbs', .2, .4], ['rubFingertips', .2, .4],
]) {
  const stage = HANDWASHING_STAGES.find(stage => stage.id === id);
  const variation = auditWindow(stage, start, end);
  for (let side = 0; side < 2; side++) {
    assert(variation[side].wrist > .2, `${id}/${sides[side]}: wrist rotates during sustained contact, not only on entry`);
    if (id === 'rubBacksOfFingers') {
      variation[side].fingers.forEach((angle, finger) => assert(angle > .1,
        `${id}/${sides[side]}/${fingers[finger]}: fitted grip retains visible joint compliance`));
    }
  }
  if (id === 'rubFingertips') {
    variation[1].fingers.slice(1).forEach((angle, finger) => assert(angle > .2,
      `${id}/left/${fingers[finger + 1]}: receiving fingers respond during rubbing`));
  }
  console.log(`CONTACT MOTION: ${id}; wrists ${variation.map(v => v.wrist.toFixed(2)).join('/')} deg; fingers ${JSON.stringify(variation.map(v => v.fingers.map(n => +n.toFixed(3))))}.`);
}

// A rigid follow-through must preserve every fitted contact, including the
// nonlinear finger channels. Verify it at the actual world-space skeleton.
const anchors = { pumpStroke: controller.config.dispenser.pumpStroke, pumpPressProgress: 0 };
// Both palms must perform the scrub. Remove shared forearm rotation so a
// swaying pair cannot make an otherwise stationary receiving hand pass.
{
  const stage = HANDWASHING_STAGES.find(stage => stage.id === 'rubPalms');
  const tangent = new THREE.Vector3(.986025, -.166012, -.013930).normalize();
  const tracks = sides.map(() => []);
  for (let sample = 0; sample <= 160; sample++) {
    const p = .16 + .68 * sample / 160;
    const pose = evaluateStagePose(stage.id, p, stage.duration * p, anchors);
    pose.pairRotationDeg = [0, 0, 0];
    controller.handAnimator.applyPose(pose, 0, 20, 20);
    sides.forEach((side, i) => tracks[i].push(rig[side].currentPalmWorld.dot(tangent)));
  }
  const means = tracks.map(track => track.reduce((a, b) => a + b, 0) / track.length);
  const covariance = tracks[0].reduce((sum, value, i) =>
    sum + (value - means[0]) * (tracks[1][i] - means[1]), 0);
  const excursions = tracks.map(track => Math.max(...track) - Math.min(...track));
  excursions.forEach((distance, i) => assert(distance > .008,
    `rubPalms/${sides[i]}: each hand contributes visible independent scrubbing travel`));
  assert(covariance < 0, 'palms counter each other instead of moving together as one rigid pair');
  console.log(`PALM COUNTER-MOTION: independent tangent excursions ${excursions.map(distance => (distance * 1000).toFixed(2)).join('/')} scene mm.`);
}

for (const id of ['rubPalms', 'rubBacksOfHands', 'interlaceFingers', 'rubBacksOfFingers', 'rubThumbs', 'rubFingertips']) {
  const stage = HANDWASHING_STAGES.find(stage => stage.id === id);
  const pose = evaluateStagePose(id, .35, stage.duration * .35, anchors);
  pose.pairRotationDeg = [0, 0, 0];
  controller.handAnimator.applyPose(pose, 0, 20, 20);
  const before = snapshot();
  const skinBefore = captureSkin();
  const normals = sides.map(side => rig[side].currentPalmNormal.clone());
  const center = rig.right.palmWorldRest.clone().add(rig.left.palmWorldRest)
    .add(new THREE.Vector3(...pose.right.palmOffset)).add(new THREE.Vector3(...pose.left.palmOffset)).multiplyScalar(.5);
  const rotation = new THREE.Quaternion().setFromEuler(new THREE.Euler(1 / degrees, -2 / degrees, 1.5 / degrees, 'XYZ'));
  pose.pairRotationDeg = [1, -2, 1.5];
  controller.handAnimator.applyPose(pose, 0, 20, 20);
  const rotated = snapshot();
  captureSkin().forEach((point, index) => {
    const expected = skinBefore[index].sub(center).applyQuaternion(rotation).add(center);
    assert(expected.distanceTo(point) < 1e-6, `${id}: shared rotation preserves every skinned vertex`);
  });
  for (let side = 0; side < 2; side++) {
    before[side].bones.forEach((bone, index) => {
      const expected = bone.world.clone().sub(center).applyQuaternion(rotation).add(center);
      assert(expected.distanceTo(rotated[side].bones[index].world) < 1e-6,
        `${id}: shared rotation preserves the fitted skeleton as a rigid pair`);
    });
    assert(normals[side].applyQuaternion(rotation).distanceTo(rig[sides[side]].currentPalmNormal) < 1e-6,
      `${id}: contact normal follows the same shared rotation`);
  }
  controller.handAnimator.applyPose(pose, 0, 20, 20);
  assertSamePose(rotated, snapshot(), `${id}: repeated pair rotation never accumulates`);
}
console.log('PASS: shared rotation preserves every skinned vertex, fitted bone position and contact normal, without accumulating transforms.');

for (const stage of HANDWASHING_STAGES) {
  controller.setReducedMotion(false);
  controller.goToStage(stage.id, false);
  controller.seek(.37);
  const standard = snapshot();
  controller.setReducedMotion(true);
  controller.update(1 / 60);
  assert.equal(controller.reducedMotion, true);
  assert.equal(controller.state.stageProgress, .37, 'motion preference does not advance or reset the timeline');
  const reduced = snapshot();
  // A static tilt places the grip between the participant's elbows. Reduced
  // motion should keep that alignment and remove the rocking during a stroke.
  const reducedRotation = p => evaluateStagePose(stage.id, p, stage.duration * p,
    { ...anchors, reducedMotion: true }).pairRotationDeg ?? [0, 0, 0];
  if (stage.id.startsWith('rub') || stage.id === 'interlaceFingers') {
    assert.deepEqual(reducedRotation(.38), reducedRotation(.39),
      `${stage.id}: the seated grip has no decorative rocking in reduced motion`);
  }
  controller.update(120);
  assertSamePose(reduced, snapshot(), `${stage.id}: reduced motion pause remains stable`);
  const essential = auditWindow(stage, .2, .85);
  assert(essential.some(hand => hand.palm > .0005 || hand.wrist > .2),
    `${stage.id}: reduced motion retains the essential washing gesture`);
  controller.seek(.37);
  controller.setReducedMotion(false);
  controller.update(1 / 60);
  assertSamePose(standard, snapshot(), `${stage.id}: reduced motion toggle restores deterministic pose`);
}
console.log('PASS: reduced-motion toggles remove decorative rotation, preserve timeline/paused state and restore the same pose.');

// A calibrated thumb has explicit joint channels. It used to miss the free
// follow-through entirely because only scalar-curl thumbs were animated.
// Compare local thumb joints with reduced motion to isolate this articulation
// from the shared whole-hand arc and from the essential grip transition.
controller.goToStage('rubBacksOfFingers', false);
const freeThumbMotion = [0, 0];
for (const progress of [.60, .62, .64]) {
  controller.setReducedMotion(false);
  controller.seek(progress);
  const moving = sides.map(side => rig[side].fingers.thumb.joints.map(joint => joint.bone.quaternion.clone()));
  controller.setReducedMotion(true);
  controller.seek(progress);
  sides.forEach((side, index) => rig[side].fingers.thumb.joints.forEach((joint, fingerJoint) => {
    const angle = moving[index][fingerJoint].angleTo(joint.bone.quaternion) * degrees;
    freeThumbMotion[index] = Math.max(freeThumbMotion[index], angle);
  }));
}
controller.setReducedMotion(false);
freeThumbMotion.forEach((angle, side) => assert(angle > .2,
  `${sides[side]}: calibrated thumb participates in free-hand follow-through (${angle} deg)`));
console.log(`PASS: both calibrated thumbs articulate during the free exchange (${freeThumbMotion.map(angle => angle.toFixed(2)).join('/')} deg).`);

// Whole-stage variation alone missed a rigid wrist held for over a second,
// followed by a turn exceeding 550 degrees/second. Measure the intervening
// trajectory too; intentional pump contact may keep the receiving wrist still.
for (const stage of HANDWASHING_STAGES) {
  controller.goToStage(stage.id, false);
  controller.seek(0);
  const steps = 1200, seconds = stage.duration / steps;
  let previous = sides.map(side => ({
    palm: rig[side].currentPalmWorld.clone(),
    wrist: rig[side].wristJoint.bone.getWorldQuaternion(new THREE.Quaternion()).normalize(),
  }));
  const hold = [0, 0], longestHold = [0, 0];
  let peakWristSpeed = 0, peakPalmSpeed = 0;
  for (let sample = 1; sample <= steps; sample++) {
    controller.seek(sample / steps);
    const current = sides.map(side => ({
      palm: rig[side].currentPalmWorld.clone(),
      wrist: rig[side].wristJoint.bone.getWorldQuaternion(new THREE.Quaternion()).normalize(),
    }));
    for (let side = 0; side < 2; side++) {
      const speed = angularVelocity(previous[side].wrist, current[side].wrist, seconds).length() * degrees;
      peakWristSpeed = Math.max(peakWristSpeed, speed);
      const palmSpeed = previous[side].palm.distanceTo(current[side].palm) / seconds;
      peakPalmSpeed = Math.max(peakPalmSpeed, palmSpeed);
      // A steady wrist travelling along the other hand is an active rub.
      hold[side] = speed < .25 && palmSpeed < .001 ? hold[side] + seconds : 0;
      longestHold[side] = Math.max(longestHold[side], hold[side]);
    }
    previous = current;
  }
  if (stage.id !== 'dispenseSoap') {
    assert(Math.max(...longestHold) < .12,
      `${stage.id}: neither hand freezes between moving poses (${Math.max(...longestHold)} seconds)`);
  }
  // 450 deg/s bounds a free turn to 7.5 degrees per nominal 60 Hz frame.
  // This catches the old freeze-then-rush transition without slowing rubbing.
  assert(peakWristSpeed < 450, `${stage.id}: free turns stay readable (${peakWristSpeed} deg/s)`);
  if (stage.id === 'rubThumbs' || stage.id === 'rubFingertips') {
    assert(peakPalmSpeed < 4, `${stage.id}: release is not compressed into a sudden palm jump (${peakPalmSpeed})`);
  }
  console.log(`PACING: ${stage.id}; longest hand hold ${(Math.max(...longestHold) * 1000).toFixed(1)} ms; peak wrist ${peakWristSpeed.toFixed(1)} deg/s; peak palm ${peakPalmSpeed.toFixed(3)} scene units/s.`);
}

// Check actual rig joints at cyclic fingertip key boundaries. Position and
// rotation continuity are insufficient: independent SLERP segments used to
// change angular velocity abruptly at every fitted key. These interior knots
// are outside the contact fade and avoid deliberate release/seat boundaries.
controller.goToStage('rubFingertips', false);
const tipDuration = controller.getCurrentStage().duration;
const tipKnots = [
  ...[8, 14, 23].map(key => .17 + .26 * key / 32),
  ...[10, 19, 31].map(key => .59 + .41 * key / 40),
];
const jointRotations = progress => {
  controller.seek(progress);
  return sides.flatMap(side => rig[side].skeleton.bones.map(bone => bone.quaternion.clone().normalize()));
};
let largestVelocityMismatch = 0;
for (const progress of tipKnots) {
  const mismatch = epsilon => {
    const before = jointRotations(progress - epsilon), at = jointRotations(progress), after = jointRotations(progress + epsilon);
    return Math.max(...at.map((quaternion, index) => angularVelocity(before[index], quaternion, epsilon * tipDuration)
      .sub(angularVelocity(quaternion, after[index], epsilon * tipDuration)).length() * degrees));
  };
  const coarse = mismatch(1e-5), fine = mismatch(5e-6);
  assert(fine < .25, `fingertip key ${progress}: no finite angular-velocity jump (${fine} deg/s)`);
  assert(fine <= coarse * .7 + .001, `fingertip key ${progress}: derivative mismatch converges as the time interval shrinks`);
  largestVelocityMismatch = Math.max(largestVelocityMismatch, fine);
}
console.log(`PASS: fitted fingertip joints retain continuous angular velocity; largest finite-step mismatch ${largestVelocityMismatch.toFixed(4)} deg/s.`);
controller.dispose();
