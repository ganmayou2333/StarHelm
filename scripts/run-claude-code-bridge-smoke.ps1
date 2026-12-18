#Requires -Version 5.1
<#
.SYNOPSIS
Runs one operator-enabled Claude Code ACP bridge smoke scenario on Windows.

.DESCRIPTION
Stops before Node can start a test when the strict environment preflight or
the backend build fails. The repository bridge entry confirmed by the strict
preflight is passed to the test process through STARHELM_CLAUDE_CODE_BRIDGE.
The logged-in write scenario and the login-failure scenario are separate runs.
The login-failure run removes the Claude Code credential variables inherited
from the calling shell for that test child process only, and restores them
afterwards. These scenarios use the real Claude Code account and may call a
model; run them only when the operator has chosen to do so.
#>
[CmdletBinding()]
param(
    [ValidateSet('write', 'login-failure')]
    [string] $Scenario = 'write'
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

try {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
        throw 'Run the Claude Code bridge smoke on Windows.'
    }

    $repoRoot = Split-Path -Parent $PSScriptRoot

    Write-Output '==> Strict preflight'
    & (Join-Path $PSScriptRoot 'check-windows-dev.ps1') -RequireClaudeBridge
    if ($LASTEXITCODE -ne 0) {
        throw "Strict preflight failed (exit $LASTEXITCODE). Fix the environment before running the Claude Code bridge smoke; no model was started."
    }

    $npmTool = Get-Application -Name 'npm' -Hint 'npm ships with Node.js 24. Reinstall Node.js and open a new terminal.'
    Write-Output '==> Build: npm run build'
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    Push-Location -LiteralPath $repoRoot
    try {
        & $npmTool.Source run build
        $buildExit = $LASTEXITCODE
    } finally {
        Pop-Location
        $ErrorActionPreference = $previous
    }
    if ($buildExit -ne 0) {
        throw "Build failed (exit $buildExit). Fix the build before running the Claude Code bridge smoke; no model was started."
    }

    $bridgeEntry = Join-Path $repoRoot 'node_modules\@agentclientprotocol\claude-agent-acp\dist\index.js'
    if (-not (Test-Path -LiteralPath $bridgeEntry -PathType Leaf)) {
        throw "The repository bridge entry is missing: $bridgeEntry. Run npm ci before running the Claude Code bridge smoke; no model was started."
    }
    $testEntry = Join-Path $repoRoot 'dist\test\hub-claude-code-e2e.test.js'
    if (-not (Test-Path -LiteralPath $testEntry -PathType Leaf)) {
        throw "The built bridge smoke test is missing: $testEntry. Run npm run build before running the Claude Code bridge smoke; no model was started."
    }

    if ($Scenario -eq 'write') {
        $pattern = 'a real Claude Code session changes a file in a temporary repository'
    } else {
        $pattern = 'the real bridge without an account is a readable error, not a crash'
    }
    $nodeTool = Get-Application -Name 'node' -Hint 'Install Node.js 24 or later from https://nodejs.org and open a new terminal.'

    $oldBridge = $env:STARHELM_CLAUDE_CODE_BRIDGE
    $oldE2e = $env:STARHELM_CLAUDE_CODE_E2E
    $savedCredentials = @{}
    $env:STARHELM_CLAUDE_CODE_BRIDGE = $bridgeEntry
    $env:STARHELM_CLAUDE_CODE_E2E = '1'
    if ($Scenario -eq 'login-failure') {
        foreach ($name in @(
                'ANTHROPIC_API_KEY',
                'ANTHROPIC_AUTH_TOKEN',
                'ANTHROPIC_BASE_URL',
                'CLAUDE_CONFIG_DIR',
                'CLAUDE_CODE_OAUTH_TOKEN',
                'CLAUDE_CODE_USE_BEDROCK',
                'CLAUDE_CODE_USE_VERTEX',
                'CLAUDE_CODE_USE_FOUNDRY'
            )) {
            $savedCredentials[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
            Remove-Item -LiteralPath ('Env:' + $name) -ErrorAction SilentlyContinue
        }
    }
    try {
        Write-Output "==> Claude Code bridge smoke ($Scenario)"
        Write-Output "Bridge entry: $bridgeEntry"
        $previous = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        Push-Location -LiteralPath $repoRoot
        try {
            $output = & $nodeTool.Source --test "--test-name-pattern=$pattern" $testEntry 2>&1
            $testExit = $LASTEXITCODE
        } finally {
            Pop-Location
            $ErrorActionPreference = $previous
        }
        foreach ($line in $output) {
            Write-Output "$line"
        }
        if ($testExit -ne 0) {
            throw "Claude Code bridge smoke ($Scenario) failed (exit $testExit)."
        }
        $summary = (@($output | ForEach-Object { "$_" }) -join "`n")
        if ($summary -notmatch '(?m)(^|\s)pass [1-9]\d*(\s|$)') {
            throw "Claude Code bridge smoke ($Scenario) did not run its test. Check the scenario test name and the built test file."
        }
    } finally {
        if ($null -eq $oldBridge) {
            Remove-Item Env:STARHELM_CLAUDE_CODE_BRIDGE -ErrorAction SilentlyContinue
        } else {
            $env:STARHELM_CLAUDE_CODE_BRIDGE = $oldBridge
        }
        if ($null -eq $oldE2e) {
            Remove-Item Env:STARHELM_CLAUDE_CODE_E2E -ErrorAction SilentlyContinue
        } else {
            $env:STARHELM_CLAUDE_CODE_E2E = $oldE2e
        }
        foreach ($name in $savedCredentials.Keys) {
            if ($null -eq $savedCredentials[$name]) {
                Remove-Item -LiteralPath ('Env:' + $name) -ErrorAction SilentlyContinue
            } else {
                [Environment]::SetEnvironmentVariable($name, $savedCredentials[$name], 'Process')
            }
        }
    }

    Write-Output "Claude Code bridge smoke ($Scenario) passed."
    exit 0
} catch {
    [Console]::Error.WriteLine("Bridge smoke stopped: $($_.Exception.Message)")
    exit 1
}
