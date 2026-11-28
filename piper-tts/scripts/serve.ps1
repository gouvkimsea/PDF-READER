param(
    [string]$BindHost = "127.0.0.1",
    [int]$Port = 8000
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$VenvPython = Join-Path $ProjectRoot ".venv\Scripts\python.exe"

if (-not (Test-Path $VenvPython)) {
    throw "Virtual environment not found at $VenvPython. Run scripts\install.ps1 first."
}

Push-Location $ProjectRoot
try {
    Write-Host "Starting Local Piper TTS API on http://${BindHost}:${Port} (Swagger: http://${BindHost}:${Port}/docs)" -ForegroundColor Cyan
    & $VenvPython -m uvicorn src.api:app --host $BindHost --port $Port --workers 1 --no-server-header
} finally {
    Pop-Location
}
