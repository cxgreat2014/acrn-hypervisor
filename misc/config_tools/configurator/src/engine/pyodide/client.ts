import type {
    ArtifactRequest,
    DeriveSchemaRequest,
    EnginePort,
    LoadBoardRequest,
    LoadBoardResult,
    PopulateDefaultsResult,
    ScenarioDoc,
    ValidationReport,
    ValidationRequest,
    XmlRequest,
} from "../types";
import {
    decodeEngineResponse,
    ENGINE_RESPONSE_FORMATS,
    SCHEMA_METHODS,
    toEngineError,
} from "./protocol";
import type {EngineMethod, EnginePayload} from "./protocol";

export interface PyodideDispatcher {
    dispatch(method: string, payload: string): string;
}

export interface PyodideRuntime {
    pyimport(name: string): PyodideDispatcher;
}

export type PyodideRuntimeProvider = () => PyodideRuntime;
export type ScenarioJsonSchemaProvider = () => string;

export class PyodideClient {
    private readonly runtimeProvider: PyodideRuntimeProvider;
    private readonly scenarioJsonSchemaProvider: ScenarioJsonSchemaProvider;

    constructor(
        runtimeProvider: PyodideRuntimeProvider,
        scenarioJsonSchemaProvider: ScenarioJsonSchemaProvider,
    ) {
        this.runtimeProvider = runtimeProvider;
        this.scenarioJsonSchemaProvider = scenarioJsonSchemaProvider;
    }

    private withSchema(method: EngineMethod, payload: EnginePayload): EnginePayload {
        if (!SCHEMA_METHODS.has(method) || payload.scenarioJsonSchema !== undefined) {
            return payload;
        }
        return {...payload, scenarioJsonSchema: this.scenarioJsonSchemaProvider()};
    }

    request<T>(method: EngineMethod, payload: EnginePayload): T {
        try {
            const requestPayload = this.withSchema(method, payload);
            const dispatcher = this.runtimeProvider().pyimport('acrn_configurator_engine.dispatch');
            const result = dispatcher.dispatch(method, JSON.stringify(requestPayload));
            return decodeEngineResponse<T>(result, ENGINE_RESPONSE_FORMATS[method]);
        } catch (error) {
            throw toEngineError(error, method);
        }
    }
}

export class PyodideEngine implements EnginePort {
    private readonly client: PyodideClient;

    constructor(client: PyodideClient) {
        this.client = client;
    }

    loadBoard(req: LoadBoardRequest): LoadBoardResult {
        return this.client.request('loadBoard', {board: req.xml, path: req.path});
    }

    loadScenario(req: XmlRequest): ScenarioDoc {
        const result = this.client.request<Record<string, ScenarioDoc>>('loadScenario', {scenario: req.xml});
        return result['acrn-config'] ?? result;
    }

    validateBoardStructure(req: XmlRequest): string {
        return this.client.request('validateBoardStructure', {board: req.xml});
    }

    validateScenarioStructure(req: XmlRequest): string {
        return this.client.request('validateScenarioStructure', {scenario: req.xml});
    }

    populateDefaults(req: XmlRequest): PopulateDefaultsResult {
        return this.client.request('populateDefaultValues', {scenario: req.xml});
    }

    validate(req: ValidationRequest): ValidationReport {
        return this.client.request('validateScenario', {
            board: req.boardXml,
            scenario: req.scenarioXml,
        });
    }

    deriveSchema(req: DeriveSchemaRequest): string[] {
        return this.client.request('updateSchema', {board: req.boardXml, scenario: req.used});
    }

    generateConfigSummary(req: ArtifactRequest): string {
        return this.client.request('generateConfigSummary', {
            board: req.boardXml,
            scenario: req.scenarioXml,
        });
    }

    generateLaunchScript(req: ArtifactRequest): Record<string, string> {
        return this.client.request('generateLaunchScript', {
            board: req.boardXml,
            scenario: req.scenarioXml,
        });
    }

    async dispose(): Promise<void> {
        // Pyodide currently owns a page-lifetime runtime. Worker ownership and
        // actual teardown are deliberately left to the later performance stage.
    }
}
