param([switch]$Repair)

$ErrorActionPreference = 'Stop'
$capture = Join-Path $PSScriptRoot 'capture.ps1'

function Test-VirtualDisplay {
    & powershell.exe -NoProfile -NonInteractive -File $capture -CheckAvailable
    return $LASTEXITCODE -eq 0
}

if (Test-VirtualDisplay) {
    return
}

if (-not $Repair) {
    throw 'The Virtual Display Driver is missing or not enumerated.'
}

$cacheDirectory = Join-Path $env:LOCALAPPDATA 'SecondScreen'
[void][System.IO.Directory]::CreateDirectory($cacheDirectory)
$control = Join-Path $cacheDirectory 'VirtualDriverControl-2.0.1-x64.exe'

if (-not (Test-Path -LiteralPath $control -PathType Leaf)) {
    $url = 'https://github.com/VirtualDrivers/Virtual-Display-Driver/releases/download/26.12.3/VirtualDriverControl-2.0.1-x64.exe'
    Invoke-WebRequest -Uri $url -OutFile $control
}

$signature = Get-AuthenticodeSignature -LiteralPath $control
if ($signature.Status -ne 'Valid' -or
    -not $signature.SignerCertificate -or
    $signature.SignerCertificate.Subject -notmatch 'CN=SignPath Foundation') {
    Remove-Item -LiteralPath $control -Force -ErrorAction SilentlyContinue
    throw 'The downloaded Virtual Driver Control is not signed by SignPath Foundation.'
}

Write-Host 'The Virtual Display Driver is missing.'
Write-Host 'Virtual Driver Control is opening. Approve the Windows prompt, then choose Download & install.'
Write-Host 'After Driver online appears, set the virtual display count to at least one and restart Second Screen.'
Start-Process -FilePath $control -Verb RunAs
