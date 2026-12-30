$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$launcher = Join-Path $PSScriptRoot 'launch-app.mjs'
& $node $launcher
exit $LASTEXITCODE
