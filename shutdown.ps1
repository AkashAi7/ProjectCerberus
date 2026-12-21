$ErrorActionPreference = "Stop"
Push-Location $PSScriptRoot
try {
    npm run shutdown
    if ($LASTEXITCODE -ne 0) { throw "Cerberus shutdown failed." }
} finally {
    Pop-Location
}
