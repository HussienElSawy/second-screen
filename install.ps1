param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
if (-not $env:LOCALAPPDATA -or -not $env:APPDATA) {
    throw 'The current user profile paths are unavailable.'
}
$directory = Join-Path $env:LOCALAPPDATA 'Programs\Second Screen'
$shortcutPath = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Second Screen.lnk'
$manifestPath = Join-Path $directory 'installed-files.json'
$names = @(
    'README.md',
    'Start Second Screen.cmd',
    'start-viewer.ps1',
    'new-certificate.ps1',
    'install.ps1',
    'app.html',
    'icon.png',
    'capture.ps1',
    'display-controller.js',
    'ensure-vdd.ps1',
    'server.js'
)

if ($Uninstall) {
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw 'Installation manifest not found; no files were removed.'
    }
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $expectedNames = @($names + 'installed-files.json' | Sort-Object)
    $actualNames = @(Get-ChildItem -LiteralPath $directory -Force | ForEach-Object { $_.Name } | Sort-Object)
    if (($actualNames -join "`n") -ne ($expectedNames -join "`n")) {
        throw 'Installation contains unexpected or missing files; no files were removed.'
    }
    foreach ($name in $names) {
        $file = Join-Path $directory $name
        $expectedHash = $manifest.$name
        if (-not $expectedHash -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expectedHash) {
            throw "Installed file was modified: $name. No files were removed."
        }
    }
    if (Test-Path -LiteralPath $shortcutPath) {
        $shell = New-Object -ComObject WScript.Shell
        $shortcut = $shell.CreateShortcut($shortcutPath)
        if ($shortcut.TargetPath -ne (Join-Path $directory 'Start Second Screen.cmd')) {
            throw 'The Start Menu shortcut points elsewhere; no files were removed.'
        }
    }
    if (Test-Path -LiteralPath $shortcutPath) { Remove-Item -LiteralPath $shortcutPath }
    foreach ($name in $names) { Remove-Item -LiteralPath (Join-Path $directory $name) }
    Remove-Item -LiteralPath $manifestPath
    Remove-Item -LiteralPath $directory
    Write-Output 'Second Screen was removed. Saved pairing, certificates, Node.js and the display driver were preserved.'
    return
}

if (Test-Path -LiteralPath $directory) {
    throw "Installation directory already exists; nothing was overwritten: $directory"
}
if (Test-Path -LiteralPath $shortcutPath) {
    throw "Start Menu shortcut already exists; nothing was overwritten: $shortcutPath"
}
if (-not (Test-Path -LiteralPath (Split-Path -Parent $shortcutPath) -PathType Container)) {
    throw 'The current user Start Menu Programs directory does not exist.'
}
foreach ($name in $names) {
    if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot $name) -PathType Leaf)) {
        throw "Required project file is missing: $name"
    }
}

[void][System.IO.Directory]::CreateDirectory($directory)
$hashes = [ordered]@{}
foreach ($name in $names) {
    $destination = Join-Path $directory $name
    [System.IO.File]::Copy((Join-Path $PSScriptRoot $name), $destination, $false)
    $hashes[$name] = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash
}
$manifest = [System.IO.File]::Open($manifestPath, [System.IO.FileMode]::CreateNew,
    [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
try {
    $writer = New-Object System.IO.StreamWriter($manifest, (New-Object System.Text.UTF8Encoding($false)))
    try { $writer.Write(($hashes | ConvertTo-Json)) } finally { $writer.Dispose() }
} finally { $manifest.Dispose() }
$reservation = [System.IO.File]::Open($shortcutPath, [System.IO.FileMode]::CreateNew,
    [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
$reservation.Dispose()
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = Join-Path $directory 'Start Second Screen.cmd'
$shortcut.WorkingDirectory = $directory
$shortcut.Description = 'Start the iPad Second Screen viewer'
$shortcut.Save()
Write-Output "Installed Second Screen for the current user: $directory"
Write-Output 'Open Second Screen from the Start Menu. Node.js and the virtual display driver must be installed separately.'
