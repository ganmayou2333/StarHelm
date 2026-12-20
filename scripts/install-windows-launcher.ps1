#Requires -Version 7

<#

.SYNOPSIS

  Publish, install and verify the trusted StarHelm Windows launcher.

.DESCRIPTION

  The launcher is installed in a per-user directory whose ACL grants write only

  to the current user, SYSTEM and Administrators. The config records the exact

  launcher SHA-256 and must live outside any task repository. This script never

  registers an executor and never enables a real check or Codex path.

#>

param(

  [Parameter(Mandatory = $true)][string] $ConfigPath,

  [string] $InstallRoot = "$env:LOCALAPPDATA\StarHelm\launcher",

  [string] $Version = 'v1',

  [string] $ProjectPath = (Join-Path $PSScriptRoot '..\src\windows-launcher\StarHelm.Launcher.csproj'),

  [string] $AuditDir,

  [string] $EvidencePath,

  [string[]] $AllowedRoot = @(),

  [string[]] $Executable = @(),
  [ValidateSet('checks', 'codex-readonly', 'codex-write', 'claude-code-readonly', 'claude-code-write')][string] $Purpose = 'checks',
  [string[]] $Capability = @(),
  [string[]] $EnvAllowlist = @(),
  [ValidateSet('appcontainer', 'job-only')][string] $TokenMode = 'appcontainer'
)

$ErrorActionPreference = 'Stop'

if (-not [System.Runtime.InteropServices.RuntimeInformation]::IsOSPlatform([System.Runtime.InteropServices.OSPlatform]::Windows)) {

  throw 'This installer only runs on Windows.'

}

if ([System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne [System.Runtime.InteropServices.Architecture]::X64) {

  throw 'This installer requires x64.'

}

foreach ($required in @($ProjectPath, $ConfigPath, $AuditDir, $EvidencePath)) {

  if ([string]::IsNullOrWhiteSpace($required)) { throw 'ConfigPath, AuditDir and EvidencePath are required.' }

}

if ($AllowedRoot.Count -eq 0 -or $Executable.Count -eq 0) {

  throw 'Specify at least one -AllowedRoot and one -Executable.'

}

# The check sandbox must be enforced by StarHelm itself. Job-only confines the
# process tree but delegates the write boundary to the payload, so it can never
# stand in for the checks mechanism. Refuse before publishing anything, so a
# rejected install never overwrites an existing valid install.
if ($TokenMode -eq 'job-only' -and $Purpose -eq 'checks') {

  throw 'job-only token mode is not allowed for the checks purpose; a formal check must be confined by StarHelm'

}

if ($TokenMode -eq 'job-only' -and $Capability.Count -gt 0) {

  throw 'job-only token mode cannot request AppContainer capabilities'

}

$current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value

$icacls = Join-Path $env:WINDIR 'System32\icacls.exe'

# An earlier build kept its grant records beside the audit directory. Any record

# there means a launch may still hold write access to some worktree that this

# build cannot enumerate. Refuse before touching anything: this script never

# deletes records and never rewrites task ACLs.

$auditRoot = (Resolve-Path -LiteralPath $AuditDir -ErrorAction Stop).Path

$legacyDir = Join-Path $auditRoot 'grants'

if (Test-Path -LiteralPath $legacyDir -PathType Container) {

  $legacy = @(Get-ChildItem -LiteralPath $legacyDir -Filter '*.json' -File -ErrorAction Stop)

  if ($legacy.Count -gt 0) {

    $list = ($legacy | ForEach-Object { $_.FullName }) -join "`n  "

    throw ("AuditDir contains {0} legacy grant record(s) from an earlier build:`n  {1}`n" -f $legacy.Count, $list) +

      'Verify them before installing: remove the recorded AppContainer ACE from each listed work directory, then delete the record files. ' +

      'This installer does not delete records or change ACLs.'

  }

}

function Secure-Directory([string] $Directory) {

  if (-not (Test-Path -LiteralPath $Directory -PathType Container)) { New-Item -ItemType Directory -Path $Directory -Force | Out-Null }

  & $icacls $Directory /inheritance:r /Q | Out-Null

  & $icacls $Directory '/grant:r' "*$current`:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' /Q | Out-Null

  if ($LASTEXITCODE -ne 0) { throw "failed to secure directory: $Directory" }

}

function Secure-File([string] $File) {

  & $icacls $File /inheritance:r '/grant:r' "*$current`:F" '*S-1-5-18:F' '*S-1-5-32-544:F' /Q | Out-Null

  if ($LASTEXITCODE -ne 0) { throw "failed to secure file: $File" }

}

$publish = Join-Path ([IO.Path]::GetTempPath()) ('starhelm-launcher-publish-' + [guid]::NewGuid().ToString('N'))

try {

  dotnet publish $ProjectPath -c Release -r win-x64 --self-contained --nologo -o $publish

  if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed: $LASTEXITCODE" }

  $exe = Join-Path $publish 'StarHelmLauncher.exe'

  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Published launcher executable is missing.' }

  $dll = [IO.Path]::ChangeExtension($exe, '.dll')

  $sha = [System.Security.Cryptography.SHA256]::Create()

  $bytes = [IO.File]::ReadAllBytes($exe) + [IO.File]::ReadAllBytes($dll)

  $hash = [Convert]::ToHexString($sha.ComputeHash($bytes)).ToLowerInvariant()

  $install = Join-Path $InstallRoot $Version

  Secure-Directory $install

  Get-ChildItem -LiteralPath $publish | Copy-Item -Destination $install -Recurse -Force

  $installedExe = Join-Path $install 'StarHelmLauncher.exe'

  $manifestPath = Join-Path $install 'install-manifest.json'

  $manifest = [ordered]@{

    schemaVersion  = 1

    launcherSha256 = $hash

    installPath    = $installedExe

    installedAt    = (Get-Date).ToUniversalTime().ToString('o')

  }

  if (Test-Path -LiteralPath $manifestPath) { Secure-File $manifestPath }

  $manifest | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $manifestPath -Encoding utf8

  Secure-File $manifestPath

  $executables = foreach ($item in $Executable) {

    $resolved = (Resolve-Path -LiteralPath $item -ErrorAction Stop).Path

    [pscustomobject]@{ path = $resolved; sha256 = (Get-FileHash -LiteralPath $resolved -Algorithm SHA256).Hash.ToLowerInvariant() }

  }

  $mechanism = if ($TokenMode -eq 'job-only') { 'windows-job-object-delegated-sandbox' } else { 'windows-appcontainer-token' }
  $config = [ordered]@{

    schemaVersion   = 1

    purpose         = $Purpose

    mechanism       = $mechanism

    launcherSha256  = $hash

    profileName     = "StarHelmLauncher-$Version"

    executables     = @($executables)

    allowedRoots    = @($AllowedRoot | ForEach-Object { (Resolve-Path -LiteralPath $_ -ErrorAction Stop).Path })

    auditDir        = (Resolve-Path -LiteralPath $AuditDir -ErrorAction Stop).Path

    evidencePath    = (Resolve-Path -LiteralPath $EvidencePath -ErrorAction Stop).Path

    measuredAt      = (Get-Date).ToUniversalTime().ToString('o')
    capabilities    = @($Capability)
    envAllowlist    = @($EnvAllowlist)
    tokenMode       = $TokenMode

  }

  $configDir = Split-Path -Parent $ConfigPath

  Secure-Directory $configDir

  Secure-Directory $AuditDir

  foreach ($root in $AllowedRoot) { Secure-Directory $root }

  if (Test-Path -LiteralPath $ConfigPath) { Secure-File $ConfigPath }

  $config | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $ConfigPath -Encoding utf8

  Secure-File $ConfigPath

  $verifyJson = (& $installedExe verify --config $ConfigPath) -join "`n"

  if ($LASTEXITCODE -ne 0) { throw "launcher verification failed: $LASTEXITCODE`n$verifyJson" }

  $verification = $verifyJson | ConvertFrom-Json

  $marker = Join-Path $env:LOCALAPPDATA ("StarHelm\grants\{0}\profile.marker" -f $verification.profileSid.ToLowerInvariant())

  if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) {

    throw "launcher verification did not register the profile: $marker"

  }

  "INSTALLED=$installedExe"

  "LAUNCHER_SHA256=$hash"

  "CONFIG=$ConfigPath"

  "MANIFEST=$manifestPath"

  "TRUSTED_SUBJECTS=current-user($current),SYSTEM,Administrators"

}

finally {

  if (Test-Path -LiteralPath $publish) { Remove-Item -LiteralPath $publish -Recurse -Force -ErrorAction SilentlyContinue }

}

