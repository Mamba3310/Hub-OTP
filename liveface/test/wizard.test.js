import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WIZARD_VERSION, WIZARD_STEPS, QUICK_FACES, QUICK_VOICES, QUICK_BACKGROUNDS, shouldShowWizard, clampWizardStep,
  nextWizardStep, prevWizardStep, wizardStepIndex, isLastWizardStep, wizardChecklist, wizardReadyCount, wizardSummary,
} from '../public/wizard.js';
import { VOICE_PRESETS, allVoices } from '../public/voicemod.js';
import { BACKDROPS } from '../public/backdrop.js';

test('wizard has four ordered steps, each with a title and blurb', () => {
  assert.deepEqual(WIZARD_STEPS.map((s) => s.id), ['camera', 'face', 'style', 'output']);
  for (const s of WIZARD_STEPS) {
    assert.ok(s.title.length > 3, 'title for ' + s.id);
    assert.ok(s.blurb.length > 10, 'blurb for ' + s.id);
  }
});

test('wizard shows only until the current version is completed, then stays closed', () => {
  assert.equal(shouldShowWizard(undefined), true);
  assert.equal(shouldShowWizard({}), true);
  assert.equal(shouldShowWizard({ wizardVersion: WIZARD_VERSION - 1 }), true);
  assert.equal(shouldShowWizard({ wizardVersion: WIZARD_VERSION }), false);
  assert.equal(shouldShowWizard({ wizardVersion: '1' }), false, 'saved strings still count');
});

test('step navigation clamps at both ends', () => {
  assert.equal(clampWizardStep(-3), 0);
  assert.equal(clampWizardStep(99), WIZARD_STEPS.length - 1);
  assert.equal(clampWizardStep('2'), 2);
  assert.equal(clampWizardStep('junk'), 0);
  assert.equal(nextWizardStep(0), 1);
  assert.equal(nextWizardStep(WIZARD_STEPS.length - 1), WIZARD_STEPS.length - 1);
  assert.equal(prevWizardStep(0), 0);
  assert.equal(prevWizardStep(2), 1);
  assert.equal(wizardStepIndex('style'), 2);
  assert.equal(wizardStepIndex('nope'), -1);
  assert.equal(isLastWizardStep(3), true);
  assert.equal(isLastWizardStep(2), false);
});

test('checklist, ready count and summary reflect live stage state', () => {
  const partial = { cameraOn: true, modelReady: true, faceId: 'preset2', voiceId: 'natural' };
  const list = wizardChecklist(partial);
  assert.deepEqual(list.map((i) => i.id), ['camera', 'model', 'face', 'voice', 'bg']);
  assert.deepEqual(list.map((i) => i.ok), [true, true, true, true, false]);
  assert.equal(wizardReadyCount(partial), 4);
  assert.equal(wizardReadyCount({}), 0);
  assert.equal(wizardSummary({ faceName: 'Mei', voiceName: 'Valley Girl', bgName: 'Sunset' }), 'Mei · Valley Girl · Sunset');
  assert.equal(wizardSummary({}), 'Nothing picked yet');
  assert.equal(wizardSummary({ faceName: 'Mei', bgName: 'Green screen' }), 'Mei · Green screen');
});

test('quick picks point at real faces, voices and backdrops', () => {
  const faceIds = new Set(Array.from({ length: 30 }, (_, i) => 'preset' + (i + 1)));
  for (const id of QUICK_FACES) assert.ok(faceIds.has(id), 'unknown face ' + id);
  const voices = new Set(allVoices([]).map((v) => v.id));
  for (const id of QUICK_VOICES) assert.ok(voices.has(id), 'unknown voice ' + id);
  const bgs = new Set(BACKDROPS.map((b) => b.id));
  for (const id of QUICK_BACKGROUNDS) assert.ok(bgs.has(id), 'unknown backdrop ' + id);
  assert.ok(VOICE_PRESETS.length >= QUICK_VOICES.length);
});
