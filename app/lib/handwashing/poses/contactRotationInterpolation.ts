import * as THREE from "three";
import { HAND_CONTACT_CLIPS, type ContactClip, type ContactSide } from "./handwashingContactCalibration";

interface RotationTrack {
  readonly keys: readonly THREE.Quaternion[];
  readonly controls: readonly THREE.Quaternion[];
}
type RotationClip = Record<ContactSide, readonly RotationTrack[]>;

const prepared = new WeakMap<ContactClip, RotationClip>();
const sides = ["right", "left"] as const;
const rad = Math.PI / 180;
const euler = new THREE.Euler();
const inverse = new THREE.Quaternion();
const relative = new THREE.Quaternion();
const exponential = new THREE.Quaternion();
const beforeLog = new THREE.Vector3();
const afterLog = new THREE.Vector3();
const controlSample = new THREE.Quaternion();

/** Quaternion logarithm in the center key's shortest local rotation frame. */
function relativeLog(center: THREE.Quaternion, neighbor: THREE.Quaternion, out: THREE.Vector3): void {
  inverse.copy(center).conjugate();
  relative.multiplyQuaternions(inverse, neighbor);
  if (relative.w < 0) relative.set(-relative.x, -relative.y, -relative.z, -relative.w);
  const length = Math.hypot(relative.x, relative.y, relative.z);
  const scale = length > 1e-12 ? Math.atan2(length, relative.w) / length : 1;
  out.set(relative.x * scale, relative.y * scale, relative.z * scale);
}

function prepareTrack(keys: THREE.Quaternion[], cyclic: boolean): RotationTrack {
  const controls = keys.map((key, index) => {
    const last = keys.length - 1;
    const previous = keys[cyclic ? (index + last) % keys.length : Math.max(0, index - 1)]!;
    const next = keys[cyclic ? (index + 1) % keys.length : Math.min(last, index + 1)]!;
    relativeLog(key, previous, beforeLog);
    relativeLog(key, next, afterLog);
    // Interior SQUAD controls share the angular tangent at either side of a
    // key. At a clamped endpoint, zero angular velocity settles the rotation
    // when the noncyclic stroke turns back along the fitted path.
    beforeLog.add(afterLog).multiplyScalar(!cyclic && (index === 0 || index === last) ? -.5 : -.25);
    const length = beforeLog.length();
    const scale = length > 1e-12 ? Math.sin(length) / length : 1;
    exponential.set(beforeLog.x * scale, beforeLog.y * scale, beforeLog.z * scale, Math.cos(length));
    return key.clone().multiply(exponential).normalize();
  });
  return { keys, controls };
}

function prepareClip(clip: ContactClip): RotationClip {
  const pair = {} as RotationClip;
  for (const side of sides) {
    const tracks: RotationTrack[] = [];
    const curlSign = side === "right" ? 1 : -1;
    tracks.push(prepareTrack(clip.frames.map(frame => {
      const root = frame[side].root;
      return new THREE.Quaternion().setFromEuler(euler.set(root[3]! * rad, root[4]! * rad, root[5]! * rad, "ZXY"));
    }), clip.cyclic));
    for (let finger = 0; finger < 5; finger++) {
      for (let joint = 0; joint < (finger === 0 ? 3 : 4); joint++) {
        tracks.push(prepareTrack(clip.frames.map(frame => {
          const row = frame[side].fingers[finger]!;
          return new THREE.Quaternion().setFromEuler(euler.set(
            row[joint]! * rad * curlSign, row[8 + joint]! * rad, -row[4 + joint]! * rad, "XYZ"));
        }), clip.cyclic));
      }
    }
    pair[side] = tracks;
  }
  prepared.set(clip, pair);
  return pair;
}

// Compile the small authored clips once during module initialization, never
// allocate quaternions or rebuild tangents in the animation render loop.
for (const pair of Object.values(HAND_CONTACT_CLIPS)) {
  for (const clip of Object.values(pair)) prepareClip(clip);
}

/** Root channel 0; thumb 1..3, index 4..7, middle 8..11, ring 12..15, pinky 16..19. */
export function sampleContactRotation(
  clip: ContactClip, side: ContactSide, channel: number, index: number, t: number, out: THREE.Quaternion,
): THREE.Quaternion {
  const track = (prepared.get(clip) ?? prepareClip(clip))[side][channel]!;
  const count = track.keys.length;
  const start = clip.cyclic ? (index % count + count) % count : THREE.MathUtils.clamp(index, 0, count - 1);
  const end = clip.cyclic ? (start + 1) % count : Math.min(start + 1, count - 1);
  const fraction = THREE.MathUtils.clamp(t, 0, 1);
  if (fraction === 0 || start === end) return out.copy(track.keys[start]!);
  if (fraction === 1) return out.copy(track.keys[end]!);
  out.copy(track.keys[start]!).slerp(track.keys[end]!, fraction);
  controlSample.copy(track.controls[start]!).slerp(track.controls[end]!, fraction);
  return out.slerp(controlSample, 2 * fraction * (1 - fraction)).normalize();
}
