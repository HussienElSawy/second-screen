param([switch]$Check, [string]$TlsDirectory, [switch]$AllowTouch)

$ErrorActionPreference = 'Stop'
$node = Get-Command node.exe -ErrorAction Stop
Add-Type -AssemblyName System.Security

if ($TlsDirectory) {
    $TlsDirectory = [System.IO.Path]::GetFullPath($TlsDirectory)
    $certificatePath = Join-Path $TlsDirectory 'server-cert.pem'
    $keyPath = Join-Path $TlsDirectory 'server-key.pem'
    if (-not (Test-Path -LiteralPath $certificatePath -PathType Leaf) -or
        -not (Test-Path -LiteralPath $keyPath -PathType Leaf)) {
        throw 'TLS directory must contain server-cert.pem and server-key.pem.'
    }
}
if ($AllowTouch -and -not $TlsDirectory -and -not ($env:IPAD_TLS_CERT -and $env:IPAD_TLS_KEY)) {
    throw 'Touch requires an HTTPS certificate and key.'
}

$addresses = @(
    foreach ($adapter in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
        if ($adapter.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up -or
            $adapter.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback) {
            continue
        }
        foreach ($address in $adapter.GetIPProperties().UnicastAddresses) {
            if ($address.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork -and
                -not $address.Address.ToString().StartsWith('169.254.')) {
                [pscustomobject]@{
                    Name = $adapter.Name
                    Address = $address.Address.ToString()
                    Wireless = $adapter.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Wireless80211
                }
            }
        }
    }
) | Sort-Object -Property @{ Expression = 'Wireless'; Descending = $true }, Name
if (-not $addresses) { throw 'No active IPv4 network address was found.' }

$capture = Join-Path $PSScriptRoot 'capture.ps1'
& powershell.exe -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'ensure-vdd.ps1') -Repair
if ($LASTEXITCODE -ne 0) { throw 'Virtual display repair failed.' }
& powershell.exe -NoProfile -NonInteractive -File $capture -CheckAvailable
if ($LASTEXITCODE -ne 0) {
    throw 'Virtual display is still missing. Finish Download & install in Virtual Driver Control, set the display count to at least one, and start Second Screen again.'
}
if ($Check) {
    Write-Output "Available IPv4 addresses: $($addresses.Count)"
    if ($TlsDirectory) { Write-Output 'TLS certificate and key files are present.' }
    return
}

if (-not $TlsDirectory -and -not ($env:IPAD_TLS_CERT -and $env:IPAD_TLS_KEY)) {
    Write-Host 'Choose a connection:'
    Write-Host '1. HTTP (unencrypted; trusted Wi-Fi only)'
    Write-Host '2. HTTPS (requires a trusted certificate on the iPad)'
    $connection = Read-Host 'Connection [1]'
    if ($connection -eq '') { $connection = '1' }
    if ($connection -notin @('1', '2')) { throw 'Invalid connection selection.' }
    if ($connection -eq '2') {
        if (-not $env:LOCALAPPDATA) { throw 'The current user profile path is unavailable.' }
        $certificateRoot = Join-Path $env:LOCALAPPDATA 'SecondScreen'
        $certificates = @(
            if (Test-Path -LiteralPath $certificateRoot -PathType Container) {
                Get-ChildItem -LiteralPath $certificateRoot -Directory -Filter 'certificate-*' |
                    Where-Object {
                        (Test-Path -LiteralPath (Join-Path $_.FullName 'server-cert.pem') -PathType Leaf) -and
                        (Test-Path -LiteralPath (Join-Path $_.FullName 'server-key.pem') -PathType Leaf)
                    } | Sort-Object Name
            }
        )
        if ($certificates.Count -eq 0) {
            throw 'No existing certificate found. Create one with new-certificate.ps1, then trust its root certificate on the iPad.'
        }
        Write-Host 'Choose the certificate whose root is already trusted on the iPad:'
        for ($i = 0; $i -lt $certificates.Count; $i++) {
            Write-Host ("{0}. {1}" -f ($i + 1), $certificates[$i].FullName)
        }
        $choice = Read-Host 'Certificate number'
        $certificateNumber = 0
        if (-not [int]::TryParse($choice, [ref]$certificateNumber) -or
            $certificateNumber -lt 1 -or $certificateNumber -gt $certificates.Count) {
            throw 'Invalid certificate selection.'
        }
        $TlsDirectory = $certificates[$certificateNumber - 1].FullName
        $certificatePath = Join-Path $TlsDirectory 'server-cert.pem'
        $keyPath = Join-Path $TlsDirectory 'server-key.pem'
    }
}

Write-Host 'Select the computer network address that can reach the iPad:'
for ($i = 0; $i -lt $addresses.Count; $i++) {
    Write-Host ("{0}. {1} ({2})" -f ($i + 1), $addresses[$i].Address, $addresses[$i].Name)
}
$selection = Read-Host 'Number [1]'
if ($selection -eq '') { $selection = '1' }
$number = 0
if (-not [int]::TryParse($selection, [ref]$number) -or $number -lt 1 -or $number -gt $addresses.Count) {
    throw 'Invalid network selection.'
}
$ipadText = Read-Host 'iPad IPv4 address'
$ipad = $null
if (-not [System.Net.IPAddress]::TryParse($ipadText, [ref]$ipad) -or
    $ipad.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
    throw 'Enter a valid iPad IPv4 address.'
}
$portText = Read-Host 'Port [8766]'
if ($portText -eq '') { $portText = '8766' }
$port = 0
if (-not [int]::TryParse($portText, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
    throw 'Port must be between 1 and 65535.'
}
Write-Host 'Choose a performance profile (lower resolution uses less network bandwidth):'
Write-Host '1. Original resolution (default)'
Write-Host '2. Faster: 50% resolution, up to 60 FPS'
Write-Host '3. Fastest: 25% resolution, up to 60 FPS'
Write-Host 'Higher frame rates can use more CPU; actual iPad FPS may be lower.'
$profile = Read-Host 'Profile [1]'
if ($profile -eq '') { $profile = '1' }
if ($profile -notin @('1', '2', '3')) { throw 'Invalid performance profile.' }

$directory = Join-Path $env:LOCALAPPDATA 'SecondScreen'
$tokenName = if ($TlsDirectory -or ($env:IPAD_TLS_CERT -and $env:IPAD_TLS_KEY)) {
    'viewer-https-token.bin'
} else {
    'viewer-token.bin'
}
$tokenPath = Join-Path $directory $tokenName
[void][System.IO.Directory]::CreateDirectory($directory)
if (Test-Path -LiteralPath $tokenPath) {
    $protected = [System.IO.File]::ReadAllBytes($tokenPath)
    $bytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
        $protected, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
} else {
    $bytes = New-Object byte[] 24
    $random = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $random.GetBytes($bytes) } finally { $random.Dispose() }
    $protected = [System.Security.Cryptography.ProtectedData]::Protect(
        $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    $file = [System.IO.File]::Open($tokenPath, [System.IO.FileMode]::CreateNew,
        [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    try { $file.Write($protected, 0, $protected.Length) } finally { $file.Dispose() }
}
if ($bytes.Length -ne 24) { throw 'The saved viewer token has an invalid length.' }
$token = -join ($bytes | ForEach-Object { $_.ToString('x2') })

Write-Host 'Starting viewer. Keep this window open; press Ctrl+C to stop.'
Write-Host 'The virtual monitor activates for a viewer and disconnects 10 seconds after the stream stops.'
if ($TlsDirectory -or ($env:IPAD_TLS_CERT -and $env:IPAD_TLS_KEY)) {
    Write-Host 'HTTPS requires the iPad to trust the independently verified certificate.'
} else {
    Write-Host 'HTTP is unencrypted. Use trusted Wi-Fi only.'
}
if ($AllowTouch) {
    Write-Host 'Touch is experimental and moves the shared Windows mouse. Drags complete when you lift your finger.'
}
$previousToken = $env:IPAD_DISPLAY_TOKEN
$previousFps = $env:IPAD_CAPTURE_FPS
$previousScale = $env:IPAD_CAPTURE_SCALE
$previousCert = $env:IPAD_TLS_CERT
$previousKey = $env:IPAD_TLS_KEY
$previousTouch = $env:IPAD_ENABLE_TOUCH
try {
    $env:IPAD_DISPLAY_TOKEN = $token
    if ($TlsDirectory) {
        $env:IPAD_TLS_CERT = $certificatePath
        $env:IPAD_TLS_KEY = $keyPath
    }
    if ($AllowTouch) { $env:IPAD_ENABLE_TOUCH = '1' }
    else { $env:IPAD_ENABLE_TOUCH = '0' }
    if ($profile -ne '1') {
        $env:IPAD_CAPTURE_FPS = '60'
        if ($profile -eq '2') { $env:IPAD_CAPTURE_SCALE = '50' }
        else { $env:IPAD_CAPTURE_SCALE = '25' }
    }
    & $node.Source (Join-Path $PSScriptRoot 'server.js') $addresses[$number - 1].Address $ipad.ToString() $port
    if ($LASTEXITCODE -ne 0) { throw "Viewer exited with code $LASTEXITCODE." }
} finally {
    $env:IPAD_DISPLAY_TOKEN = $previousToken
    $env:IPAD_CAPTURE_FPS = $previousFps
    $env:IPAD_CAPTURE_SCALE = $previousScale
    $env:IPAD_TLS_CERT = $previousCert
    $env:IPAD_TLS_KEY = $previousKey
    $env:IPAD_ENABLE_TOUCH = $previousTouch
    [Array]::Clear($bytes, 0, $bytes.Length)
}
