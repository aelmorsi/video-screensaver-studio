<#
.SYNOPSIS
  Independent .intunewin decoder for tests. Uses only .NET (System.IO.Compression, AES, HMACSHA256),
  none of the TypeScript writer code. Verifies HMAC, file digest and size, then extracts the inner zip.
.EXAMPLE
  .\Decode-IntuneWin.ps1 -Path sample.intunewin -OutDir .\out
#>
param(
    [Parameter(Mandatory)] [string]$Path,
    [Parameter(Mandatory)] [string]$OutDir
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

$Path = (Resolve-Path $Path).Path
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$OutDir = (Resolve-Path $OutDir).Path

$zip = [IO.Compression.ZipFile]::OpenRead($Path)
try {
    $names = $zip.Entries | ForEach-Object FullName
    $xmlEntry = $zip.Entries | Where-Object FullName -eq 'IntuneWinPackage/Metadata/Detection.xml'
    if (-not $xmlEntry) { throw "Detection.xml missing. Entries: $($names -join ', ')" }
    $sr = New-Object IO.StreamReader($xmlEntry.Open())
    [xml]$xml = $sr.ReadToEnd(); $sr.Dispose()
    $info = $xml.ApplicationInfo
    $enc = $info.EncryptionInfo
    $contentEntry = $zip.Entries | Where-Object FullName -eq ('IntuneWinPackage/Contents/' + $info.FileName)
    if (-not $contentEntry) { throw "Contents/$($info.FileName) missing" }
    $ms = New-Object IO.MemoryStream
    $s = $contentEntry.Open(); $s.CopyTo($ms); $s.Dispose()
    $data = $ms.ToArray()
} finally { $zip.Dispose() }

$key    = [Convert]::FromBase64String($enc.EncryptionKey)
$macKey = [Convert]::FromBase64String($enc.MacKey)
$iv     = [Convert]::FromBase64String($enc.InitializationVector)

$hmac = New-Object Security.Cryptography.HMACSHA256 (, $macKey)
$calc = $hmac.ComputeHash($data, 32, $data.Length - 32)
$stored = $data[0..31]
if ([Convert]::ToBase64String($calc) -ne [Convert]::ToBase64String([byte[]]$stored)) { throw 'HMAC mismatch (file header)' }
if ([Convert]::ToBase64String($calc) -ne $enc.Mac) { throw 'HMAC mismatch (Detection.xml Mac)' }
$fileIv = [byte[]]$data[32..47]
if ([Convert]::ToBase64String($fileIv) -ne $enc.InitializationVector) { throw 'IV in file differs from Detection.xml' }

$aes = [Security.Cryptography.Aes]::Create()
$aes.Mode = 'CBC'; $aes.Padding = 'PKCS7'; $aes.Key = $key; $aes.IV = $iv
$plain = $aes.CreateDecryptor().TransformFinalBlock($data, 48, $data.Length - 48)

if ($plain.Length -ne [int64]$info.UnencryptedContentSize) { throw "size mismatch $($plain.Length) vs $($info.UnencryptedContentSize)" }
$sha = [Security.Cryptography.SHA256]::Create().ComputeHash($plain)
if ([Convert]::ToBase64String($sha) -ne $enc.FileDigest) { throw 'FileDigest mismatch' }

$innerZip = Join-Path $OutDir 'inner.zip'
[IO.File]::WriteAllBytes($innerZip, $plain)
$extract = Join-Path $OutDir 'content'
if (Test-Path $extract) { Remove-Item $extract -Recurse -Force }
[IO.Compression.ZipFile]::ExtractToDirectory($innerZip, $extract)

[pscustomobject]@{
    ToolVersion = $info.ToolVersion
    SetupFile   = $info.SetupFile
    Size        = $plain.Length
    Hmac        = 'OK'
    Digest      = 'OK'
    Files       = (Get-ChildItem $extract -Recurse -File | ForEach-Object { $_.FullName.Substring($extract.Length + 1) }) -join ';'
}
