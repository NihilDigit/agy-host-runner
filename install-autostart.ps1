# Register (and immediately launch) or remove AGY Host Runner silent background daemon
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$name = 'AgyHostRunner'
$legacyName = 'AgyHostDashboard'
$vbsPath = Join-Path $PSScriptRoot 'start-silent.vbs'
$daemonJson = Join-Path $PSScriptRoot 'state\daemon.json'

if ($Remove) {
    Remove-ItemProperty -Path $regPath -Name $name -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path $regPath -Name $legacyName -ErrorAction SilentlyContinue
    Write-Host "Removed $name from HKCU Run."
    exit 0
}

# Clean up legacy registry entry if present
Remove-ItemProperty -Path $regPath -Name $legacyName -ErrorAction SilentlyContinue

$bunExe = (Get-Command bun.exe).Source
$daemonTs = Join-Path $PSScriptRoot 'daemon.ts'
$vbs = @(
    'Set sh = CreateObject("WScript.Shell")',
    "sh.CurrentDirectory = `"$PSScriptRoot`"",
    "sh.Run `"`"`"$bunExe`"`" run `"`"$daemonTs`"`"`", 0, False"
) -join "`r`n"
[IO.File]::WriteAllText($vbsPath, $vbs + "`r`n", [Text.Encoding]::ASCII)

Set-ItemProperty -Path $regPath -Name $name -Value "wscript.exe `"$vbsPath`""

function Test-DaemonRunning {
    if (-not (Test-Path $daemonJson)) { return $false }
    try {
        $info = Get-Content $daemonJson -Raw | ConvertFrom-Json
        if (-not $info.pid) { return $false }
        $proc = Get-Process -Id $info.pid -ErrorAction SilentlyContinue
        if (-not $proc) { return $false }
        $age = ([DateTimeOffset]::UtcNow - [DateTimeOffset]::Parse($info.heartbeatAt)).TotalSeconds
        return ($age -lt 15)
    } catch {
        return $false
    }
}

if (-not (Test-DaemonRunning)) {
    Start-Process -FilePath 'wscript.exe' -ArgumentList @("`"$vbsPath`"")
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 150
        if (Test-DaemonRunning) { break }
    }
}

if (Test-DaemonRunning) {
    $info = Get-Content $daemonJson -Raw | ConvertFrom-Json
    Write-Host "AGY Host Runner daemon is running in background (pid=$($info.pid)) and registered for login auto-start."
} else {
    Write-Warning "Registered login auto-start, but daemon heartbeat was not detected yet. Check by running .\start.cmd."
}
