# Register (and immediately launch) or remove AGY Host Dashboard silent background service
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$name = 'AgyHostDashboard'
$vbsPath = Join-Path $PSScriptRoot 'start-silent.vbs'

if ($Remove) {
    Remove-ItemProperty -Path $regPath -Name $name -ErrorAction SilentlyContinue
    Write-Host "Removed $name from HKCU Run."
    exit 0
}

$bunExe = (Get-Command bun.exe).Source
$serverTs = Join-Path $PSScriptRoot 'server.ts'
$vbs = @(
    'Set sh = CreateObject("WScript.Shell")',
    "sh.CurrentDirectory = `"$PSScriptRoot`"",
    "sh.Run `"`"`"$bunExe`"`" run `"`"$serverTs`"`"`", 0, False"
) -join "`r`n"
[IO.File]::WriteAllText($vbsPath, $vbs + "`r`n", [Text.Encoding]::ASCII)

Set-ItemProperty -Path $regPath -Name $name -Value "wscript.exe `"$vbsPath`""

# Check if already listening on 18765; if not, launch silently now and open browser
$listening = $false
try {
    $tcp = [Net.Sockets.TcpClient]::new()
    $iar = $tcp.BeginConnect('127.0.0.1', 18765, $null, $null)
    if ($iar.AsyncWaitHandle.WaitOne(250) -and $tcp.Connected) { $listening = $true }
    $tcp.Close()
} catch {}

if (-not $listening) {
    Start-Process -FilePath 'wscript.exe' -ArgumentList @("`"$vbsPath`"")
    Start-Sleep -Milliseconds 500
}
Start-Process 'http://127.0.0.1:18765'
Write-Host "AGY Host Dashboard is running in background -> http://127.0.0.1:18765 (and registered for login auto-start)."
