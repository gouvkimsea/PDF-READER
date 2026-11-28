param(
    [string]$Text = "Hello! Welcome to my own offline text-to-speech engine.",
    [int]$Threads = 4
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$VenvPython = Join-Path $ProjectRoot ".venv\Scripts\python.exe"
$EngineScript = Join-Path $ProjectRoot "src\tts_engine.py"
$OutputWav = Join-Path $ProjectRoot "output\welcome.wav"

if (-not (Test-Path $VenvPython)) {
    throw "Virtual environment not found at $VenvPython. Run scripts\install.ps1 first."
}

& $VenvPython $EngineScript --verify --threads $Threads --text $Text --out $OutputWav
if ($LASTEXITCODE -ne 0) {
    throw "Piper TTS verification failed."
}

Write-Host "`nVerification succeeded! WAV file generated at: $OutputWav" -ForegroundColor Green
