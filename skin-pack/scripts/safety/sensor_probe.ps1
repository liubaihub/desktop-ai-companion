param([int]$Seconds = 3, [string]$StopFile = '')
$ErrorActionPreference = 'Stop'
$workspaceRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$monitorDir = Join-Path $workspaceRoot 'tools/LibreHardwareMonitor-v0.9.6'
$outputDir = Join-Path $workspaceRoot 'tools/diagnostics/2026-10-07'
$sensorComputer = $null
function Read-CpuTemperatures($Hardware, [bool]$IsCpuBranch = $false) {
    $Hardware.Update()
    $cpuBranch = $IsCpuBranch -or $Hardware.HardwareType.ToString() -eq 'Cpu'
    if ($cpuBranch) {
        foreach ($sensor in $Hardware.Sensors) {
            if ($sensor.SensorType.ToString() -eq 'Temperature' -and $null -ne $sensor.Value -and [double]$sensor.Value -gt 5 -and [double]$sensor.Value -lt 115) {
                [ordered]@{ name=$sensor.Name; identifier=$sensor.Identifier.ToString(); celsius=[double]$sensor.Value }
            }
        }
    }
    foreach ($child in $Hardware.SubHardware) { Read-CpuTemperatures $child $cpuBranch }
}
$probeStatus = [ordered]@{ startedAt=[DateTimeOffset]::UtcNow.ToString('o'); elevated=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); source='LibreHardwareMonitor v0.9.6'; status='initializing'; sensors=@(); error=$null }
try {
    Set-Location -LiteralPath $monitorDir
    Add-Type -Path (Join-Path $monitorDir 'LibreHardwareMonitorLib.dll')
    $probeStatus.pawnIoInstalled=[LibreHardwareMonitor.PawnIo.PawnIo]::IsInstalled
    $probeStatus.pawnIoVersion=[string][LibreHardwareMonitor.PawnIo.PawnIo]::Version
    $sensorComputer = New-Object LibreHardwareMonitor.Hardware.Computer
    $sensorComputer.IsCpuEnabled = $true
    $sensorComputer.IsGpuEnabled = $false
    $sensorComputer.IsMotherboardEnabled = $false
    $sensorComputer.IsMemoryEnabled = $false
    $sensorComputer.IsStorageEnabled = $false
    $sensorComputer.IsNetworkEnabled = $false
    $sensorComputer.IsControllerEnabled = $false
    $sensorComputer.Open()
    $probeEnd = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        $temperatureSensors = @()
        $temperatureSensors = @(foreach ($hardware in $sensorComputer.Hardware) { Read-CpuTemperatures $hardware })
        $probeStatus.sensors = $temperatureSensors
        if ($temperatureSensors.Count -eq 0) { throw 'No CPU temperature sensor accessible. No thermal acceptance; do not start long Blender jobs.' }
        $preferred = @($temperatureSensors | Where-Object { $_.name -match 'Tctl|Tdie|Package|Core \(Tdie\)' })
        $chosen = if ($preferred.Count -gt 0) { $preferred | Sort-Object celsius -Descending | Select-Object -First 1 } else { $temperatureSensors | Sort-Object celsius -Descending | Select-Object -First 1 }
        $feed = [ordered]@{ updatedAt=[DateTimeOffset]::UtcNow.ToString('o'); cpuTemperatureC=$chosen.celsius; cpuSensor=($chosen.name + ' ' + $chosen.identifier); source='LibreHardwareMonitor v0.9.6'; allCpuSensors=$temperatureSensors }
        $temporaryFeed = Join-Path $outputDir 'sensors.pending.json'
        [IO.File]::WriteAllText($temporaryFeed,($feed | ConvertTo-Json -Depth 8),(New-Object Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $temporaryFeed -Destination (Join-Path $outputDir 'sensors.json') -Force
        $probeStatus.status='cpu-temperature-readable'
        Start-Sleep -Milliseconds 1000
    } while ([DateTime]::UtcNow -lt $probeEnd -and ($StopFile -eq '' -or -not (Test-Path -LiteralPath $StopFile)))
} catch {
    $probeStatus.status='cpu-temperature-unavailable'
    $probeStatus.error=$_.Exception.Message
} finally {
    if ($null -ne $sensorComputer) { try { $sensorComputer.Close() } catch {} }
    $probeStatus.finishedAt=[DateTimeOffset]::UtcNow.ToString('o')
    $probeJson=$probeStatus | ConvertTo-Json -Depth 8
    [IO.File]::WriteAllText((Join-Path $outputDir 'sensor-probe.json'),$probeJson,(New-Object Text.UTF8Encoding($false)))
    Write-Output $probeJson
}
if ($probeStatus.status -ne 'cpu-temperature-readable') { exit 2 }
