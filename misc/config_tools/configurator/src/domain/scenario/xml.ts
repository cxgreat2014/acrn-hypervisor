import JSON2XML from '@/lib/json2xml.js'

export function convertScenarioToXML(scenarioData: object): string {
    const json2xml = new JSON2XML();
    return json2xml.convert(scenarioData)
}
