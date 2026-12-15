<#
.SYNOPSIS
  Injects your personal milo-iphone.mobileconfig locally into Milo-unsigned.ipa
  to produce Milo-ready.ipa (zero-click first launch on iPhone).
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ProfilePath,
  [string]$InputIpa = "$PSScriptRoot\..\..\mobile\ios\App\build\dist\Milo-unsigned.ipa",
  [string]$OutputIpa = "$PSScriptRoot\..\..\mobile\ios\App\build\dist\Milo-ready.ipa"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $ProfilePath)) { throw "Profile not found: $ProfilePath" }
if (-not (Test-Path $InputIpa)) { throw "Unsigned IPA not found: $InputIpa" }

$raw = Get-Content -Path $ProfilePath -Raw
if ($raw -notmatch "com\.apple\.security\.pkcs12" -or $raw -notmatch "com\.apple\.security\.root") {
  throw "Invalid Milo .mobileconfig profile: $ProfilePath"
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("milo-ipa-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null

try {
  $zipTmp = Join-Path $tmp "input.zip"
  Copy-Item $InputIpa $zipTmp
  $extractDir = Join-Path $tmp "extracted"
  Expand-Archive -Path $zipTmp -DestinationPath $extractDir -Force

  $appDir = Get-ChildItem -Path (Join-Path $extractDir "Payload") -Directory -Filter "*.app" | Select-Object -First 1
  if (-not $appDir) { throw "Could not find Payload\*.app inside $InputIpa" }

  Copy-Item $ProfilePath (Join-Path $appDir.FullName "milo-bundled.mobileconfig") -Force

  $outDir = Split-Path -Parent $OutputIpa
  if ($outDir -and -not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
  if (Test-Path $OutputIpa) { Remove-Item $OutputIpa -Force }

  $outZip = Join-Path $tmp "out.zip"
  Compress-Archive -Path (Join-Path $extractDir "Payload") -DestinationPath $outZip -CompressionLevel Optimal
  Move-Item $outZip $OutputIpa -Force

  Write-Host "Ready! Personalized zero-click IPA created at: $OutputIpa" -ForegroundColor Green
  Write-Host "Install it on your iPhone using AltServer or Sideloadly."
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
