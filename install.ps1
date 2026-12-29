$ErrorActionPreference = "Stop"

$pluginDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\chatgpt-codex"
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverDir = Join-Path $scriptDir "server"

Write-Host "==> Kiem tra Node.js..." -ForegroundColor Cyan
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw "Chua cai Node.js (>= 20). Tai tai https://nodejs.org/"
}
$nodeVersion = (& node -v).Trim()
Write-Host "    Node.js: $nodeVersion"

$resolvedScript = (Resolve-Path $scriptDir).Path.TrimEnd('\')
$resolvedTarget = if (Test-Path $pluginDir) { (Resolve-Path $pluginDir).Path.TrimEnd('\') } else { $pluginDir.TrimEnd('\') }

if ($resolvedScript -ne $resolvedTarget) {
    Write-Host "==> Copy plugin vao $pluginDir ..." -ForegroundColor Cyan
    New-Item -ItemType Directory -Force -Path $pluginDir | Out-Null
    $items = @("plugin.json", "mcp_config.json", "README.md", "SECURITY.md", "LICENSE", "assets", "skills", "server")
    foreach ($item in $items) {
        $src = Join-Path $scriptDir $item
        $dst = Join-Path $pluginDir $item
        if (Test-Path $src) {
            if (Test-Path $dst) {
                Remove-Item -Path $dst -Recurse -Force
            }
            Copy-Item -Path $src -Destination $dst -Recurse -Force
        }
    }
    $serverDir = Join-Path $pluginDir "server"
}

Write-Host "==> Cai dat dependencies & build MCP Server + MCP App UI (v2.0.0)..." -ForegroundColor Cyan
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
Write-Host "Cai dat thanh cong plugin Codex · Claude · AI Bridge!" -ForegroundColor Green
Write-Host "Buoc tiep theo:"
Write-Host "  1. Cai 1 hoac nhieu nha cung cap ban muon dung:"
Write-Host "     - OpenAI Codex:  npm install -g @openai/codex  (hoac extension OpenAI Codex)"
Write-Host "     - Claude Code:   npm install -g @anthropic-ai/claude-code"
Write-Host "     - DeepSeek/OpenRouter/Groq/Ollama: cau hinh truc tiep trong bang dieu khien"
Write-Host "  2. Mo lai (hoac Refresh) Google Antigravity."
Write-Host "  3. Chat trong Antigravity: 'Mo bang dieu khien Codex & Claude'."
