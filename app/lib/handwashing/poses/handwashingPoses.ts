import * as THREE from "three";
import type { HandwashingStageId } from "../config/handwashingConfig";
import type { FingerName } from "../rig/handRigMapping";
import { INTERLACE_CONTACT_FRAMES, INTERLACE_ENTRY_POSE } from "./interlaceCalibration";
import { HAND_CONTACT_CLIPS, THUMB_CONTACT_AXES as FITTED_THUMB_AXES, type ContactTechnique, type ContactSide, type ContactHandFrame } from "./handwashingContactCalibration";
import type { FingerArticulationTarget, HandPoseTarget, StagePoseEvaluation, HandPoseSceneAnchors } from "./poseTypes";
import { smooth01, scrubPhase, travel01 as freeHandTravel } from "./poseMotion";
import { blendOrientation, jointValue, lerpVec3Tuple, lerpFingerTargets } from "./poseBlending";
import { rubPalmsLiveTuning } from "./rubPalmsTuning";
import { sampleContactRotation } from "./contactRotationInterpolation";

// Public API re-exports (kept here so existing imports of this module keep working).
export * from "./poseTypes";
export { DEFAULT_RUB_PALMS_TUNING, rubPalmsLiveTuning, updateRubPalmsTuning, resetRubPalmsTuning } from "./rubPalmsTuning";
export type { RubPalmsLiveTuning } from "./rubPalmsTuning";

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

/** Rotate both forearms together; independent wrist noise would break skin contact. */
function followContact(pose: StagePoseEvaluation, progress: number, weight: number, strokePhase = progress * Math.PI * 4): StagePoseEvaluation {
  const phase = progress * Math.PI * 4;
  // A broad forearm arc carries the hands; a smaller, delayed roll follows
  // each rubbing stroke. Both hands share it so the fitted skin stays seated.
  pose.pairRotationDeg = [
    (3.8 * Math.sin(phase - .35) + .75 * Math.sin(strokePhase - .45)) * weight,
    (2.6 * Math.sin(phase * .75) + .55 * Math.sin(strokePhase - .7)) * weight,
    (4.2 * Math.sin(phase + .5) + 1.05 * Math.sin(strokePhase - .25)) * weight,
  ];
  return pose;
}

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
  spreadBoost = 1.0,
  secondaryMotion = true,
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
  const rU = 0.016 * orbitWeight * spreadBoost;
  const rV = 0.012 * orbitWeight * spreadBoost;

  // Small pressure variation along the contact normal
  const dn = 0.0008 * Math.cos(2 * theta) * orbitWeight + 0.0008 * orbitWeight;

  // Split the fitted relative orbit 2:1 between the hands. The previous
  // right=1 / left=-.2 split made the receiving hand look almost frozen.
  const rOff: [number, number, number] = [
    rubPalmsLiveTuning.rightOffsetX + .8 * (PALM_V_AXIS[0] * rV * c + PALM_U_AXIS[0] * rU * s) + PALM_SEP_AXIS[0] * dn,
    rubPalmsLiveTuning.rightOffsetY + .8 * (PALM_V_AXIS[1] * rV * c + PALM_U_AXIS[1] * rU * s) + PALM_SEP_AXIS[1] * dn,
    rubPalmsLiveTuning.rightOffsetZ + .8 * (PALM_V_AXIS[2] * rV * c + PALM_U_AXIS[2] * rU * s) + PALM_SEP_AXIS[2] * dn,
  ];

  // The same relative skin trajectory is retained: .8 - (-.4) = 1.2.
  const lOff: [number, number, number] = [
    rubPalmsLiveTuning.leftOffsetX - PALM_V_AXIS[0] * .4 * rV * c - PALM_U_AXIS[0] * .4 * rU * s - PALM_SEP_AXIS[0] * dn * .5,
    rubPalmsLiveTuning.leftOffsetY - PALM_V_AXIS[1] * .4 * rV * c - PALM_U_AXIS[1] * .4 * rU * s - PALM_SEP_AXIS[1] * dn * .5,
    rubPalmsLiveTuning.leftOffsetZ - PALM_V_AXIS[2] * .4 * rV * c - PALM_U_AXIS[2] * .4 * rU * s - PALM_SEP_AXIS[2] * dn * .5,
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
  const contact = evaluatePalmContactOrbit(theta, weight, 1, secondaryMotion);
  const pose = followContact({ ...contact, contactCenterHintOffset: [0, liveHintY, -.06] }, p, weight, theta);
  pose.pairRotationDeg![0] += .9 * Math.sin(theta - .30) * weight;
  pose.pairRotationDeg![1] += .7 * Math.cos(theta - .40) * weight;
  pose.pairRotationDeg![2] += 1.2 * Math.sin(theta - .20) * weight;
  return pose;
}
/**
 * Finger articulation tuning (degrees, relative to the calibrated rest pose).
 * Verified against `washand.glb`: 1 deg of `curl` moves a fingertip ~3.9 scene-mm along
 * the palm normal, so the knead amplitudes below produce clearly visible joint motion.
 */
const IDLE_FINGER_CURL = 4;

function blendHandPose(a: HandPoseTarget, b: HandPoseTarget, t: number): HandPoseTarget {
  return {
    palmOffset: lerpVec3Tuple(a.palmOffset, b.palmOffset, t),
    palmEulerDeg: blendOrientation(a.palmEulerDeg, b.palmEulerDeg, t),
    wristEulerDeg: lerpVec3Tuple(a.wristEulerDeg, b.wristEulerDeg, t),
    fingers: lerpFingerTargets(a.fingers, b.fingers, t),
  };
}

function blendPair(a: StagePoseEvaluation, b: StagePoseEvaluation, t: number): StagePoseEvaluation {
  return {
    right: blendHandPose(a.right, b.right, t),
    left: blendHandPose(a.left, b.left, t),
    contactCenterHintOffset: lerpVec3Tuple(a.contactCenterHintOffset, b.contactCenterHintOffset, t),
    pairRotationDeg: a.pairRotationDeg || b.pairRotationDeg
      ? lerpVec3Tuple(a.pairRotationDeg ?? [0, 0, 0], b.pairRotationDeg ?? [0, 0, 0], t)
      : undefined,
  };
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
  const upper = leftOnTop ? left : right;
  const lower = leftOnTop ? right : left;
  for (let axis = 0; axis < 3; axis++) {
    upper.palmOffset[axis]! += strokeAxis[axis]! * stroke;
    lower.palmOffset[axis]! -= strokeAxis[axis]! * stroke * .06;
  }
  upper.palmOffset[0] += lateral;
  lower.palmOffset[0] -= lateral * .06;
  return { right, left, contactCenterHintOffset: [0, 0, -.12] };
}

function evaluateBacksPose(progress: number, secondaryMotion = true): StagePoseEvaluation {
  const p = THREE.MathUtils.clamp(progress, 0, 1);
  if (p < .14) {
    const phase = p / .14;
    // Lift first, reorient while clear, then descend into already aligned
    // finger lanes. A single lateral arc swept the deep fingertips sideways
    // through the other hand near the end of the approach.
    const t = freeHandTravel((phase - .25) / .5);
    const pose = blendPair(evaluateRubPalmsPose(1), backContact(false), t);
    const lift = .20 * smooth01(phase / .25) * (1 - smooth01((phase - .75) / .25));
    pose.right.palmOffset[1] += .965926 * lift;
    pose.right.palmOffset[2] += .258819 * lift;
    const arc = Math.sin(Math.PI * t);
    pose.right.palmOffset[0] += .18 * arc;
    pose.left.palmOffset[0] -= .18 * arc;
    if (secondaryMotion) freeFingerFollow(pose, phase * Math.PI * 2, arc * arc * (lift / .20) ** 2, 4);
    return pose;
  }
  if (p < .43) {
    const t = (p - .14) / .29;
    const weight = smooth01(t / .15) * smooth01((1 - t) / .15);
    const phase = scrubPhase(t, 5);
    return followContact(backContact(false, phase, weight), p, weight, phase);
  }
  if (p < .59) {
    const phase = (p - .43) / .16;
    const t = freeHandTravel((phase - .25) / .5);
    const pose = blendPair(backContact(false), backContact(true), t);
    // Withdraw the current fingers vertically before moving laterally. The
    // next upper hand stays lifted until its fingers line up with their gaps.
    const lift = .20 * smooth01(phase / .25) * (1 - smooth01((phase - .75) / .25));
    pose.right.palmOffset[1] += .965926 * lift * (1 - t);
    pose.right.palmOffset[2] += .258819 * lift * (1 - t);
    pose.left.palmOffset[1] += .965926 * lift * t;
    pose.left.palmOffset[2] += .258819 * lift * t;
    // Keep the forearms apart while exchanging height.
    const arc = Math.sin(Math.PI * t);
    pose.right.palmOffset[0] += .32 * arc;
    pose.left.palmOffset[0] -= .32 * arc;
    pose.right.palmOffset[2] += .07 * arc;
    pose.left.palmOffset[2] += .07 * arc;
    const release = smooth01(arc);
    pose.right.fingers = lerpFingerTargets(pose.right.fingers, backFingers(false, false, 0), release);
    pose.left.fingers = lerpFingerTargets(pose.left.fingers, backFingers(false, true, 0), release);
    if (secondaryMotion) freeFingerFollow(pose, phase * Math.PI * 2, arc * arc * (lift / .20) ** 2, 4);
    return pose;
  }
  if (p < 1) {
    const t = (p - .59) / .41;
    const weight = smooth01(t / .10) * smooth01((1 - t) / .10);
    const phase = scrubPhase(t, 7);
    return followContact(backContact(true, phase, weight), p, weight, phase);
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
  return { right, left, contactCenterHintOffset: [0, .01922765, -.06] };
}

function evaluateInterlacePose(progress: number, secondaryMotion = true): StagePoseEvaluation {
  const p = THREE.MathUtils.clamp(progress, 0, 1);
  if (p < .20) {
    const phase = p / .20;
    const t = freeHandTravel((phase - .22) / .42);
    const grip = .35 + .65 * smooth01((phase - .70) / .30);
    const entry = blendPair(INTERLACE_ENTRY_POSE, INTERLACE_ENTRY_POSE, 0);
    for (const side of ["right", "left"] as const) for (const name of ["index", "middle", "ring", "pinky"] as const) {
      const joints = entry[side].fingers[name].jointCurls!;
      entry[side].fingers[name].jointCurls = [joints[0]!, joints[1]!, joints[2]! * grip, joints[3]! * grip];
    }
    const pose = blendPair(backContact(true), entry, t);
    // Insert with wider finger lanes before tightening into the contact pose.
    // Descending straight into the tight clasp makes the fingertips hook through
    // the opposite knuckles even though the final pose itself is clear.
    const lift = .28 * smooth01(phase / .22) * (1 - smooth01((phase - .64) / .36));
    pose.left.palmOffset[1] += .965926 * lift * (1 - t);
    pose.left.palmOffset[2] += .258819 * lift * (1 - t);
    for (let axis = 0; axis < 3; axis++) pose.right.palmOffset[axis]! += PALM_SEP_AXIS[axis]! * lift * t;
    const arc = Math.sin(Math.PI * t);
    pose.right.palmOffset[0] += .34 * arc;
    pose.left.palmOffset[0] -= .34 * arc;
    if (secondaryMotion) freeFingerFollow(pose, phase * Math.PI * 2, arc * arc * (lift / .28) ** 2, 4);
    return pose;
  }
  if (p < .28) return blendPair(INTERLACE_ENTRY_POSE, interlaceContact(), smooth01((p - .20) / .08));
  if (p < 1) {
    const t = (p - .28) / .72;
    const weight = smooth01(t / .10) * smooth01((1 - t) / .08);
    // Retiming the fitted joint/hand frames together keeps the narrow finger
    // contacts intact; independent finger noise would break this calibration.
    const phase = scrubPhase(t, 11);
    return followContact(interlaceContact(phase, weight), p, weight, phase);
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
  for (const side of HAND_SIDES) pose[side].fingers = blendContactFingers(a[side].fingers, b[side].fingers, t, side);
  return pose;
}

/** Small fitted clips use the same anatomical channels as the earlier stages. */
function fittedContact(kind: ContactTechnique, active: ContactSide, phase = 0, weight = 0): StagePoseEvaluation {
  const clip = HAND_CONTACT_CLIPS[kind][active];
  const frames = clip.frames;
  const cursor = clip.cyclic
    ? ((phase / (Math.PI * 2) % 1 + 1) % 1) * frames.length
    : (Math.sin(phase) * weight + 1) * (frames.length - 1) / 2;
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
  const pose: StagePoseEvaluation = { right: hand("right"), left: hand("left"), contactCenterHintOffset: [0, .02, -.12] };
  // The circular clip starts at its stationary contact pose. Fade its radius
  // and compensating joint channels together when establishing/releasing contact.
  if (clip.cyclic && weight < 1) {
    const rest = fittedContact(kind, active, 0, 1);
    return blendContactPair(rest, pose, weight);
  }
  return pose;
}

const THUMB_CONTACT_AXES = {
  right: { pivot: new THREE.Vector3(...FITTED_THUMB_AXES.right.pivot), axis: new THREE.Vector3(...FITTED_THUMB_AXES.right.axis).normalize() },
  left: { pivot: new THREE.Vector3(...FITTED_THUMB_AXES.left.pivot), axis: new THREE.Vector3(...FITTED_THUMB_AXES.left.axis).normalize() },
};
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
    f.pinky.jointSpreads = f.pinky.jointSpreads.map((s, i) => i === 1 ? s + 4 * w : s);
    f.ring.jointSpreads = f.ring.jointSpreads.map((s, i) => i === 1 ? s + 2 * w : s);
    f.thumb.jointCurls = f.thumb.jointCurls.map((c, i) => i === 1 ? c + 3 * w : c);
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
        const pressure = Math.sin(phase - index * .28 - (supporting ? .35 : 0)) * weight;
        const amplitude = kind === "knuckles" ? .12 : supporting ? .18 : kind === "thumbs" ? .14 : .10;
        finger.jointCurls = [curls[0]!, curls[1]!, curls[2]! + pressure * amplitude,
          curls[3]! - pressure * amplitude * (2 / 3)];
      }
      if (kind !== "thumbs") {
        const thumb = fingers.thumb, curls = thumb.jointCurls;
        if (curls) {
          const pressure = Math.sin(phase - .45 - (supporting ? .35 : 0)) * weight;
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
    const h = pose[side], direction = side === "right" ? -1 : 1;
    // Open room around the clasp before turning either long forearm. Thumb
    // withdrawal follows the radial opening of the grip; palm contact lifts off.
    h.palmOffset[0] += direction * (side === active ? .30 : .25);
    h.palmOffset[1] += side === active ? kind === "thumbs" ? .34 : .22 : -.035;
    h.palmOffset[2] += side === active ? .08 : -.04;
    h.fingers = buildFingerSet(25, 2, 0, 0, 15, 8);
  }
  if (kind === "knuckles") {
    for (const side of HAND_SIDES) {
      pose[side].palmOffset = [contact[side].palmOffset[0] + (side === "right" ? -.18 : .18),
        contact[side].palmOffset[1] + (side === active ? .25 : -.18),
        contact[side].palmOffset[2] + (side === active ? .04 : -.04)];
    }
  } else if (kind === "thumbs") {
    const end = CONTACT_WITHDRAWAL[kind][active][3];
    for (const side of HAND_SIDES) for (let axis = 0; axis < 3; axis++)
      pose[side].palmOffset[axis] = contact[side].palmOffset[axis]! + end[axis]! * (side === active ? 1 : -.8);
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

// Withdrawal waypoints in world space, fitted with the fingers still hooked.
// Opening the PIP joints in place would sweep the distal phalanges through the
// opposite hand. The thumb grip similarly slides off before it opens.
function thumbWithdrawal(side: ContactSide): readonly (readonly [number, number, number])[] {
  const axis = THUMB_CONTACT_AXES[side].axis;
  return [0, .024, .12, .34].map(distance => [axis.x * distance, axis.y * distance, axis.z * distance] as const);
}

const CONTACT_WITHDRAWAL = {
  thumbs: {
    right: thumbWithdrawal("right"),
    left: thumbWithdrawal("left"),
  },
} as const;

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
    const end = CONTACT_WITHDRAWAL[kind][active][3];
    for (let axis = 0; axis < 3; axis++) pose[active].palmOffset[axis] +=
      end[axis]! * slide * (1 - opening);
    return pose;
  }
  return articulateBetween(contact, released, smooth01(t / .75), active,
    smooth01((t - .25) / .75), smooth01((t - .45) / .55));
}

/** Withdraw, open in free space, turn, then establish the next contact. */
function contactTransfer(from: StagePoseEvaluation, fromKind: ContactTechnique, fromActive: ContactSide,
  to: StagePoseEvaluation, toKind: ContactTechnique, toActive: ContactSide, progress: number,
  secondaryMotion = true): StagePoseEvaluation {
  const exit = releasedContact(from, fromKind, fromActive), entry = releasedContact(to, toKind, toActive);
  if (progress < .28) {
    return departContact(from, exit, fromKind, fromActive, progress / .28);
  }
  if (progress < .72) {
    // Technique changes need a readable free-space turn as well as the
    // release. Give the hands a shallow opposing depth arc so the thumb grip
    // visibly clears before the fingertip cluster seats on the opposite palm.
    const t = freeHandTravel((progress - .28) / .44);
    const pose = blendContactPair(exit, entry, t);
    const clearance = fromKind === toKind
      ? (toKind === "knuckles" ? -.15 : .15)
      : toKind === "tips" ? .18 : .14;
    const arc = clearance * Math.sin(Math.PI * t);
    pose.right.palmOffset[2] += arc;
    pose.left.palmOffset[2] -= arc;
    if (secondaryMotion) freeFingerFollow(pose, t * Math.PI * 2, Math.sin(Math.PI * t) ** 2, 6);
    return pose;
  }
  const t = (progress - .72) / .28;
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
  if (progress < .36) return releaseKnuckleContact(first, exit, progress / .36);
  if (progress < .64) {
    const t = freeHandTravel((progress - .36) / .28);
    const pose = blendContactPair(exit, entry, t);
    const clearance = -.15 * Math.sin(Math.PI * t);
    pose.right.palmOffset[2] += clearance;
    pose.left.palmOffset[2] -= clearance;
    if (secondaryMotion) freeFingerFollow(pose, t * Math.PI * 2, Math.sin(Math.PI * t) ** 2, 6);
    return pose;
  }
  return releaseKnuckleContact(second, entry, (1 - progress) / .36);
}

function enterKnuckleContact(contact: StagePoseEvaluation, progress: number, secondaryMotion = true): StagePoseEvaluation {
  if (progress < .055) return releaseInterlacedFingers(progress / .055);
  const released = releaseInterlacedFingers(1);
  const approach = releasedContact(contact, "knuckles", "right");
  if (progress < .16) {
    const t = freeHandTravel((progress - .055) / .105);
    const pose = blendContactPair(released, approach, t);
    // Turning the free forearms at different depths keeps their silhouettes
    // from sweeping through one another during the change of grip.
    const arc = Math.sin(Math.PI * t) * .06;
    pose.right.palmOffset[2] += arc;
    pose.left.palmOffset[2] -= arc;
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
  const first = fittedContact(kind, "right"), second = fittedContact(kind, "left");
  // Keep the fingertip contact seated early in its stage; the visible release
  // and free turn are authored inside this short entry window.
  const entryEnd = kind === "knuckles" ? .26 : .17;
  const swapStart = kind === "knuckles" ? .48 : .43, swapEnd = kind === "knuckles" ? .76 : .59;
  if (kind === "knuckles" && progress < entryEnd) return enterKnuckleContact(first, progress, secondaryMotion);
  if (progress < entryEnd) {
    const previous = fittedContact(kind === "thumbs" ? "knuckles" : "thumbs", "left");
    return contactTransfer(previous, kind === "tips" ? "thumbs" : "knuckles", "left",
      first, kind, "right", progress / entryEnd, secondaryMotion);
  }
  if (progress >= swapStart && progress < swapEnd) {
    const t = (progress - swapStart) / (swapEnd - swapStart);
    return kind === "knuckles" ? exchangeKnuckleContact(first, second, t, secondaryMotion)
      : contactTransfer(first, kind, "right", second, kind, "left", t, secondaryMotion);
  }
  const active = progress < swapStart ? "right" : "left";
  const t = progress < swapStart ? (progress - entryEnd) / (swapStart - entryEnd) : (progress - swapEnd) / (1 - swapEnd);
  // Establish the fitted rub a little sooner, then settle gently before release.
  const weight = smooth01(t / .10) * smooth01((1 - t) / .14);
  const turns = kind === "tips" ? active === "right" ? 4 : 5
    : kind === "knuckles" ? active === "right" ? 3 : 4 : active === "right" ? 4 : 5;
  const phase = t * Math.PI * 2 * turns;
  // Slightly soften each back-and-forth reversal without changing the fitted
  // contact path or cycle count. Fingertip circles keep an even angular speed.
  const contactPhase = kind === "tips" ? phase : phase + .03 * Math.sin(2 * phase);
  return followContact(visibleContactMotion(kind, active, contactPhase, weight, secondaryMotion), progress, weight, contactPhase);
}

/**
 * Evaluates the procedural hand and finger pose targets for any stage at a given
 * normalized stage progress (0..1) and elapsed stage time (seconds).
 */
function evaluateBaseStagePose(
  stageId: HandwashingStageId,
  progress: number,
  elapsed: number,
  anchors: HandPoseSceneAnchors,
): StagePoseEvaluation {
  const breathe = anchors.reducedMotion ? 0 : Math.sin(elapsed * 2.4);

  switch (stageId) {
    case "idle": {
      // Initial pose: hands rest naturally in front of the basin, fingers relaxed in a
      // gentle resting curl with a slow, barely-visible breathing ripple.
      return {
        right: {
          palmOffset: [-0.012, -0.04 + breathe * 0.004, 0.11],
          palmEulerDeg: [12, -2, 8],
          wristEulerDeg: [breathe * 1.2, 0, breathe * 1.5],
          fingers: buildFingerSet(IDLE_FINGER_CURL, 0.3, elapsed * 1.6, anchors.reducedMotion ? 0 : 1.5, -6, -2),
        },
        left: {
          palmOffset: [-0.048, -0.04 + breathe * 0.004, 0.11],
          palmEulerDeg: [8, 0, -4],
          wristEulerDeg: [breathe * 1.2, 0, -breathe * 1.5],
          fingers: buildFingerSet(IDLE_FINGER_CURL, 0.3, elapsed * 1.6 + 1.1, anchors.reducedMotion ? 0 : 1.5, -6, -2),
        },
        contactCenterHintOffset: [-0.03, -0.04, 0.1],
      };
    }

    case "moveHandsToFaucet": {
      // Stage 1 — Move hands directly under faucet:
      // Both hands move smoothly from their initial rest pose into the washing position directly
      // under WaterSpawn [0, 2.383, -0.668]. Left palm cups UP (menampan 🫴) and right palm positions above it.
      // Water turns ON automatically at progress >= 0.85 when hands arrive right under the faucet.
      // Right hand moves smoothly toward the faucet; Left hand follows with an organic delay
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
      const rIdleEuler: [number, number, number] = [12, -2, 8];
      const rWashingEuler: [number, number, number] = [8, -5, -66];

      const lIdleOff: [number, number, number] = [-0.048, -0.04, 0.11];
      const lCupOff: [number, number, number] = [-0.036, -0.012, -0.058];
      const lIdleEuler: [number, number, number] = [8, 0, -4];
      const lCupEuler: [number, number, number] = [10, -2, 46];

      const unfurl = Math.sin(progress * Math.PI) ** 2 * 4.0;

      return {
        right: {
          palmOffset: [
            THREE.MathUtils.lerp(rIdleOff[0], rWashingOff[0], rEase) + .018 * rArc,
            THREE.MathUtils.lerp(rIdleOff[1], rWashingOff[1], rEase) + Math.sin(rEase * Math.PI) * .025,
            THREE.MathUtils.lerp(rIdleOff[2], rWashingOff[2], rEase),
          ],
          palmEulerDeg: [
            THREE.MathUtils.lerp(rIdleEuler[0], rWashingEuler[0], rTurn),
            THREE.MathUtils.lerp(rIdleEuler[1], rWashingEuler[1], rTurn),
            THREE.MathUtils.lerp(rIdleEuler[2], rWashingEuler[2], rTurn),
          ],
          wristEulerDeg: [-3 * rArc, 1.4 * rArc, -1.8 * rArc],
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
          palmEulerDeg: [
            THREE.MathUtils.lerp(lIdleEuler[0], lCupEuler[0], lTurn),
            THREE.MathUtils.lerp(lIdleEuler[1], lCupEuler[1], lTurn),
            THREE.MathUtils.lerp(lIdleEuler[2], lCupEuler[2], lTurn),
          ],
          wristEulerDeg: [2.2 * lArc, -.9 * lArc, 1.4 * lArc],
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

    case "wetHands": {
      // Stage 2 — Menampan Air & Basuh Tangan (cupping hands under faucet stream 🫴🤲 reference illustration):
      // Both hands cup together side-by-side to hold/basin water directly under WaterSpawn [0, 2.383, -0.668].
      // Right hand sits slightly higher, while Left hand sits comfortably lower (~5cm) in a natural layered
      // cradle; the small phase lag and restrained independent flexion preserve its calibrated finger spacing.
      const wetWeight = smooth01(progress / .13) * smooth01((1 - progress) / .15);
      // Roll through the stream with staggered cupping, keeping the water target in reach.
      const rWashTime = progress * Math.PI * (anchors.finalRinse ? 5 : 6);
      const rSin = Math.sin(rWashTime) * wetWeight;
      const rCos = Math.cos(rWashTime) * wetWeight;

      const rSwayX = rSin * 0.005;
      const rBobY = rCos * 0.003;
      const rSurgeZ = rCos * 0.007;
      const rCupBreath = rSin;

      // The receiving hand follows with a small phase lag.
      const lWashTime = rWashTime - 0.6;
      const lSin = Math.sin(lWashTime) * wetWeight;
      const lCos = Math.cos(lWashTime) * wetWeight;

      const lSwayX = lSin * 0.005;
      const lBobY = lCos * 0.0025;
      const lSurgeZ = lCos * 0.006;
      const lCupBreath = lSin;
      // Fingers close in sequence while cupping instead of flexing as one
      // rigid mitten. Keep the established amplitude in this narrow cradle.
      const cupLag = anchors.finalRinse ? 0 : 1;

      const rBaseOff = [-0.016, 0.038, -0.060];
      const lBaseOff = [-0.036, -0.012, -0.058];

      return {
        right: {
          palmOffset: [
            rBaseOff[0] + rSwayX,
            rBaseOff[1] + rBobY,
            rBaseOff[2] + rSurgeZ,
          ],
          palmEulerDeg: [8 + rCos, -5 + rSin, -66 + rSin * 3],
          wristEulerDeg: [rCos * .45, 0, 0],
          fingers: {
            thumb: { curl: -4 + rCupBreath * 0.2, spread: -3, distalBias: 1.0 },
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
          palmEulerDeg: [10 + lCos, -2 - lSin, 46 - lSin * 3],
          wristEulerDeg: [lCos * .45, 0, 0],
          fingers: {
            thumb: { curl: -4 + lCupBreath * 0.2, spread: -3, distalBias: 1.0 },
            index: { curl: 12 + lCupBreath, spread: 0.1, distalBias: 1.0 },
            middle: { curl: 13 + Math.sin(lWashTime - .18 * cupLag) * wetWeight, spread: 0.0, distalBias: 1.0 },
            ring: { curl: 13 + Math.sin(lWashTime - .36 * cupLag) * wetWeight, spread: -0.1, distalBias: 1.0 },
            pinky: { curl: 11 + Math.sin(lWashTime - .54 * cupLag) * wetWeight, spread: -0.2, distalBias: 1.0 },
          },
        },
        contactCenterHintOffset: [rSwayX * 0.5, 0.013 + (rBobY + lBobY) * 0.5, -0.059 + (rSurgeZ + lSurgeZ) * 0.5],
      };
    }

    case "activateSoapDispenser": {
      return {
        right: {
          palmOffset: [0.350, 0.215, -0.675],
          palmEulerDeg: [14, 8, 66],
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
          palmEulerDeg: [10, -14, 42],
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

    case "dispenseSoap": {
      // Use the canonical destination at completion: dividing the return
      // window can otherwise leave a tiny quaternion round-trip residue.
      if (progress >= 1) return evaluateRubPalmsPose(0);
      if (progress > .68) {
        const t = smooth01((progress - .68) / .32);
        const from = evaluateBaseStagePose("dispenseSoap", .68, elapsed, { ...anchors, pumpPressProgress: 0 });
        const pose = blendPair(from, evaluateRubPalmsPose(0), t);
        // Release the pump above the receiving hand and travel straight into
        // palm contact, without returning through the old washing/rest pose.
        const lift = Math.sin(Math.PI * t) ** 2;
        pose.right.palmOffset[1] += .055 * lift;
        pose.left.palmOffset[1] -= .020 * lift;
        return pose;
      }

      // Stage 3 — Apply Soap (Pakai Sabun dari Dispenser):
      // Exact world coordinates of ProceduralSoapDispenser:
      // - Bottle belly: center [0.490, 1.500..1.777, -1.311], radius 0.088 (front Z = -1.223)
      // - White pump cap top (SoapDispenserHead): [0.490, 1.917, -1.311] (strokes down to Y = 1.875)
      // - Nozzle outlet (SoapDispenserOutletAnchor): [0.394, 1.873, -1.165]
      //
      // Calibrated hand targets & non-intersecting high/low trajectories:
      // - Right hand (R_hand) lifts HIGH (+Y/+X arc) so the underside of its index/middle finger pads
      //   lands directly on top of the white pump plunger cap [0.490, 1.917, -1.311] with level horizontal fingers.
      // - Left hand (L_hand) travels LOW (-Y arc underneath R_hand) and cups 14cm below the nozzle outlet
      //   [0.394, 1.873, -1.165] at Y = 1.730 (26cm below R_hand and 5cm in front of the bottle belly).
      // - Because R_hand arcs UP (+0.065m) and L_hand arcs DOWN (-0.045m) during both reach and return,
      //   the two hands stay >18cm apart vertically and never collide or penetrate!

      const reachT = smooth01(progress / .28);
      const returnT = 0; // The direct contact return is handled above.
      const dispWeight = reachT * (1.0 - returnT);

      // Opposite-signed vertical separation arcs during reach & return so R_hand goes OVER and L_hand goes UNDER
      const rReachSin = Math.sin(reachT * Math.PI) * (1.0 - returnT);
      const rReturnSin = Math.sin(returnT * Math.PI) * reachT;
      const rArcY = 0.065 * rReachSin + 0.060 * rReturnSin;
      const rArcX = 0.040 * rReachSin + 0.035 * rReturnSin;

      const lReachSin = Math.sin(reachT * Math.PI) * (1.0 - returnT);
      const lReturnSin = Math.sin(returnT * Math.PI) * reachT;
      const lArcY = -0.045 * lReachSin - 0.045 * lReturnSin;

      // Pump press displacement and gentle finger flexion on the cap
      const pressDepth = anchors.pumpStroke * anchors.pumpPressProgress;
      const pressFlex = anchors.pumpPressProgress * 4.0;

      // Left palm cushioning bounce when soap lands (around progress 0.50..0.62)
      const landNorm = THREE.MathUtils.clamp((progress - 0.50) / 0.12, 0, 1);
      const landRecoil = Math.sin(landNorm * Math.PI) * 0.008;

      // Rest / washing offsets (shared with Stage 2 wetHands and Stage 4 rubPalms start)
      const rWashOff: [number, number, number] = [-0.016, 0.038, -0.060];
      const lWashOff: [number, number, number] = [-0.036, -0.012, -0.058];
      const rWashEuler: [number, number, number] = [8, -5, -66];
      const lWashEuler: [number, number, number] = [10, -2, 46];

      // Calibrated dispenser target offsets:
      // - rDispOff places R_hand palm at [0.525, 1.999, -1.153] so index/middle finger pads sit right on top of pump cap [0.490, 1.917, -1.311]
      // - lDispOff places L_hand palm at [0.328, 1.676, -0.978] so upward palm hollow sits at [0.380, 1.730, -1.085] right under nozzle [0.394, 1.873, -1.165]
      const rDispOff: [number, number, number] = [0.350, 0.215, -0.675];
      const lDispOff: [number, number, number] = [0.415, -0.095, -0.455];
      const rDispEuler: [number, number, number] = [14, 8, 66];
      const lDispEuler: [number, number, number] = [10, -14, 42];

      return {
        right: {
          palmOffset: [
            THREE.MathUtils.lerp(rWashOff[0], rDispOff[0], dispWeight) + rArcX,
            THREE.MathUtils.lerp(rWashOff[1], rDispOff[1] - pressDepth, dispWeight) + rArcY,
            THREE.MathUtils.lerp(rWashOff[2], rDispOff[2], dispWeight),
          ],
          palmEulerDeg: [
            THREE.MathUtils.lerp(rWashEuler[0], rDispEuler[0] + anchors.pumpPressProgress * 2.5, dispWeight),
            THREE.MathUtils.lerp(rWashEuler[1], rDispEuler[1], dispWeight),
            THREE.MathUtils.lerp(rWashEuler[2], rDispEuler[2], dispWeight),
          ],
          wristEulerDeg: [
            THREE.MathUtils.lerp(0, anchors.pumpPressProgress * 3.0, dispWeight),
            0,
            0,
          ],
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
          palmEulerDeg: [
            THREE.MathUtils.lerp(lWashEuler[0], lDispEuler[0], dispWeight),
            THREE.MathUtils.lerp(lWashEuler[1], lDispEuler[1], dispWeight),
            THREE.MathUtils.lerp(lWashEuler[2], lDispEuler[2], dispWeight),
          ],
          wristEulerDeg: [
            THREE.MathUtils.lerp(0, 2 + landRecoil * 120, dispWeight),
            0,
            0,
          ],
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
      // Release the final fingertip contact into the preparation rinse pose
      // before playing the full wetHands motion. This keeps the stage-6
      // handoff continuous instead of snapping into the cupped pose.
      const transitionWindow = 0.22;
      if (progress <= transitionWindow) {
        const from = evaluateStagePose("rubFingertips", 1, elapsed, anchors);
        const to = evaluateStagePose("wetHands", 0, elapsed, { ...anchors, finalRinse: true });
        if (progress >= transitionWindow - 1e-9) return to;
        const blend = smooth01(progress / transitionWindow);
        if (blend <= 0) return from;
        if (blend >= 1) return to;
        return blendPair(from, to, blend);
      }
      const rinseProgress = (progress - transitionWindow) / (1 - transitionWindow);
      return evaluateStagePose("wetHands", rinseProgress, elapsed, { ...anchors, finalRinse: true });
    }

    case "finish": {
      // Reverse the preparation approach to bring both hands back to the
      // exact idle/rest pose used before the sequence began.
      const returning = evaluateStagePose("moveHandsToFaucet", 1 - progress, elapsed, anchors);
      const settle = smooth01((progress - 0.78) / 0.22);
      if (settle <= 0) return returning;
      return blendPair(returning, evaluateStagePose("idle", 0, 0, anchors), settle);
    }
  }
}

export function evaluateStagePose(
  stageId: HandwashingStageId,
  progress: number,
  elapsed: number,
  anchors: HandPoseSceneAnchors,
): StagePoseEvaluation {
  const p = THREE.MathUtils.clamp(progress, 0, 1);
  const pose = evaluateBaseStagePose(stageId, p, elapsed, anchors);
  if (anchors.reducedMotion) {
    pose.pairRotationDeg = undefined;
    return pose;
  }
  if (stageId === "moveHandsToFaucet") {
    // Settle the free opening gesture before the hands converge under water.
    const opening = Math.sin(Math.PI * p) ** 2 * (1 - smooth01((p - .22) / .20));
    freeFingerFollow(pose, p * Math.PI * 2, opening, 8);
  } else if (stageId === "wetHands") {
    const weight = smooth01(p / .13) * smooth01((1 - p) / .15);
    // The cupped fingers are close together. Let the pair roll through the
    // stream, keeping independent finger/wrist follow-through restrained.
    followContact(pose, p, weight);
    freeFingerFollow(pose, p * Math.PI * (anchors.finalRinse ? 5 : 6) + .35, weight * .12, 1);
  } else if (stageId === "dispenseSoap") {
    // Keep pump contact exact. Flex only on the free reach/return arcs and
    // settle before joining the calibrated palm-rubbing pose.
    const reach = p < .28 ? p / .28 : -1;
    const returning = p > .68 && p < .94 ? (p - .68) / .26 : -1;
    const phase = reach >= 0 ? reach : returning;
    if (phase >= 0) freeFingerFollow(pose, phase * Math.PI * 2, Math.sin(Math.PI * phase) ** 2, 4.5);
  }
  // Carry momentum through the lift/open/turn phases as well as the rub. A
  // shared transform keeps both hands moving without disturbing their grip.
  // Pump contact stays anchored; finish/rinse inherit their source pose flow.
  if (stageId === "moveHandsToFaucet" || stageId === "dispenseSoap"
    || stageId === "rubPalms" || stageId === "rubBacksOfHands" || stageId === "interlaceFingers"
    || stageId === "rubBacksOfFingers" || stageId === "rubThumbs" || stageId === "rubFingertips") {
    let weight = smooth01(p / .08) * smooth01((1 - p) / .08);
    if (stageId === "dispenseSoap") {
      weight *= p < .28 ? Math.sin(Math.PI * p / .28) ** 2
        : p > .68 ? Math.sin(Math.PI * (p - .68) / .32) ** 2 : 0;
    }
    const phase = p * Math.PI * 2;
    const rotation = pose.pairRotationDeg ?? (pose.pairRotationDeg = [0, 0, 0]);
    rotation[0] += 1.6 * Math.sin(phase - .3) * weight;
    rotation[1] += 1.4 * Math.sin(phase + .6) * weight;
    rotation[2] += 2.0 * Math.sin(phase + 1.1) * weight;
  }
  return pose;
}
