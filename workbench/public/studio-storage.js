'use strict';

const studioInitial = /* STUDIO_INITIAL_STATE */ { revision: null, state: null };
let studioRevision = studioInitial.revision;
let studioPending = null;
let studioWriting = false;
let studioSaveError = '';

function reportStudioSaveError(message) {
  if (message !== studioSaveError) toast(message);
  studioSaveError = message;
}

function persistStudio(state) {
  studioPending = JSON.stringify(state);
  void flushStudio();
}

async function flushStudio() {
  if (studioWriting || studioPending === null) return;
  studioWriting = true;
  const snapshot = studioPending;
  try {
    const response = await fetch('/api/studio', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: studioRevision, state: JSON.parse(snapshot) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || '草稿保存失败');
    studioRevision = result.revision;
    studioSaveError = '';
    if (studioPending === snapshot) studioPending = null;
  } catch (error) {
    reportStudioSaveError(error.message);
  } finally {
    studioWriting = false;
    if (studioPending !== null && studioPending !== snapshot && !studioSaveError) void flushStudio();
  }
}

async function waitForStudioSave() {
  while (studioWriting || studioPending !== null) {
    if (studioSaveError && !studioWriting) throw new Error(studioSaveError);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

window.addEventListener('online', flushStudio);
window.addEventListener('beforeunload', (event) => {
  if (studioPending !== null || studioWriting) event.preventDefault();
});
