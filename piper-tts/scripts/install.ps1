param(
    [string]$VoiceName = "en_US-lessac-medium",
    [switch]$ForceRedownload
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$VenvDir = Join-Path $ProjectRoot ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$RequirementsFile = Join-Path $ProjectRoot "requirements.txt"
$ModelsDir = Join-Path $ProjectRoot "models"
$OutputDir = Join-Path $ProjectRoot "output"

New-Item -ItemType Directory -Force -Path $ModelsDir, $OutputDir | Out-Null

function Resolve-Python311 {
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $pyLauncher = Get-Command py -ErrorAction SilentlyContinue
        if ($pyLauncher) {
            $py311Path = & py -3.11 -c "import sys; print(sys.executable)" 2>$null
            if ($LASTEXITCODE -eq 0 -and $py311Path) {
                return ($py311Path | Select-Object -First 1).Trim()
            }
        }

        $uvCmd = Get-Command uv -ErrorAction SilentlyContinue
        if ($uvCmd) {
            & uv python install 3.11 2>$null | Out-Null
            if ($LASTEXITCODE -eq 0) {
                $uvPy = (& uv python find 3.11 2>$null | Select-Object -First 1).Trim()
                if ($uvPy) {
                    return $uvPy
                }
            }
        }
    } finally {
        $ErrorActionPreference = $prevPref
    }

    throw "Python 3.11 is required, but neither 'py -3.11' nor 'uv' Python 3.11 could be located. Install Python 3.11 (64-bit) or uv first."
}

Write-Host "[1/4] Locating 64-bit Python 3.11..." -ForegroundColor Cyan
$Python311 = Resolve-Python311
Write-Host "Using Python 3.11: $Python311"

if (-not (Test-Path $VenvPython)) {
    Write-Host "[2/4] Creating dedicated Python 3.11 virtual environment at $VenvDir..." -ForegroundColor Cyan
    $uvCmd = Get-Command uv -ErrorAction SilentlyContinue
    if ($uvCmd) {
        & uv venv --python 3.11 --seed $VenvDir
    } else {
        & $Python311 -m venv $VenvDir
    }
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to create Python 3.11 virtual environment."
    }
} else {
    Write-Host "[2/4] Reusing existing virtual environment at $VenvDir" -ForegroundColor Cyan
}

Write-Host "[3/4] Installing minimal CPU-only Piper TTS dependencies..." -ForegroundColor Cyan
$uvCmd = Get-Command uv -ErrorAction SilentlyContinue
if ($uvCmd) {
    & uv pip install --python $VenvPython -r $RequirementsFile
} else {
    & $VenvPython -m pip install --upgrade pip
    & $VenvPython -m pip install -r $RequirementsFile
}
if ($LASTEXITCODE -ne 0) {
    throw "Failed to install Piper TTS requirements."
}

$ModelOnnx = Join-Path $ModelsDir "$VoiceName.onnx"
$ModelJson = Join-Path $ModelsDir "$VoiceName.onnx.json"

if ($ForceRedownload -or -not (Test-Path $ModelOnnx) -or -not (Test-Path $ModelJson)) {
    Write-Host "[4/4] Downloading voice model '$VoiceName' and matching JSON config..." -ForegroundColor Cyan
    $dlArgs = @("-m", "piper.download_voices", "--download-dir", $ModelsDir)
    if ($ForceRedownload) {
        $dlArgs += "--force-redownload"
    }
    $dlArgs += $VoiceName
    & $VenvPython @dlArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to download voice model '$VoiceName'."
    }
} else {
    Write-Host "[4/4] Voice model '$VoiceName' and config already cached locally." -ForegroundColor Cyan
}

Write-Host "`nSetup complete. Run scripts\verify.ps1 to test offline CPU synthesis." -ForegroundColor Green
