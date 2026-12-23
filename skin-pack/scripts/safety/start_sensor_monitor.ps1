# Run only after user authorization. Windows UAC remains the administrator gate.
param([int]$Seconds = 3600)
$ErrorActionPreference = 'Stop'
$workspaceRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$diagnosticsDir = Join-Path $workspaceRoot 'tools/diagnostics/2026-10-07'
$sensorScript = Join-Path $PSScriptRoot 'sensor_probe.ps1'
$stopFile = Join-Path $diagnosticsDir 'stop-sensor-monitor'
$recordFile = Join-Path $diagnosticsDir 'sensor-monitor-process.json'
if ($Seconds -lt 5 -or $Seconds -gt 3600) { throw 'Monitor lifetime must be 5..3600 seconds' }
if (Test-Path -LiteralPath $recordFile) {
    $previous = Get-Content -LiteralPath $recordFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($previous.pid -and (Get-Process -Id $previous.pid -ErrorAction SilentlyContinue)) { throw 'Sensor monitor may already exist; check it before launching another.' }
}
if (Test-Path -LiteralPath $stopFile) { Remove-Item -LiteralPath $stopFile }
$record = [ordered]@{pid=$null; script=$sensorScript; stopFile=$stopFile; maxSeconds=$Seconds; elevatedRequested=$true; startedAt=[DateTimeOffset]::UtcNow.ToString('o'); status='requesting-windows-admin-confirmation'; error=$null}
function Save-Record { [IO.File]::WriteAllText($recordFile,($record | ConvertTo-Json),(New-Object Text.UTF8Encoding($false))) }
Save-Record
try {
    $sensorArguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $sensorScript + '" -Seconds ' + $Seconds + ' -StopFile "' + $stopFile + '"'
    $process = Start-Process -FilePath powershell.exe -ArgumentList $sensorArguments -Verb RunAs -WindowStyle Hidden -PassThru
    $record.pid = $process.Id
    $record.status = 'started-temperature-verification-pending'
    Save-Record
    if ($process.WaitForExit(6000)) {
        $record.status='sensor-process-exited'; $record.exitCode=$process.ExitCode
    } else {
        $record.status='monitor-running-needs-fresh-feed-verification'
    }
} catch {
    $record.status='windows-admin-confirmation-or-start-failed'
    $record.error=$_.Exception.Message
} finally {
    Save-Record
    Write-Output ($record | ConvertTo-Json)
}
if ($record.error) { exit 1 }
