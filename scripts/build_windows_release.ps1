[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$BuildDirectory,
    [Parameter(Mandatory)][string]$PythonHome,
    [Parameter(Mandatory)][string]$Decoder,
    [Parameter(Mandatory)][string]$ElectronZip,
    [Parameter(Mandatory)][string]$Makensis,
    [Parameter(Mandatory)][string]$Version,
    [string]$ProcedureData,
    [string]$MessageCatalog,
    [switch]$PortableZip
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

function Invoke-BuildStep([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Command exited with code $LASTEXITCODE."
    }
}

$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BuildDirectory)
$pythonRoot = (Resolve-Path -LiteralPath $PythonHome).ProviderPath
$decoderRoot = (Resolve-Path -LiteralPath $Decoder).ProviderPath
$electronArchive = (Resolve-Path -LiteralPath $ElectronZip).ProviderPath
$compiler = (Resolve-Path -LiteralPath $Makensis).ProviderPath
if ($ProcedureData) { $procedurePath = (Resolve-Path -LiteralPath $ProcedureData).ProviderPath }
if ($MessageCatalog) { $messagePath = (Resolve-Path -LiteralPath $MessageCatalog).ProviderPath }
$python = Join-Path $pythonRoot 'python.exe'
foreach ($file in $python, $electronArchive, $compiler, (Join-Path $decoderRoot 'tshark.exe')) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Required file is missing at $file." }
}
if ($Version -notmatch '^[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}$' -or
    ($Version.Split('.') | Where-Object { [int]$_ -gt 65535 })) {
    throw 'Version must contain three 16-bit integer components.'
}
if (Test-Path -LiteralPath $output) { throw 'Choose a new build directory.' }
New-Item -ItemType Directory -Path $output | Out-Null
$frontend = Join-Path $output 'frontend'
$packages = Join-Path $output 'packages'
$installReport = Join-Path $output 'python-install.json'
$payload = Join-Path $output 'CallflowStudio-win-x64'

Push-Location -LiteralPath $root
try {
    Invoke-BuildStep 'npm.cmd' @('ci', '--no-audit', '--no-fund')
    Invoke-BuildStep 'node.exe' @('node_modules/typescript/bin/tsc')
    Invoke-BuildStep 'node.exe' @('scripts/build_studio_frontend.mjs', $frontend)
    Invoke-BuildStep $python @(
        '-m', 'pip', 'install', '--require-hashes', '--only-binary=:all:', '--ignore-installed',
        '--target', $packages, '--report', $installReport, '-r', 'windows-runtime-requirements.txt'
    )
    $packageArguments = @(
        '-B', 'scripts/package_windows_studio.py', '--frontend', $frontend, '--python-home', $pythonRoot,
        '--packages', $packages, '--install-report', $installReport, '--decoder', $decoderRoot,
        '--electron-zip', $electronArchive, '--project-license', 'LICENSE',
        '--out', $payload, '--makensis', $compiler, '--installer-version', $Version
    )
    if ($procedurePath) { $packageArguments += @('--procedure-data', $procedurePath) }
    if ($messagePath) { $packageArguments += @('--message-catalog', $messagePath) }
    else { $packageArguments += '--omit-message-catalog' }
    if (!$PortableZip) { $packageArguments += '--installer-only' }
    Invoke-BuildStep $python $packageArguments
} finally {
    Pop-Location
}
