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
    $items = @("plugin.json", "mcp_config.json", "README.md", "LICENSE", "assets", "skills", "server")
    foreach ($item in $items) {
        $src = Join-Path $scriptDir $item
        if (Test-Path $src) {
            Copy-Item -Path $src -Destination $pluginDir -Recurse -Force
        }
    }
    $serverDir = Join-Path $pluginDir "server"
}

Write-Host "==> Cai dat dependencies & build MCP Server + MCP App UI..." -ForegroundColor Cyan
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
Write-Host "Cai dat thanh cong plugin chatgpt-codex!" -ForegroundColor Green
Write-Host "Buoc tiep theo:"
Write-Host "  1. Dam bao da cai OpenAI Codex CLI (extension ChatGPT/Codex cua OpenAI hoac: npm i -g @openai/codex)."
Write-Host "  2. Mo lai (hoac Refresh) Google Antigravity."
Write-Host "  3. Chat trong Antigravity: 'Mo bang dieu khien ChatGPT & Codex' va bam dang nhap tai khoan ChatGPT."
