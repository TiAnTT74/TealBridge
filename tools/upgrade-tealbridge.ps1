#Requires -Version 7.0
<#
.SYNOPSIS
  TealBridge one-click lossless upgrade & automatic rollback CLI (offline/staged package).
.DESCRIPTION
  Works with both pure-agy and pure-dsh variants; never touches user data
  (config.json, state/, data/, roles/, memes/, stickers/, memory/, .env).
.EXAMPLES
  pwsh -File tools/upgrade-tealbridge.ps1 -Action BuildManifest -PackageDir ./release-v2 -Version 2.0.0
  pwsh -File tools/upgrade-tealbridge.ps1 -Action Upgrade -PackageDir ./release-v2 -TargetDir D:\MyTealBridge
  pwsh -File tools/upgrade-tealbridge.ps1 -Action Rollback -TargetDir D:\MyTealBridge
#>
[CmdletBinding()]
param(
  [ValidateSet('BuildManifest', 'Upgrade', 'Rollback')]
  [string]$Action = 'Upgrade',
  [string]$PackageDir = '',
  [string]$TargetDir = '',
  [string]$BackupRoot = '',
  [string]$BackupDir = '',
  [string]$Version = '2.0.0',
  [string]$PublicKeyFile = '',
  [string]$PrivateKeyFile = '',
  [switch]$AllowCreate
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
if (-not $TargetDir) { $TargetDir = $RepoRoot }
if (-not $BackupRoot) { $BackupRoot = Join-Path $TargetDir 'backups' }

$opsModule = Join-Path $RepoRoot 'packages\core\bridge\src\ops\upgrade-manifest.js'
if (-not (Test-Path $opsModule)) {
  throw "Missing upgrade module: $opsModule"
}
$opsUri = ([System.Uri]$opsModule).AbsoluteUri

function Invoke-NodeJson([string]$code, [hashtable]$envVars = @{}) {
  $oldEnv = @{}
  foreach ($k in $envVars.Keys) {
    $oldEnv[$k] = [Environment]::GetEnvironmentVariable($k, 'Process')
    [Environment]::SetEnvironmentVariable($k, [string]$envVars[$k], 'Process')
  }
  try {
    $out = & node --input-type=module -e $code 2>&1
    $exitCode = $LASTEXITCODE
    $text = ($out | Out-String).Trim()
    if ($exitCode -ne 0) { throw "Node step failed (exit=$exitCode): $text" }
    $lastLine = ($text -split "`r?`n" | Where-Object { $_.Trim() -ne '' } | Select-Object -Last 1)
    return ($lastLine | ConvertFrom-Json)
  } finally {
    foreach ($k in $envVars.Keys) {
      [Environment]::SetEnvironmentVariable($k, $oldEnv[$k], 'Process')
    }
  }
}

if ($Action -eq 'BuildManifest') {
  if (-not $PackageDir) { throw 'BuildManifest requires -PackageDir' }
  $privPem = ''
  if ($PSBoundParameters.ContainsKey('PrivateKeyFile')) {
    if ([string]::IsNullOrWhiteSpace($PrivateKeyFile) -or -not (Test-Path $PrivateKeyFile)) {
      throw "BuildManifest aborted: -PrivateKeyFile not found or empty: $PrivateKeyFile"
    }
    $privPem = (Get-Content $PrivateKeyFile -Raw -Encoding UTF8).Trim()
    if ([string]::IsNullOrWhiteSpace($privPem)) { throw "BuildManifest aborted: -PrivateKeyFile is empty: $PrivateKeyFile" }
  }
  $res = Invoke-NodeJson @"
import fs from 'node:fs';
import path from 'node:path';
import { buildUpgradeManifest, signUpgradeManifest } from '$opsUri';
let mf = buildUpgradeManifest({ sourceDir: process.env.UPG_PKG, version: process.env.UPG_VER });
const privPem = process.env.UPG_PRIV || '';
if (privPem) mf = signUpgradeManifest(mf, privPem);
fs.writeFileSync(path.join(process.env.UPG_PKG, 'upgrade-manifest.json'), JSON.stringify(mf, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ ok: true, version: mf.version, fileCount: mf.fileCount, manifestSha256: mf.manifestSha256, signed: Boolean(mf.signature) }));
"@ @{ UPG_PKG = $PackageDir; UPG_VER = $Version; UPG_PRIV = $privPem }
  $sigNote = if ($res.signed) { ' [Ed25519 signed]' } else { '' }
  Write-Host ("Manifest built: v$($res.version), files=$($res.fileCount), sha256=$($res.manifestSha256)$sigNote") -ForegroundColor Green
  exit 0
}

if ($Action -eq 'Rollback') {
  $chosen = $BackupDir
  if (-not $chosen) {
    if (-not (Test-Path $BackupRoot)) { throw "BackupRoot not found: $BackupRoot" }
    $latest = Get-ChildItem $BackupRoot -Directory -Filter 'upgrade-*' |
      Where-Object { Test-Path (Join-Path $_.FullName 'rollback-journal.json') } |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $latest) { throw "No valid upgrade-* backup directories with rollback-journal.json found in $BackupRoot" }
    $chosen = $latest.FullName
  }
  Write-Host "Rolling back $TargetDir from $chosen ..." -ForegroundColor Yellow
  $rb = Invoke-NodeJson @"
import { rollbackUpgrade } from '$opsUri';
const res = rollbackUpgrade({ targetDir: process.env.UPG_TGT, backupDir: process.env.UPG_BAK });
console.log(JSON.stringify(res));
"@ @{ UPG_TGT = $TargetDir; UPG_BAK = $chosen }
  Write-Host ("Rollback applied: restored=$($rb.restoredCount), removed=$($rb.removedCount)") -ForegroundColor Green
  exit 0
}

if (-not $PackageDir) { throw 'Upgrade requires -PackageDir' }
if (-not (Test-Path $PackageDir)) { throw "Upgrade aborted: -PackageDir not found: $PackageDir" }
$normPkg = [IO.Path]::GetFullPath($PackageDir).TrimEnd('\', '/')
$normTgt = [IO.Path]::GetFullPath($TargetDir).TrimEnd('\', '/')
if ($normPkg -ieq $normTgt) {
  throw "Upgrade aborted: -TargetDir ($normTgt) points to the same folder as -PackageDir. Please pass -TargetDir <your-existing-TealBridge-folder>."
}
if ($normTgt.StartsWith("$normPkg\", [StringComparison]::OrdinalIgnoreCase) -or $normPkg.StartsWith("$normTgt\", [StringComparison]::OrdinalIgnoreCase)) {
  throw "Upgrade aborted: -PackageDir ($normPkg) and -TargetDir ($normTgt) must not be nested inside each other."
}
if (-not $AllowCreate -and -not (Test-Path $normTgt)) {
  throw "Upgrade aborted: -TargetDir ($normTgt) does not exist. Check for typos or pass -AllowCreate for a fresh install."
}
$pubPem = ''
$requireSig = $false
if ($PSBoundParameters.ContainsKey('PublicKeyFile')) {
  $requireSig = $true
  if ([string]::IsNullOrWhiteSpace($PublicKeyFile) -or -not (Test-Path $PublicKeyFile)) {
    throw "Upgrade aborted: -PublicKeyFile not found or empty: $PublicKeyFile (fail-closed; signature verification cannot be skipped)."
  }
  $pubPem = (Get-Content $PublicKeyFile -Raw -Encoding UTF8).Trim()
  if ([string]::IsNullOrWhiteSpace($pubPem)) {
    throw "Upgrade aborted: -PublicKeyFile is empty/whitespace: $PublicKeyFile (fail-closed)."
  }
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$snapDir = if ($BackupDir) { $BackupDir } else { Join-Path $BackupRoot "upgrade-$stamp" }

Write-Host "[1/3] Pre-flight verifying staged package: $PackageDir" -ForegroundColor Cyan
$pre = Invoke-NodeJson @"
import fs from 'node:fs';
import path from 'node:path';
import { buildUpgradeManifest, verifyStagedPackage } from '$opsUri';
const pkgDir = process.env.UPG_PKG;
const pubPem = process.env.UPG_PUB || '';
const reqSig = process.env.UPG_REQ_SIG === '1';
const mfPath = path.join(pkgDir, 'upgrade-manifest.json');
let manifest = null;
let autoBuilt = false;
if (!fs.existsSync(mfPath) && !reqSig) {
  let ver = process.env.UPG_VER || '2.0.0';
  try {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    if (pkgJson?.version) ver = String(pkgJson.version);
  } catch {}
  manifest = buildUpgradeManifest({ sourceDir: pkgDir, version: ver });
  autoBuilt = true;
}
const res = verifyStagedPackage({ packageDir: pkgDir, manifest, publicKeyPem: pubPem, requireSignature: reqSig });
console.log(JSON.stringify({ ...res, autoBuilt }));
"@ @{ UPG_PKG = $PackageDir; UPG_PUB = $pubPem; UPG_REQ_SIG = $(if ($requireSig) { '1' } else { '0' }); UPG_VER = $Version }
if (-not $pre.ok) {
  throw "Upgrade aborted before touching disk: $($pre.reason) $($pre.detail)"
}
$mfNote = if ($pre.autoBuilt) { ' [auto-manifest]' } else { '' }
Write-Host "  Verified $($pre.fileCount) files (version $($pre.manifest.version))$mfNote." -ForegroundColor Green

Write-Host "[2/3] Applying lossless upgrade (backup -> $snapDir) + V2 completeness & syntax gate..." -ForegroundColor Cyan
$applied = Invoke-NodeJson @"
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { buildUpgradeManifest, applyLosslessUpgrade, computeFileSha256, REQUIRED_V2_MONOREPO_CORE_FILES, verifyModuleImportGraph } from '$opsUri';
const pkgDir = process.env.UPG_PKG;
const pubPem = process.env.UPG_PUB || '';
const reqSig = process.env.UPG_REQ_SIG === '1';
const mfPath = path.join(pkgDir, 'upgrade-manifest.json');
let manifest = null;
if (!fs.existsSync(mfPath) && !reqSig) {
  let ver = process.env.UPG_VER || '2.0.1';
  try {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    if (pkgJson?.version) ver = String(pkgJson.version);
  } catch {}
  manifest = buildUpgradeManifest({ sourceDir: pkgDir, version: ver });
}
const res = await applyLosslessUpgrade({
  targetDir: process.env.UPG_TGT,
  packageDir: pkgDir,
  backupDir: process.env.UPG_BAK,
  manifest,
  publicKeyPem: pubPem,
  requireSignature: reqSig,
  allowCreate: process.env.UPG_ALLOW_CREATE === '1',
  postCheck: ({ targetDir, manifest: appliedMf }) => {
    const isMonorepo = fs.existsSync(path.join(targetDir, 'pure-agy')) || fs.existsSync(path.join(targetDir, 'packages', 'core'));
    const requiredRels = isMonorepo ? REQUIRED_V2_MONOREPO_CORE_FILES : ['src/bridge.js'];
    const mfByPath = new Map((appliedMf?.files || []).map((f) => [String(f.path).replace(/\\/g, '/'), String(f.sha256 || '').toLowerCase()]));
    const missing = [];
    const mismatched = [];
    let checked = 0;
    for (const rel of requiredRels) {
      const full = path.join(targetDir, rel);
      if (!fs.existsSync(full)) { missing.push(rel); continue; }
      const expectedSha = mfByPath.get(rel);
      if (!expectedSha || computeFileSha256(full) !== expectedSha) {
        mismatched.push(rel);
        continue;
      }
      if (/\.(?:m?js|cjs)$/i.test(full)) {
        execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
        checked += 1;
      }
    }
    if (missing.length > 0) {
      return { ok: false, reason: 'missing_required_v2_core_files', detail: missing.join(', ') };
    }
    if (mismatched.length > 0) {
      return { ok: false, reason: 'postcheck_hash_mismatch', detail: mismatched.join(', ') };
    }
    if (checked === 0) return { ok: false, reason: 'no_bridge_entrypoint_found' };
    const graphRes = verifyModuleImportGraph(targetDir);
    if (!graphRes.ok) {
      return { ok: false, reason: graphRes.reason, detail: graphRes.detail };
    }
    return { ok: true, checked, checkedGraphFiles: graphRes.checkedFiles };
  }
});
console.log(JSON.stringify(res));
"@ @{ UPG_TGT = $TargetDir; UPG_PKG = $PackageDir; UPG_BAK = $snapDir; UPG_PUB = $pubPem; UPG_REQ_SIG = $(if ($requireSig) { '1' } else { '0' }); UPG_VER = $Version; UPG_ALLOW_CREATE = $(if ($AllowCreate) { '1' } else { '0' }) }

if (-not $applied.ok) {
  throw "Upgrade failed at phase '$($applied.phase)': $($applied.error) $($applied.reason) $($applied.detail) (rolledBack=$($applied.rolledBack))"
}
Write-Host "[3/3] Upgrade v$($applied.version) succeeded! Overwritten=$($applied.overwrittenCount), Added=$($applied.addedCount), CleanedObsolete=$($applied.removedObsoleteCount). Backup kept at $snapDir" -ForegroundColor Green
