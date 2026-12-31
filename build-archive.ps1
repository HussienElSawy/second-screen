param([Parameter(Mandatory = $true)][string]$Destination)

$ErrorActionPreference = 'Stop'
$Destination = [System.IO.Path]::GetFullPath($Destination)
if ([System.IO.Path]::GetExtension($Destination) -ne '.zip') {
    throw 'Destination must be a .zip file.'
}
if (Test-Path -LiteralPath $Destination) {
    throw "Destination already exists: $Destination"
}
if (-not (Test-Path -LiteralPath ([System.IO.Path]::GetDirectoryName($Destination)) -PathType Container)) {
    throw 'The destination directory does not exist.'
}
$names = @(
    'README.md',
    'Start Second Screen.cmd',
    'start-viewer.ps1',
    'new-certificate.ps1',
    'install.ps1',
    'build-archive.ps1',
    'app.html',
    'icon.png',
    'capture.ps1',
    'display-controller.js',
    'ensure-vdd.ps1',
    'server.js',
    'server.test.js'
)
$files = foreach ($name in $names) {
    $file = Join-Path $PSScriptRoot $name
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        throw "Required project file is missing: $name"
    }
    $file
}
Write-Output "Creating experimental archive: $Destination"
Compress-Archive -LiteralPath $files -DestinationPath $Destination -CompressionLevel Optimal -ErrorAction Stop
Write-Output 'Archive created. Pairing, licensing, and device verification are not complete.'
