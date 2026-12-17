<!-- SPDX-License-Identifier: BSD-3-Clause -->

<template>
  <div class="py-3 py-sm-0 px-3" style="width: 100%">
    <form class="">
      <b class="py-2">Use an existing configuration</b>
      <p class="py-3 mb-0 mb-sm-4" style="max-width: 462px; letter-spacing: -0.3px">
        Open a working folder to retrieve an existing configuration.
      </p>
      <label class="d-block py-2" style="letter-spacing: -0.29px">
        Select the working folder
      </label>
      <table>
        <tbody>
          <tr>
            <td>
              <select class="d-inline form-select" v-model="currentSelected">
                <option v-for="history in historyWorkingFolder" :value="history" :key="history">
                  {{ history }}
                </option>
              </select>
            </td>
            <td>
              <a class="ps-3 text-nowrap" style="cursor: pointer" @click="openFolder"
                >Browse for folder…</a
              >
            </td>
          </tr>
          <tr>
            <td>
              <div class="py-4 text-right">
                <button
                  type="button"
                  class="wel-btn btn btn-primary btn-lg"
                  @click="usingWorkingFolder"
                  :disabled="!(currentSelected.length > 0)"
                >
                  Open Folder
                </button>
              </div>
            </td>
            <td></td>
          </tr>
        </tbody>
      </table>
    </form>
  </div>
</template>

<script>
import { mapStores } from 'pinia'
import { useWorkspaceStore } from '../../stores/workspace'

export default {
  name: 'UseExisting',
  data() {
    return {
      historyWorkingFolder: [],
      currentSelected: '',
    }
  },
  mounted() {
    this.getHistory()
  },
  computed: {
    ...mapStores(useWorkspaceStore),
  },
  methods: {
    nextPage(folderPath) {
      this.$router.push({
        name: 'Config',
        params: { WorkingFolder: folderPath },
        query: { isNewConfig: 'false' },
      })
    },
    usingWorkingFolder() {
      this.nextPage(this.currentSelected)
    },
    getHistory() {
      this.workspaceStore.loadHistory('WorkingFolder').then((historyWorkingFolder) => {
        if (historyWorkingFolder === null) {
          return
        }
        this.historyWorkingFolder = historyWorkingFolder
        if (this.historyWorkingFolder.length > 0) {
          this.currentSelected = this.historyWorkingFolder[0]
        }
      })
    },
    async openFolder() {
      const folderPath = await this.$platform.dialog.open({
        title: 'Open Working Folder',
        directory: true,
        multiple: false,
      })
      if (!folderPath) {
        await this.getHistory()
        return
      }
      const workingFolder = folderPath + this.workspaceStore.pathSeparator
      try {
        await this.workspaceStore.addHistory('WorkingFolder', workingFolder)
      } catch (historyError) {
        // A damaged config.json disables history writes; the folder must still
        // become selectable so the user can open it.
        console.warn(`Working folder could not be saved to history: ${historyError}`)
      }
      await this.getHistory()
      this.currentSelected = workingFolder
    },
  },
}
</script>

<style scoped></style>
