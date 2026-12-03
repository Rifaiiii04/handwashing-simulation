import { onScopeDispose, ref, watch } from 'vue'
import type { HandwashingStageConfig, HandwashingStageId } from '~/lib/handwashing/config/handwashingConfig'
import type { HandwashingSequenceController } from '~/lib/handwashing/controllers/HandwashingSequenceController'

type VoiceCue = { clip: string; text: string }

const cues: Partial<Record<HandwashingStageId, VoiceCue>> = {
  moveHandsToFaucet: { clip: 'persiapan', text: 'Siap? Yuk, kita mulai. Basahi kedua tangan.' },
  dispenseSoap: { clip: 'langkah1', text: 'Langkah pertama. Ambil sabun, lalu gosok kedua telapak tangan.' },
  rubBacksOfHands: { clip: 'langkah2', text: 'Langkah kedua. Yuk, gosok punggung tangan, lalu ganti sisi.' },
  interlaceFingers: { clip: 'langkah3', text: 'Langkah ketiga. Silangkan jari, lalu gosok sela-selanya.' },
  rubBacksOfFingers: { clip: 'langkah4', text: 'Langkah keempat. Kaitkan jari, lalu gosok ruasnya.' },
  rubThumbs: { clip: 'langkah5', text: 'Langkah kelima. Genggam ibu jari, lalu putar perlahan. Ganti sisi, ya.' },
  rubFingertips: { clip: 'langkah6', text: 'Langkah keenam. Kuncupkan ujung jari, lalu gosok memutar di telapak.' },
  rinseHands: { clip: 'bilas', text: 'Sekarang, bersihkan sisa sabun dengan air mengalir.' },
}

export function useHandwashingNarration(controller: HandwashingSequenceController, baseURL: string) {
  const audioDirectory = `${baseURL.replace(/\/$/, '')}/audio/handwashing/`
  const voiceEnabled = ref(false)
  const voiceMessage = ref('')
  let player: HTMLAudioElement | undefined
  let hasIntro = false
  let playRequest = 0
  let timeout: ReturnType<typeof setTimeout> | undefined

  function pauseAudio() {
    ++playRequest
    clearTimeout(timeout)
    player?.pause()
  }

  function clearIntro() {
    hasIntro = false
    pauseAudio()
    controller.setStageIntroHold(false)
    voiceMessage.value = ''
  }

  function handleFailure() {
    clearIntro()
    voiceEnabled.value = false
    voiceMessage.value = 'Suara belum bisa diputar. Tekan Panduan suara untuk mencoba lagi.'
    timeout = setTimeout(() => { voiceMessage.value = '' }, 7000)
  }

  function playAudio() {
    if (!player || !hasIntro) return
    const request = ++playRequest
    const failIfCurrent = () => {
      if (request === playRequest) handleFailure()
    }
    // A stalled media request must eventually release the gesture, too.
    clearTimeout(timeout)
    timeout = setTimeout(failIfCurrent, 15000)
    void player.play().catch(failIfCurrent)
  }

  function onStageEnter(stage: HandwashingStageConfig) {
    if (!voiceEnabled.value) return
    clearIntro()
    const cue = cues[stage.id]
    if (!cue || !player) return

    hasIntro = true
    controller.setStageIntroHold(true)
    voiceMessage.value = cue.text
    player.src = `${audioDirectory}${cue.clip}.mp3`
    if (controller.state.isPlaying) playAudio()
  }

  function toggleVoice(sectionStartIndex: number) {
    if (voiceEnabled.value) {
      voiceEnabled.value = false
      clearIntro()
      return
    }
    if (typeof Audio === 'undefined') {
      handleFailure()
      return
    }
    // Reuse the media element activated by this tap for subsequent stages on mobile.
    if (!player) {
      player = new Audio()
      player.onended = () => { if (hasIntro && player?.ended) clearIntro() }
      player.onerror = () => { if (hasIntro && player?.error) handleFailure() }
    }
    voiceEnabled.value = true
    const { stageId, isPlaying } = controller.state
    const entry = stageId === 'rinseHands' || stageId === 'finish' ? 'rinseHands' : sectionStartIndex
    controller.goToStage(entry, isPlaying)
  }

  watch(() => controller.state.isPlaying, (playing) => {
    if (!hasIntro) return
    if (playing) playAudio()
    else pauseAudio()
  }, { flush: 'sync' })

  onScopeDispose(() => {
    clearIntro()
    if (player) {
      player.onended = null
      player.onerror = null
      player.removeAttribute('src')
      player.load()
    }
  })

  return { voiceEnabled, voiceMessage, toggleVoice, onStageEnter }
}
