@echo off
python scenario_config/schema_slicer.py || exit 1
python scenario_config/jsonschema/converter.py || exit 1
xmllint --xinclude schema/datachecks.xsd > schema/allchecks.xsd || exit 1
python -m build || exit 1
python -m build configurator\engine\python || exit 1
if exist .\configurator\public\third-party\acrn_config_tools-3.0-py3-none-any.whl del .\configurator\public\third-party\acrn_config_tools-3.0-py3-none-any.whl || exit 1
if exist .\configurator\public\third-party\acrn_configurator_engine-0.1.0-py3-none-any.whl del .\configurator\public\third-party\acrn_configurator_engine-0.1.0-py3-none-any.whl || exit 1
cd configurator
python .\scripts\third_party_manager.py install || exit 1
yarn || exit 1
yarn build || exit 1
echo build and install success
