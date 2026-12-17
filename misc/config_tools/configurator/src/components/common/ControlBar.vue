<!-- SPDX-License-Identifier: BSD-3-Clause -->

<template>
  <nav class="navbar navbar-expand navbar-dark bg-navbar" data-tauri-drag-region="true">
    <div data-tauri-drag-region="true" class="container-fluid">
      <span class="navbar-brand">
        <img
          alt="ACRN"
          src="/src/assets/images/ACRN_Logo.svg"
          height="38"
          data-tauri-drag-region="true"
          class="d-inline-block align-self-center mx-3"
        />
        <text class="d-inline align-bottom logo-text" data-tauri-drag-region="true"
          >Configurator</text
        >
      </span>
      <div class="controlButtons d-flex justify-content-between align-items-center">
        <Icon v-if="supportsDevtools" @click="openDevtools" size="20px" color="white">
          <Cog />
        </Icon>
        <Icon @click="minus" size="20px" color="white">
          <Minus />
        </Icon>
        <Icon @click="maximize" size="20px" color="white">
          <WindowMaximizeRegular />
        </Icon>
        <Icon @click="close" size="20px" color="white">
          <Times />
        </Icon>
      </div>
    </div>
  </nav>
  <slot></slot>
</template>

<script>
import { Icon } from '@vicons/utils'
import { Minus, WindowMaximizeRegular, Times, Cog } from '@vicons/fa'

export default {
  name: 'ControlBar',
  components: { Icon, Minus, WindowMaximizeRegular, Times, Cog },
  computed: {
    supportsDevtools() {
      // Release packages must not expose the Web Inspector; keep the developer
      // tools button in debug builds only.
      return Boolean(this.$platform?.supportsDevtools)
    },
  },
  methods: {
    minus() {
      this.$platform.window.minimize()
    },
    maximize() {
      this.$platform.window.toggleMaximize()
    },
    close() {
      this.$platform.window.close()
    },
    openDevtools() {
      this.$platform.window.openDevtools()
    },
  },
}
</script>

<style scoped>
.navbar-expand {
  height: 80px;
}

.bg-navbar {
  height: 80px;
  background: #007b81;
  box-shadow: 0 2px 4px rgba(0, 0, 0, 0.15);
  -webkit-user-select: none;
  -webkit-app-region: drag;
}

.logo-text {
  cursor: default;
  font-family: Roboto;
  font-style: normal;
  font-weight: bold;
  font-size: 26px;
  line-height: 30px;
  letter-spacing: 0.04em;
  text-transform: uppercase;

  color: #9adfd1;
}

.controlButtons {
  margin-right: 30px;
  width: 9rem;
  filter: drop-shadow(3px 3px 2px rgb(0 0 0 / 0.4));
  /* WebView2 treats the drag-region subtree as a non-client caption area, so
     the window controls and their children must explicitly opt out. */
  -webkit-app-region: no-drag;
  app-region: no-drag;
}

.controlButtons * {
  -webkit-app-region: no-drag;
  app-region: no-drag;
}

.xicon:hover {
  opacity: 0.7;
}
</style>
