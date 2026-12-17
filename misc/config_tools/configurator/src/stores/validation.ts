// SPDX-License-Identifier: BSD-3-Clause

import { defineStore } from 'pinia'
import { mapErrors } from '../domain/validation/mapErrors'
import type {
  MappedValidationErrors,
  ValidationErrors,
  ValidationScenario,
} from '../domain/validation/types'

interface ValidationRequest {
  boardXml: string
  scenarioXml: string
  doc: ValidationScenario
  isCurrent: () => boolean
  /** Called when the result is dropped because the document changed. */
  onOutdated?: () => void
  validateScenario: (
    boardXml: string,
    scenarioXml: string
  ) => ValidationErrors | Promise<ValidationErrors>
}

export const useValidationStore = defineStore('validation', {
  state: () => ({
    errors: {} as MappedValidationErrors,
    revision: 0,
  }),
  actions: {
    clear(): void {
      this.revision++
      this.errors = {}
    },
    apply(errors: ValidationErrors, doc: ValidationScenario): MappedValidationErrors {
      this.errors = mapErrors(errors, doc)
      return this.errors
    },
    async validate(request: ValidationRequest): Promise<MappedValidationErrors | null> {
      const revision = ++this.revision
      // A newer validation or clear() replaces this request; an edited
      // document makes its result outdated, so the caller may repeat it.
      const outdated = (): boolean => {
        if (revision !== this.revision) {
          return true
        }
        if (!request.isCurrent()) {
          request.onOutdated?.()
          return true
        }
        return false
      }
      try {
        const result = await request.validateScenario(request.boardXml, request.scenarioXml)
        if (outdated()) {
          return null
        }
        return this.apply(result, request.doc)
      } catch (error) {
        if (outdated()) {
          return null
        }
        throw error
      }
    },
  },
})
