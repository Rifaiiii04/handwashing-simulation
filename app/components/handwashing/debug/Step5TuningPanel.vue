<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { HandwashingSequenceController } from '~/lib/handwashing/controllers/HandwashingSequenceController'
import {
  exportCompactRubThumbsTuning,
  importRubThumbsTuning,
  resetRubThumbsSide,
  resetRubThumbsTuning,
  rubThumbsLiveTuning,
  STEP5_FINGER_KEYS,
  type Step5FingerKey,
  type Step5Side,
} from '~/lib/handwashing/poses/rubThumbsTuning'

const props = defineProps<{
  controller: HandwashingSequenceController
  isOpen: boolean
  orbitEnabled: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'update:orbitEnabled', value: boolean): void
  (e: 'focusHands'): void
  (e: 'resetOrbit'): void
}>()

const controller = props.controller
const state = controller.state
const activeTurn = ref<Step5Side>('right')
const sectionTab = ref<'placement' | 'right' | 'left' | 'json'>('right')
const expandedFingerDetails = ref<Partial<Record<Step5FingerKey, boolean>>>({})
const jsonText = ref('')
const feedback = ref('')
const feedbackError = ref(false)
const hideFoam = ref(true)
const storageKey = 'bapelkes-step5-tuning-v4'

const fingerLabels: Record<Step5FingerKey, string> = {
  thumb: 'Jempol',
  index: 'Telunjuk',
  middle: 'Jari Tengah',
  ring: 'Jari Manis',
  pinky: 'Kelingking',
}

const thumbJointLabels = ['Pangkal (CMC)', 'Tengah (MCP)', 'Ujung (IP)'] as const
const fingerJointLabels = ['Metakarpal', 'Pangkal (MCP)', 'Tengah (PIP)', 'Ujung (DIP)'] as const

const currentSideTuning = computed(() => rubThumbsLiveTuning[activeTurn.value])
const currentHandDelta = computed(() =>
  sectionTab.value === 'right' || sectionTab.value === 'left'
    ? currentSideTuning.value.hands[sectionTab.value]
    : null,
)

function notify(message: string, isError = false) {
  feedback.value = message
  feedbackError.value = isError
}

function applyLiveToScene() {
  controller.markPoseDirty()
  saveToLocalSilent()
}

function saveToLocalSilent() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(exportCompactRubThumbsTuning()))
  } catch {
    // Ignore storage quota / private mode restrictions.
  }
}

function goToTurn(side: Step5Side) {
  activeTurn.value = side
  if (state.stageId !== 'rubThumbs') {
    controller.goToStage('rubThumbs', false)
  }
  controller.pause()
  controller.seek(side === 'right' ? 0.28 : 0.78)
  applyLiveToScene()
}

function seekStage(percent: number) {
  if (state.stageId !== 'rubThumbs') {
    controller.goToStage('rubThumbs', false)
  }
  controller.pause()
  const clamped = Math.min(100, Math.max(0, percent))
  controller.seek(clamped / 100)
  if (clamped < 48) activeTurn.value = 'right'
  else if (clamped > 55) activeTurn.value = 'left'
  applyLiveToScene()
}

function onSeekInput(event: Event) {
  const val = Number((event.target as HTMLInputElement).value)
  if (Number.isFinite(val)) seekStage(val)
}

function handRoleLabel(handSide: Step5Side): string {
  return handSide === activeTurn.value ? 'Menggosok / Mengepal' : 'Penerima / Terbuka'
}

function resetFinger(finger: Step5FingerKey) {
  const hand = currentHandDelta.value
  if (!hand) return
  const target = hand.fingers[finger]
  target.curl = 0
  target.spread = 0
  target.twist = 0
  for (let i = 0; i < 4; i++) {
    target.joints[i] = 0
    target.jointSpreads[i] = 0
    target.jointTwists[i] = 0
  }
  applyLiveToScene()
  notify(`Nilai ${fingerLabels[finger]} direset ke 0.`)
}

function resetCurrentTurn() {
  resetRubThumbsSide(activeTurn.value)
  applyLiveToScene()
  notify(`Giliran ${activeTurn.value === 'right' ? 'Kanan' : 'Kiri'} dikembalikan ke default.`)
}

function resetAll() {
  resetRubThumbsTuning()
  applyLiveToScene()
  try {
    localStorage.removeItem(storageKey)
  } catch {
    // Ignore storage errors.
  }
  notify('Semua nilai Langkah 5 dikembalikan ke default.')
}

function refreshJsonText() {
  jsonText.value = JSON.stringify(exportCompactRubThumbsTuning(), null, 2)
}

async function copyJson() {
  refreshJsonText()
  sectionTab.value = 'json'
  try {
    await navigator.clipboard.writeText(jsonText.value)
    notify('JSON berhasil disalin! Silakan paste langsung ke chat.')
  } catch {
    notify('Teks JSON siap di bawah — silakan blok lalu Ctrl+C.', false)
  }
}

function applyJsonText() {
  try {
    const parsed = JSON.parse(jsonText.value)
    const res = importRubThumbsTuning(parsed)
    if (!res.ok) {
      notify(res.error ?? 'Format JSON tidak valid.', true)
      return
    }
    applyLiveToScene()
    notify('JSON berhasil diterapkan ke pose 3D.')
  } catch (err) {
    notify(err instanceof Error ? err.message : 'JSON gagal dibaca.', true)
  }
}

function syncFoamDebug() {
  controller.debug.enabled = props.isOpen && hideFoam.value
  controller.debug.hideFoam = props.isOpen && hideFoam.value
  controller.markPoseDirty()
}

watch(
  () => props.isOpen,
  (open) => {
    syncFoamDebug()
    if (open) {
      goToTurn(activeTurn.value)
      refreshJsonText()
    }
  },
)

watch(hideFoam, syncFoamDebug)

watch(
  rubThumbsLiveTuning,
  () => {
    applyLiveToScene()
    if (sectionTab.value === 'json') refreshJsonText()
  },
  { deep: true },
)

onMounted(() => {
  try {
    const saved = localStorage.getItem(storageKey)
    if (saved) {
      importRubThumbsTuning(JSON.parse(saved))
    }
  } catch {
    // Ignore invalid stored calibration.
  }
  if (props.isOpen) {
    syncFoamDebug()
    goToTurn(activeTurn.value)
    refreshJsonText()
  }
})

onUnmounted(() => {
  controller.debug.hideFoam = false
  controller.debug.enabled = false
  controller.markPoseDirty()
})
</script>

<template>
  <aside
    v-if="isOpen"
    class="step5-panel fixed right-3 top-16 z-40 flex w-[380px] max-w-[calc(100vw-24px)] flex-col rounded-2xl border border-slate-700/80 bg-slate-950/92 text-xs text-slate-100 shadow-2xl backdrop-blur-md"
    style="max-height: calc(100dvh - 195px)"
    aria-label="Alat Atur Pose Langkah 5"
  >
    <!-- Header -->
    <div class="flex items-center justify-between border-b border-slate-800 px-3.5 py-2.5">
      <div>
        <h2 class="text-sm font-bold text-teal-300">Atur Pose Langkah 5</h2>
        <p class="text-[11px] text-slate-400">Geser slider lalu salin JSON ke chat</p>
      </div>
      <div class="flex items-center gap-2">
        <label class="flex cursor-pointer items-center gap-1 text-[11px] text-slate-300">
          <input v-model="hideFoam" type="checkbox" class="accent-teal-400" />
          Tanpa busa
        </label>
        <button
          type="button"
          class="rounded-lg border border-slate-700 px-2 py-1 text-[11px] text-slate-300 hover:border-slate-500 hover:text-white"
          @click="emit('close')"
        >
          Tutup
        </button>
      </div>
    </div>

    <!-- Playback & Turn Selector -->
    <div class="space-y-2 border-b border-slate-800 px-3.5 py-2.5">
      <div class="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          class="rounded-lg border px-2 py-1.5 font-semibold transition"
          :class="
            activeTurn === 'right'
              ? 'border-teal-400 bg-teal-600/30 text-teal-200'
              : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'
          "
          @click="goToTurn('right')"
        >
          1. Giliran Kanan (28%)
        </button>
        <button
          type="button"
          class="rounded-lg border px-2 py-1.5 font-semibold transition"
          :class="
            activeTurn === 'left'
              ? 'border-teal-400 bg-teal-600/30 text-teal-200'
              : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'
          "
          @click="goToTurn('left')"
        >
          2. Giliran Kiri (78%)
        </button>
      </div>

      <div class="flex items-center gap-2">
        <button
          type="button"
          class="rounded-md bg-slate-800 px-2.5 py-1 font-medium text-slate-200 hover:bg-slate-700"
          @click="controller.togglePlay()"
        >
          {{ state.isPlaying ? 'Jeda' : 'Putar' }}
        </button>
        <input
          type="range"
          min="0"
          max="100"
          step="1"
          class="h-1.5 flex-1 accent-teal-400"
          :value="Math.round(state.stageProgress * 100)"
          aria-label="Progres Langkah 5"
          @input="onSeekInput"
        />
        <span class="w-10 text-right font-mono text-[11px] text-slate-300">
          {{ Math.round(state.stageProgress * 100) }}%
        </span>
      </div>

      <!-- Orbit Camera Controls -->
      <div class="space-y-1 rounded-xl border border-slate-800 bg-slate-900/80 px-2.5 py-2">
        <div class="flex items-center justify-between gap-1.5">
          <label class="flex cursor-pointer items-center gap-1.5 font-medium text-slate-200">
            <input
              type="checkbox"
              class="accent-teal-400"
              :checked="orbitEnabled"
              @change="emit('update:orbitEnabled', ($event.target as HTMLInputElement).checked)"
            />
            Kamera Orbit (360°)
          </label>
          <div v-if="orbitEnabled" class="flex items-center gap-1">
            <button
              type="button"
              class="rounded bg-teal-700/80 px-2 py-0.5 text-[10px] font-semibold text-teal-100 hover:bg-teal-600"
              title="Zoom dekat ke jari"
              @click="emit('focusHands')"
            >
              Fokus Jari
            </button>
            <button
              type="button"
              class="rounded bg-slate-800 px-2 py-0.5 text-[10px] text-slate-200 hover:bg-slate-700"
              title="Kembalikan kamera orbit ke posisi depan"
              @click="emit('resetOrbit')"
            >
              Reset Kamera
            </button>
          </div>
        </div>
        <p v-if="orbitEnabled" class="text-[10px] text-slate-400">
          Drag kiri: putar · Drag kanan: geser · Scroll: zoom
        </p>
      </div>
    </div>

    <!-- Section Tabs -->
    <div class="grid grid-cols-4 gap-1 border-b border-slate-800 px-3.5 py-2">
      <button
        type="button"
        class="rounded-lg px-1.5 py-1.5 font-medium transition"
        :class="sectionTab === 'right' ? 'bg-teal-600 text-white' : 'bg-slate-900 text-slate-300 hover:bg-slate-800'"
        @click="sectionTab = 'right'"
      >
        Kanan
      </button>
      <button
        type="button"
        class="rounded-lg px-1.5 py-1.5 font-medium transition"
        :class="sectionTab === 'left' ? 'bg-teal-600 text-white' : 'bg-slate-900 text-slate-300 hover:bg-slate-800'"
        @click="sectionTab = 'left'"
      >
        Kiri
      </button>
      <button
        type="button"
        class="rounded-lg px-1.5 py-1.5 font-medium transition"
        :class="sectionTab === 'placement' ? 'bg-teal-600 text-white' : 'bg-slate-900 text-slate-300 hover:bg-slate-800'"
        @click="sectionTab = 'placement'"
      >
        Pasangan
      </button>
      <button
        type="button"
        class="rounded-lg px-1.5 py-1.5 font-medium transition"
        :class="sectionTab === 'json' ? 'bg-teal-600 text-white' : 'bg-slate-900 text-slate-300 hover:bg-slate-800'"
        @click="sectionTab = 'json'; refreshJsonText()"
      >
        JSON
      </button>
    </div>

    <!-- Scrollable Body -->
    <div class="flex-1 space-y-3 overflow-y-auto px-3.5 py-3">
      <!-- Placement Tab (Whole Pair Rigidly) -->
      <template v-if="sectionTab === 'placement'">
        <p class="text-[11px] leading-relaxed text-slate-400">
          Memutar dan menggeser <strong>kedua tangan bersamaan</strong> untuk giliran
          <strong>{{ activeTurn === 'right' ? 'Kanan' : 'Kiri' }}</strong> tanpa mengubah posisi jari relatif.
        </p>

        <div class="space-y-2 rounded-xl border border-slate-800 bg-slate-900/70 p-2.5">
          <p class="font-semibold text-teal-200">Rotasi Pasangan (derajat)</p>
          <div
            v-for="item in [
              { key: 'pitch', label: 'Pitch (X)' },
              { key: 'yaw', label: 'Yaw (Y)' },
              { key: 'roll', label: 'Roll (Z)' },
            ] as const"
            :key="item.key"
            class="flex items-center gap-2"
          >
            <span class="w-16 text-slate-300">{{ item.label }}</span>
            <input
              v-model.number="currentSideTuning.placement[item.key]"
              type="range"
              min="-180"
              max="180"
              step="1"
              class="h-1.5 flex-1 accent-teal-400"
            />
            <input
              v-model.number="currentSideTuning.placement[item.key]"
              type="number"
              step="1"
              class="tune-num w-14"
            />
          </div>
        </div>

        <div class="space-y-2 rounded-xl border border-slate-800 bg-slate-900/70 p-2.5">
          <p class="font-semibold text-teal-200">Posisi Pasangan (scene unit)</p>
          <div
            v-for="item in [
              { key: 'x', label: 'Kiri/Kanan X' },
              { key: 'y', label: 'Atas/Bawah Y' },
              { key: 'z', label: 'Maju/Mundur Z' },
            ] as const"
            :key="item.key"
            class="flex items-center gap-2"
          >
            <span class="w-24 text-slate-300">{{ item.label }}</span>
            <input
              v-model.number="currentSideTuning.placement[item.key]"
              type="range"
              min="-0.4"
              max="0.4"
              step="0.005"
              class="h-1.5 flex-1 accent-teal-400"
            />
            <input
              v-model.number="currentSideTuning.placement[item.key]"
              type="number"
              step="0.005"
              class="tune-num w-16"
            />
          </div>
        </div>
      </template>

      <!-- Individual Hand & All 5 Fingers -->
      <template v-else-if="currentHandDelta && (sectionTab === 'right' || sectionTab === 'left')">
        <div class="flex items-center justify-between rounded-lg bg-slate-900 px-2.5 py-1.5">
          <span class="font-semibold text-teal-200">
            Tangan {{ sectionTab === 'right' ? 'Kanan' : 'Kiri' }}
          </span>
          <span class="rounded bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300">
            {{ handRoleLabel(sectionTab) }}
          </span>
        </div>

        <!-- Hand Root Offset & Rotation -->
        <div class="space-y-2 rounded-xl border border-slate-800 bg-slate-900/70 p-2.5">
          <p class="font-semibold text-slate-200">Pergelangan & Orientasi Tangan</p>
          <div
            v-for="item in [
              { key: 'offsetX', label: 'Geser X', min: -0.5, max: 0.5, step: 0.002 },
              { key: 'offsetY', label: 'Geser Y', min: -0.5, max: 0.5, step: 0.002 },
              { key: 'offsetZ', label: 'Geser Z', min: -0.5, max: 0.5, step: 0.002 },
              { key: 'pitch', label: 'Pitch (°)', min: -180, max: 180, step: 1 },
              { key: 'yaw', label: 'Yaw (°)', min: -180, max: 180, step: 1 },
              { key: 'roll', label: 'Roll (°)', min: -180, max: 180, step: 1 },
            ] as const"
            :key="item.key"
            class="flex items-center gap-2"
          >
            <span class="w-16 text-slate-300">{{ item.label }}</span>
            <input
              v-model.number="currentHandDelta[item.key]"
              type="range"
              :min="item.min"
              :max="item.max"
              :step="item.step"
              class="h-1.5 flex-1 accent-teal-400"
            />
            <input
              v-model.number="currentHandDelta[item.key]"
              type="number"
              :step="item.step"
              class="tune-num w-14"
            />
          </div>
        </div>

        <!-- All 5 Fingers -->
        <div
          v-for="fingerKey in STEP5_FINGER_KEYS"
          :key="fingerKey"
          class="space-y-2 rounded-xl border border-slate-800 bg-slate-900/70 p-2.5"
        >
          <div class="flex items-center justify-between">
            <span class="font-semibold text-teal-200">{{ fingerLabels[fingerKey] }}</span>
            <div class="flex items-center gap-1.5">
              <button
                type="button"
                class="rounded bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300 hover:bg-slate-700"
                @click="expandedFingerDetails[fingerKey] = !expandedFingerDetails[fingerKey]"
              >
                {{ expandedFingerDetails[fingerKey] ? 'Tutup Sendi' : 'Detail Sendi' }}
              </button>
              <button
                type="button"
                class="rounded bg-slate-800 px-2 py-0.5 text-[10px] text-amber-200 hover:bg-slate-700"
                @click="resetFinger(fingerKey)"
              >
                0
              </button>
            </div>
          </div>

          <div
            v-for="ctrl in [
              { key: 'curl', label: 'Tekuk', min: -90, max: 90 },
              { key: 'spread', label: 'Lebar', min: -60, max: 60 },
              { key: 'twist', label: 'Putar', min: -60, max: 60 },
            ] as const"
            :key="ctrl.key"
            class="flex items-center gap-2"
          >
            <span class="w-12 text-slate-300">{{ ctrl.label }}</span>
            <input
              v-model.number="currentHandDelta.fingers[fingerKey][ctrl.key]"
              type="range"
              :min="ctrl.min"
              :max="ctrl.max"
              step="1"
              class="h-1.5 flex-1 accent-teal-400"
            />
            <input
              v-model.number="currentHandDelta.fingers[fingerKey][ctrl.key]"
              type="number"
              step="1"
              class="tune-num w-14"
            />
          </div>

          <!-- Per-Joint Detail -->
          <div
            v-if="expandedFingerDetails[fingerKey]"
            class="mt-2 space-y-2 border-t border-slate-800 pt-2"
          >
            <div
              v-for="(jLabel, jIndex) in (fingerKey === 'thumb' ? thumbJointLabels : fingerJointLabels)"
              :key="jLabel"
              class="space-y-1 rounded-lg bg-slate-950/60 p-2"
            >
              <p class="text-[10px] font-semibold text-slate-300">{{ jLabel }}</p>
              <div class="grid grid-cols-3 gap-1">
                <label class="text-[10px] text-slate-400">
                  Tekuk
                  <input
                    v-model.number="currentHandDelta.fingers[fingerKey].joints[jIndex]"
                    type="number"
                    step="1"
                    class="tune-num mt-0.5 w-full"
                  />
                </label>
                <label class="text-[10px] text-slate-400">
                  Lebar
                  <input
                    v-model.number="currentHandDelta.fingers[fingerKey].jointSpreads[jIndex]"
                    type="number"
                    step="1"
                    class="tune-num mt-0.5 w-full"
                  />
                </label>
                <label class="text-[10px] text-slate-400">
                  Putar
                  <input
                    v-model.number="currentHandDelta.fingers[fingerKey].jointTwists[jIndex]"
                    type="number"
                    step="1"
                    class="tune-num mt-0.5 w-full"
                  />
                </label>
              </div>
            </div>
          </div>
        </div>
      </template>

      <!-- JSON Export / Import Tab -->
      <template v-else>
        <p class="text-[11px] leading-relaxed text-slate-400">
          Klik <strong>Salin Nilai JSON</strong> di bawah, lalu tempel (paste) ke chat agar dijadikan nilai default permanen.
        </p>
        <textarea
          v-model="jsonText"
          class="h-56 w-full resize-y rounded-lg border border-slate-700 bg-slate-900 p-2 font-mono text-[11px] text-slate-100"
          spellcheck="false"
        />
        <div class="flex gap-2">
          <button
            type="button"
            class="flex-1 rounded-lg border border-slate-700 bg-slate-800 py-1.5 font-medium text-slate-200 hover:border-slate-500"
            @click="refreshJsonText"
          >
            Perbarui JSON
          </button>
          <button
            type="button"
            class="flex-1 rounded-lg bg-sky-700 py-1.5 font-medium text-white hover:bg-sky-600"
            @click="applyJsonText"
          >
            Terapkan JSON
          </button>
        </div>
      </template>
    </div>

    <!-- Footer Actions -->
    <div class="space-y-2 border-t border-slate-800 px-3.5 py-2.5">
      <div class="flex gap-2">
        <button
          type="button"
          class="flex-1 rounded-xl bg-teal-600 py-2 font-bold text-white shadow hover:bg-teal-500"
          @click="copyJson"
        >
          Salin Nilai JSON
        </button>
        <button
          type="button"
          class="rounded-xl border border-slate-700 bg-slate-900 px-2.5 py-2 text-amber-200 hover:border-slate-500"
          title="Reset giliran yang sedang aktif"
          @click="resetCurrentTurn"
        >
          Reset Sisi
        </button>
        <button
          type="button"
          class="rounded-xl border border-slate-700 bg-slate-900 px-2.5 py-2 text-rose-300 hover:border-slate-500"
          title="Reset semua sisi"
          @click="resetAll"
        >
          Reset All
        </button>
      </div>
      <p
        v-if="feedback"
        role="status"
        class="text-[11px] leading-snug"
        :class="feedbackError ? 'text-amber-300' : 'text-emerald-300'"
      >
        {{ feedback }}
      </p>
    </div>
  </aside>
</template>

<style scoped>
.tune-num {
  border: 1px solid #334155;
  border-radius: 0.375rem;
  background: #0f172a;
  color: #f1f5f9;
  padding: 0.2rem 0.35rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  text-align: right;
}
.tune-num:focus {
  outline: 1.5px solid #2dd4bf;
  border-color: #2dd4bf;
}
</style>
