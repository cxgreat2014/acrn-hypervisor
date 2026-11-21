import {defineStore} from 'pinia'
import {getPathSeparator, type PathSeparator} from '../platform/path'
import type {HistoryType} from '../platform/types'

type TrackedHistoryType = Extract<HistoryType, 'WorkingFolder' | 'Board' | 'Scenario'>
type HistoryState = Record<TrackedHistoryType, string[]>

export const useWorkspaceStore = defineStore('workspace', {
    state: () => ({
        histories: {
            WorkingFolder: [],
            Board: [],
            Scenario: [],
        } as HistoryState,
        revisions: {
            WorkingFolder: 0,
            Board: 0,
            Scenario: 0,
        } as Record<TrackedHistoryType, number>,
        homeDir: '',
        pathSeparator: '/' as PathSeparator,
    }),
    getters: {
        boardHistory: (state): string[] => state.histories.Board,
        scenarioHistory: (state): string[] => state.histories.Scenario,
        workingFolderHistory: (state): string[] => state.histories.WorkingFolder,
    },
    actions: {
        async initialize(): Promise<void> {
            const homeDir = await this.$platform.getHome()
            this.homeDir = homeDir
            this.pathSeparator = getPathSeparator(homeDir)
        },
        async loadHistory(type: TrackedHistoryType): Promise<string[] | null> {
            const revision = ++this.revisions[type]
            const history = await this.$platform.history.get(type)
            if (revision !== this.revisions[type]) {
                return null
            }
            this.histories[type] = history
            return history
        },
        async addHistory(type: TrackedHistoryType, path: string): Promise<void> {
            await this.$platform.history.add(type, path)
        },
        invalidate(type: TrackedHistoryType): void {
            this.revisions[type]++
        },
    },
})
