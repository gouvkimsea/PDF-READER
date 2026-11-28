param(
    [int]$ApiPort = 8000,
    [int]$UiPort = 5173
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$FrontendDir = Join-Path $ProjectRoot "frontend"
$ServeScript = Join-Path $PSScriptRoot "serve.ps1"

if (-not (Test-Path (Join-Path $FrontendDir "node_modules"))) {
    Write-Host "Installing frontend dependencies..." -ForegroundColor Cyan
    Push-Location $FrontendDir
    try {
        npm install
    } finally {
        Pop-Location
    }
}

Write-Host "Starting Piper FastAPI backend on http://127.0.0.1:$ApiPort ..." -ForegroundColor Cyan
$apiProc = Start-Process -FilePath "powershell.exe" `
    -ArgumentList "-NoExit", "-ExecutionPolicy", "Bypass", "-File", $ServeScript, "-BindHost", "127.0.0.1", "-Port", "$ApiPort" `
    -PassThru

Write-Host "Starting Piper React UI on http://localhost:$UiPort ..." -ForegroundColor Green
Push-Location $FrontendDir
try {
    $env:VITE_PIPER_API_URL = "http://127.0.0.1:$ApiPort"
    npm run dev -- --port $UiPort
} finally {
    Pop-Location
    if ($apiProc -and -not $apiProc.HasExited) {
        Stop-Process -Id $apiProc.Id -Force -ErrorAction SilentlyContinue
    }
}
