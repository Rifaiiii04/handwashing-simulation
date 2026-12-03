import assert from 'node:assert/strict';
import { effectScope } from 'vue';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url, { fsCache: false });
const { HandwashingSequenceController } = await jiti.import('../app/lib/handwashing/controllers/HandwashingSequenceController.ts');
const { HANDWASHING_SECTIONS } = await jiti.import('../app/lib/handwashing/config/handwashingStepsData.ts');
const sectionStarts = new Set(HANDWASHING_SECTIONS.map(section => section.startStageId));
const callbacks = {};
const controller = new HandwashingSequenceController({}, callbacks);
const introductions = [];
callbacks.onStageEnter = stage => {
  if (sectionStarts.has(stage.id) && controller.state.isPlaying) {
    introductions.push(stage.id);
    controller.setStageIntroHold(true);
  }
};

function verifyHold() {
  const { sequenceProgress } = controller.state;
  controller.update(0.05);
  assert.equal(controller.state.stageElapsed, 0);
  assert.equal(controller.state.stageProgress, 0);
  assert.equal(controller.state.sequenceProgress, sequenceProgress);
  assert.equal(controller.state.isPlaying, true);
}

controller.restart(true);
verifyHold();
controller.pause();
controller.setStageIntroHold(false);
controller.update(0.05);
assert.equal(controller.state.stageElapsed, 0, 'finishing an introduction while paused must not resume playback');

// Leave one millisecond before each transition to exercise frame/substep overflow.
for (const section of HANDWASHING_SECTIONS.slice(1)) {
  controller.goToStage(section.startStageIndex - 1, false);
  controller.seek(1 - 0.001 / controller.state.stageDuration);
  controller.play();
  controller.update(0.05);
  assert.equal(controller.state.stageId, section.startStageId);
  verifyHold();
  controller.setStageIntroHold(false);
  controller.update(0.02);
  assert.ok(Math.abs(controller.state.stageElapsed - 0.02) < 1e-9, 'intro time is discarded');
}
assert.deepEqual(introductions, [...sectionStarts]);

controller.pause();
controller.goToStage('rubThumbs', true);
verifyHold();
controller.goToStage('rubThumbs', true);
verifyHold();
controller.restart(true);
verifyHold();
assert.deepEqual(introductions.slice(-3), ['rubThumbs', 'rubThumbs', 'moveHandsToFaucet']);
controller.goToStage('wetHands', true);
controller.update(0.02);
assert.ok(controller.state.stageElapsed > 0, 'a jump clears the previous hold');
controller.dispose();
console.log('PASS: introductions hold at every section boundary and respect pause, release, restart and navigation.');

const { useHandwashingNarration } = await jiti.import('../app/composables/useHandwashingNarration.ts');
const media = [];
class TestAudio {
  src = '';
  paused = true;
  ended = false;
  requests = [];
  constructor() { media.push(this); }
  play() {
    this.paused = false;
    this.ended = false;
    return new Promise((resolve, reject) => this.requests.push({ resolve, reject }));
  }
  pause() { this.paused = true; }
  finish() {
    this.ended = true;
    this.paused = true;
    this.onended();
  }
  removeAttribute() { this.src = ''; }
  load() {}
}
globalThis.Audio = TestAudio;
const voiceCallbacks = {};
const guided = new HandwashingSequenceController({}, voiceCallbacks);
const scope = effectScope();
const narration = scope.run(() => useHandwashingNarration(guided, '/pelatihan/'));
voiceCallbacks.onStageEnter = narration.onStageEnter;
guided.restart(true);
assert.equal(media.length, 0, 'silent playback must not fetch audio before opt-in');
narration.toggleVoice(0);
const [player] = media;
assert.match(player.src, /^\/pelatihan\/audio\/handwashing\/persiapan\.mp3$/);
const canceledRequest = player.requests.at(-1);
guided.pause();
assert.ok(player.paused);
assert.ok(narration.voiceMessage.value.includes('Siap?'));
guided.play();
assert.equal(player.paused, false);
guided.goToStage('rubThumbs', true);
canceledRequest.reject(new Error('interrupted'));
await Promise.resolve();
assert.equal(narration.voiceEnabled.value, true, 'stale play rejection must not cancel the new introduction');
assert.ok(narration.voiceMessage.value.startsWith('Langkah kelima.'));
guided.update(0.05);
assert.equal(guided.state.stageElapsed, 0);
player.finish();
guided.update(0.05);
assert.ok(guided.state.stageElapsed > 0);
assert.equal(narration.voiceMessage.value, '');

guided.goToStage('rinseHands', true);
assert.ok(player.src.endsWith('/bilas.mp3'));
player.requests.at(-1).reject(new Error('media blocked'));
await Promise.resolve();
assert.equal(narration.voiceEnabled.value, false);
assert.match(narration.voiceMessage.value, /mencoba lagi/);
guided.update(0.05);
assert.ok(guided.state.stageElapsed > 0, 'audio errors must release the animation');
guided.pause();
narration.toggleVoice(8);
assert.ok(player.paused, 'enabling while paused must wait for Play');
assert.ok(narration.voiceMessage.value.includes('air mengalir'));
guided.play();
narration.toggleVoice(8);
assert.ok(player.paused);
assert.equal(narration.voiceMessage.value, '');
assert.equal(media.length, 1, 'use the same user-activated audio element for all clips');
scope.stop();
assert.equal(player.onended, null);
assert.equal(player.src, '');
guided.dispose();
console.log('PASS: audio opt-in, cues, pause/resume, stale requests, mute, media errors, retries and disposal.');
