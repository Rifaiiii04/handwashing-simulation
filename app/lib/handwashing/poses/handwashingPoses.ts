import * as THREE from "three";
import type { HandwashingStageId } from "../config/handwashingConfig";
import type { FingerName } from "../rig/handRigMapping";
import { INTERLACE_CONTACT_FRAMES, INTERLACE_ENTRY_POSE } from "./interlaceCalibration";
import { HAND_CONTACT_CLIPS, THUMB_CONTACT_AXES as FITTED_THUMB_AXES, type ContactTechnique, type ContactSide, type ContactHandFrame } from "./handwashingContactCalibration";
import type { FingerArticulationTarget, HandPoseTarget, StagePoseEvaluation, HandPoseSceneAnchors } from "./poseTypes";
import { smooth01, scrubPhase, travel01 as freeHandTravel } from "./poseMotion";
import { blendOrientation, jointValue, lerpVec3Tuple, lerpFingerTargets } from "./poseBlending";
import { rubPalmsLiveTuning } from "./rubPalmsTuning";
import { rubThumbsLiveTuning, STEP5_FINGER_KEYS } from "./rubThumbsTuning";
import { sampleContactRotation } from "./contactRotationInterpolation";

// Public API re-exports (kept here so existing imports of this module keep working).
export * from "./poseTypes";
export { DEFAULT_RUB_PALMS_TUNING, rubPalmsLiveTuning, updateRubPalmsTuning, resetRubPalmsTuning } from "./rubPalmsTuning";
export type { RubPalmsLiveTuning } from "./rubPalmsTuning";
export {
  DEFAULT_RUB_THUMBS_TUNING,
  rubThumbsLiveTuning,
  resetRubThumbsSide,
  resetRubThumbsTuning,
  exportCompactRubThumbsTuning,
  importRubThumbsTuning,
} from "./rubThumbsTuning";
export type {
  RubThumbsLiveTuning,
  RubThumbsSideTuning,
  RubThumbsHandDelta,
  RubThumbsFingerDelta,
  RubThumbsPlacement,
  Step5FingerKey,
} from "./rubThumbsTuning";

function buildFingerSet(
  baseCurl: number,
  fanSpread: number,
  waveTime = 0,
  waveAmplitude = 0,
  thumbCurl = baseCurl * 0.5,
  thumbSpread = fanSpread * 0.5,
  distalBias = 1.0,
): Record<FingerName, FingerArticulationTarget> {
  const w0 = waveAmplitude * Math.sin(waveTime);
  const w1 = waveAmplitude * Math.sin(waveTime + 0.75);
  const w2 = waveAmplitude * Math.sin(waveTime + 1.5);
  const w3 = waveAmplitude * Math.sin(waveTime + 2.25);
  const w4 = waveAmplitude * Math.sin(waveTime + 3.0);

  return {
    thumb: {
      curl: thumbCurl + w0 * 0.4,
      spread: thumbSpread,
      twist: 0,
      distalBias,
    },
    index: {
      curl: baseCurl + w1,
      spread: fanSpread * 0.75,
      twist: 0,
      distalBias,
    },
    middle: {
      curl: baseCurl * 1.04 + w2,
      spread: fanSpread * 0.08,
      twist: 0,
      distalBias,
    },
    ring: {
      curl: baseCurl + w3,
      spread: -fanSpread * 0.32,
      twist: 0,
      distalBias,
    },
    pinky: {
      curl: baseCurl * 0.95 + w4,
      spread: -fanSpread * 0.78,
      twist: 0,
      distalBias,
    },
  };
}

const MOVING_FINGERS = ["index", "middle", "ring", "pinky"] as const;
const HAND_SIDES = ["right", "left"] as const;
type HandSide = typeof HAND_SIDES[number];
type PalmPoint = [number, number, number];

// Rest pivots of the two middle metacarpals in the authored model frame.
const REST_PALMS: Record<HandSide, PalmPoint> = {
  right: [.1750587315, 1.7837151681, -.4778644754],
  left: [-.0871008770, 1.7705409370, -.5229915730],
};

/** Gentle sequential flexion when fingers are free of the opposing hand/pump. */
function freeFingerFollow(pose: StagePoseEvaluation, phase: number, weight: number, amplitude: number): void {
  if (weight <= 0 || amplitude <= 0) return;
  for (const side of HAND_SIDES) {
    const hand = pose[side];
    const lag = side === "left" ? .65 : 0;
    hand.wristEulerDeg[0] += 1.8 * Math.sin(phase - lag - .4) * weight;
    hand.wristEulerDeg[1] += .8 * Math.sin(phase - lag - .7) * weight;
    hand.wristEulerDeg[2] += (side === "right" ? 1 : -1) * 1.2 * Math.sin(phase - lag) * weight;
    for (let i = 0; i < MOVING_FINGERS.length; i++) {
      const finger = hand.fingers[MOVING_FINGERS[i]!];
      const ripple = Math.sin(phase - lag - i * .55) * weight * amplitude;
      if (amplitude > 1) {
        // Let the bend travel from knuckle to fingertip rather than moving
        // every phalanx in a fixed ratio like a mechanical claw.
        const wave = phase - lag - i * .55;
        finger.jointCurls = [
          jointValue(finger, MOVING_FINGERS[i]!, 0, "curl"),
          jointValue(finger, MOVING_FINGERS[i]!, 1, "curl") + Math.sin(wave) * weight * amplitude * .3,
          jointValue(finger, MOVING_FINGERS[i]!, 2, "curl") + Math.sin(wave - .24) * weight * amplitude * .65,
          jointValue(finger, MOVING_FINGERS[i]!, 3, "curl") + Math.sin(wave - .46) * weight * amplitude * .4,
        ];
      } else if (finger.jointCurls) {
        const j = finger.jointCurls;
        finger.jointCurls = [j[0]!, j[1]! + ripple * .3, j[2]! + ripple * .65, j[3]! + ripple * .4];
      } else {
        finger.curl += ripple;
      }
    }
    const thumb = hand.fingers.thumb;
    if (amplitude > 1) {
      thumb.jointCurls = [
        jointValue(thumb, "thumb", 0, "curl") + .18 * amplitude * Math.sin(phase - lag + .5) * weight,
        jointValue(thumb, "thumb", 1, "curl") + .30 * amplitude * Math.sin(phase - lag + .2) * weight,
        jointValue(thumb, "thumb", 2, "curl") + .22 * amplitude * Math.sin(phase - lag - .1) * weight,
      ];
      if (!thumb.jointSpreads) thumb.spread += .25 * amplitude * Math.sin(phase - lag) * weight;
    } else if (!thumb.jointCurls) {
      thumb.curl += .45 * amplitude * Math.sin(phase - lag + .5) * weight;
      thumb.spread += .25 * amplitude * Math.sin(phase - lag) * weight;
    }
  }
}

// Orthonormal basis of the horizontal palm contact plane:
// - PALM_SEP_AXIS: fitted normal of the facing skin surfaces
// - PALM_U_AXIS: finger direction tangent to that tilted contact plane
// - PALM_V_AXIS: lateral tangent across palm width (+X)
// Fit to facing skin surfaces, not the metacarpal normal (the sculpted palms
// slope relative to their bones). Rubbing follows this shared tangent plane.
const PALM_SEP_AXIS: readonly [number, number, number] = [.166595, .982572, .082449];
const PALM_U_AXIS: readonly [number, number, number] = [0, .083618, -.996498];
const PALM_V_AXIS: readonly [number, number, number] = [.986025, -.166012, -.013930];

// Roll the fitted hand pair around the fingers' long axis. The contact surfaces
// stay together, but the wrist rims arrive from their own sides of the basin.
// The two dorsal grips have different palm pivots, so each has its own center.
function seatContact(pose: StagePoseEvaluation, roll: number, centerX: number): StagePoseEvaluation {
  pose.pairRotationDeg = [0, 0, roll];
  pose.right.palmOffset[0] += centerX;
  pose.left.palmOffset[0] += centerX;
  pose.contactCenterHintOffset[0] += centerX;
  return pose;
}

/** The elbows reach and recover together while the hands perform their much shorter contact stroke. */
function carryScrub(pose: StagePoseEvaluation, pass: number, weight: number, cycle: number, secondaryMotion: boolean): StagePoseEvaluation {
  const reach = Math.sin(pass * Math.PI);
  const lift = .019 * reach * weight;
  const travel = (-.052 * reach + .009 * Math.sin(cycle)) * weight;
  for (const side of HAND_SIDES) {
    pose[side].palmOffset[1] += lift;
    pose[side].palmOffset[2] += travel;
  }
  pose.contactCenterHintOffset[1] += lift;
  pose.contactCenterHintOffset[2] += travel;
  if (secondaryMotion) {
    const frame = pose.pairRotationDeg!;
    frame[0] += (2.4 * reach + 1.2 * Math.sin(cycle - .4)) * weight;
    frame[2] += 3.5 * Math.sin(pass * 2 * Math.PI) * weight;
  }
  return pose;
}

// MCP, PIP and DIP corrections relative to the existing weighted curl. The
// distal phalanges must follow the contact plane too; using one extension value
// for the entire chain made the fingertips bend away from the opposite hand.
// Keep the scalar tuning and small friction wave active around this flat pose.
const PALM_FINGER_CURL_CORRECTIONS = {
  right: {
    index: [-1.3235, 9.5752, 10.0304],
    middle: [1.0202, 10.0683, 17.8611],
    ring: [-1.1211, 13.5759, 9.6946],
    pinky: [.9879, 18.0459, 6.9316],
  },
  left: {
    index: [.3571, .7863, 8.2686],
    middle: [-1.2841, 5.4262, 19.5919],
    ring: [-4.3618, 14.8991, 8.3048],
    pinky: [1.8206, 2.3293, 3.8070],
  },
} as const;

function evaluatePalmContactOrbit(
  theta: number,
  orbitWeight: number,
  rightTravel: number,
  secondaryMotion: boolean,
): {
  right: HandPoseTarget;
  left: HandPoseTarget;
} {
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const fingerFollow = secondaryMotion ? orbitWeight : 0;

  // ─── 1. HORIZONTAL CIRCULAR SCRUBBING ORBIT (PALM ON PALM) ────────────────
  // Both palms take part in the circle; the supporting hand yields in opposition.
  // Longitudinal stroke along Z axis: rU = 16mm
  // Lateral sweep across X axis: rV = 12mm
  const rU = 0.016 * orbitWeight;
  const rV = 0.012 * orbitWeight;

  // Small pressure variation along the contact normal
  const dn = 0.0008 * Math.cos(2 * theta) * orbitWeight + 0.0008 * orbitWeight;

  // One forearm leads at first, then the other takes more of the work.
  // Their opposing travel always adds up to the fitted skin-to-skin orbit.
  const leftTravel = 1.2 - rightTravel;
  const tangent = (axis: 0 | 1 | 2) => PALM_V_AXIS[axis] * rV * c + PALM_U_AXIS[axis] * rU * s;
  const rOff: [number, number, number] = [
    rubPalmsLiveTuning.rightOffsetX + rightTravel * tangent(0) + PALM_SEP_AXIS[0] * dn,
    rubPalmsLiveTuning.rightOffsetY + rightTravel * tangent(1) + PALM_SEP_AXIS[1] * dn,
    rubPalmsLiveTuning.rightOffsetZ + rightTravel * tangent(2) + PALM_SEP_AXIS[2] * dn,
  ];

  const lOff: [number, number, number] = [
    rubPalmsLiveTuning.leftOffsetX - leftTravel * tangent(0) - PALM_SEP_AXIS[0] * dn * .5,
    rubPalmsLiveTuning.leftOffsetY - leftTravel * tangent(1) - PALM_SEP_AXIS[1] * dn * .5,
    rubPalmsLiveTuning.leftOffsetZ - leftTravel * tangent(2) - PALM_SEP_AXIS[2] * dn * .5,
  ];

  // ─── 2. TANGENTIAL SCRUB ROTATION (SHEAR & PIVOT) ──────────────────────────
  // Right palm tilts and shears dynamically as it circles over the left palm:
  const rEuler: [number, number, number] = [
    rubPalmsLiveTuning.rightPitch + c * .6 * orbitWeight,
    rubPalmsLiveTuning.rightYaw - s * .8 * orbitWeight,
    rubPalmsLiveTuning.rightRoll + s * .5 * orbitWeight,
  ];

  const lEuler: [number, number, number] = [
    rubPalmsLiveTuning.leftPitch - c * .2 * orbitWeight,
    rubPalmsLiveTuning.leftYaw + s * .3 * orbitWeight,
    rubPalmsLiveTuning.leftRoll - s * .2 * orbitWeight,
  ];

  // ─── 3. ACTIVE WRIST BIOMECHANICS ──────────────────────────────────────────
  const rWrist: [number, number, number] = [
    c * .3 * orbitWeight,
    -s * .3 * orbitWeight,
    s * .2 * orbitWeight,
  ];
  const lWrist: [number, number, number] = [
    -c * .1 * orbitWeight,
    s * .1 * orbitWeight,
    -s * .1 * orbitWeight,
  ];

  // ─── 4. FINGER & THUMB ARTICULATION (STACKED PALM-ON-PALM) ────────────────
  // In the stacked configuration:
  // - Left Hand (Receiving Palm): Sits flat facing UP (+Y), fingers extended naturally with gentle cupping.
  //   Left thumb abducts out to the side completely clear of all rubbing action.
  // - Right Hand (Scrubbing Palm): Sits ON TOP facing DOWN (-Y), fingers relaxed over the left palm.
  //   Fingers flex/extend with scrubbing friction as the hand circles over the lather.
  const fL: Record<FingerName, FingerArticulationTarget> = {
    thumb: {
      curl: rubPalmsLiveTuning.leftThumbCurl,
      spread: rubPalmsLiveTuning.leftThumbSpread,
      twist: rubPalmsLiveTuning.leftThumbTwist,
      jointCurls: [
        rubPalmsLiveTuning.leftThumbBaseCurl,
        rubPalmsLiveTuning.leftThumbMidCurl + Math.sin(theta - .35) * .6 * orbitWeight,
        rubPalmsLiveTuning.leftThumbTipCurl + Math.sin(theta - .6) * .35 * orbitWeight + Math.sin(theta - .95) * .2 * fingerFollow,
      ],
      jointSpreads: [
        rubPalmsLiveTuning.leftThumbBaseSpread,
        rubPalmsLiveTuning.leftThumbMidSpread,
        rubPalmsLiveTuning.leftThumbTipSpread,
      ],
      jointTwists: [
        rubPalmsLiveTuning.leftThumbBaseTwist,
        rubPalmsLiveTuning.leftThumbMidTwist,
        rubPalmsLiveTuning.leftThumbTipTwist,
      ],
      distalBias: 1.0,
    },
    index: {
      curl: rubPalmsLiveTuning.leftIndexCurl - c * 0.5 * orbitWeight,
      spread: rubPalmsLiveTuning.leftIndexSpread,
      twist: rubPalmsLiveTuning.leftIndexTwist,
      distalBias: 1.0,
    },
    middle: {
      curl: rubPalmsLiveTuning.leftMiddleCurl - Math.cos(theta - 0.20) * 0.5 * orbitWeight,
      spread: rubPalmsLiveTuning.leftMiddleSpread,
      twist: rubPalmsLiveTuning.leftMiddleTwist,
      distalBias: 1.0,
    },
    ring: {
      curl: rubPalmsLiveTuning.leftRingCurl - Math.cos(theta - 0.40) * 0.5 * orbitWeight,
      spread: rubPalmsLiveTuning.leftRingSpread,
      twist: rubPalmsLiveTuning.leftRingTwist,
      distalBias: 1.0,
    },
    pinky: {
      curl: rubPalmsLiveTuning.leftPinkyCurl - Math.cos(theta - 0.60) * 0.4 * orbitWeight,
      spread: rubPalmsLiveTuning.leftPinkySpread,
      twist: rubPalmsLiveTuning.leftPinkyTwist,
      distalBias: 1.0,
    },
  };

  const fR: Record<FingerName, FingerArticulationTarget> = {
    thumb: {
      curl: rubPalmsLiveTuning.rightThumbCurl + c * 1.0 * orbitWeight,
      spread: rubPalmsLiveTuning.rightThumbSpread,
      twist: rubPalmsLiveTuning.rightThumbTwist,
      jointCurls: [
        rubPalmsLiveTuning.rightThumbBaseCurl,
        rubPalmsLiveTuning.rightThumbMidCurl + c * 1.0 * orbitWeight,
        rubPalmsLiveTuning.rightThumbTipCurl + Math.sin(theta - .8) * .6 * fingerFollow,
      ],
      jointSpreads: [
        rubPalmsLiveTuning.rightThumbBaseSpread,
        rubPalmsLiveTuning.rightThumbMidSpread,
        rubPalmsLiveTuning.rightThumbTipSpread,
      ],
      jointTwists: [
        rubPalmsLiveTuning.rightThumbBaseTwist,
        rubPalmsLiveTuning.rightThumbMidTwist,
        rubPalmsLiveTuning.rightThumbTipTwist,
      ],
      distalBias: 1.0,
    },
    index: {
      curl: rubPalmsLiveTuning.rightIndexCurl + c * 0.4 * orbitWeight,
      spread: rubPalmsLiveTuning.rightIndexSpread,
      twist: rubPalmsLiveTuning.rightIndexTwist,
      distalBias: 1.10,
    },
    middle: {
      curl: rubPalmsLiveTuning.rightMiddleCurl + Math.cos(theta - 0.20) * 0.4 * orbitWeight,
      spread: rubPalmsLiveTuning.rightMiddleSpread,
      twist: rubPalmsLiveTuning.rightMiddleTwist,
      distalBias: 1.10,
    },
    ring: {
      curl: rubPalmsLiveTuning.rightRingCurl + Math.cos(theta - 0.40) * 0.4 * orbitWeight,
      spread: rubPalmsLiveTuning.rightRingSpread,
      twist: rubPalmsLiveTuning.rightRingTwist,
      distalBias: 1.10,
    },
    pinky: {
      curl: rubPalmsLiveTuning.rightPinkyCurl + Math.cos(theta - 0.60) * 0.36 * orbitWeight,
      spread: rubPalmsLiveTuning.rightPinkySpread,
      twist: rubPalmsLiveTuning.rightPinkyTwist,
      distalBias: 1.10,
    },
  };

  for (const [side, fingers] of [["right", fR], ["left", fL]] as const) {
    for (const name of ["index", "middle", "ring", "pinky"] as const) {
      const finger = fingers[name];
      const bias = finger.distalBias ?? 1;
      const correction = PALM_FINGER_CURL_CORRECTIONS[side][name];
      const digit = MOVING_FINGERS.indexOf(name);
      const compliance = .35 * Math.sin(theta - digit * .45 - (side === "left" ? .35 : 0)) * fingerFollow;
      // Preserve the palm/knuckle shape, including the fifth-metacarpal lift
      // that keeps the sculpted pinky knuckles clear of the opposing palm.
      const metacarpal = name === "pinky" ? (side === "right" ? -6 : -3) : finger.curl * .02;
      finger.jointCurls = [
        metacarpal,
        finger.curl * .7 + correction[0],
        // The middle joint yields and the tip compensates, so friction is
        // visible without turning the flat fingers into raised hooks.
        finger.curl * .85 * bias + correction[1] - compliance,
        finger.curl * .55 * bias + correction[2] + compliance,
      ];
    }
  }

  return {
    right: {
      palmOffset: rOff,
      palmEulerDeg: rEuler,
      wristEulerDeg: rWrist,
      fingers: fR,
    },
    left: {
      palmOffset: lOff,
      palmEulerDeg: lEuler,
      wristEulerDeg: lWrist,
      fingers: fL,
    },
  };
}

function evaluateRubPalmsPose(progress: number, secondaryMotion = true): StagePoseEvaluation {
  const p = THREE.MathUtils.clamp(progress, 0, 1);
  const liveHintY = (rubPalmsLiveTuning.rightOffsetY + rubPalmsLiveTuning.leftOffsetY) * .5 + .015;
  // The dispenser return already joins the palms. Start rubbing in that same
  // contact pose. Keep its orbit and flat fingertips; increase the cadence,
  // varying the pace slightly while fading the stroke smoothly at both ends.
  const rampIn = smooth01(p / .07);
  const rampOut = smooth01((1 - p) / .07);
  // A circle has no stroke reversal: maintain angular flow instead of
  // applying the acceleration pulse used for back-and-forth techniques.
  const theta = scrubPhase(p, 14, 0);
  const weight = rampIn * rampOut;
  const rightTravel = THREE.MathUtils.lerp(.85, .45, smooth01((p - .36) / .28));
  const contact = evaluatePalmContactOrbit(theta, weight, rightTravel, secondaryMotion);
  const pose = seatContact({ ...contact, contactCenterHintOffset: [0, liveHintY, -.06] }, -44, .008);
  return carryScrub(pose, p, weight, theta, secondaryMotion);
}

const bakePairEuler = new THREE.Euler();
const bakePairQuat = new THREE.Quaternion();
const bakeHandQuat = new THREE.Quaternion();
const bakeMid = new THREE.Vector3();
const bakePos = new THREE.Vector3();

/** Bake pairRotationDeg into direct world palm offsets/orientations for straight geodesic free-space travel. */
function bakePairToWorld(pose: StagePoseEvaluation): StagePoseEvaluation {
  const r = pose.pairRotationDeg;
  if (!r || (r[0] === 0 && r[1] === 0 && r[2] === 0)) return pose;
  const rad = THREE.MathUtils.DEG2RAD;
  bakePairQuat.setFromEuler(bakePairEuler.set(r[0] * rad, r[1] * rad, r[2] * rad, "XYZ"));
  bakeMid.set(
    (REST_PALMS.right[0] + pose.right.palmOffset[0] + REST_PALMS.left[0] + pose.left.palmOffset[0]) * .5,
    (REST_PALMS.right[1] + pose.right.palmOffset[1] + REST_PALMS.left[1] + pose.left.palmOffset[1]) * .5,
    (REST_PALMS.right[2] + pose.right.palmOffset[2] + REST_PALMS.left[2] + pose.left.palmOffset[2]) * .5,
  );
  const bakeSide = (side: HandSide): HandPoseTarget => {
    const hand = pose[side];
    const rest = REST_PALMS[side];
    bakePos.set(
      rest[0] + hand.palmOffset[0] - bakeMid.x,
      rest[1] + hand.palmOffset[1] - bakeMid.y,
      rest[2] + hand.palmOffset[2] - bakeMid.z,
    ).applyQuaternion(bakePairQuat).add(bakeMid);
    const [ep, ey, er] = hand.palmEulerDeg;
    bakeHandQuat.setFromEuler(bakePairEuler.set(ep * rad, ey * rad, er * rad, "ZXY"))
      .premultiply(bakePairQuat).normalize();
    bakePairEuler.setFromQuaternion(bakeHandQuat, "ZXY");
    return {
      palmOffset: [bakePos.x - rest[0], bakePos.y - rest[1], bakePos.z - rest[2]],
      palmEulerDeg: [bakePairEuler.x / rad, bakePairEuler.y / rad, bakePairEuler.z / rad],
      wristEulerDeg: [...hand.wristEulerDeg],
      fingers: hand.fingers,
    };
  };
  return {
    right: bakeSide("right"),
    left: bakeSide("left"),
    contactCenterHintOffset: [...pose.contactCenterHintOffset],
  };
}
function blendHandPose(a: HandPoseTarget, b: HandPoseTarget, t: number): HandPoseTarget {
  return {
    palmOffset: lerpVec3Tuple(a.palmOffset, b.palmOffset, t),
    palmEulerDeg: blendOrientation(a.palmEulerDeg, b.palmEulerDeg, t),
    wristEulerDeg: lerpVec3Tuple(a.wristEulerDeg, b.wristEulerDeg, t),
    fingers: lerpFingerTargets(a.fingers, b.fingers, t),
  };
}

function blendPair(a: StagePoseEvaluation, b: StagePoseEvaluation, t: number): StagePoseEvaluation {
  const from = a.pairRotationDeg, to = b.pairRotationDeg;
  return {
    right: blendHandPose(a.right, b.right, t),
    left: blendHandPose(a.left, b.left, t),
    contactCenterHintOffset: lerpVec3Tuple(a.contactCenterHintOffset, b.contactCenterHintOffset, t),
    pairRotationDeg: from || to ? lerpVec3Tuple(from ?? [0, 0, 0], to ?? [0, 0, 0], t) : undefined,
  };
}

// Finger direction and palm normal of each hand in the authored rest pose (world axes,
// measured from washand.glb). A hand orientation is described the way a person turns a
// forearm: where the fingers point (yaw/pitch) and how far the forearm is rolled about
// that line ("turn": 0 = palm down, 90 = palm toward the midline, 180 = palm up).
const REST_AIM: Record<HandSide, { forward: PalmPoint; normal: PalmPoint }> = {
  right: { forward: [-.080826, -.268429, -.959903], normal: [-.982181, .185388, .030859] },
  left: { forward: [-.010259, -.186792, -.982346], normal: [.850957, .514288, -.106679] },
};
const aimForward = new THREE.Vector3();
const aimNormal = new THREE.Vector3();
const aimSide = new THREE.Vector3();
const aimDown = new THREE.Vector3();
const aimTarget = new THREE.Matrix4();
const aimRest = new THREE.Matrix4();
const aimQuat = new THREE.Quaternion();
const aimEuler = new THREE.Euler();

interface AimParams { yaw: number; pitch: number; turn: number }

function aimBasis(forward: THREE.Vector3, normal: THREE.Vector3, out: THREE.Matrix4): THREE.Matrix4 {
  normal.addScaledVector(forward, -normal.dot(forward)).normalize();
  aimSide.crossVectors(forward, normal);
  return out.makeBasis(forward, normal, aimSide);
}

/** Frame vectors for a forward direction: palm-down and palm-medial directions. */
function aimFrame(side: HandSide, forward: THREE.Vector3): void {
  const inward = side === "right" ? -1 : 1;
  aimDown.set(0, -1, 0).addScaledVector(forward, forward.y).normalize();
  aimSide.crossVectors(forward, aimDown).multiplyScalar(-inward);
}

function aimOrientation(side: HandSide, yawIn: number, pitch: number, turn: number): [number, number, number] {
  const rad = THREE.MathUtils.DEG2RAD;
  const inward = side === "right" ? -1 : 1;
  aimForward.set(
    inward * Math.sin(yawIn * rad) * Math.cos(pitch * rad),
    Math.sin(pitch * rad),
    -Math.cos(yawIn * rad) * Math.cos(pitch * rad),
  );
  aimFrame(side, aimForward);
  aimNormal.copy(aimDown).multiplyScalar(Math.cos(turn * rad)).addScaledVector(aimSide, Math.sin(turn * rad));
  aimBasis(aimForward, aimNormal, aimTarget);
  aimBasis(
    aimForward.fromArray(REST_AIM[side].forward),
    aimNormal.fromArray(REST_AIM[side].normal),
    aimRest,
  );
  aimQuat.setFromRotationMatrix(aimTarget.multiply(aimRest.transpose()));
  aimEuler.setFromQuaternion(aimQuat, "ZXY");
  return [aimEuler.x / rad, aimEuler.y / rad, aimEuler.z / rad];
}

function orientationToAim(side: HandSide, euler: readonly number[]): AimParams {
  const rad = THREE.MathUtils.DEG2RAD;
  const inward = side === "right" ? -1 : 1;
  aimQuat.setFromEuler(aimEuler.set(euler[0]! * rad, euler[1]! * rad, euler[2]! * rad, "ZXY"));
  aimForward.fromArray(REST_AIM[side].forward);
  aimNormal.fromArray(REST_AIM[side].normal);
  aimNormal.addScaledVector(aimForward, -aimNormal.dot(aimForward)).normalize();
  aimForward.applyQuaternion(aimQuat);
  aimNormal.applyQuaternion(aimQuat);
  aimFrame(side, aimForward);
  return {
    yaw: Math.atan2(inward * aimForward.x, -aimForward.z) / rad,
    pitch: Math.asin(THREE.MathUtils.clamp(aimForward.y, -1, 1)) / rad,
    turn: Math.atan2(aimNormal.dot(aimSide), aimNormal.dot(aimDown)) / rad,
  };
}

/**
 * Blend a hand pose while rolling the forearm the anatomical way. Pronation (palm turning
 * toward down) is a decreasing turn for both hands. A quaternion slerp may instead take the
 * 180-degree-supination route, which wrings the wrist backward past its range.
 */
function blendHandPoseAim(side: HandSide, a: HandPoseTarget, b: HandPoseTarget, t: number): HandPoseTarget {
  const pose = blendHandPose(a, b, t);
  const from = orientationToAim(side, a.palmEulerDeg);
  const to = orientationToAim(side, b.palmEulerDeg);
  let turnDelta = to.turn - from.turn;
  if (turnDelta > 20) turnDelta -= 360;
  pose.palmEulerDeg = aimOrientation(side,
    THREE.MathUtils.lerp(from.yaw, to.yaw, t),
    THREE.MathUtils.lerp(from.pitch, to.pitch, t),
    from.turn + turnDelta * t);
  return pose;
}

function blendPairPronate(a: StagePoseEvaluation, b: StagePoseEvaluation, t: number): StagePoseEvaluation {
  const pose = blendPair(a, b, t);
  pose.right.palmEulerDeg = blendHandPoseAim("right", a.right, b.right, t).palmEulerDeg;
  pose.left.palmEulerDeg = blendHandPoseAim("left", a.left, b.left, t).palmEulerDeg;
  return pose;
}

// Authored against the actual GLB, with stable metacarpals and straight
// phalanges. Rows: [MCP/PIP/DIP curl, MCP/PIP/DIP spread], in degrees.
// The PIP/DIP spread corrections cancel sideways bends baked into the rig;
// only the MCP adds the small animated pressure response. The upper fingers
// descend ~25 degrees into alternating lanes of the supporting hand's fan.
// Its index/middle/ring occupy the three inner gaps; its pinky follows the
// outside of the opposite index, without forcing four fingers into three gaps.
const BACK_INTERLACED_FINGERS = {
  rightLower: [
    [-8.64, -2.42, 2.77, 16.93, 9.31, 1],
    [-8.19, -8.66, 5.11, 5.86, .53, 3.98],
    [-8.83, -3.54, -1.8, -4.96, -2.79, .34],
    [-4.75, 2.32, -3.81, -21.23, -7.46, -1.9],
  ],
  rightUpper: [
    [17.11, -2.43, 2.78, 23.02, 9.31, 1],
    [16.19, -8.66, 5.11, 11.99, .53, 3.98],
    [15.18, -3.55, -1.79, 1.56, -2.8, .34],
    [16.46, 2.32, -3.81, -5.3, -7.45, -1.9],
  ],
  leftLower: [
    [-4.13, -8.13, 2.48, 17.92, 1.37, .7],
    [-6.25, -8.31, 10.21, 4.33, -4.65, 5.36],
    [-9.28, -.44, -.54, -5.93, -1.43, -6.42],
    [2.47, -8.25, -2.44, -13.32, -9.59, -8.5],
  ],
  leftUpper: [
    [21.58, -8.13, 2.48, 25.24, 1.37, .71],
    [17.91, -8.31, 10.21, 11.06, -4.65, 5.36],
    [15.08, -.43, -.54, -.8, -1.43, -6.42],
    [24.4, -8.25, -2.45, -.66, -9.59, -8.5],
  ],
} as const;

function backFingers(upper: boolean, left: boolean, pulse: number, cycle = 0, weight = 0): Record<FingerName, FingerArticulationTarget> {
  const key = left ? (upper ? "leftUpper" : "leftLower") : (upper ? "rightUpper" : "rightLower");
  const rows = BACK_INTERLACED_FINGERS[key];
  const finger = (i: number): FingerArticulationTarget => {
    const row = rows[i]!;
    const drag = Math.sin(cycle - .28 * i - (upper ? 0 : .35)) * weight;
    return { curl: 0, spread: 0, distalBias: 1,
      jointCurls: [0, row[0] + pulse * (upper ? .35 : -.09),
        row[1] + drag * (upper ? .85 : .25), row[2] + drag * (upper ? .55 : .18)],
      jointSpreads: [0, row[3], row[4], row[5]] };
  };
  return {
    thumb: { curl: -4 + Math.sin(cycle - .4) * weight * .8, spread: 10, twist: 0 },
    index: finger(0), middle: finger(1), ring: finger(2), pinky: finger(3),
  };
}

const backPivot = new THREE.Vector3(0, 1.85, -.89);
const backNormalAxis = new THREE.Vector3(0, .965926, .258819).normalize();
const backPivotPos = new THREE.Vector3();
const backPivotQuat = new THREE.Quaternion();
const backHandQuat = new THREE.Quaternion();
const backHandEuler = new THREE.Euler();

function applyBackVAngle(hand: HandPoseTarget, side: HandSide, angleDeg: number): void {
  const rad = THREE.MathUtils.DEG2RAD;
  const rest = REST_PALMS[side];
  backPivotQuat.setFromAxisAngle(backNormalAxis, angleDeg * rad);
  backPivotPos.set(
    rest[0] + hand.palmOffset[0] - backPivot.x,
    rest[1] + hand.palmOffset[1] - backPivot.y,
    rest[2] + hand.palmOffset[2] - backPivot.z,
  ).applyQuaternion(backPivotQuat).add(backPivot);
  hand.palmOffset = [backPivotPos.x - rest[0], backPivotPos.y - rest[1], backPivotPos.z - rest[2]];
  const [rx, ry, rz] = hand.palmEulerDeg;
  backHandQuat.setFromEuler(backHandEuler.set(rx * rad, ry * rad, rz * rad, "ZXY"))
    .premultiply(backPivotQuat).normalize();
  backHandEuler.setFromQuaternion(backHandQuat, "ZXY");
  hand.palmEulerDeg = [backHandEuler.x / rad, backHandEuler.y / rad, backHandEuler.z / rad];
}

function backContact(leftOnTop: boolean, cycle = 0, weight = 0): StagePoseEvaluation {
  const strokeAxis = [0, .258819, -.965926] as const;
  const stroke = Math.sin(cycle) * .038 * weight;
  const lateral = Math.sin(cycle * 2) * .004 * weight;
  const pulse = Math.sin(cycle) * weight;
  const right: HandPoseTarget = {
    palmOffset: leftOnTop ? [-.17506, -.05616, -.14155] : [-.21506, .072299258, -.107129923],
    palmEulerDeg: [12.1996, -19.7866, 104.7162],
    wristEulerDeg: [0, 0, 0],
    fingers: backFingers(!leftOnTop, false, pulse, cycle, weight),
  };
  const left: HandPoseTarget = {
    // Move the whole left hand half a finger lane, instead of bending every
    // finger toward the thumb to compensate for a misplaced palm.
    palmOffset: leftOnTop ? [.12710, .08258148, -.06277638] : [.08710, -.04298, -.09642],
    palmEulerDeg: [2.73693, 12.06083, -123.0685],
    wristEulerDeg: [0, 0, 0],
    fingers: backFingers(leftOnTop, true, pulse, cycle, weight),
  };
  // Both elbows participate; the receiving dorsum yields a quarter stroke.
  // Their relative travel (1.06 * stroke) is still the calibrated skin path.
  const upper = leftOnTop ? left : right;
  const lower = leftOnTop ? right : left;
  for (let axis = 0; axis < 3; axis++) {
    upper.palmOffset[axis]! += strokeAxis[axis]! * stroke * .79;
    lower.palmOffset[axis]! -= strokeAxis[axis]! * stroke * .27;
  }
  upper.palmOffset[0] += lateral * .79;
  lower.palmOffset[0] -= lateral * .27;
  // Open both forearms gently around the finger-contact area and level the global tilt
  // so neither forearm shaft needs a sharp wrist kink to stay on its own side.
  applyBackVAngle(right, "right", leftOnTop ? 3 : 4);
  applyBackVAngle(left, "left", leftOnTop ? -3.5 : -4);
  if (leftOnTop) {
    left.palmOffset[1] += .008 * .965926;
    left.palmOffset[2] += .008 * .258819;
    left.fingers.thumb.curl -= 14;
  }
  const pose = seatContact({ right, left, contactCenterHintOffset: [0, 0, -.12] },
    leftOnTop ? 15 : -15, leftOnTop ? -.055 : .045);
  pose.pairRotationDeg = leftOnTop ? [-14, -2, 15] : [-14, 1, -15];
  return pose;
}

function evaluateBacksPose(progress: number, secondaryMotion = true): StagePoseEvaluation {
  const p = THREE.MathUtils.clamp(progress, 0, 1);
  if (p < .14) {
    const phase = p / .14;
    // Lift first, reorient smoothly over a wide window, then descend into aligned lanes.
    const t = freeHandTravel((phase - .18) / .64);
    const pose = blendPairPronate(evaluateRubPalmsPose(1), backContact(false), t);
    const lift = .18 * smooth01(phase / .22) * (1 - smooth01((phase - .78) / .22));
    pose.right.palmOffset[1] += .965926 * lift;
    pose.right.palmOffset[2] += .258819 * lift;
    const arc = Math.sin(Math.PI * t);
    pose.right.palmOffset[0] += .16 * arc;
    pose.left.palmOffset[0] -= .14 * arc;
    pose.right.palmOffset[2] += .085 * arc;
    pose.left.palmOffset[2] += .025 * arc;
    if (secondaryMotion) freeFingerFollow(pose, phase * Math.PI * 2, arc * arc * (lift / .18) ** 2, 4);
    return pose;
  }
  if (p < .43) {
    const t = (p - .14) / .29;
    const weight = smooth01(t / .15) * smooth01((1 - t) / .15);
    const phase = scrubPhase(t, 5);
    return carryScrub(backContact(false, phase, weight), t, weight, phase, secondaryMotion);
  }
  if (p < .59) {
    const phase = (p - .43) / .16;
    const t = freeHandTravel((phase - .16) / .68);
    const pose = blendPair(backContact(false), backContact(true), t);
    // Withdraw the current fingers vertically before moving laterally. The
    // next upper hand stays lifted until its fingers line up with their gaps.
    const lift = .19 * smooth01(phase / .22) * (1 - smooth01((phase - .78) / .22));
    pose.right.palmOffset[1] += .965926 * lift * (1 - t);
    pose.right.palmOffset[2] += .258819 * lift * (1 - t);
    pose.left.palmOffset[1] += .965926 * lift * t;
    pose.left.palmOffset[2] += .258819 * lift * t;
    // Keep the forearms naturally apart in a clean V-stance while exchanging height.
    const arc = Math.sin(Math.PI * t);
    pose.right.palmOffset[0] += .28 * arc;
    pose.left.palmOffset[0] -= .28 * arc;
    pose.right.palmOffset[2] += .11 * arc;
    pose.left.palmOffset[2] += .045 * arc;
    const release = smooth01(arc);
    pose.right.fingers = lerpFingerTargets(pose.right.fingers, backFingers(false, false, 0), release);
    pose.left.fingers = lerpFingerTargets(pose.left.fingers, backFingers(false, true, 0), release);
    if (secondaryMotion) freeFingerFollow(pose, phase * Math.PI * 2, arc * arc * (lift / .19) ** 2, 4);
    return pose;
  }
  if (p < 1) {
    const t = (p - .59) / .41;
    const weight = smooth01(t / .10) * smooth01((1 - t) / .10);
    const phase = scrubPhase(t, 7);
    return carryScrub(backContact(true, phase, weight), t, weight, phase, secondaryMotion);
  }
  return backContact(true);
}

// Palm-to-palm interdigitation: open knuckles keep one lane per finger, while
// the middle/distal phalanges curve through those lanes into a loose clasp.
// Based on debug/sela_jari_1.json. Its bone XYZ corrections were composed as
// quaternions after the original pose, then baked into these anatomical angles.
function interlaceContact(cycle = 0, weight = 0): StagePoseEvaluation {
  // Finger joints follow the longitudinal stroke to preserve side contact.
  // A separate rigid-hand stroke would pull these curved fingers apart or
  // intersect their knuckles. The five frames already include that travel.
  const phase = Math.sin(cycle) * weight;
  const cursor = (phase + 1) * 2;
  const index = Math.min(3, Math.floor(cursor));
  const t = cursor - index, t2 = t * t, t3 = t2 * t;
  const a = INTERLACE_CONTACT_FRAMES[Math.max(0, index - 1)]!;
  const b = INTERLACE_CONTACT_FRAMES[index]!;
  const c = INTERLACE_CONTACT_FRAMES[index + 1]!;
  const d = INTERLACE_CONTACT_FRAMES[Math.min(4, index + 2)]!;
  const wa = -.5 * t3 + t2 - .5 * t;
  const wb = 1 + 1.5 * t3 - 2.5 * t2;
  const wc = -1.5 * t3 + 2 * t2 + .5 * t;
  const wd = .5 * t3 - .5 * t2;
  const sample = (av: number, bv: number, cv: number, dv: number) => av * wa + bv * wb + cv * wc + dv * wd;
  const offset = (side: "right" | "left", axis: number) => sample(
    a[side].palmOffset[axis]!, b[side].palmOffset[axis]!, c[side].palmOffset[axis]!, d[side].palmOffset[axis]!,
  );
  const fingers = (side: "right" | "left"): Record<FingerName, FingerArticulationTarget> => {
    const finger = (i: number): FingerArticulationTarget => {
      const ar = a[side].fingers[i]!, br = b[side].fingers[i]!;
      const cr = c[side].fingers[i]!, dr = d[side].fingers[i]!;
      const channel = (j: number) => sample(ar[j]!, br[j]!, cr[j]!, dr[j]!);
      return { curl: 0, spread: 0,
        jointCurls: [channel(0), channel(1), channel(2), channel(3)],
        jointSpreads: [0, channel(4), channel(5), channel(6)],
        jointTwists: [0, channel(7), 0, 0] };
    };
    return {
      thumb: side === "right"
        ? { curl: 0, spread: 0,
          jointCurls: [1.62354, 0, .4], jointSpreads: [19.02740, -24.55, 2], jointTwists: [54.20172, 0, 0],
          jointPositions: [[-.0730169139, 0, 0], [0, 0, 0], [0, 0, 0]] }
        : { curl: 0, spread: 0,
          jointCurls: [-18.15607, -3.5, 38.73264], jointSpreads: [26.37630, -24.35, -14.66144], jointTwists: [-6.61391, 0, 1.48615],
          jointPositions: [[0, 0, 0], [0, 0, 0], [-.0243389724, 0, 0]] },
      index: finger(0), middle: finger(1), ring: finger(2), pinky: finger(3),
    };
  };
  const right: HandPoseTarget = {
    palmOffset: [offset("right", 0), offset("right", 1), offset("right", 2)],
    palmEulerDeg: [12.02173, 1.44121, 87.01405],
    wristEulerDeg: [0, 0, 0], fingers: fingers("right"),
  };
  const left: HandPoseTarget = {
    palmOffset: [offset("left", 0), offset("left", 1), offset("left", 2)],
    palmEulerDeg: [14.87365, -4.31950, 59.17064],
    wristEulerDeg: [0, 0, 0], fingers: fingers("left"),
  };
  return seatContact({ right, left, contactCenterHintOffset: [0, .01922765, -.06] }, -40, -.004);
}

const worldPairQuatA = new THREE.Quaternion();
const worldPairQuatB = new THREE.Quaternion();
const worldPairQuatTInv = new THREE.Quaternion();
const worldHandQuatA = new THREE.Quaternion();
const worldHandQuatB = new THREE.Quaternion();
const worldBlendEuler = new THREE.Euler();

function pairTupleToQuat(tuple: readonly [number, number, number] | undefined, out: THREE.Quaternion): THREE.Quaternion {
  const rad = THREE.MathUtils.DEG2RAD;
  return out.setFromEuler(worldBlendEuler.set(
    (tuple?.[0] ?? 0) * rad,
    (tuple?.[1] ?? 0) * rad,
    (tuple?.[2] ?? 0) * rad,
    "XYZ",
  ));
}

/**
 * Blend two pair poses while slerping each hand's true world orientation along the
 * shortest geodesic path, preventing pairRotationDeg and local palmEulerDeg from
 * summing into a >180-degree backward wrist spin.
 */
function blendPairWorldGeodesic(a: StagePoseEvaluation, b: StagePoseEvaluation, t: number): StagePoseEvaluation {
  const pose = blendPair(a, b, t);
  if (t <= 0 || t >= 1) return pose;
  const rad = THREE.MathUtils.DEG2RAD;
  pairTupleToQuat(a.pairRotationDeg, worldPairQuatA);
  pairTupleToQuat(b.pairRotationDeg, worldPairQuatB);
  pairTupleToQuat(pose.pairRotationDeg, worldPairQuatTInv).invert();
  for (const side of HAND_SIDES) {
    const ae = a[side].palmEulerDeg;
    const be = b[side].palmEulerDeg;
    worldHandQuatA.setFromEuler(worldBlendEuler.set(ae[0] * rad, ae[1] * rad, ae[2] * rad, "ZXY"))
      .premultiply(worldPairQuatA).normalize();
    worldHandQuatB.setFromEuler(worldBlendEuler.set(be[0] * rad, be[1] * rad, be[2] * rad, "ZXY"))
      .premultiply(worldPairQuatB).normalize();
    worldHandQuatA.slerp(worldHandQuatB, t).premultiply(worldPairQuatTInv).normalize();
    worldBlendEuler.setFromQuaternion(worldHandQuatA, "ZXY");
    pose[side].palmEulerDeg = [worldBlendEuler.x / rad, worldBlendEuler.y / rad, worldBlendEuler.z / rad];
  }
  return pose;
}

function interlaceEntryPose(): StagePoseEvaluation {
  // Clone before applying the working frame; the calibrated entry is shared
  // by scrubbing, replay and consecutive animation substeps.
  return seatContact(blendPair(INTERLACE_ENTRY_POSE, INTERLACE_ENTRY_POSE, 0), -40, -.004);
}

function evaluateInterlacePose(progress: number, secondaryMotion = true): StagePoseEvaluation {
  const p = THREE.MathUtils.clamp(progress, 0, 1);
  if (p < .20) {
    if (p === 0) return backContact(true);
    const phase = p / .20;
    const t = freeHandTravel((phase - .16) / .56);
    const grip = .35 + .65 * smooth01((phase - .70) / .30);
    const entry = interlaceEntryPose();
    for (const side of ["right", "left"] as const) for (const name of ["index", "middle", "ring", "pinky"] as const) {
      const joints = entry[side].fingers[name].jointCurls!;
      entry[side].fingers[name].jointCurls = [joints[0]!, joints[1]!, joints[2]! * grip, joints[3]! * grip];
    }
    const pose = blendPairWorldGeodesic(backContact(true), entry, t);
    // Insert with wider finger lanes before tightening into the contact pose.
    const lift = .24 * smooth01(phase / .22) * (1 - smooth01((phase - .66) / .34));
    pose.left.palmOffset[1] += .965926 * lift * (1 - t);
    pose.left.palmOffset[2] += .258819 * lift * (1 - t);
    for (let axis = 0; axis < 3; axis++) pose.right.palmOffset[axis]! += PALM_SEP_AXIS[axis]! * lift * t;
    const arc = Math.sin(Math.PI * t);
    pose.right.palmOffset[0] += .28 * arc;
    pose.left.palmOffset[0] -= .28 * arc;
    pose.left.palmOffset[2] += .08 * arc;
    pose.right.palmOffset[2] += .03 * arc;
    if (secondaryMotion) freeFingerFollow(pose, phase * Math.PI * 2, arc * arc * (lift / .24) ** 2, 4);
    return pose;
  }
  if (p < .28) return blendPair(interlaceEntryPose(), interlaceContact(), smooth01((p - .20) / .08));
  if (p < 1) {
    const t = (p - .28) / .72;
    const weight = smooth01(t / .10) * smooth01((1 - t) / .08);
    // Retiming the fitted joint/hand frames together keeps the narrow finger
    // contacts intact; independent finger noise would break this calibration.
    const phase = scrubPhase(t, 11);
    return carryScrub(interlaceContact(phase, weight), t, weight, phase, secondaryMotion);
  }
  return interlaceContact();
}

const contactRotationA = new THREE.Quaternion();
const contactRotationB = new THREE.Quaternion();
const contactRotationEuler = new THREE.Euler();

function blendContactFingers(a: Record<FingerName, FingerArticulationTarget>,
  b: Record<FingerName, FingerArticulationTarget>, t: number, side: ContactSide,
  jointWeights?: readonly number[]): Record<FingerName, FingerArticulationTarget> {
  const out = lerpFingerTargets(a, b, t), rad = Math.PI / 180;
  const curlSign = side === "right" ? 1 : -1, spreadSign = -1;
  for (const name of ["thumb", ...MOVING_FINGERS] as FingerName[]) {
    const curls: number[] = [], spreads: number[] = [], twists: number[] = [];
    for (let k = 0; k < (name === "thumb" ? 3 : 4); k++) {
      contactRotationA.setFromEuler(contactRotationEuler.set(jointValue(a[name], name, k, "curl") * rad * curlSign,
        jointValue(a[name], name, k, "twist") * rad, jointValue(a[name], name, k, "spread") * rad * spreadSign, "XYZ"));
      contactRotationB.setFromEuler(contactRotationEuler.set(jointValue(b[name], name, k, "curl") * rad * curlSign,
        jointValue(b[name], name, k, "twist") * rad, jointValue(b[name], name, k, "spread") * rad * spreadSign, "XYZ"));
      contactRotationA.slerp(contactRotationB, name === "thumb" ? t : jointWeights?.[k] ?? t);
      contactRotationEuler.setFromQuaternion(contactRotationA, "XYZ");
      curls.push(contactRotationEuler.x / rad / curlSign);
      spreads.push(contactRotationEuler.z / rad / spreadSign);
      twists.push(contactRotationEuler.y / rad);
    }
    out[name].jointCurls = curls; out[name].jointSpreads = spreads; out[name].jointTwists = twists;
  }
  return out;
}

function blendContactPair(a: StagePoseEvaluation, b: StagePoseEvaluation, t: number): StagePoseEvaluation {
  const pose = blendPair(a, b, t);
  if (t <= 0 || t >= 1) return pose;
  for (const side of HAND_SIDES) pose[side].fingers = blendContactFingers(a[side].fingers, b[side].fingers, t, side);
  return pose;
}

/** Smooth de Casteljau Bezier blend through an anatomically relaxed neutral mid-pose. */
function blendContactViaMid(
  a: StagePoseEvaluation,
  mid: StagePoseEvaluation,
  b: StagePoseEvaluation,
  t: number,
): StagePoseEvaluation {
  if (t <= 0) return a;
  if (t >= 1) return b;
  return blendContactPair(blendContactPair(a, mid, t), blendContactPair(mid, b, t), t);
}

/** Natural V-stance open-hand waypoint over the sink so transitions untwist wrists instead of contorting them. */
function neutralTransitionHands(
  rightPalm: PalmPoint,
  leftPalm: PalmPoint,
  rightRoll = -12,
  leftRoll = 12,
  yaw = 18,
): StagePoseEvaluation {
  return waterPair(
    waterHand("right", rightPalm, yaw, 8, rightRoll, 16, 3, 2),
    waterHand("left", leftPalm, -yaw, 8, leftRoll, 16, 3, 2),
  );
}

// Contact clips encode both hands in their fit frame. Place the pair as a rigid
// unit before blending the approach, so each wrist takes its own lane on a swap.
function contactPlacement(pitch: number, yaw: number, roll: number, x: number, y: number, z: number) {
  const rad = THREE.MathUtils.DEG2RAD;
  return {
    rotation: new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch * rad, yaw * rad, roll * rad, "XYZ")),
    offset: new THREE.Vector3(x, y, z),
  };
}
const knucklePlacement = contactPlacement(0, 0, 0, 0, 0, 0);
const CONTACT_PLACEMENTS = {
  // Place locked knuckles over the basin center matching the natural forearm/sleeve arc.
  knuckles: { right: knucklePlacement, left: knucklePlacement },
  // Place thumbs over the open basin center so both the fist grip and open receiving hand are clearly visible from every camera angle.
  thumbs: {
    right: contactPlacement(60, -100, 140, 0.04, 0.04, 0.22),
    left: contactPlacement(-20, 80, -60, -0.04, 0.04, 0.22),
  },
  tips: {
    right: contactPlacement(-16, 8, -10, .045, -.090, .035),
    left: contactPlacement(-16, -8, 10, -.045, -.090, .035),
  },
};
// Half the calibrated right-minus-left rest palm separation in washand.glb.
// Offsets alone omit that separation and would pull the grip apart on rotation.
const halfRestPalmSpan = new THREE.Vector3(...REST_PALMS.right)
  .sub(new THREE.Vector3(...REST_PALMS.left)).multiplyScalar(.5);
const contactHalfSpan = new THREE.Vector3();
const contactShift = new THREE.Vector3();
const liveThumbsRotation = new THREE.Quaternion();
const liveThumbsOffset = new THREE.Vector3();
const liveThumbsEuler = new THREE.Euler();
const liveHandDeltaRotation = new THREE.Quaternion();
const liveHandDeltaEuler = new THREE.Euler();
const THUMB_CURL_WEIGHTS = [0.65, 0.85, 0.65] as const;
const FINGER_CURL_WEIGHTS = [0, 0.7, 0.9, 0.6] as const;

function syncLiveThumbsPlacement(active: ContactSide): { rotation: THREE.Quaternion; offset: THREE.Vector3 } {
  const p = rubThumbsLiveTuning[active].placement;
  const rad = THREE.MathUtils.DEG2RAD;
  liveThumbsRotation.setFromEuler(liveThumbsEuler.set(p.pitch * rad, p.yaw * rad, p.roll * rad, "XYZ"));
  liveThumbsOffset.set(p.x, p.y, p.z);
  return { rotation: liveThumbsRotation, offset: liveThumbsOffset };
}

function applyRubThumbsLiveTuning(pose: StagePoseEvaluation, active: ContactSide): void {
  const handsTuning = rubThumbsLiveTuning[active].hands;
  const rad = THREE.MathUtils.DEG2RAD;
  for (const side of HAND_SIDES) {
    const delta = handsTuning[side];
    const hand = pose[side];
    hand.palmOffset[0] += delta.offsetX;
    hand.palmOffset[1] += delta.offsetY;
    hand.palmOffset[2] += delta.offsetZ;
    if (delta.pitch !== 0 || delta.yaw !== 0 || delta.roll !== 0) {
      const [pitch, yaw, roll] = hand.palmEulerDeg;
      contactRotationA.setFromEuler(contactRotationEuler.set(pitch * rad, yaw * rad, roll * rad, "ZXY"));
      liveHandDeltaRotation.setFromEuler(
        liveHandDeltaEuler.set(delta.pitch * rad, delta.yaw * rad, delta.roll * rad, "ZXY"),
      );
      contactRotationEuler.setFromQuaternion(contactRotationA.premultiply(liveHandDeltaRotation), "ZXY");
      hand.palmEulerDeg = [contactRotationEuler.x / rad, contactRotationEuler.y / rad, contactRotationEuler.z / rad];
    }
    for (const key of STEP5_FINGER_KEYS) {
      const fDelta = delta.fingers[key];
      const fTarget = hand.fingers[key];
      const curls = fTarget.jointCurls;
      const spreads = fTarget.jointSpreads;
      const twists = fTarget.jointTwists;
      if (!curls || !spreads || !twists) continue;
      const isThumb = key === "thumb";
      const primaryAbductJoint = isThumb ? 0 : 1;
      const count = curls.length;
      for (let j = 0; j < count; j++) {
        const cw = isThumb ? THUMB_CURL_WEIGHTS[j]! : FINGER_CURL_WEIGHTS[j]!;
        const aw = j === primaryAbductJoint ? 1 : 0;
        curls[j] = curls[j]! + fDelta.curl * cw + fDelta.joints[j]!;
        spreads[j] = spreads[j]! + fDelta.spread * aw + fDelta.jointSpreads[j]!;
        twists[j] = twists[j]! + fDelta.twist * aw + fDelta.jointTwists[j]!;
      }
    }
  }
}

function placeContact(pose: StagePoseEvaluation, kind: ContactTechnique, active: ContactSide): StagePoseEvaluation {
  const { rotation, offset } = kind === "thumbs" ? syncLiveThumbsPlacement(active) : CONTACT_PLACEMENTS[kind][active];
  contactHalfSpan.fromArray(pose.right.palmOffset).sub(contactShift.fromArray(pose.left.palmOffset))
    .multiplyScalar(.5).add(halfRestPalmSpan);
  contactShift.copy(contactHalfSpan).applyQuaternion(rotation).sub(contactHalfSpan);
  for (const side of HAND_SIDES) {
    const hand = pose[side], rad = THREE.MathUtils.DEG2RAD, sign = side === "right" ? 1 : -1;
    for (let i = 0; i < 3; i++) hand.palmOffset[i]! += offset.getComponent(i) + sign * contactShift.getComponent(i);
    const [pitch, yaw, roll] = hand.palmEulerDeg;
    contactRotationA.setFromEuler(contactRotationEuler.set(pitch * rad, yaw * rad, roll * rad, "ZXY"));
    contactRotationEuler.setFromQuaternion(contactRotationA.premultiply(rotation), "ZXY");
    hand.palmEulerDeg = [contactRotationEuler.x / rad, contactRotationEuler.y / rad, contactRotationEuler.z / rad];
  }
  return pose;
}

/** Small fitted clips use the same anatomical channels as the earlier stages. */
function fittedContact(kind: ContactTechnique, active: ContactSide, phase = 0, weight = 0): StagePoseEvaluation {
  const clip = HAND_CONTACT_CLIPS[kind][active];
  const frames = clip.frames;
  // Upright Step 5 orbits rigidly around the live held-thumb axis instead of the pre-tilt clip keyframes.
  const effectivePhase = kind === "thumbs" ? 0 : phase;
  const effectiveWeight = kind === "thumbs" ? 0 : weight;
  const cursor = clip.cyclic
    ? ((effectivePhase / (Math.PI * 2) % 1 + 1) % 1) * frames.length
    : (Math.sin(effectivePhase) * effectiveWeight + 1) * (frames.length - 1) / 2;
  const index = Math.floor(cursor), t = cursor - index, t2 = t * t, t3 = t2 * t;
  const frame = (i: number) => frames[clip.cyclic
    ? (i % frames.length + frames.length) % frames.length
    : THREE.MathUtils.clamp(i, 0, frames.length - 1)]!;
  const a = frame(index - 1), b = frame(index), c = frame(index + 1), d = frame(index + 2);
  const sample = (av: number, bv: number, cv: number, dv: number) =>
    av * (-.5 * t3 + t2 - .5 * t) + bv * (1.5 * t3 - 2.5 * t2 + 1)
    + cv * (-1.5 * t3 + 2 * t2 + .5 * t) + dv * (.5 * t3 - .5 * t2);
  const hand = (side: ContactSide): HandPoseTarget => {
    const channel = (get: (f: ContactHandFrame) => number) => sample(get(a[side]), get(b[side]), get(c[side]), get(d[side]));
    const root = (i: number) => channel(f => f.root[i]!);
    const finger = (i: number): FingerArticulationTarget => {
      const count = i === 0 ? 3 : 4;
      const curls: number[] = [], spreads: number[] = [], twists: number[] = [];
      // The preserved GLB has mirrored flexion axes and negative-Z abduction.
      // Interpolate in the actual bone-delta frame with shared angular tangents.
      // Quaternion interpolation preserves wrapped Euler hooks and avoids the
      // angular velocity corners of independent key-to-key slerps.
      const curlSign = side === "right" ? 1 : -1, spreadSign = -1, rad = Math.PI / 180;
      for (let joint = 0; joint < count; joint++) {
        sampleContactRotation(clip, side, i === 0 ? joint + 1 : i * 4 + joint, index, t, contactRotationA);
        contactRotationEuler.setFromQuaternion(contactRotationA, "XYZ");
        curls.push(contactRotationEuler.x / rad / curlSign);
        spreads.push(contactRotationEuler.z / rad / spreadSign);
        twists.push(contactRotationEuler.y / rad);
      }
      return { curl: 0, spread: 0, jointCurls: curls, jointSpreads: spreads, jointTwists: twists };
    };
    const fingers = { thumb: finger(0), index: finger(1), middle: finger(2), ring: finger(3), pinky: finger(4) };
    const rad = Math.PI / 180;
    sampleContactRotation(clip, side, 0, index, t, contactRotationA);
    contactRotationEuler.setFromQuaternion(contactRotationA, "ZXY");
    return {
      palmOffset: [root(0), root(1), root(2)],
      palmEulerDeg: [contactRotationEuler.x / rad, contactRotationEuler.y / rad, contactRotationEuler.z / rad],
      wristEulerDeg: [0, 0, 0],
      fingers,
    };
  };
  const pose = placeContact({ right: hand("right"), left: hand("left"), contactCenterHintOffset: [0, .02, -.12] }, kind, active);
  // The circular clip starts at its stationary contact pose. Fade its radius
  // and compensating joint channels together when establishing/releasing contact.
  if (clip.cyclic && weight < 1) {
    const rest = fittedContact(kind, active, 0, 1);
    return blendContactPair(rest, pose, weight);
  }
  if (kind === "thumbs") {
    applyRubThumbsLiveTuning(pose, active);
    if (weight > 0) applyThumbsCylindricalRub(pose, active, phase, weight);
  }
  return pose;
}

// Held-thumb shaft pivot & axis expressed in the receiving hand's palm frame.
const UPRIGHT_THUMB_FRAME: Record<ContactSide, { localMid: THREE.Vector3; localAxis: THREE.Vector3 }> = {
  right: {
    localMid: new THREE.Vector3(-0.0805, 0.27393, 0.04623),
    localAxis: new THREE.Vector3(-0.32456, 0.76948, -0.55005).normalize(),
  },
  left: {
    localMid: new THREE.Vector3(0.0004, 0.32436, 0.06556),
    localAxis: new THREE.Vector3(-0.07802, 0.95894, -0.27268).normalize(),
  },
};
const liveThumbAxis = new THREE.Vector3();
const liveThumbMid = new THREE.Vector3();
const liveThumbReceivingQuat = new THREE.Quaternion();
const liveThumbTwistQuat = new THREE.Quaternion();
const liveThumbGripPos = new THREE.Vector3();
const liveThumbWithdrawal = new THREE.Vector3();

function computeLiveHeldThumbFrame(pose: StagePoseEvaluation, active: ContactSide): void {
  const receiving: ContactSide = active === "right" ? "left" : "right";
  const recHand = pose[receiving];
  const restRec = REST_PALMS[receiving];
  const rad = THREE.MathUtils.DEG2RAD;
  const [rp, ry, rr] = recHand.palmEulerDeg;
  liveThumbReceivingQuat.setFromEuler(liveHandDeltaEuler.set(rp * rad, ry * rad, rr * rad, "ZXY"));
  const frame = UPRIGHT_THUMB_FRAME[active];
  liveThumbAxis.copy(frame.localAxis).applyQuaternion(liveThumbReceivingQuat).normalize();
  liveThumbMid.copy(frame.localMid).applyQuaternion(liveThumbReceivingQuat).set(
    liveThumbMid.x + restRec[0] + recHand.palmOffset[0],
    liveThumbMid.y + restRec[1] + recHand.palmOffset[1],
    liveThumbMid.z + restRec[2] + recHand.palmOffset[2],
  );
}

function applyThumbsCylindricalRub(pose: StagePoseEvaluation, active: ContactSide, phase: number, weight: number): void {
  const receiving: ContactSide = active === "right" ? "left" : "right";
  const rad = THREE.MathUtils.DEG2RAD;
  computeLiveHeldThumbFrame(pose, active);
  const grip = pose[active];
  const restActive = REST_PALMS[active];
  const osc = Math.sin(phase) * weight;
  // Twist gripping fist cleanly around the upright thumb cylinder and slide gently along the shaft.
  const twistRad = osc * 4 * rad;
  const slideDist = osc * 0.003;
  liveThumbTwistQuat.setFromAxisAngle(liveThumbAxis, twistRad);
  liveThumbGripPos.set(
    restActive[0] + grip.palmOffset[0] - liveThumbMid.x,
    restActive[1] + grip.palmOffset[1] - liveThumbMid.y,
    restActive[2] + grip.palmOffset[2] - liveThumbMid.z,
  ).applyQuaternion(liveThumbTwistQuat).add(liveThumbMid).addScaledVector(liveThumbAxis, slideDist);
  grip.palmOffset[0] = liveThumbGripPos.x - restActive[0];
  grip.palmOffset[1] = liveThumbGripPos.y - restActive[1];
  grip.palmOffset[2] = liveThumbGripPos.z - restActive[2];
  const [gp, gy, gr] = grip.palmEulerDeg;
  contactRotationA.setFromEuler(contactRotationEuler.set(gp * rad, gy * rad, gr * rad, "ZXY"));
  contactRotationEuler.setFromQuaternion(contactRotationA.premultiply(liveThumbTwistQuat), "ZXY");
  grip.palmEulerDeg = [contactRotationEuler.x / rad, contactRotationEuler.y / rad, contactRotationEuler.z / rad];

  // Counter-rotate the holding wrist gently around its own palm so both wrists participate smoothly.
  const recHand = pose[receiving];
  liveThumbTwistQuat.setFromAxisAngle(liveThumbAxis, -osc * 1.5 * rad);
  contactRotationEuler.setFromQuaternion(liveThumbReceivingQuat.premultiply(liveThumbTwistQuat), "ZXY");
  recHand.palmEulerDeg = [contactRotationEuler.x / rad, contactRotationEuler.y / rad, contactRotationEuler.z / rad];
}

function getThumbWithdrawal(active: ContactSide): THREE.Vector3 {
  const basePose = fittedContact("thumbs", active, 0, 0);
  computeLiveHeldThumbFrame(basePose, active);
  return liveThumbWithdrawal.copy(liveThumbAxis).multiplyScalar(.30);
}
function visibleContactMotion(kind: ContactTechnique, active: ContactSide, phase: number, weight: number,
  secondaryMotion = true): StagePoseEvaluation {
  // Keep the fitted stroke and its finger compensation together. A fuller
  // range makes the rubbing readable while the receiving hand stays steady.
  const motionWeight = weight * (kind === "knuckles" ? 1 : kind === "thumbs" ? .4 : .9);
  const pose = fittedContact(kind, active, phase, motionWeight);
  if (kind === "tips" && weight > 0.001) {
    const f = pose[active].fingers;
    const w = weight;
    // Calibrated inward fingertip convergence ("kuncup") for step 6
    f.pinky.jointSpreads = f.pinky.jointSpreads?.map((s, i) => i === 1 ? s + 4 * w : s);
    f.ring.jointSpreads = f.ring.jointSpreads?.map((s, i) => i === 1 ? s + 2 * w : s);
    f.thumb.jointCurls = f.thumb.jointCurls?.map((c, i) => i === 1 ? c + 3 * w : c);
  }
  if (secondaryMotion && weight > 0) {
    // Small pressure/release within the fitted grip: the PIP flexes while the
    // DIP yields in the opposite direction, keeping the contact pad seated.
    // The held thumb and the calibrated gripping middle-tip hinge stay exact.
    for (const side of HAND_SIDES) {
      const supporting = side !== active;
      const fingers = pose[side].fingers;
      for (let index = 0; index < MOVING_FINGERS.length; index++) {
        if (kind === "thumbs" && !supporting && index < 2) continue;
        const finger = fingers[MOVING_FINGERS[index]!];
        const curls = finger.jointCurls;
        if (!curls) continue;
        const angle = phase - index * .28 - (supporting ? .35 : 0);
        const pressure = Math.sin(angle) * weight;
        const amplitude = kind === "knuckles" ? .12 : supporting ? .18 : kind === "thumbs" ? .14 : .10;
        finger.jointCurls = [curls[0]!, curls[1]!, curls[2]! + pressure * amplitude,
          curls[3]! - pressure * amplitude * (2 / 3)];
      }
      if (kind !== "thumbs") {
        const thumb = fingers.thumb, curls = thumb.jointCurls;
        if (curls) {
          const angle = phase - .45 - (supporting ? .35 : 0);
          const pressure = Math.sin(angle) * weight;
          thumb.jointCurls = [curls[0]!, curls[1]! + pressure * .14, curls[2]! - pressure * .08];
        }
      }
    }
  }
  return pose;
}

function releasedContact(contact: StagePoseEvaluation, kind: ContactTechnique, active: ContactSide): StagePoseEvaluation {
  const pose = blendContactPair(contact, contact, 0);
  for (const side of HAND_SIDES) {
    const ownSide = side === "right" ? 1 : -1;
    if (kind === "thumbs") {
      contactShift.copy(getThumbWithdrawal(active)).multiplyScalar(side === active ? 1 : -.8);
    } else {
      if (kind === "knuckles") {
        contactShift.set(-.18 * ownSide, side === active ? .25 : -.18, side === active ? .04 : -.04);
      } else contactShift.set(.15 * ownSide, side === active ? .23 : -.045, side === active ? .08 : .02);
      contactShift.applyQuaternion(CONTACT_PLACEMENTS[kind][active].rotation);
    }
    for (let axis = 0; axis < 3; axis++) pose[side].palmOffset[axis]! += contactShift.getComponent(axis);
    pose[side].fingers = buildFingerSet(25, 2, 0, 0, 15, 8);
  }
  return pose;
}

function articulateBetween(from: StagePoseEvaluation, to: StagePoseEvaluation, rootT: number,
  active: ContactSide, activeFingerT: number, otherFingerT: number): StagePoseEvaluation {
  const pose = blendContactPair(from, to, rootT);
  for (const side of HAND_SIDES) pose[side].fingers = blendContactFingers(
    from[side].fingers, to[side].fingers, side === active ? activeFingerT : otherFingerT, side,
  );
  return pose;
}

function departContact(contact: StagePoseEvaluation, released: StagePoseEvaluation,
  kind: ContactTechnique, active: ContactSide, t: number): StagePoseEvaluation {
  if (kind === "knuckles") {
    // Unhook at the MCP first: the curved phalanges move forward out of the
    // clasp as the palms separate. Opening the distal joints in place drags
    // the fingertips through the opposite palm.
    const pose = blendContactPair(contact, released, smooth01(t / .75));
    const weights = [smooth01((t - .5) / .5), smooth01(t / .65),
      smooth01((t - .55) / .45), smooth01((t - .65) / .35)];
    for (const side of HAND_SIDES) pose[side].fingers = blendContactFingers(
      contact[side].fingers, released[side].fingers, smooth01((t - .5) / .5), side, weights,
    );
    return pose;
  }
  // Baked XYZ channels compensate imported hinge roll; a raw local-X angle
  // cannot reliably decide whether an anatomically posed finger is hooked.
  if (kind === "thumbs") {
    const slide = smooth01(t / .6), opening = smooth01((t - .42) / .58);
    const fingers = smooth01((t - .65) / .35);
    const pose = articulateBetween(contact, released, opening, active, fingers, fingers);
    // Loosen the seated middle/ring pads slightly before sliding off the thumb.
    // In reverse, this leaves room for the thumb tip to enter the clasp, then
    // closes the pad onto it. Keep the normal release timing for the other digits.
    const unclasp = .03 * smooth01(t / .15);
    const unclaspFingers = blendContactFingers(contact[active].fingers,
      released[active].fingers, THREE.MathUtils.lerp(unclasp, 1, fingers), active);
    pose[active].fingers.middle = unclaspFingers.middle;
    pose[active].fingers.ring = unclaspFingers.ring;
    // All withdrawal waypoints lie on the verified thumb axis. Sample that
    // same straight path directly, without allocating a distance table.
    const end = getThumbWithdrawal(active);
    // Both wrists participate in the extraction. Most travel comes from the
    // gripping hand while the held thumb draws back slightly along its axis.
    const receiving = active === "right" ? "left" : "right";
    for (let axis = 0; axis < 3; axis++) {
      const distance = end.getComponent(axis) * slide * (1 - opening);
      pose[active].palmOffset[axis]! += .84 * distance;
      pose[receiving].palmOffset[axis]! -= .16 * distance;
    }
    return pose;
  }
  return articulateBetween(contact, released, smooth01(t / .75), active,
    smooth01((t - .25) / .75), smooth01((t - .45) / .55));
}

/** Withdraw, open in free space through a relaxed neutral posture, turn, then establish the next contact. */
function contactTransfer(from: StagePoseEvaluation, fromKind: ContactTechnique, fromActive: ContactSide,
  to: StagePoseEvaluation, toKind: ContactTechnique, toActive: ContactSide, progress: number,
  secondaryMotion = true): StagePoseEvaluation {
  const exit = releasedContact(from, fromKind, fromActive), entry = releasedContact(to, toKind, toActive);
  if (progress < .24) {
    return departContact(from, exit, fromKind, fromActive, progress / .24);
  }
  if (progress < .76) {
    const t = freeHandTravel((progress - .24) / .52);
    const pose = blendContactPair(exit, entry, t);
    const arc = Math.sin(Math.PI * t);
    const activeIsRight = toActive === "right";
    // Separate wrists laterally into an open V-stance over the basin while turning along the shortest arc.
    pose.right.palmOffset[0] += .16 * arc;
    pose.left.palmOffset[0] -= .16 * arc;
    pose.right.palmOffset[1] += (activeIsRight ? .06 : -.02) * arc;
    pose.left.palmOffset[1] += (activeIsRight ? -.02 : .06) * arc;
    pose.right.palmOffset[2] += .05 * arc;
    pose.left.palmOffset[2] += .05 * arc;
    const relaxed = buildFingerSet(16, 3, 0, 0, 2, -2);
    const openWeight = .55 * arc * arc;
    pose.right.fingers = lerpFingerTargets(pose.right.fingers, relaxed, openWeight);
    pose.left.fingers = lerpFingerTargets(pose.left.fingers, relaxed, openWeight);
    if (secondaryMotion) freeFingerFollow(pose, t * Math.PI * 2, arc * arc, 6);
    return pose;
  }
  const t = (progress - .76) / .24;
  if (toKind !== "tips") return departContact(to, entry, toKind, toActive, 1 - t);
  return articulateBetween(entry, to,
    smooth01((t - .25) / .75), toActive, smooth01(t / .65), smooth01(t / .6));
}

/** Uncurl the interlaced tips along their exit lanes before turning the palms. */
function releaseInterlacedFingers(progress: number): StagePoseEvaluation {
  const t = smooth01(THREE.MathUtils.clamp(progress, 0, 1));
  const seated = interlaceContact();
  const pose = blendContactPair(seated, seated, 0);
  // A rigid upward pull catches the hooked tips in the opposing palm. Couple
  // the lift to distal extension; metacarpals keep their lanes until clear.
  const knuckles = smooth01((t - .65) / .35);
  const open = buildFingerSet(12, 6, 0, 0, 8, 12);
  for (const side of HAND_SIDES) {
    pose[side].fingers = blendContactFingers(seated[side].fingers, open, t, side,
      [knuckles, knuckles, t, t]);
    pose[side].palmOffset[1] += (side === "right" ? 1 : -1) * .16 * t;
  }
  return pose;
}

function releaseKnuckleContact(contact: StagePoseEvaluation, released: StagePoseEvaluation,
  progress: number): StagePoseEvaluation {
  const t = THREE.MathUtils.clamp(progress, 0, 1);
  const pose = blendContactPair(contact, released, smooth01(t / .85));
  // Extend at the MCP as the hooks move out of their seated lanes. Keep the
  // distal shape until they clear; opening those joints early catches the rings.
  // The longer release/seat phases give the tips room to uncurl gently.
  const opening = smooth01((t - .4) / .6);
  const joints = [opening, smooth01(t / .65),
    smooth01((t - .3) / .7), smooth01((t - .35) / .65)];
  for (const side of HAND_SIDES) pose[side].fingers = blendContactFingers(
    contact[side].fingers, released[side].fingers, opening, side, joints,
  );
  return pose;
}

function exchangeKnuckleContact(first: StagePoseEvaluation, second: StagePoseEvaluation,
  progress: number, secondaryMotion = true): StagePoseEvaluation {
  const exit = releasedContact(first, "knuckles", "right");
  const entry = releasedContact(second, "knuckles", "left");
  if (progress < .30) return releaseKnuckleContact(first, exit, progress / .30);
  if (progress < .70) {
    const t = freeHandTravel((progress - .30) / .40);
    // Roll both forearms along natural thumb-upward pronation/supination (+Z palm arc), never twisting backward.
    const mid = blendContactPair(exit, entry, .5);
    mid.right.palmEulerDeg = [10.67, 88.28, -15.85];
    mid.left.palmEulerDeg = [30.94, -97.25, 12.61];
    mid.right.palmOffset[0] += .08;
    mid.left.palmOffset[0] -= .08;
    mid.right.palmOffset[1] += .10;
    mid.left.palmOffset[1] -= .10;
    mid.right.palmOffset[2] -= .22;
    mid.left.palmOffset[2] += .22;
    const pose = blendContactViaMid(exit, mid, entry, t);
    if (secondaryMotion) freeFingerFollow(pose, t * Math.PI * 2, Math.sin(Math.PI * t) ** 2, 6);
    return pose;
  }
  return releaseKnuckleContact(second, entry, (1 - progress) / .30);
}

function enterKnuckleContact(contact: StagePoseEvaluation, progress: number, secondaryMotion = true): StagePoseEvaluation {
  if (progress < .055) return releaseInterlacedFingers(progress / .055);
  const released = releaseInterlacedFingers(1);
  const approach = releasedContact(contact, "knuckles", "right");
  if (progress < .16) {
    const t = freeHandTravel((progress - .055) / .105);
    // Clear interlaced fingertips vertically and laterally before angling into the knuckle lock.
    const mid = neutralTransitionHands([.40, 2.14, -.44], [-.40, 1.58, -.58], 16, -14, 18);
    const pose = blendContactViaMid(released, mid, approach, t);
    if (secondaryMotion) freeFingerFollow(pose, t * Math.PI * 2, Math.sin(Math.PI * t) ** 2, 6);
    return pose;
  }
  return releaseKnuckleContact(contact, approach, 1 - (progress - .16) / .10);
}

/**
 * Step 4 enters from the exact interlaced endpoint of step 3. The short
 * withdrawal clears the hooked tips, then the calibrated contact frames seat
 * the curled fingertips on the opposite palm while the fingers remain locked.
 */
function evaluateLateContact(kind: ContactTechnique, progress: number, secondaryMotion = true): StagePoseEvaluation {
  // Keep the fingertip contact seated early in its stage; the visible release
  // and free turn are authored inside this short entry window.
  const entryEnd = kind === "knuckles" ? .26 : .17;
  const swapStart = kind === "knuckles" ? .48 : .43, swapEnd = kind === "knuckles" ? .76 : .59;
  if (progress < entryEnd) {
    const first = fittedContact(kind, "right");
    if (kind === "knuckles") return enterKnuckleContact(first, progress, secondaryMotion);
    const previousKind = kind === "thumbs" ? "knuckles" : "thumbs";
    const previous = fittedContact(previousKind, "left");
    return contactTransfer(previous, previousKind, "left",
      first, kind, "right", progress / entryEnd, secondaryMotion);
  }
  if (progress >= swapStart && progress < swapEnd) {
    const first = fittedContact(kind, "right"), second = fittedContact(kind, "left");
    const t = (progress - swapStart) / (swapEnd - swapStart);
    return kind === "knuckles" ? exchangeKnuckleContact(first, second, t, secondaryMotion)
      : contactTransfer(first, kind, "right", second, kind, "left", t, secondaryMotion);
  }
  const active = progress < swapStart ? "right" : "left";
  const t = progress < swapStart ? (progress - entryEnd) / (swapStart - entryEnd) : (progress - swapEnd) / (1 - swapEnd);
  // Establish the fitted rub a little sooner, then settle gently before release.
  const weight = smooth01(t / .10) * smooth01((1 - t) / .14);
  const turns = (kind === "knuckles" ? 3 : 4) + (active === "left" ? 1 : 0);
  const phase = t * Math.PI * 2 * turns;
  // Slightly soften each back-and-forth reversal without changing the fitted
  // contact path or cycle count. Fingertip circles keep an even angular speed.
  const contactPhase = kind === "tips" ? phase : phase + .03 * Math.sin(2 * phase);
  const pose = visibleContactMotion(kind, active, contactPhase, weight, secondaryMotion);
  if (secondaryMotion && weight > 0) {
    // The fitted stroke supplies the skin contact. Carry just the reaction
    // into both wrists: rock on the knuckles, turn around the held thumb, or
    // lean into the fingertip circle. Rotating the pair preserves the grip.
    const stroke = Math.sin(contactPhase) * weight, lead = active === "right" ? 1 : -1;
    if (kind === "thumbs") {
      const followPhase = progress * Math.PI * 4;
      pose.pairRotationDeg = [
        (3.8 * Math.sin(followPhase - .35) + .75 * Math.sin(contactPhase - .45)) * weight,
        (2.6 * Math.sin(followPhase * .75) + .55 * Math.sin(contactPhase - .7)) * weight,
        (4.2 * Math.sin(followPhase + .5) + 1.05 * Math.sin(contactPhase - .25)) * weight,
      ];
    } else if (kind === "knuckles") {
      pose.pairRotationDeg = [3.2 * stroke, 1.5 * lead * stroke, 2.4 * lead * stroke];
    } else {
      pose.pairRotationDeg = [1.7 * Math.cos(contactPhase) * weight, lead * stroke, 1.8 * lead * stroke];
    }
  }
  return pose;
}

const waterOrientation = new THREE.Euler();
const waterRotation = new THREE.Quaternion();

/** Yaw the forearm toward its target, then turn the palm about that forearm. */
function waterHand(
  side: HandSide, palm: PalmPoint, yaw: number, pitch: number, roll: number,
  curl: number, fan: number, thumb: number,
): HandPoseTarget {
  const rest = REST_PALMS[side];
  const rad = THREE.MathUtils.DEG2RAD;
  waterRotation.setFromEuler(waterOrientation.set(pitch * rad, yaw * rad, roll * rad, "YXZ"));
  waterOrientation.setFromQuaternion(waterRotation, "ZXY");
  return {
    palmOffset: [palm[0] - rest[0], palm[1] - rest[1], palm[2] - rest[2]],
    palmEulerDeg: [waterOrientation.x / rad, waterOrientation.y / rad, waterOrientation.z / rad],
    wristEulerDeg: [0, 0, 0],
    fingers: buildFingerSet(curl, fan, 0, 0, thumb, -2),
  };
}

function waterPair(right: HandPoseTarget, left: HandPoseTarget): StagePoseEvaluation {
  return {
    right, left,
    contactCenterHintOffset: lerpVec3Tuple(right.palmOffset, left.palmOffset, .5),
  };
}

const yawWorldQuat = new THREE.Quaternion();
const yawWorldDelta = new THREE.Quaternion();
const yawWorldEuler = new THREE.Euler();
const WORLD_UP = new THREE.Vector3(0, 1, 0);

/**
 * Rotate a calibrated ZXY hand orientation around world vertical +Y around its palm
 * pivot. Keeps the original palm cupping, finger posture, and palm world center intact
 * while aiming the rigid straight forearm naturally from the user's right/left side.
 */
function yawWorldY(eulerZXY: readonly [number, number, number], degY: number): [number, number, number] {
  if (degY === 0) return [eulerZXY[0], eulerZXY[1], eulerZXY[2]];
  const rad = THREE.MathUtils.DEG2RAD;
  yawWorldQuat.setFromEuler(yawWorldEuler.set(eulerZXY[0] * rad, eulerZXY[1] * rad, eulerZXY[2] * rad, "ZXY"));
  yawWorldDelta.setFromAxisAngle(WORLD_UP, degY * rad);
  yawWorldQuat.premultiply(yawWorldDelta).normalize();
  yawWorldEuler.setFromQuaternion(yawWorldQuat, "ZXY");
  return [yawWorldEuler.x / rad, yawWorldEuler.y / rad, yawWorldEuler.z / rad];
}

const IDLE_FINGER_CURL = 4;

// World-Y V-stance alignment (deg) so original palm/finger poses sit straight on rigid forearms.
const IDLE_YAW = { right: 14, left: -14 } as const;
const WET_YAW = { right: 10, left: -10 } as const;
const DISP_YAW = { right: 0, left: -18 } as const;

function evaluateOriginalIdle(elapsed: number, reduced: boolean): StagePoseEvaluation {
  const breathe = reduced ? 0 : Math.sin(elapsed * 2.4);
  return {
    right: {
      palmOffset: [-0.012, -0.04 + breathe * 0.004, 0.11],
      palmEulerDeg: yawWorldY([12, -2, 8], IDLE_YAW.right),
      wristEulerDeg: [0, 0, 0],
      fingers: buildFingerSet(IDLE_FINGER_CURL, 0.3, elapsed * 1.6, reduced ? 0 : 1.5, -6, -2),
    },
    left: {
      palmOffset: [-0.048, -0.04 + breathe * 0.004, 0.11],
      palmEulerDeg: yawWorldY([8, 0, -4], IDLE_YAW.left),
      wristEulerDeg: [0, 0, 0],
      fingers: buildFingerSet(IDLE_FINGER_CURL, 0.3, elapsed * 1.6 + 1.1, reduced ? 0 : 1.5, -6, -2),
    },
    contactCenterHintOffset: [-0.03, -0.04, 0.1],
  };
}

function evaluateOriginalMoveToFaucet(progress: number): StagePoseEvaluation {
  const rEase = freeHandTravel(progress);
  const lEase = freeHandTravel((progress - .025) / .975);
  const rTurn = smooth01((progress - .02) / .86);
  const lTurn = smooth01((progress - .06) / .90);
  const rGrip = smooth01((progress - .10) / .90);
  const lGrip = smooth01((progress - .16) / .84);
  const rArc = Math.sin(Math.PI * rEase) ** 2;
  const lArc = Math.sin(Math.PI * lEase) ** 2;

  const rIdleOff: [number, number, number] = [-0.012, -0.04, 0.11];
  const rWashingOff: [number, number, number] = [-0.016, 0.038, -0.060];
  const rIdleEuler = yawWorldY([12, -2, 8], IDLE_YAW.right);
  const rWashingEuler = yawWorldY([8, -5, -66], WET_YAW.right);

  const lIdleOff: [number, number, number] = [-0.048, -0.04, 0.11];
  const lCupOff: [number, number, number] = [-0.036, -0.012, -0.058];
  const lIdleEuler = yawWorldY([8, 0, -4], IDLE_YAW.left);
  const lCupEuler = yawWorldY([10, -2, 46], WET_YAW.left);

  const unfurl = Math.sin(progress * Math.PI) ** 2 * 4.0;

  return {
    right: {
      palmOffset: [
        THREE.MathUtils.lerp(rIdleOff[0], rWashingOff[0], rEase) + .018 * rArc,
        THREE.MathUtils.lerp(rIdleOff[1], rWashingOff[1], rEase) + Math.sin(rEase * Math.PI) * .025,
        THREE.MathUtils.lerp(rIdleOff[2], rWashingOff[2], rEase),
      ],
      palmEulerDeg: blendOrientation(rIdleEuler, rWashingEuler, rTurn),
      wristEulerDeg: [0, 0, 0],
      fingers: {
        thumb: {
          curl: THREE.MathUtils.lerp(-6, -4, rGrip),
          spread: THREE.MathUtils.lerp(-2, -3, rEase),
          distalBias: 1.0,
        },
        index: {
          curl: THREE.MathUtils.lerp(4, 12, rGrip) + unfurl * .85,
          spread: THREE.MathUtils.lerp(0.2, 0.1, rEase) + 1.4 * rArc,
          distalBias: 1.0,
        },
        middle: {
          curl: THREE.MathUtils.lerp(4, 13, rGrip) + unfurl,
          spread: 0,
          distalBias: 1.0,
        },
        ring: {
          curl: THREE.MathUtils.lerp(4, 13, rGrip) + unfurl * 1.1,
          spread: THREE.MathUtils.lerp(-0.2, -0.1, rEase) - .7 * rArc,
          distalBias: 1.0,
        },
        pinky: {
          curl: THREE.MathUtils.lerp(4, 11, rGrip) + unfurl * 1.2,
          spread: THREE.MathUtils.lerp(-0.4, -0.2, rEase) - 1.4 * rArc,
          distalBias: 1.0,
        },
      },
    },
    left: {
      palmOffset: [
        THREE.MathUtils.lerp(lIdleOff[0], lCupOff[0], lEase) - .014 * lArc,
        THREE.MathUtils.lerp(lIdleOff[1], lCupOff[1], lEase) + Math.sin(lEase * Math.PI) * .018,
        THREE.MathUtils.lerp(lIdleOff[2], lCupOff[2], lEase),
      ],
      palmEulerDeg: blendOrientation(lIdleEuler, lCupEuler, lTurn),
      wristEulerDeg: [0, 0, 0],
      fingers: {
        thumb: {
          curl: THREE.MathUtils.lerp(-6, -4, lGrip),
          spread: THREE.MathUtils.lerp(-2, -3, lEase),
          distalBias: 1.0,
        },
        index: {
          curl: THREE.MathUtils.lerp(4, 12, lGrip) + 1.7 * lArc,
          spread: THREE.MathUtils.lerp(0.3, 0.1, lEase) + 1.2 * lArc,
          distalBias: 1.0,
        },
        middle: {
          curl: THREE.MathUtils.lerp(4, 13, lGrip) + 2 * lArc,
          spread: 0,
          distalBias: 1.0,
        },
        ring: {
          curl: THREE.MathUtils.lerp(4, 13, lGrip) + 2.2 * lArc,
          spread: THREE.MathUtils.lerp(-0.2, -0.1, lEase) - .6 * lArc,
          distalBias: 1.0,
        },
        pinky: {
          curl: THREE.MathUtils.lerp(4, 11, lGrip) + 2.4 * lArc,
          spread: THREE.MathUtils.lerp(-0.4, -0.2, lEase) - 1.2 * lArc,
          distalBias: 1.0,
        },
      },
    },
    contactCenterHintOffset: [0.0, 0.02, -0.06],
  };
}

function evaluateOriginalWetHands(progress: number, finalRinse: boolean, reduced: boolean): StagePoseEvaluation {
  // Original cupping cradle under WaterSpawn [0, 2.383, -0.668] with rigid V-stance wrists.
  const wetWeight = smooth01(progress / .13) * smooth01((1 - progress) / .15);
  const rWashTime = progress * Math.PI * (finalRinse ? 5 : 6);
  const rSin = Math.sin(rWashTime) * wetWeight;
  const rCos = Math.cos(rWashTime) * wetWeight;

  const rSwayX = rSin * 0.005;
  const rBobY = rCos * 0.003;
  const rSurgeZ = rCos * 0.007;
  const rCupBreath = rSin;

  const lWashTime = rWashTime - 0.6;
  const lSin = Math.sin(lWashTime) * wetWeight;
  const lCos = Math.cos(lWashTime) * wetWeight;

  const lSwayX = lSin * 0.005;
  const lBobY = lCos * 0.0025;
  const lSurgeZ = lCos * 0.006;
  const lCupBreath = lSin;
  const cupLag = finalRinse ? 0 : 1;

  const rBaseOff = [-0.016, 0.038, -0.060] as const;
  const lBaseOff = [-0.036, -0.012, -0.058] as const;

  const pose: StagePoseEvaluation = {
    right: {
      palmOffset: [
        rBaseOff[0] + rSwayX,
        rBaseOff[1] + rBobY,
        rBaseOff[2] + rSurgeZ,
      ],
      palmEulerDeg: yawWorldY([8 + rCos, -5 + rSin, -66 + rSin * 3], WET_YAW.right),
      wristEulerDeg: [0, 0, 0],
      fingers: {
        thumb: { curl: -4 + rCupBreath * 0.5, spread: -3, distalBias: 1.0 },
        index: { curl: 12 + rCupBreath, spread: 0.1, distalBias: 1.0 },
        middle: { curl: 13 + Math.sin(rWashTime - .18 * cupLag) * wetWeight, spread: 0.0, distalBias: 1.0 },
        ring: { curl: 13 + Math.sin(rWashTime - .36 * cupLag) * wetWeight, spread: -0.1, distalBias: 1.0 },
        pinky: { curl: 11 + Math.sin(rWashTime - .54 * cupLag) * wetWeight, spread: -0.2, distalBias: 1.0 },
      },
    },
    left: {
      palmOffset: [
        lBaseOff[0] + lSwayX,
        lBaseOff[1] + lBobY,
        lBaseOff[2] + lSurgeZ,
      ],
      palmEulerDeg: yawWorldY([10 + lCos, -2 - lSin, 46 - lSin * 3], WET_YAW.left),
      wristEulerDeg: [0, 0, 0],
      fingers: {
        thumb: { curl: -4 + lCupBreath * 0.5, spread: -3, distalBias: 1.0 },
        index: { curl: 12 + lCupBreath, spread: 0.1, distalBias: 1.0 },
        middle: { curl: 13 + Math.sin(lWashTime - .18 * cupLag) * wetWeight, spread: 0.0, distalBias: 1.0 },
        ring: { curl: 13 + Math.sin(lWashTime - .36 * cupLag) * wetWeight, spread: -0.1, distalBias: 1.0 },
        pinky: { curl: 11 + Math.sin(lWashTime - .54 * cupLag) * wetWeight, spread: -0.2, distalBias: 1.0 },
      },
    },
    contactCenterHintOffset: [rSwayX * 0.5, 0.013 + (rBobY + lBobY) * 0.5, -0.059 + (rSurgeZ + lSurgeZ) * 0.5],
  };
  if (!reduced && wetWeight > 0) {
    const phase = progress * Math.PI * 4;
    pose.pairRotationDeg = [
      (3.0 * Math.sin(phase - .35)) * wetWeight,
      (2.0 * Math.sin(phase * .75)) * wetWeight,
      (3.4 * Math.sin(phase + .5)) * wetWeight,
    ];
  }
  return pose;
}

function evaluateOriginalActivateSoap(): StagePoseEvaluation {
  return {
    right: {
      palmOffset: [0.350, 0.215, -0.675],
      palmEulerDeg: yawWorldY([14, 8, 66], DISP_YAW.right),
      wristEulerDeg: [0, 0, 0],
      fingers: {
        thumb: { curl: -12, spread: -8, twist: 0, distalBias: 1.0 },
        index: { curl: -7, spread: 0.1, twist: 0, distalBias: 1.0 },
        middle: { curl: -6, spread: 0, twist: 0, distalBias: 1.0 },
        ring: { curl: -5, spread: -0.1, twist: 0, distalBias: 1.0 },
        pinky: { curl: -5, spread: -0.2, twist: 0, distalBias: 1.0 },
      },
    },
    left: {
      palmOffset: [0.415, -0.095, -0.455],
      palmEulerDeg: yawWorldY([10, -14, 42], DISP_YAW.left),
      wristEulerDeg: [0, 0, 0],
      fingers: {
        thumb: { curl: -10, spread: -6, twist: 0, distalBias: 1.0 },
        index: { curl: -5, spread: 0.1, twist: 0, distalBias: 1.0 },
        middle: { curl: -4, spread: 0, twist: 0, distalBias: 1.0 },
        ring: { curl: -4, spread: -0.1, twist: 0, distalBias: 1.0 },
        pinky: { curl: -5, spread: -0.2, twist: 0, distalBias: 1.0 },
      },
    },
    contactCenterHintOffset: [0.38, 0.06, -0.56],
  };
}

function evaluateOriginalDispenseSoap(progress: number, anchors: HandPoseSceneAnchors): StagePoseEvaluation {
  const reduced = !!anchors.reducedMotion;
  if (progress >= 1) return evaluateRubPalmsPose(0, !reduced);
  if (progress > .68) {
    const t = smooth01((progress - .68) / .32);
    const from = evaluateOriginalDispenseSoap(.68, { ...anchors, pumpPressProgress: 0 });
    const rubStart = bakePairToWorld(evaluateRubPalmsPose(0, !reduced));
    const right = blendHandPose(from.right, rubStart.right, t);
    const left = blendHandPose(from.left, rubStart.left, t);
    right.fingers = blendContactFingers(from.right.fingers, rubStart.right.fingers, t, "right");
    left.fingers = blendContactFingers(from.left.fingers, rubStart.left.fingers, t, "left");
    const lift = Math.sin(Math.PI * t) ** 2;
    right.palmOffset[1] += .055 * lift;
    left.palmOffset[1] -= .020 * lift;
    return waterPair(right, left);
  }

  const reachT = smooth01(progress / .28);
  const dispWeight = reachT;
  const rReachSin = Math.sin(reachT * Math.PI);
  const rArcY = 0.065 * rReachSin;
  const rArcX = 0.040 * rReachSin;
  const lArcY = -0.045 * rReachSin;

  const pressDepth = anchors.pumpStroke * anchors.pumpPressProgress;
  const pressFlex = anchors.pumpPressProgress * 4.0;
  const landNorm = THREE.MathUtils.clamp((progress - 0.50) / 0.12, 0, 1);
  const landRecoil = Math.sin(landNorm * Math.PI) * 0.008;

  const rWashOff: [number, number, number] = [-0.016, 0.038, -0.060];
  const lWashOff: [number, number, number] = [-0.036, -0.012, -0.058];
  const rWashEuler = yawWorldY([8, -5, -66], WET_YAW.right);
  const lWashEuler = yawWorldY([10, -2, 46], WET_YAW.left);

  const rDispOff: [number, number, number] = [0.350, 0.215, -0.675];
  const lDispOff: [number, number, number] = [0.415, -0.095, -0.455];
  const rDispEuler = yawWorldY([14 + anchors.pumpPressProgress * 2.5, 8, 66], DISP_YAW.right);
  const lDispEuler = yawWorldY([10, -14, 42], DISP_YAW.left);

  return {
    right: {
      palmOffset: [
        THREE.MathUtils.lerp(rWashOff[0], rDispOff[0], dispWeight) + rArcX,
        THREE.MathUtils.lerp(rWashOff[1], rDispOff[1] - pressDepth, dispWeight) + rArcY,
        THREE.MathUtils.lerp(rWashOff[2], rDispOff[2], dispWeight),
      ],
      palmEulerDeg: blendOrientation(rWashEuler, rDispEuler, dispWeight),
      wristEulerDeg: [0, 0, 0],
      fingers: {
        thumb: {
          curl: THREE.MathUtils.lerp(-4, -12, dispWeight),
          spread: THREE.MathUtils.lerp(-3, -8, dispWeight),
          twist: 0,
          distalBias: 1.0,
        },
        index: {
          curl: THREE.MathUtils.lerp(12, -7 + pressFlex, dispWeight),
          spread: 0.1,
          twist: 0,
          distalBias: 1.0,
        },
        middle: {
          curl: THREE.MathUtils.lerp(13, -6 + pressFlex, dispWeight),
          spread: 0,
          twist: 0,
          distalBias: 1.0,
        },
        ring: {
          curl: THREE.MathUtils.lerp(13, -5 + pressFlex * 0.6, dispWeight),
          spread: -0.1,
          twist: 0,
          distalBias: 1.0,
        },
        pinky: {
          curl: THREE.MathUtils.lerp(11, -5 + pressFlex * 0.5, dispWeight),
          spread: -0.2,
          twist: 0,
          distalBias: 1.0,
        },
      },
    },
    left: {
      palmOffset: [
        THREE.MathUtils.lerp(lWashOff[0], lDispOff[0], dispWeight),
        THREE.MathUtils.lerp(lWashOff[1], lDispOff[1] - landRecoil, dispWeight) + lArcY,
        THREE.MathUtils.lerp(lWashOff[2], lDispOff[2], dispWeight),
      ],
      palmEulerDeg: blendOrientation(lWashEuler, lDispEuler, dispWeight),
      wristEulerDeg: [0, 0, 0],
      fingers: {
        thumb: {
          curl: THREE.MathUtils.lerp(-4, -10, dispWeight),
          spread: -3,
          twist: 0,
          distalBias: 1.0,
        },
        index: {
          curl: THREE.MathUtils.lerp(12, -5 + landRecoil * 120, dispWeight),
          spread: 0.1,
          twist: 0,
          distalBias: 1.0,
        },
        middle: {
          curl: THREE.MathUtils.lerp(13, -4 + landRecoil * 140, dispWeight),
          spread: 0,
          twist: 0,
          distalBias: 1.0,
        },
        ring: {
          curl: THREE.MathUtils.lerp(13, -4 + landRecoil * 120, dispWeight),
          spread: -0.1,
          twist: 0,
          distalBias: 1.0,
        },
        pinky: {
          curl: THREE.MathUtils.lerp(11, -5, dispWeight),
          spread: -0.2,
          twist: 0,
          distalBias: 1.0,
        },
      },
    },
    contactCenterHintOffset: [
      THREE.MathUtils.lerp(-0.01, 0.38, dispWeight),
      THREE.MathUtils.lerp(0.015, 0.06, dispWeight),
      THREE.MathUtils.lerp(-0.059, -0.56, dispWeight),
    ],
  };
}

/** Evaluate the complete gesture at a section-relative time, including after a seek. */
export function evaluateStagePose(
  stageId: HandwashingStageId,
  normalizedProgress: number,
  elapsed: number,
  anchors: HandPoseSceneAnchors,
): StagePoseEvaluation {
  const progress = THREE.MathUtils.clamp(normalizedProgress, 0, 1);
  switch (stageId) {
    case "idle":
      return evaluateOriginalIdle(elapsed, !!anchors.reducedMotion);
    case "moveHandsToFaucet":
      return evaluateOriginalMoveToFaucet(progress);
    case "wetHands":
      return evaluateOriginalWetHands(progress, !!anchors.finalRinse, !!anchors.reducedMotion);
    case "activateSoapDispenser":
      return evaluateOriginalActivateSoap();
    case "dispenseSoap":
      return evaluateOriginalDispenseSoap(progress, anchors);

    case "rubPalms": {
      return evaluateRubPalmsPose(progress, !anchors.reducedMotion);
    }

    case "rubBacksOfHands": {
      return evaluateBacksPose(progress, !anchors.reducedMotion);
    }

    case "interlaceFingers": {
      return evaluateInterlacePose(progress, !anchors.reducedMotion);
    }

    case "rubBacksOfFingers": {
      return evaluateLateContact("knuckles", progress, !anchors.reducedMotion);
    }

    case "rubThumbs": {
      return evaluateLateContact("thumbs", progress, !anchors.reducedMotion);
    }

    case "rubFingertips": {
      return evaluateLateContact("tips", progress, !anchors.reducedMotion);
    }
    case "rinseHands": {
      const reduced = !!anchors.reducedMotion;
      if (progress === 0) return evaluateStagePose("rubFingertips", 1, elapsed, anchors);
      if (progress < .22) {
        const t = freeHandTravel(progress / .22);
        const from = evaluateStagePose("rubFingertips", 1, elapsed, anchors);
        const to = evaluateOriginalWetHands(0, true, reduced);
        const pose = blendContactPair(from, to, t);
        const arc = Math.sin(Math.PI * t);
        pose.right.palmOffset[0] += .10 * arc;
        pose.left.palmOffset[0] -= .12 * arc;
        pose.right.palmOffset[1] += .08 * arc;
        pose.left.palmOffset[1] += .04 * arc;
        return pose;
      }
      return evaluateOriginalWetHands((progress - .22) / .78, true, reduced);
    }
    case "finish": {
      const reduced = !!anchors.reducedMotion;
      const returning = evaluateOriginalMoveToFaucet(1 - progress);
      const settle = smooth01((progress - .78) / .22);
      if (settle <= 0) return returning;
      return blendPair(returning, evaluateOriginalIdle(0, reduced), settle);
    }
  }
}
