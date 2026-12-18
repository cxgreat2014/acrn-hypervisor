<!-- SPDX-License-Identifier: BSD-3-Clause -->

<template>
  <b-modal
    title="ACRN Configurator"
    ok-only
    no-fade
    :model-value="showModal"
    @update:model-value="$emit('update:showModal', $event)"
    @ok="overWrite"
  >
    <div class="picture">
      <img v-if="failed" src="/src-tauri/icons/Config_save_warningfail.png" />
      <img v-else src="/src-tauri/icons/Config_save_success.png" />
    </div>
    <div class="description">
      <p>{{ totalMsg }}</p>
    </div>
  </b-modal>
</template>

<script>
export default {
  name: 'SaveScenario',
  props: {
    totalMsg: {
      type: String,
    },
    // The result of the save. The text is not searched for it: a failure may
    // not contain the word "failed", and a folder name may.
    failed: {
      type: Boolean,
      default: false,
    },
    showModal: {
      type: Boolean,
      default: false,
    },
  },
  data() {
    return {
      variants: ['primary', 'secondary', 'success', 'warning', 'danger', 'info', 'light', 'dark'],
      headerBgVariant: 'dark',
      headerTextVariant: 'light',
      bodyBgVariant: 'light',
      bodyTextVariant: 'dark',
      footerBgVariant: 'warning',
      footerTextVariant: 'dark',
    }
  },
  methods: {
    overWrite() {
      this.$emit('update:showModal', false)
    },
  },
}
</script>

<style scoped>
.picture img {
  float: left;
  width: 100%;
  object-fit: scale-down;
}
.picture {
  width: 30%;
}
.description {
  float: right;
  width: 65%;
  white-space: pre-line;
  overflow-wrap: break-word;
}
</style>
