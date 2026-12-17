<!-- SPDX-License-Identifier: BSD-3-Clause -->

<template>
  <div
    class="engine-busy-overlay"
    :class="{ 'engine-busy-overlay-passive': !blocking }"
    role="status"
    aria-live="polite"
  >
    <div class="engine-busy-panel">
      <div class="spinner-border text-primary" aria-hidden="true"></div>
      <span class="engine-busy-message">{{ message }}</span>
    </div>
  </div>
</template>

<script>
// Shown while the engine worker runs a long operation. The page keeps
// rendering; a blocking overlay only stops pointer input to the editor.
export default {
  name: 'BusyOverlay',
  props: {
    message: { type: String, required: true },
    blocking: { type: Boolean, default: false },
  },
}
</script>

<style scoped>
.engine-busy-overlay {
  position: fixed;
  inset: 0;
  z-index: 1040;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(255, 255, 255, 0.45);
  cursor: progress;
}
.engine-busy-overlay-passive {
  pointer-events: none;
  background: rgba(255, 255, 255, 0.2);
}
.engine-busy-panel {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 1rem 1.5rem;
  border-radius: 0.5rem;
  background: #fff;
  box-shadow: 0 0.5rem 1.5rem rgba(0, 0, 0, 0.2);
}
</style>
