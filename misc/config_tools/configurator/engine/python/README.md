# ACRN Configurator Engine

`acrn-configurator-engine` provides the Python operations behind the ACRN
Configurator engine protocol. The `acrn_configurator_engine.dispatch` module
exposes the nine protocol methods through `dispatch(method, payload)` while
preserving their existing JSON result formats.

The package uses the XML schemas and board/scenario resources installed by
`acrn-config-tools==3.0`. Callers must supply the Scenario JSON Schema in the
`scenarioJsonSchema` payload field for `loadBoard`, `loadScenario`, and
`populateDefaultValues`; the engine does not depend on generated frontend
assets.

## Development

Install the parent `acrn-config-tools` project and this project, then run the
native tests with standard `unittest` discovery:

```sh
python -m unittest discover -s tests -v
```

The test suite covers every operation, dispatcher errors, and byte-for-byte
configuration artifacts. It generates the Scenario JSON Schema from the
installed `schema` package, so no frontend build is required.
