import {describe, expect, it} from 'vitest'
import fs from 'fs'
import path from 'path'

describe('native dialog capabilities', () => {
    it('allows the message dialogs used for CAT confirmations', () => {
        const capability = JSON.parse(fs.readFileSync(
            path.resolve('src-tauri/capabilities/migrated.json'), 'utf8'
        ))
        expect(capability.permissions).toContain('dialog:allow-message')
    })
})

describe("composition root generated inputs", () => {
    it("loads the scenario schema from generated input instead of legacy build output", () => {
        const source = fs.readFileSync(path.resolve("src/main.js"), "utf8")
        const schemaImport = source.match(
            /import\s+scenarioJSONSchema\s+from\s+["\x27]([^"\x27]+)["\x27]/
        )

        expect(schemaImport).not.toBeNull()
        expect(schemaImport[1]).toBe("../generated/scenario.json")

        const schemaPath = path.resolve("src", schemaImport[1])
        const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"))
        expect(schema).toBeTypeOf("object")
    })
})
