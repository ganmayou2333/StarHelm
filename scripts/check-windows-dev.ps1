#Requires -Version 5.1
<#
.SYNOPSIS
Checks the Windows development environment of a StarHelm worktree.

.DESCRIPTION
Reads local tool versions and the installed packages of this worktree without
changing anything: it does not install dependencies, start the Hub, start
Claude Code or call a model. A missing optional Claude Code ACP bridge is
reported and allowed unless -RequireClaudeBridge is passed.
#>
[CmdletBinding()]
param(
    [switch] $RequireClaudeBridge
)

$ErrorActionPreference = 'Stop'

function Get-Application {
    param(
        [string] $Name,
        [string] $Hint
    )

    $tool = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $tool) {
        throw "Missing $Name on PATH. $Hint"
    }

    return $tool
}

function Get-ToolVersion {
    param(
        $Tool,
        [string] $Name
    )

    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $Tool.Source --version 2>&1
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
    if ($exitCode -ne 0) {
        throw "Could not read the version of $Name (exit $exitCode). Run '$($Tool.Source) --version' to inspect it."
    }

    $first = @($output | ForEach-Object { "$_".Trim() } | Where-Object { $_ -ne '' }) |
        Select-Object -First 1
    if (-not $first) {
        throw "Could not read the version of ${Name}: the command printed nothing."
    }

    return $first
}

function Read-JsonFile {
    param(
        [string] $Path,
        [string] $Label
    )

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "$Label is missing: $Path"
    }

    try {
        return Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json
    } catch {
        throw "$Label could not be parsed as JSON: $($_.Exception.Message)"
    }
}

function Invoke-NodeJson {
    param(
        [string] $NodePath,
        [string] $Script,
        [string] $JsonPath,
        [string] $Label
    )

    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $NodePath -e $Script $JsonPath 2>&1
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
    if ($exitCode -ne 0) {
        $detail = @($output | ForEach-Object { "$_".Trim() } | Where-Object { $_ -ne '' }) -join ' '
        throw "$Label could not be parsed as JSON: $detail"
    }

    $text = (@($output | ForEach-Object { "$_" }) -join '').Trim()
    try {
        return $text | ConvertFrom-Json
    } catch {
        throw "$Label could not be read: $($_.Exception.Message)"
    }
}

try {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
        throw 'Run this preflight on Windows.'
    }

    $repoRoot = Split-Path -Parent $PSScriptRoot
    $nodeHint = 'Install Node.js 24 or later from https://nodejs.org and add it to PATH, then open a new terminal.'
    $bridgeName = '@agentclientprotocol/claude-agent-acp'

    $gitTool = Get-Application -Name 'git' -Hint 'Install Git for Windows and add its cmd directory to PATH, then open a new terminal.'
    $nodeTool = Get-Application -Name 'node' -Hint $nodeHint

    $gitVersion = Get-ToolVersion -Tool $gitTool -Name 'git'
    $nodeVersion = Get-ToolVersion -Tool $nodeTool -Name 'node'
    if ($nodeVersion -notmatch '^v(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)') {
        throw "Could not understand the Node.js version '$nodeVersion'. StarHelm requires Node.js 24 or later."
    }
    if ([int] $Matches['major'] -lt 24) {
        throw "StarHelm requires Node.js 24 or later. Found $nodeVersion. $nodeHint"
    }

    $npmTool = Get-Application -Name 'npm' -Hint 'npm ships with Node.js 24. Reinstall Node.js and open a new terminal.'
    $npmVersion = Get-ToolVersion -Tool $npmTool -Name 'npm'

    $devVersions = @()
    $missingDev = @()
    foreach ($dev in @(
            @{ Name = 'typescript'; Label = 'TypeScript' },
            @{ Name = '@types/node'; Label = '@types/node' }
        )) {
        $devName = $dev.Name
        $relative = ('node_modules/' + $devName + '/package.json') -replace '/', '\'
        $devManifestPath = Join-Path $repoRoot $relative
        if (-not (Test-Path -LiteralPath $devManifestPath -PathType Leaf)) {
            $missingDev += $devName
            continue
        }
        try {
            $devManifest = Get-Content -Raw -LiteralPath $devManifestPath | ConvertFrom-Json
        } catch {
            throw "The installed development dependency $devName could not be read: $($_.Exception.Message). Run 'npm ci' in $repoRoot to restore it."
        }
        $devDir = Split-Path -Parent $devManifestPath
        if ($devName -eq 'typescript') {
            $compilerEntry = Join-Path $devDir 'lib\tsc.js'
            if (-not (Test-Path -LiteralPath $compilerEntry -PathType Leaf)) {
                throw "The installed TypeScript package is incomplete: the compiler entry lib/tsc.js is missing. Run 'npm ci' in $repoRoot to install the locked devDependencies."
            }
        } else {
            $typesEntry = $devManifest.types
            if (-not $typesEntry) {
                $typesEntry = $devManifest.typings
            }
            if (-not $typesEntry) {
                $typesEntry = 'index.d.ts'
            }
            $typesRelative = ($typesEntry -replace '^\./', '') -replace '/', '\'
            $typesEntryPath = Join-Path $devDir $typesRelative
            if (-not (Test-Path -LiteralPath $typesEntryPath -PathType Leaf)) {
                throw "The installed @types/node package is incomplete: the declaration entry $typesEntry is missing. Run 'npm ci' in $repoRoot to install the locked devDependencies."
            }
        }
        $devVersions += "$($dev.Label): $($devManifest.version)"
    }
    if ($missingDev.Count -gt 0) {
        throw "Development dependencies are missing in $repoRoot ($($missingDev -join ', ')). Run 'npm ci' in $repoRoot to install the locked devDependencies."
    }

    $manifestPath = Join-Path $repoRoot 'package.json'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw "package.json is missing: $manifestPath"
    }
    $manifestScript = "const fs=require('node:fs');try{const m=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const o=m&&typeof m==='object'?m.optionalDependencies:null;const p=o&&typeof o==='object'?o['@agentclientprotocol/claude-agent-acp']:null;process.stdout.write(JSON.stringify({bridgePin:typeof p==='string'?p:null}));}catch(e){process.stderr.write(e instanceof Error?e.message:String(e));process.exit(2);}"
    $manifestFacts = Invoke-NodeJson -NodePath $nodeTool.Source -Script $manifestScript -JsonPath $manifestPath -Label 'package.json'
    $pinnedBridge = $manifestFacts.bridgePin
    if (-not $pinnedBridge) {
        throw "package.json does not pin $bridgeName in optionalDependencies. Restore the repository manifest before running the preflight."
    }

    $lockPath = Join-Path $repoRoot 'package-lock.json'
    if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) {
        throw "package-lock.json is missing: $lockPath"
    }
    $lockScript = "const fs=require('node:fs');try{const l=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));const p=l&&typeof l==='object'?l.packages:null;const r=p&&typeof p==='object'?p['']:null;const o=r&&typeof r==='object'?r.optionalDependencies:null;const pin=o&&typeof o==='object'?o['@agentclientprotocol/claude-agent-acp']:null;const e=p&&typeof p==='object'?p['node_modules/@agentclientprotocol/claude-agent-acp']:null;const v=e&&typeof e==='object'?e.version:null;process.stdout.write(JSON.stringify({lockPin:typeof pin==='string'?pin:null,lockVersion:typeof v==='string'?v:null}));}catch(e){process.stderr.write(e instanceof Error?e.message:String(e));process.exit(2);}"
    $lockFacts = Invoke-NodeJson -NodePath $nodeTool.Source -Script $lockScript -JsonPath $lockPath -Label 'package-lock.json'
    if ($lockFacts.lockPin -ne $pinnedBridge -or $lockFacts.lockVersion -ne $pinnedBridge) {
        throw "package.json pins $bridgeName at $pinnedBridge, but package-lock.json records version '$($lockFacts.lockVersion)' (optional pin '$($lockFacts.lockPin)'). Restore the matching lockfile before running the preflight."
    }

    Write-Output "Git: $($gitVersion -replace '^git version ', '')"
    Write-Output "Node.js: $nodeVersion"
    Write-Output "npm: $npmVersion"
    foreach ($line in $devVersions) {
        Write-Output $line
    }

    $bridgeBase = ('node_modules/' + $bridgeName) -replace '/', '\'
    $bridgeManifestPath = Join-Path $repoRoot (Join-Path $bridgeBase 'package.json')
    $bridgeEntryPath = Join-Path $repoRoot (Join-Path $bridgeBase 'dist\index.js')
    if (Test-Path -LiteralPath $bridgeManifestPath -PathType Leaf) {
        try {
            $bridgeManifest = Get-Content -Raw -LiteralPath $bridgeManifestPath | ConvertFrom-Json
            $installedBridge = "$($bridgeManifest.version)"
        } catch {
            throw "The installed Claude Code ACP bridge ($bridgeName) could not be read: $($_.Exception.Message). Run 'npm ci' in $repoRoot to restore the pinned bridge."
        }
        if (-not (Test-Path -LiteralPath $bridgeEntryPath -PathType Leaf)) {
            throw "The installed Claude Code ACP bridge ($bridgeName $installedBridge) is incomplete: dist/index.js is missing. Run 'npm ci' in $repoRoot to reinstall the pinned bridge $pinnedBridge."
        }
        if ($installedBridge -ne $pinnedBridge) {
            throw "The installed Claude Code ACP bridge ($installedBridge) does not match the version pinned by the repository ($pinnedBridge). Run 'npm ci' in $repoRoot to restore the pinned bridge."
        }
        Write-Output "Claude Code ACP bridge (local package): $installedBridge"
    } elseif ($RequireClaudeBridge) {
        throw "Claude Code ACP bridge ($bridgeName $pinnedBridge) is missing in $repoRoot. Run 'npm ci' in $repoRoot with optional dependencies included (do not pass --omit=optional)."
    } else {
        Write-Output 'Claude Code ACP bridge (local package): missing; optional for ordinary regression. Install it with npm ci before bridge smoke tests or controlled-task acceptance.'
    }

    Write-Output 'Preflight passed: required tools, development dependencies and repository pins are available. This only checks local availability; it does not start the Hub, install dependencies, call a model, or verify Claude Code login, permissions or controlled-task isolation.'
    exit 0
} catch {
    [Console]::Error.WriteLine("Preflight failed: $($_.Exception.Message)")
    exit 1
}
