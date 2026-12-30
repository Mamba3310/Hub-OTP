// First-run setup guide: step order, checklist and the quick picks shown in the wizard.
export const WIZARD_VERSION = 1;

export const WIZARD_STEPS = [
  { id: 'camera', title: 'Start your camera', blurb: 'Camera and mic stay on this computer. Allow both when the browser asks.' },
  { id: 'face', title: 'Pick the face', blurb: 'Your head turns, blinks and expressions drive the swap in real time.' },
  { id: 'style', title: 'Voice and background', blurb: 'Pick a voice and a room. You can change both later in Voice and Output.' },
  { id: 'output', title: 'Send it to the call', blurb: 'OBS Virtual Camera, a browser tab share, or record a clip to send.' },
];

export const QUICK_FACES = ['preset2', 'preset7', 'preset12', 'preset16', 'preset21', 'preset27'];
export const QUICK_VOICES = ['natural', 'feminine', 'deep', 'us-f-valley', 'us-f-anchor', 'us-m-brooklyn', 'baritone', 'robot'];
export const QUICK_BACKGROUNDS = ['camera', 'blur', 'green', 'sunset', 'of-startup', 'pb-cafe'];

export function shouldShowWizard(saved) {
  return !saved || Number(saved.wizardVersion) !== WIZARD_VERSION;
}

export function clampWizardStep(step) {
  const n = Math.round(Number(step) || 0);
  return Math.min(WIZARD_STEPS.length - 1, Math.max(0, n));
}

export function nextWizardStep(step) { return Math.min(WIZARD_STEPS.length - 1, clampWizardStep(step) + 1); }
export function prevWizardStep(step) { return Math.max(0, clampWizardStep(step) - 1); }
export function wizardStepIndex(id) { return WIZARD_STEPS.findIndex((s) => s.id === id); }
export function isLastWizardStep(step) { return clampWizardStep(step) === WIZARD_STEPS.length - 1; }

export function wizardChecklist(s = {}) {
  return [
    { id: 'camera', label: 'Camera', ok: !!s.cameraOn },
    { id: 'model', label: 'Face model', ok: !!s.modelReady },
    { id: 'face', label: 'Face', ok: !!s.faceId, value: s.faceName || '' },
    { id: 'voice', label: 'Voice', ok: !!s.voiceId, value: s.voiceName || '' },
    { id: 'bg', label: 'Room', ok: !!s.bg, value: s.bgName || '' },
  ];
}

export function wizardReadyCount(s = {}) {
  return wizardChecklist(s).filter((i) => i.ok).length;
}

export function wizardSummary(s = {}) {
  const parts = [s.faceName, s.voiceName, s.bgName].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'Nothing picked yet';
}
