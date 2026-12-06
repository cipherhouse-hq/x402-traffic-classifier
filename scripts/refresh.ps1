<#
.SYNOPSIS
  Idempotent, unattended refresh of the CipherHouse x402 Base Payer Classifier.
.DESCRIPTION
  1. Indexes the rolling 30-day Base mainnet window into a temporary staging directory.
  2. Validates the staged JSON outputs (non-zero payers and settlements).
  3. Atomically replaces public/data/dashboard.json and public/data/payers.json ONLY on success.
  4. Redeploys to Cloudflare Pages (cipherhouse-x402-classifier, branch main).
  Exits non-zero on any failure and leaves the previous live data untouched if indexing fails.
#>
[CmdletBinding()]
param(
    [int]$Days = 30,
    [int]$WindowsPerDay = 2,
    [int]$WindowSeconds = 500,
    [switch]$SkipDeploy
)

$ErrorActionPreference = "Stop"
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$StageDir = Join-Path ([System.IO.Path]::GetTempPath()) ("x402-refresh-" + [guid]::NewGuid().ToString("N"))
$LogPath = Join-Path ([System.IO.Path]::GetTempPath()) "cipherhouse-x402-refresh.log"
try { Start-Transcript -Path $LogPath -Force | Out-Null } catch {}

foreach ($p in @((Join-Path $env:APPDATA "npm"), "C:\nvm4w\nodejs", "C:\Program Files\nodejs")) {
    if ((Test-Path $p) -and ($env:PATH -notlike "*$p*")) {
        $env:PATH = "$p;$env:PATH"
    }
}

try {
    Push-Location $RepoRoot
    New-Item -ItemType Directory -Path $StageDir -Force | Out-Null

    Write-Host "[refresh] Indexing rolling ${Days}d Base x402 window into staging dir..."
    & python -u "src/indexer.py" --days $Days --windows-per-day $WindowsPerDay --window-seconds $WindowSeconds --out-dir $StageDir
    if ($LASTEXITCODE -ne 0) {
        throw "Indexer failed with exit code $LASTEXITCODE; live data untouched."
    }

    $stagedDash = Join-Path $StageDir "dashboard.json"
    $stagedPayers = Join-Path $StageDir "payers.json"
    if (-not (Test-Path $stagedDash) -or -not (Test-Path $stagedPayers)) {
        throw "Staged JSON files missing; live data untouched."
    }

    $dashObj = Get-Content $stagedDash -Raw | ConvertFrom-Json
    $payersObj = Get-Content $stagedPayers -Raw | ConvertFrom-Json
    if ([int]$dashObj.totals.unique_payers -le 0 -or [int]$dashObj.totals.total_payments -le 0) {
        throw "Validation failed: zero payers or payments in staged dashboard.json; live data untouched."
    }
    if ($payersObj.payers.Count -ne [int]$dashObj.totals.unique_payers) {
        throw "Validation failed: payers.json count mismatch; live data untouched."
    }

    $liveDataDir = Join-Path $RepoRoot "public\data"
    New-Item -ItemType Directory -Path $liveDataDir -Force | Out-Null
    Copy-Item -Path $stagedDash -Destination (Join-Path $liveDataDir "dashboard.json") -Force
    Copy-Item -Path $stagedPayers -Destination (Join-Path $liveDataDir "payers.json") -Force

    $generatedAt = [datetimeoffset]::Parse([string]$dashObj.meta.generated_at).ToUniversalTime().ToString("yyyy-MM-dd HH:mm:ss 'UTC'")
    $indexPath = Join-Path $RepoRoot "public\index.html"
    if (Test-Path $indexPath) {
        $html = Get-Content $indexPath -Raw -Encoding UTF8
        $updatedHtml = [regex]::Replace(
            $html,
            '(<div class="meta-badge" id="dataAsOfBadge">)[^<]*(</div>)',
            ('${1}Data as of ' + $generatedAt + '${2}')
        )
        Set-Content -Path $indexPath -Value $updatedHtml -Encoding UTF8 -NoNewline
    }

    Write-Host ("[refresh] Promoted verified dataset: {0} payers, {1} payments, `${2} USDC (Data as of {3})." -f `
        $dashObj.totals.unique_payers, $dashObj.totals.total_payments, $dashObj.totals.total_usdc_volume, $generatedAt)

    if (-not $SkipDeploy) {
        Write-Host "[refresh] Deploying public/ to Cloudflare Pages (cipherhouse-x402-classifier)..."
        & npx wrangler pages deploy public --project-name cipherhouse-x402-classifier --branch main --commit-dirty=true
        if ($LASTEXITCODE -ne 0) {
            throw "Wrangler deploy failed with exit code $LASTEXITCODE."
        }
    }

    $sw.Stop()
    Write-Host ("[refresh] Completed successfully in {0:N1}s." -f $sw.Elapsed.TotalSeconds)
    exit 0
}
catch {
    $sw.Stop()
    Write-Error ("[refresh] FAILED after {0:N1}s: {1}" -f $sw.Elapsed.TotalSeconds, $_.Exception.Message)
    exit 1
}
finally {
    Pop-Location
    if (Test-Path $StageDir) {
        Remove-Item -Path $StageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    try { Stop-Transcript | Out-Null } catch {}
}
