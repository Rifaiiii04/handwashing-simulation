import { reactive } from "vue";

export type Step5FingerKey = "thumb" | "index" | "middle" | "ring" | "pinky";
export type Step5Side = "right" | "left";

export interface RubThumbsFingerDelta {
  curl: number;
  spread: number;
  twist: number;
  joints: [number, number, number, number];
  jointSpreads: [number, number, number, number];
  jointTwists: [number, number, number, number];
}

export interface RubThumbsHandDelta {
  offsetX: number;
  offsetY: number;
  offsetZ: number;
  pitch: number;
  yaw: number;
  roll: number;
  fingers: Record<Step5FingerKey, RubThumbsFingerDelta>;
}

export interface RubThumbsPlacement {
  pitch: number;
  yaw: number;
  roll: number;
  x: number;
  y: number;
  z: number;
}

export interface RubThumbsSideTuning {
  placement: RubThumbsPlacement;
  hands: Record<Step5Side, RubThumbsHandDelta>;
}

export interface RubThumbsLiveTuning {
  right: RubThumbsSideTuning;
  left: RubThumbsSideTuning;
}

export const STEP5_FINGER_KEYS: readonly Step5FingerKey[] = [
  "thumb",
  "index",
  "middle",
  "ring",
  "pinky",
];

function makeFingerDelta(partial?: Partial<RubThumbsFingerDelta>): RubThumbsFingerDelta {
  return {
    curl: partial?.curl ?? 0,
    spread: partial?.spread ?? 0,
    twist: partial?.twist ?? 0,
    joints: partial?.joints ? [...partial.joints] : [0, 0, 0, 0],
    jointSpreads: partial?.jointSpreads ? [...partial.jointSpreads] : [0, 0, 0, 0],
    jointTwists: partial?.jointTwists ? [...partial.jointTwists] : [0, 0, 0, 0],
  };
}

interface HandDeltaInit {
  offsetX?: number;
  offsetY?: number;
  offsetZ?: number;
  pitch?: number;
  yaw?: number;
  roll?: number;
  fingers?: Partial<Record<Step5FingerKey, Partial<RubThumbsFingerDelta>>>;
}

function makeHandDelta(partial?: HandDeltaInit): RubThumbsHandDelta {
  return {
    offsetX: partial?.offsetX ?? 0,
    offsetY: partial?.offsetY ?? 0,
    offsetZ: partial?.offsetZ ?? 0,
    pitch: partial?.pitch ?? 0,
    yaw: partial?.yaw ?? 0,
    roll: partial?.roll ?? 0,
    fingers: {
      thumb: makeFingerDelta(partial?.fingers?.thumb),
      index: makeFingerDelta(partial?.fingers?.index),
      middle: makeFingerDelta(partial?.fingers?.middle),
      ring: makeFingerDelta(partial?.fingers?.ring),
      pinky: makeFingerDelta(partial?.fingers?.pinky),
    },
  };
}

export function createDefaultRubThumbsTuning(): RubThumbsLiveTuning {
  return {
    right: {
      placement: { pitch: 60, yaw: -100, roll: 140, x: 0.04, y: 0.04, z: 0.22 },
      hands: {
        right: makeHandDelta({
          offsetX: 0.1315,
          offsetY: 0.245,
          offsetZ: 0.1245,
          pitch: 51.6,
          yaw: -18,
          roll: -0.6,
          fingers: {
            ring: { curl: -6, spread: -4 },
            pinky: { curl: -6, spread: -44, twist: 12 },
          },
        }),
        left: makeHandDelta({
          offsetX: -0.01,
          offsetY: -0.114,
          offsetZ: -0.052,
          pitch: 141.3,
          roll: -4.2,
          fingers: {
            thumb: {
              curl: 11,
              spread: 60,
              twist: -34,
              joints: [-31, 0, 0, 0],
              jointSpreads: [17, 0, -12, 0],
              jointTwists: [0, 58, -7, 0],
            },
            index: { curl: 90 },
            middle: { curl: 90 },
            ring: { curl: 90 },
            pinky: { curl: 90 },
          },
        }),
      },
    },
    left: {
      placement: { pitch: -20, yaw: 80, roll: -60, x: -0.02, y: -0.08, z: 0.13 },
      hands: {
        right: makeHandDelta({
          offsetX: -0.052,
          offsetY: 0.0278,
          offsetZ: 0.035,
          pitch: 173,
          yaw: 2,
          roll: 5.8,
          fingers: {
            thumb: {
              curl: 6,
              spread: 76,
              twist: 64,
              joints: [-1, 0, 11, 0],
              jointSpreads: [6, 0, 0, 0],
              jointTwists: [-21, -47, 0, 0],
            },
            index: { curl: 90 },
            middle: { curl: 90 },
            ring: { curl: 90 },
            pinky: { curl: 90 },
          },
        }),
        left: makeHandDelta({
          offsetX: -0.0884,
          offsetY: 0.4934,
          offsetZ: 0.2812,
          pitch: 97,
          yaw: -4,
          roll: 13,
          fingers: {
            ring: { curl: -2 },
            pinky: { curl: 6, spread: -18, twist: 12 },
          },
        }),
      },
    },
  };
}

export const DEFAULT_RUB_THUMBS_TUNING: Readonly<RubThumbsLiveTuning> =
  createDefaultRubThumbsTuning();

// Reactive singleton so live Vue sliders trigger instant 3D updates and export cleanly.
export const rubThumbsLiveTuning: RubThumbsLiveTuning = reactive(
  createDefaultRubThumbsTuning(),
);

export function resetRubThumbsSide(side: Step5Side): void {
  const fresh = createDefaultRubThumbsTuning()[side];
  Object.assign(rubThumbsLiveTuning[side].placement, fresh.placement);
  for (const h of ["right", "left"] as const) {
    const src = fresh.hands[h];
    const dst = rubThumbsLiveTuning[side].hands[h];
    dst.offsetX = src.offsetX;
    dst.offsetY = src.offsetY;
    dst.offsetZ = src.offsetZ;
    dst.pitch = src.pitch;
    dst.yaw = src.yaw;
    dst.roll = src.roll;
    for (const f of STEP5_FINGER_KEYS) {
      const fSrc = src.fingers[f];
      const fDst = dst.fingers[f];
      fDst.curl = fSrc.curl;
      fDst.spread = fSrc.spread;
      fDst.twist = fSrc.twist;
      for (let i = 0; i < 4; i++) {
        fDst.joints[i] = fSrc.joints[i]!;
        fDst.jointSpreads[i] = fSrc.jointSpreads[i]!;
        fDst.jointTwists[i] = fSrc.jointTwists[i]!;
      }
    }
  }
}

export function resetRubThumbsTuning(): void {
  resetRubThumbsSide("right");
  resetRubThumbsSide("left");
}

function compactFingerDelta(f: RubThumbsFingerDelta): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (f.curl) out.curl = Number(f.curl.toFixed(2));
  if (f.spread) out.spread = Number(f.spread.toFixed(2));
  if (f.twist) out.twist = Number(f.twist.toFixed(2));
  if (f.joints.some((v) => v !== 0)) out.joints = f.joints.map((v) => Number(v.toFixed(2)));
  if (f.jointSpreads.some((v) => v !== 0)) {
    out.jointSpreads = f.jointSpreads.map((v) => Number(v.toFixed(2)));
  }
  if (f.jointTwists.some((v) => v !== 0)) {
    out.jointTwists = f.jointTwists.map((v) => Number(v.toFixed(2)));
  }
  return Object.keys(out).length ? out : undefined;
}

function compactHandDelta(h: RubThumbsHandDelta): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (h.offsetX) out.offsetX = Number(h.offsetX.toFixed(4));
  if (h.offsetY) out.offsetY = Number(h.offsetY.toFixed(4));
  if (h.offsetZ) out.offsetZ = Number(h.offsetZ.toFixed(4));
  if (h.pitch) out.pitch = Number(h.pitch.toFixed(2));
  if (h.yaw) out.yaw = Number(h.yaw.toFixed(2));
  if (h.roll) out.roll = Number(h.roll.toFixed(2));
  const fingers: Record<string, unknown> = {};
  for (const key of STEP5_FINGER_KEYS) {
    const compact = compactFingerDelta(h.fingers[key]);
    if (compact) fingers[key] = compact;
  }
  if (Object.keys(fingers).length) out.fingers = fingers;
  return Object.keys(out).length ? out : undefined;
}

export function exportCompactRubThumbsTuning(): Record<string, unknown> {
  const out: Record<string, unknown> = { step: "rubThumbs" };
  for (const side of ["right", "left"] as const) {
    const src = rubThumbsLiveTuning[side];
    const sideOut: Record<string, unknown> = {
      placement: {
        pitch: Number(src.placement.pitch.toFixed(2)),
        yaw: Number(src.placement.yaw.toFixed(2)),
        roll: Number(src.placement.roll.toFixed(2)),
        x: Number(src.placement.x.toFixed(4)),
        y: Number(src.placement.y.toFixed(4)),
        z: Number(src.placement.z.toFixed(4)),
      },
    };
    const handsOut: Record<string, unknown> = {};
    for (const h of ["right", "left"] as const) {
      const compact = compactHandDelta(src.hands[h]);
      if (compact) handsOut[h] = compact;
    }
    if (Object.keys(handsOut).length) sideOut.hands = handsOut;
    out[side] = sideOut;
  }
  return out;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function tuple4(value: unknown): [number, number, number, number] {
  if (!Array.isArray(value)) return [0, 0, 0, 0];
  return [num(value[0]), num(value[1]), num(value[2]), num(value[3])];
}

export function clearRubThumbsToEmpty(): void {
  const fresh = createDefaultRubThumbsTuning();
  for (const side of ["right", "left"] as const) {
    Object.assign(rubThumbsLiveTuning[side].placement, fresh[side].placement);
    for (const h of ["right", "left"] as const) {
      const dst = rubThumbsLiveTuning[side].hands[h];
      const empty = makeHandDelta();
      dst.offsetX = empty.offsetX;
      dst.offsetY = empty.offsetY;
      dst.offsetZ = empty.offsetZ;
      dst.pitch = empty.pitch;
      dst.yaw = empty.yaw;
      dst.roll = empty.roll;
      for (const f of STEP5_FINGER_KEYS) {
        dst.fingers[f].curl = 0;
        dst.fingers[f].spread = 0;
        dst.fingers[f].twist = 0;
        for (let i = 0; i < 4; i++) {
          dst.fingers[f].joints[i] = 0;
          dst.fingers[f].jointSpreads[i] = 0;
          dst.fingers[f].jointTwists[i] = 0;
        }
      }
    }
  }
}

export function importRubThumbsTuning(raw: unknown): { ok: boolean; error?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "JSON harus berupa objek." };
  }
  const obj = raw as Record<string, unknown>;
  clearRubThumbsToEmpty();
  for (const side of ["right", "left"] as const) {
    const sideRaw = obj[side];
    if (!sideRaw || typeof sideRaw !== "object") continue;
    const sObj = sideRaw as Record<string, unknown>;
    const pRaw = sObj.placement as Record<string, unknown> | undefined;
    if (pRaw && typeof pRaw === "object") {
      const pDst = rubThumbsLiveTuning[side].placement;
      pDst.pitch = num(pRaw.pitch, pDst.pitch);
      pDst.yaw = num(pRaw.yaw, pDst.yaw);
      pDst.roll = num(pRaw.roll, pDst.roll);
      pDst.x = num(pRaw.x, pDst.x);
      pDst.y = num(pRaw.y, pDst.y);
      pDst.z = num(pRaw.z, pDst.z);
    }
    const handsRaw = sObj.hands as Record<string, unknown> | undefined;
    if (handsRaw && typeof handsRaw === "object") {
      for (const h of ["right", "left"] as const) {
        const hRaw = handsRaw[h] as Record<string, unknown> | undefined;
        if (!hRaw || typeof hRaw !== "object") continue;
        const hDst = rubThumbsLiveTuning[side].hands[h];
        hDst.offsetX = num(hRaw.offsetX);
        hDst.offsetY = num(hRaw.offsetY);
        hDst.offsetZ = num(hRaw.offsetZ);
        hDst.pitch = num(hRaw.pitch);
        hDst.yaw = num(hRaw.yaw);
        hDst.roll = num(hRaw.roll);
        const fRawMap = hRaw.fingers as Record<string, unknown> | undefined;
        if (fRawMap && typeof fRawMap === "object") {
          for (const key of STEP5_FINGER_KEYS) {
            const fRaw = fRawMap[key] as Record<string, unknown> | undefined;
            if (!fRaw || typeof fRaw !== "object") continue;
            const fDst = hDst.fingers[key];
            fDst.curl = num(fRaw.curl);
            fDst.spread = num(fRaw.spread);
            fDst.twist = num(fRaw.twist);
            fDst.joints = tuple4(fRaw.joints);
            fDst.jointSpreads = tuple4(fRaw.jointSpreads);
            fDst.jointTwists = tuple4(fRaw.jointTwists);
          }
        }
      }
    }
  }
  return { ok: true };
}
