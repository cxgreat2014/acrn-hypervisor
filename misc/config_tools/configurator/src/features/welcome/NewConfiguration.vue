<template>
  <form class="">
    <b class="py-2" style="letter-spacing: 0.49px">Start a new configuration</b>
    <p class="py-3 mb-2" style="max-width: 465px; letter-spacing: -0.143px">
      ACRN Configurator saves your scenario and configuration files into a working folder.
    </p>
    <label class="d-block pb-2" style="letter-spacing: -0.29px"> Select the working folder </label>
    <table>
      <tbody>
        <tr>
          <td style="width: 100%">
            <input
              type="text"
              class="d-inline form-control"
              :placeholder="defaultWorkingFolder"
              v-model="WorkingFolder"
            />
          </td>
          <td><a class="ps-3 text-nowrap" href="#" @click="openFolder">Browse for folder…</a></td>
        </tr>
        <tr>
          <td>
            <div class="py-4 text-right">
              <button
                type="button"
                class="wel-btn btn btn-primary btn-lg"
                @click="usingWorkingFolder"
              >
                Use this Folder
              </button>
            </div>
          </td>
          <td></td>
        </tr>
      </tbody>
    </table>
  </form>
</template>

<script>
import { mapStores } from 'pinia'
import { ensureTrailingSeparator, expandHomePath } from '../../platform/path'
import { useWorkspaceStore } from '../../stores/workspace'

export default {
  name: 'NewConfiguration',
  data() {
    const workspace = useWorkspaceStore()
    const defaultWorkingFolder =
      [workspace.homeDir, 'acrn-work', 'MyConfiguration'].join(workspace.pathSeparator) +
      workspace.pathSeparator
    let WorkingFolder = defaultWorkingFolder
    return {
      defaultWorkingFolder,
      WorkingFolder,
    }
  },
  computed: {
    ...mapStores(useWorkspaceStore),
  },
  methods: {
    nextPage(folderPath) {
      this.$router.push({
        name: 'Config',
        params: { WorkingFolder: folderPath },
        query: { isNewConfig: 'true' },
      })
    },
    cleanOldFiles(files) {
      let promises = []
      for (let i = 0; i < files.length; i++) {
        // The backend may preserve either separator style regardless of the
        // home directory's separator.
        let arr = files[i].path.split(/[\\/]/)
        let basename = arr[arr.length - 1]
        console.log('file: ', basename)
        if (
          basename === 'scenario.xml' ||
          /^.*\.board\.xml$/.test(basename) ||
          /^launch.*\.sh$/.test(basename)
        ) {
          console.log('removing: ', files[i].path)
          promises.push(
            this.$platform.fs.removeFile(files[i].path).then(() => {
              console.log('removed: ', files[i].path)
            })
          )
        }
      }
      return Promise.all(promises)
    },
    async usingWorkingFolder() {
      let folderPath = this.WorkingFolder.length ? this.WorkingFolder : this.defaultWorkingFolder
      folderPath = expandHomePath(
        folderPath,
        this.workspaceStore.homeDir,
        this.workspaceStore.pathSeparator
      )
      folderPath = ensureTrailingSeparator(folderPath, this.workspaceStore.pathSeparator)
      this.WorkingFolder = folderPath

      let files
      try {
        files = await this.$platform.fs.list(folderPath, false)
      } catch (error) {
        try {
          await this.$platform.fs.createDir(folderPath)
          this.nextPage(folderPath)
        } catch (err) {
          console.error(err)
          alert(`${err}`)
        }
        return
      }

      if (files.length > 0) {
        const confirmed = await this.$platform.dialog.confirm(
          `Warning: delete previous config files in the following working folder: \n${folderPath}?`
        )
        if (!confirmed) {
          return
        }
        try {
          await this.cleanOldFiles(files)
        } catch (err) {
          console.error(err)
          alert(`${err}`)
          return
        }
      }
      this.nextPage(folderPath)
    },
    openFolder() {
      this.$platform.dialog
        .open({
          title: 'Start new configurator',
          directory: true,
          multiple: false,
        })
        .then((folderPath) => {
          if (folderPath) this.WorkingFolder = folderPath + this.workspaceStore.pathSeparator
        })
    },
  },
}
</script>

<style scoped></style>
