// SPDX-License-Identifier: BSD-3-Clause

import JSON2XML from '@/lib/json2xml.js'
import { prepareScenarioForXml } from '@/domain/references/uid'

export function convertScenarioToXML(scenarioData: object): string {
  const json2xml = new JSON2XML()
  return json2xml.convert(prepareScenarioForXml(scenarioData))
}
