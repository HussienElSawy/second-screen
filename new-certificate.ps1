param(
    [Parameter(Mandatory = $true)][string]$ComputerAddress,
    [string]$OutputDirectory,
    [string]$OpenSslPath
)

$ErrorActionPreference = 'Stop'
$address = $null
if (-not [System.Net.IPAddress]::TryParse($ComputerAddress, [ref]$address) -or
    $address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
    throw 'ComputerAddress must be a valid IPv4 address.'
}
$ComputerAddress = $address.ToString()
if (-not $OutputDirectory) {
    $OutputDirectory = Join-Path (Join-Path $env:LOCALAPPDATA 'SecondScreen') ("certificate-" + [guid]::NewGuid().ToString('N'))
}
$OutputDirectory = [System.IO.Path]::GetFullPath($OutputDirectory)
if (Test-Path -LiteralPath $OutputDirectory) {
    throw "Output directory already exists: $OutputDirectory"
}
if (-not $OpenSslPath) {
    $command = Get-Command openssl.exe -ErrorAction SilentlyContinue
    if ($command) { $OpenSslPath = $command.Source }
    else {
        $gitOpenSsl = Join-Path $env:ProgramFiles 'Git\usr\bin\openssl.exe'
        if (Test-Path -LiteralPath $gitOpenSsl -PathType Leaf) { $OpenSslPath = $gitOpenSsl }
    }
}
if (-not $OpenSslPath -or -not (Test-Path -LiteralPath $OpenSslPath -PathType Leaf)) {
    throw 'OpenSSL was not found. Supply -OpenSslPath to an existing OpenSSL executable.'
}
$OpenSslPath = [System.IO.Path]::GetFullPath($OpenSslPath)

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
try {
    $sid = $identity.User
    [void](New-Item -ItemType Directory -Path $OutputDirectory -ErrorAction Stop)
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($sid)
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
        $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $OutputDirectory -AclObject $acl
} finally {
    $identity.Dispose()
}
Write-Output "Certificate output directory: $OutputDirectory"

function Invoke-OpenSsl([string[]]$Arguments) {
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $OpenSslPath
    $start.Arguments = ($Arguments | ForEach-Object { '"' + $_.Replace('"', '\"') + '"' }) -join ' '
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [System.Diagnostics.Process]::Start($start)
    try {
        $stdoutTask = $process.StandardOutput.ReadToEndAsync()
        $stderrTask = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(60000)) {
            Stop-Process -Id $process.Id
            throw 'OpenSSL timed out.'
        }
        $stdout = $stdoutTask.GetAwaiter().GetResult()
        $stderr = $stderrTask.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0) {
            throw "OpenSSL failed: $stderr $stdout"
        }
    } finally {
        $process.Dispose()
    }
}

$key = Join-Path $OutputDirectory 'server-key.pem'
$certificate = Join-Path $OutputDirectory 'server-cert.pem'
$publicCertificate = Join-Path $OutputDirectory 'server-cert.cer'
$rootKey = Join-Path $OutputDirectory 'root-key.pem'
$rootCertificate = Join-Path $OutputDirectory 'root-cert.pem'
$publicRoot = Join-Path $OutputDirectory 'root-cert.cer'
$request = Join-Path $OutputDirectory 'server-request.pem'
$extensions = Join-Path $OutputDirectory 'server-extensions.cnf'
$serial = Join-Path $OutputDirectory 'root-cert.srl'
Invoke-OpenSsl @('req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', $rootKey, '-out', $rootCertificate, '-days', '370', '-sha256',
    '-subj', '/CN=Second Screen Local Root',
    '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign')
Invoke-OpenSsl @('req', '-new', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', $key, '-out', $request, '-subj', '/CN=Second Screen')
[System.IO.File]::WriteAllLines($extensions, @(
    "subjectAltName=IP:$ComputerAddress",
    'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth'
))
Invoke-OpenSsl @('x509', '-req', '-in', $request, '-CA', $rootCertificate, '-CAkey', $rootKey,
    '-CAcreateserial', '-out', $certificate, '-days', '365', '-sha256', '-extfile', $extensions)
Invoke-OpenSsl @('x509', '-in', $certificate, '-outform', 'DER', '-out', $publicCertificate)
Invoke-OpenSsl @('x509', '-in', $rootCertificate, '-outform', 'DER', '-out', $publicRoot)
foreach ($temporary in @($request, $extensions, $serial)) {
    Remove-Item -LiteralPath $temporary -ErrorAction Stop
}

$fingerprint = (Get-FileHash -LiteralPath $publicRoot -Algorithm SHA256).Hash
Write-Output "Certificate: $certificate"
Write-Output "Public root certificate for the iPad: $publicRoot"
Write-Output "Private keys (keep on this computer): $key and $rootKey"
Write-Output "Root certificate SHA-256: $fingerprint"
Write-Output 'Verify the root fingerprint through a separate trusted channel before trusting it.'
Write-Output 'A trusted root can affect other HTTPS sites; protect both private keys.'
Write-Output 'iOS 9 certificate trust for this configuration has not been verified.'
