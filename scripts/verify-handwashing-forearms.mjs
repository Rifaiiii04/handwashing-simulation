import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createJiti } from 'jiti';

// Run: node scripts/verify-handwashing-forearms.mjs
const jiti = createJiti(import.meta.url, { fsCache: false });
const { HandwashingSequenceController } = await jiti.import('../app/lib/handwashing/controllers/HandwashingSequenceController.ts');
const bytes = await readFile(new URL('../public/models/washand.glb', import.meta.url));
const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
const loader = new GLTFLoader();
globalThis.self ??= globalThis;
loader.register(() => ({ name: 'forearm-check-textures', loadTexture: () => Promise.resolve(new THREE.Texture()) }));
const names = { right: 'RightForearm', left: 'LeftForearm' };
const sides = Object.keys(names);
const seamTolerance = 0.00002; // World units; allows Float32 export and deformation.

function worldVertex(mesh, index) {
  return mesh.localToWorld(mesh.getVertexPosition(index, new THREE.Vector3()));
}

function mean(points) {
  return points.reduce((sum, p) => sum.add(p), new THREE.Vector3()).divideScalar(points.length);
}

// Hand skin may duplicate a point across texture seams. Count directed faces
// using welded vertex IDs without changing any of the source meshes.
function countEdges(geometry, weld) {
  const index = geometry.index;
  assert(index && index.count % 3 === 0, 'triangular indexed surface');
  const edges = new Map();
  for (let triangle = 0; triangle < index.count; triangle += 3) {
    for (let corner = 0; corner < 3; corner++) {
      const from = weld[index.getX(triangle + corner)];
      const to = weld[index.getX(triangle + (corner + 1) % 3)];
      const key = Math.min(from, to) + ':' + Math.max(from, to);
      const edge = edges.get(key) ?? { from, to, faces: 0, direction: 0 };
      edge.faces++;
      edge.direction += from < to ? 1 : -1;
      edges.set(key, edge);
    }
  }
  return edges;
}

function skinBoundary(mesh) {
  const original = mesh.geometry.attributes.position;
  const positions = new Map();
  const weld = Array.from({ length: original.count }, (_, i) => {
    const key = new THREE.Vector3().fromBufferAttribute(original, i).toArray().map(v => v.toFixed(5)).join(',');
    if (!positions.has(key)) positions.set(key, i);
    return positions.get(key);
  });
  return [...countEdges(mesh.geometry, weld).values()].filter(edge => edge.faces === 1);
}

function checkAsset(scene, side) {
  const mesh = scene.getObjectByName(names[side]);
  assert(mesh?.isMesh && !mesh.isSkinnedMesh && mesh.parent?.isBone, names[side] + ' attached to wrist');
  const { ringSize, ringDistances, forearmLength, wristCenter, forearmAxis } = mesh.userData;
  const { position, normal } = mesh.geometry.attributes;
  assert.equal(ringSize, 16, 'wrist follows the 16-vertex hand opening');
  assert(Array.isArray(ringDistances) && ringDistances.length > 3, 'profile rings from wrist to elbow');
  assert(ringDistances.every((d,i) => Number.isFinite(d) && (i === 0 || d > ringDistances[i - 1])), 'ordered, finite ring distances');
  for (const vector of [wristCenter, forearmAxis]) assert(vector?.length === 3 && vector.every(Number.isFinite), 'finite wrist frame');
  assert(forearmLength > 0 && Number.isFinite(forearmLength), 'finite forearm length');
  assert.equal(position.count, ringSize * ringDistances.length + 1, 'rings end in exactly one elbow pole');
  assert.equal(normal.count, position.count, 'normal per vertex');
  const vertices = Array.from({ length: position.count }, (_, i) => worldVertex(mesh, i));
  const index = mesh.geometry.index;
  const edges = countEdges(mesh.geometry, vertices.map((_, i) => i));
  const boundary = [...edges.values()].filter(e => e.faces === 1);
  assert.equal(boundary.length, ringSize, 'only exposed boundary is the wrist seam');
  for (const edge of edges.values()) {
    if (edge.faces === 1) {
      assert(edge.from < ringSize && edge.to < ringSize, 'elbow and shaft are closed');
    } else {
      assert(edge.faces === 2 && edge.direction === 0, 'each interior edge joins two consistently wound faces');
    }
  }
  const wrist = mean(vertices.slice(0, ringSize));
  const length = wrist.distanceTo(vertices.at(-1));
  assert(length > 1.0 && length < 1.2, side + ' wrist-to-elbow length (' + length.toFixed(4) + ')');
  const radii = ringDistances.map((_, row) => {
    const ring = vertices.slice(row * ringSize, (row + 1) * ringSize);
    const center = mean(ring);
    return Math.sqrt(ring.reduce((sum, p) => sum + p.distanceToSquared(center), 0) / ringSize);
  });
  const belly = Math.max(...radii);
  assert(belly > radii[0] * 1.10 && radii.at(-1) < belly * 0.95, 'forearm widens above wrist and tapers into elbow cap');
  let volume = 0;
  for (let i = 0; i < index.count; i += 3) {
    const [a,b,c] = [0,1,2].map(k => vertices[index.getX(i+k)].clone().sub(wrist));
    const normal = b.clone().sub(a).cross(c.clone().sub(a));
    assert(normal.lengthSq() > 1e-16, 'finite nondegenerate forearm triangle');
    volume += a.dot(normal) / 6;
  }
  assert(volume > 0, 'outer skin has outward winding');
  return { mesh, boundary, length, authoredGeometry: mesh.geometry };
}

function pairWristEdges(hand, arm) {
  const skin = hand.skinnedMeshes.reduce((a,b) => a.geometry.attributes.position.count > b.geometry.attributes.position.count ? a : b);
  assert.equal(arm.mesh.parent, hand.wristJoint.bone, 'arm attached to corresponding wrist');
  const edges = skinBoundary(skin);
  const boundaryPoints = [...new Set(edges.flatMap(({ from, to }) => [from, to]))]
    .map(id => ({ id, p: worldVertex(skin, id) }));
  const ids = Array.from({ length: arm.mesh.userData.ringSize }, (_, i) => {
    const p = worldVertex(arm.mesh, i);
    const matches = boundaryPoints.filter(candidate => candidate.p.distanceTo(p) < seamTolerance);
    assert.equal(matches.length, 1, 'each forearm rim vertex meets one hand boundary vertex');
    return matches[0].id;
  });
  assert.equal(new Set(ids).size, ids.length, 'one-to-one correspondence with the hand rim');
  for (const { from, to } of arm.boundary) {
    assert(edges.some(e => e.from === ids[to] && e.to === ids[from]), 'adjacent hand/arm faces have opposite edge direction');
  }
  return { skin, ids };
}

const { scene } = await loader.parseAsync(buffer, '');
scene.updateMatrixWorld(true);
const arms = Object.fromEntries(sides.map(side => [side, checkAsset(scene, side)]));
const controller = new HandwashingSequenceController();
assert(controller.bindScene(scene), 'both original hand skeletons bind with forearms');
const rig = controller.getRig();
const rims = Object.fromEntries(sides.map(side => [side, pairWristEdges(rig[side], arms[side])]));
for (const side of sides) {
  assert.notEqual(arms[side].mesh.geometry, arms[side].authoredGeometry, 'each scene owns its animated vertices');
  const sleeve = arms[side].mesh.getObjectByName(side === 'right' ? 'RightSleeve' : 'LeftSleeve');
  assert(sleeve?.isMesh, 'shirt cuff continues the forearm');
}

// Independent control: remove just the extension meshes from a second GLB
// instance and run the same real controller. Its bones/palm/foam anchors are
// the expected hand solution before any forearm deformation is applied.
const { scene: handOnly } = await loader.parseAsync(buffer, '');
for (const side of sides) handOnly.getObjectByName(names[side]).removeFromParent();
handOnly.updateMatrixWorld(true);
const reference = new HandwashingSequenceController();
assert(reference.bindScene(handOnly), 'both original hand skeletons bind without extensions');
const referenceRig = reference.getRig();
let maxGap = 0;
let poses = 0;
const restDirections = {};
const maxBend = { right: 0, left: 0 };

function checkPose() {
  for (const side of sides) {
    const { mesh } = arms[side];
    const hand = rig[side], expected = referenceRig[side];
    assert.equal(hand.skeleton.bones.length, 20, 'wrist and all five original finger chains');
    for (let i = 0; i < hand.skeleton.bones.length; i++) {
      const actual = hand.skeleton.bones[i], original = expected.skeleton.bones[i];
      assert.equal(actual.name, original.name);
      assert(actual.matrixWorld.elements.every((v,j) => Math.abs(v - original.matrixWorld.elements[j]) < 1e-9),
        side + ' hand and finger transforms independent of extension');
    }
    assert(hand.currentPalmNormal.distanceTo(expected.currentPalmNormal) < 1e-9);
    assert(hand.currentPalmWorld.distanceTo(expected.currentPalmWorld) < 1e-9);
    for (const actual of hand.skinnedMeshes) {
      const original = expected.skinnedMeshes.find(mesh => mesh.name === actual.name);
      assert(original, 'corresponding hand and nail skins are preserved');
      assert.equal(actual.geometry.attributes.position.count, original.geometry.attributes.position.count);
      // Sample across the two complete surfaces, including nails and palm.
      for (let i = 0; i < actual.geometry.attributes.position.count; i += 19) {
        assert(worldVertex(actual, i).distanceTo(worldVertex(original, i)) < 1e-8,
          'forearm processing must not deform the original hand skin');
      }
    }
    const { position, normal } = mesh.geometry.attributes;
    for (let i = 0; i < position.count; i++) {
      assert(Number.isFinite(position.getX(i) + position.getY(i) + position.getZ(i)), 'finite animated vertex');
      const n = new THREE.Vector3().fromBufferAttribute(normal, i);
      assert(Math.abs(n.length() - 1) < .02, 'finite unit surface normal');
    }
    const triangle = new THREE.Triangle();
    const surface = new THREE.Vector3(), outward = new THREE.Vector3(), corner = new THREE.Vector3();
    const index = mesh.geometry.index;
    for (let i = 0; i < index.count; i += 3) {
      const a = index.getX(i), b = index.getX(i + 1), c = index.getX(i + 2);
      triangle.setFromAttributeAndIndices(position, a, b, c).getNormal(surface);
      outward.fromBufferAttribute(normal, a).add(corner.fromBufferAttribute(normal, b)).add(corner.fromBufferAttribute(normal, c));
      assert(surface.dot(outward) > 0, side + ' visible skin faces outward when the wrist bends');
    }
    const { skin, ids } = rims[side];
    const localRim = [];
    for (let i = 0; i < ids.length; i++) {
      const gap = worldVertex(mesh, i).distanceTo(worldVertex(skin, ids[i]));
      assert(gap < seamTolerance, side + ' animated seam gap ' + gap);
      maxGap = Math.max(maxGap, gap);
      localRim.push(new THREE.Vector3().fromBufferAttribute(position, i));
    }
    const pole = new THREE.Vector3().fromBufferAttribute(position, position.count - 1);
    const direction = pole.sub(mean(localRim)).normalize();
    restDirections[side] ??= direction.clone();
    maxBend[side] = Math.max(maxBend[side], direction.angleTo(restDirections[side]));
  }
  poses++;
}

checkPose();
for (const stage of controller.stages) {
  for (const c of [controller, reference]) c.goToStage(stage.id, false);
  for (const progress of [0, .2, .35, .5, .55, .69, .8, 1]) {
    for (const c of [controller, reference]) c.seek(progress);
    checkPose();
  }
}
for (const c of [controller, reference]) c.restart(true);
for (let frame = 0; frame < 75; frame++) {
  for (const c of [controller, reference]) c.update(1/60);
  if (frame % 15 === 0) checkPose();
}
for (const side of sides) {
  assert(maxBend[side] > 0.05, side + ' elbow direction changes in wrist-local space throughout the sequence');
}

// A valid finger grip can still put the right wrist on the left side of the
// basin. Follow the live path during the swaps as well as the held poses.
const v = new THREE.Vector3();
function ringCenter(mesh, row, out) {
  const { ringSize } = mesh.userData;
  const position = mesh.geometry.attributes.position;
  out.set(0, 0, 0);
  for (let i = 0; i < ringSize; i++) out.add(v.fromBufferAttribute(position, row * ringSize + i));
  return out.divideScalar(ringSize).applyMatrix4(mesh.matrixWorld);
}
const rightCenter = new THREE.Vector3(), leftCenter = new THREE.Vector3();
const elbow = new THREE.Vector3(), wristAxis = new THREE.Vector3();
const samples = [0, .4, .7].map(fraction => {
  const { ringDistances, forearmLength } = arms.right.mesh.userData;
  return ringDistances.findIndex(d => d >= fraction * forearmLength);
});
for (const reduced of [false, true]) {
  controller.setReducedMotion(reduced);
  controller.restart(true);
  for (let i = 0; i < Math.round(controller.totalDuration * 30); i++) {
    controller.update(1/30);
    for (const row of samples) {
      ringCenter(arms.right.mesh, row, rightCenter);
      ringCenter(arms.left.mesh, row, leftCenter);
      const gap = rightCenter.x - leftCenter.x;
      // The wrists can touch when one hand covers the other. The shafts must
      // approach this contact from their own sides rather than form an X.
      const minimum = row === 0 ? 0 : .08;
      assert(gap >= minimum, `${controller.state.stageId} at ${controller.state.stageProgress.toFixed(3)}: crossed forearm row ${row} (R-L ${gap.toFixed(3)})`);
      if (row === 0) {
        for (const side of sides) {
          const mesh = arms[side].mesh;
          const wrist = side === 'right' ? rightCenter : leftCenter;
          const points = mesh.geometry.attributes.position;
          elbow.fromBufferAttribute(points, points.count - 1).applyMatrix4(mesh.matrixWorld).sub(wrist);
          wristAxis.fromArray(mesh.userData.forearmAxis).transformDirection(mesh.matrixWorld);
          assert(wristAxis.angleTo(elbow) < THREE.MathUtils.degToRad(46),
            `${controller.state.stageId}: the ${side} forearm folds back from its wrist`);
        }
      }
    }
  }
}
controller.dispose();
reference.dispose();
for (const { mesh, authoredGeometry } of Object.values(arms)) {
  assert.equal(mesh.geometry, authoredGeometry, 'unmount restores the reusable GLB geometry');
  assert(!mesh.children.some(child => child.name.endsWith('Sleeve')), 'unmount removes the animated sleeve');
}
console.log('PASS: closed elbows, outward winding and watertight wrists across ' + poses +
  ' poses; original hand transforms and palm anchors preserved.');
console.log('MEASURE: wrist-to-elbow R/L ' + sides.map(side => arms[side].length.toFixed(3)).join('/') +
  ' world units; largest wrist gap ' + maxGap.toExponential(2) + '.');
console.log('PASS: wrists and cuffs stay in their own lanes without folding back throughout standard and reduced-motion playback.');
