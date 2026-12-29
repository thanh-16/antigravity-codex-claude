$ErrorActionPreference = "Stop"

$pluginDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\chatgpt-codex"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverDir = Join-Path $scriptDir "server"

Write-Host "==> Kiem tra Node.js (>= 20)..." -ForegroundColor Cyan
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw "Chua cai Node.js (>= 20). Tai tai https://nodejs.org/"
}
$nodeVersion = (& node -v).Trim()
$nodeMajorRaw = (& node -p "process.versions.node.split('.')[0]").Trim()
$nodeMajor = 0
if (-not [int]::TryParse($nodeMajorRaw, [ref]$nodeMajor) -or $nodeMajor -lt 20) {
    throw "Can Node.js >= 20 (hien tai: $nodeVersion). Hay cap nhat tai https://nodejs.org/"
}
Write-Host "    Node.js: $nodeVersion"

$pluginJsonPath = Join-Path $scriptDir "plugin.json"
$pluginVersion = "2.4.0"
if (Test-Path $pluginJsonPath) {
    try {
        $manifest = Get-Content -Raw -Encoding utf8 $pluginJsonPath | ConvertFrom-Json
        if ($manifest.version) { $pluginVersion = $manifest.version }
    } catch {}
}

$resolvedScript = (Resolve-Path $scriptDir).Path.TrimEnd('\')
$resolvedTarget = if (Test-Path $pluginDir) { (Resolve-Path $pluginDir).Path.TrimEnd('\') } else { $pluginDir.TrimEnd('\') }

if ($resolvedScript -ne $resolvedTarget) {
    Write-Host "==> Copy plugin vao $pluginDir ..." -ForegroundColor Cyan
    New-Item -ItemType Directory -Force -Path $pluginDir | Out-Null

    $topItems = @("plugin.json", "mcp_config.json", "README.md", "SECURITY.md", "LICENSE", "assets", "skills")
    foreach ($item in $topItems) {
        $src = Join-Path $scriptDir $item
        $dst = Join-Path $pluginDir $item
        if (Test-Path $src) {
            if (Test-Path $dst) { Remove-Item -Path $dst -Recurse -Force }
            Copy-Item -Path $src -Destination $dst -Recurse -Force
        }
    }

    $dstServer = Join-Path $pluginDir "server"
    if (Test-Path $dstServer) { Remove-Item -Path $dstServer -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $dstServer | Out-Null

    $serverItems = @(
        "package.json",
        "package-lock.json",
        "tsconfig.json",
        "tsconfig.test.json",
        "scripts",
        "src",
        "ui",
        "tests"
    )
    foreach ($sItem in $serverItems) {
        $sSrc = Join-Path $serverDir $sItem
        $sDst = Join-Path $dstServer $sItem
        if (Test-Path $sSrc) {
            Copy-Item -Path $sSrc -Destination $sDst -Recurse -Force
        }
    }
    $serverDir = $dstServer
}

Write-Host "==> Cai dat dependencies & build MCP Server + MCP App UI (v$pluginVersion)..." -ForegroundColor Cyan
Push-Location $serverDir
try {
    & npm ci
    if ($LASTEXITCODE -ne 0) { throw "npm ci that bai." }
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build that bai." }
} finally {
    Pop-Location
}

Write-Host ""
Write-Host "Cai dat thanh cong plugin Codex · Claude · AI Bridge (v$pluginVersion)!" -ForegroundColor Green
Write-Host "Buoc tiep theo:"
Write-Host "  1. Cai 1 hoac nhieu nha cung cap ban muon dung:"
Write-Host "     - OpenAI Codex:  npm install -g @openai/codex  (hoac extension OpenAI Codex)"
Write-Host "     - Claude Code:   npm install -g @anthropic-ai/claude-code"
Write-Host "     - DeepSeek/OpenRouter/Groq/Ollama: cau hinh truc tiep trong bang dieu khien"
Write-Host "  2. Mo lai (hoac Refresh) Google Antigravity."
Write-Host "  3. Chat trong Antigravity: 'Mo bang dieu khien Codex & Claude'."
