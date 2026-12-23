param([Parameter(Mandatory=$true)][string]$Name)
$ErrorActionPreference='Stop'
$workspaceRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
if ($Name -notmatch '^mcp-[a-zA-Z0-9-]+$') {throw 'Use a fresh mcp-* session name'}
$readyDirectory=Join-Path $workspaceRoot ('characters/whale-maid-blue/v4/reports/mcp/'+$Name)
if (Test-Path -LiteralPath $readyDirectory) {throw 'Session evidence already exists'}
New-Item -ItemType Directory -Path $readyDirectory | Out-Null
$env:PYTHONUTF8='1'
$env:DISABLE_TELEMETRY='1'
$env:BLENDER_MCP_DISABLE_TELEMETRY='1'
$env:MCP_DISABLE_TELEMETRY='1'
Push-Location $workspaceRoot
try {
    & 'tools/blender-mcp-venv/Scripts/python.exe' 'scripts/safety/run_guarded.py' --name $Name --max-seconds 120 --cpu-percent 3 --eco-qos -- 'tools/blender-4.5.14-windows-x64/blender.exe' --factory-startup --threads 1 --python 'scripts/blender/mcp-bootstrap.py' -- --model --ready (Join-Path $readyDirectory 'ready.json')
    if ($LASTEXITCODE) {throw 'Blender session did not finish successfully; inspect guard report'}
} finally {Pop-Location}
