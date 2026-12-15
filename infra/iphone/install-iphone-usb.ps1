<#
.SYNOPSIS
  Deploys a local Milo iOS mTLS Configuration Profile (.mobileconfig) to a USB-connected iPhone via pymobiledevice3.
  For wireless setup, use the encrypted AES-256-GCM QR pairing CLI instead (npm run pair:iphone).
#>
param(
  [string]$ProfilePath = ""
)

$ErrorActionPreference = "Stop"

if (-not $ProfilePath) {
  $ProfilePath = Join-Path $HOME ".agy-remote\clients\milo-iphone.mobileconfig"
}

if (-not (Test-Path $ProfilePath)) {
  Write-Error "Profile not found at: $ProfilePath (pass -ProfilePath <path/to/milo-iphone.mobileconfig>)"
  exit 1
}

Write-Host "Checking USB-connected iPhone..."
$iphone = Get-PnpDevice -PresentOnly | Where-Object { $_.FriendlyName -match 'Apple iPhone|Apple Mobile Device' }
if ($iphone) {
  $iphone | Format-Table Status, Class, FriendlyName, InstanceId -AutoSize
} else {
  Write-Warning "No USB iPhone detected right now. Plug in and unlock your iPhone."
}

$py = Get-Command python -ErrorAction SilentlyContinue
if (-not $py) {
  Write-Error "Python 3 with pymobiledevice3 is required for USB profile install. Alternatively, run 'npm run pair:iphone' for AES-256-GCM QR pairing."
  exit 1
}

$hasPmd3 = & $py.Source -c "import pymobiledevice3; print('ok')" 2>$null
if ($hasPmd3 -ne "ok") {
  Write-Error "pymobiledevice3 is not installed. Install it via 'pip install pymobiledevice3' or use 'npm run pair:iphone'."
  exit 1
}

Write-Host "Installing profile over USB via pymobiledevice3..."
& $py.Source -m pymobiledevice3 lockdown pair
& $py.Source -m pymobiledevice3 profile install $ProfilePath
if ($LASTEXITCODE -ne 0) {
  Write-Error "USB profile installation failed (exit code $LASTEXITCODE)."
  exit $LASTEXITCODE
}

Write-Host "Profile pushed to iPhone over USB."
Write-Host "1. Open Settings -> General -> VPN & Device Management to install Milo Remote Access."
Write-Host "2. Open Settings -> General -> About -> Certificate Trust Settings to enable full trust for your Private Root CA."
