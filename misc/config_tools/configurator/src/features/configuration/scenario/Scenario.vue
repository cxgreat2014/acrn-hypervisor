<!-- SPDX-License-Identifier: BSD-3-Clause -->

<template>
  <div class="px-3 py-2 row">
    <div class="border-end-sm py-1 col-sm">
      <div class="py-4 text-center">
        <OverwriteMessage
          v-model:show-modal="showOverwriteMessage"
          :usingWorkingFolder="WorkingFolder"
          @overWrite="overWriteScenario"
        />
        <NewScenario v-model:show-modal="showCreateScenario" @newScenario="newScenario" />
        <button type="button" class="btn btn-primary btn-lg" @click="checkAndCreateScenario">
          Create Scenario…
        </button>
      </div>
    </div>
    <div class="py-1 ps-sm-5 col-sm">
      <form class="">
        <b class="d-block pb-3" style="letter-spacing: -0.29px">Recently used scenarios:</b>
        <table>
          <tbody>
            <tr>
              <td>
                <select class="d-inline form-select" v-model="currentSelectedScenario">
                  <option :value="his" v-for="his in scenarioHistory" :key="his">
                    {{ his }}
                  </option></select
                ><input type="file" style="display: none" />
              </td>
              <td>
                <a
                  class="ps-3 text-nowrap"
                  style="cursor: pointer"
                  @click="openScenarioFileSelectDialog"
                >
                  Browse for scenario file…
                </a>
              </td>
            </tr>
            <tr>
              <td>
                <div class="py-4 text-right">
                  <button
                    type="button"
                    class="wel-btn btn btn-primary btn-lg"
                    @click="checkAndLoadScenario(false)"
                  >
                    Import Scenario
                  </button>
                </div>
              </td>
              <td></td>
            </tr>
          </tbody>
        </table>
      </form>
    </div>
  </div>
</template>

<script>
import OverwriteMessage from './OverwriteMessage'
import NewScenario from './NewScenario.vue'
import _ from 'lodash'
import { mapStores } from 'pinia'
import { useScenarioStore } from '../../../stores/scenario'
import { useWorkspaceStore } from '../../../stores/workspace'

export default {
  name: 'Scenario',
  components: { NewScenario, OverwriteMessage },
  emits: ['scenarioUpdate'],
  data() {
    return {
      clickedButton: '',
      currentSelectedScenario: '',
      showCreateScenario: false,
      showOverwriteMessage: false,
    }
  },
  props: {
    WorkingFolder: {
      type: String,
    },
    scenario: {
      type: Object,
    },
  },
  computed: {
    ...mapStores(useScenarioStore, useWorkspaceStore),
    scenarioHistory() {
      return this.workspaceStore.scenarioHistory
    },
  },
  mounted() {
    //get init scenario if it exist, add to history
    this.getExistScenarioPath().then(async (filePath) => {
      if (filePath.length > 0) {
        try {
          await this.workspaceStore.addHistory('Scenario', filePath)
        } catch (historyError) {
          // A damaged config.json disables history writes. Auto-load must
          // still work with the history already held in memory.
          console.warn(`Scenario path could not be saved to history: ${historyError}`)
        }
        await this.getScenarioHistory()
        if (_.isEmpty(this.scenario)) {
          this.loadScenario(true)
        }
      }
    })
    this.getScenarioHistory()
  },
  beforeUnmount() {
    this.scenarioStore.invalidate()
    this.workspaceStore.invalidate('Scenario')
  },

  methods: {
    checkAndCreateScenario() {
      this.clickedButton = 'createScenario'
      if (!_.isEmpty(this.scenario)) {
        this.showOverwriteMessage = true
      } else this.showCreateScenario = true
    },
    newScenario(data) {
      this.scenarioStore.invalidate()
      this.$emit('scenarioUpdate', data)
    },
    checkAndLoadScenario(auto = false) {
      this.clickedButton = 'loadScenario'
      if (!_.isEmpty(this.scenario)) {
        this.showOverwriteMessage = true
      } else this.loadScenario(auto)
    },
    overWriteScenario(auto = false) {
      if (this.clickedButton === 'createScenario') {
        this.showCreateScenario = true
      }
      if (this.clickedButton === 'loadScenario') {
        this.loadScenario(auto)
      }
    },
    loadScenario(auto) {
      const scenarioPath = this.currentSelectedScenario
      if (scenarioPath.length === 0) {
        return Promise.resolve()
      }
      return this.scenarioStore
        .loadFromFile(scenarioPath, () => scenarioPath === this.currentSelectedScenario)
        .then((scenarioConfig) => {
          if (scenarioConfig === null) {
            return
          }
          this.$emit('scenarioUpdate', scenarioConfig)
          if (!auto) {
            alert(`Scenario ${scenarioPath} loaded success!`)
          }
        })
        .catch((err) => {
          console.log(err)
          alert(`Loading ${scenarioPath} failed: ${err}`)
        })
    },
    getExistScenarioPath() {
      // only return filename when using exist configuration.
      return this.$platform.fs.list(this.WorkingFolder, false).then((res) => {
        let scenarioPath = ''
        res.forEach((filepath) => {
          if (filepath.path.split(/[\\/]/).pop() === 'scenario.xml') {
            scenarioPath = filepath.path
          }
        })
        // only return the last vaild boardPath
        return scenarioPath
      })
    },
    async openScenarioFileSelectDialog() {
      const dirPath = await this.$platform.dialog.open({
        title: 'Open Existing Scenario XML',
        directory: false,
        multiple: false,
      })
      if (!dirPath) {
        return
      }
      try {
        await this.workspaceStore.addHistory('Scenario', dirPath)
      } catch (historyError) {
        console.warn(`Scenario path could not be saved to history: ${historyError}`)
      }
      await this.getScenarioHistory()
      // Keep the selected file active even when the history file is damaged.
      this.currentSelectedScenario = dirPath
    },
    getScenarioHistory() {
      return this.workspaceStore.loadHistory('Scenario').then((scenarioHistory) => {
        if (scenarioHistory === null) {
          return
        }
        if (scenarioHistory.length > 0) {
          this.currentSelectedScenario = scenarioHistory[0]
        }
      })
    },
  },
}
</script>

<style scoped></style>
