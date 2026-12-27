# Native Windows equivalent of run.sh: root of a new, private, disposable PG17 cluster only.
[CmdletBinding()] param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Candidate)
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true
if (-not $IsWindows -or $PSVersionTable.PSVersion -lt [version]'7.4') { throw 'Use PowerShell 7.4+ on Windows; use run.sh on Linux.' }
function Write-PreviewStage([string]$Stage) {
  # Fixed labels only; append synchronously to a separate runner-private file so a blocked
  # subprocess cannot hide its last stage behind PowerShell's native-output redirection.
  if ($env:PMS_PREVIEW_STAGE_FILE) {
    [IO.File]::AppendAllText($env:PMS_PREVIEW_STAGE_FILE,"PREVIEW_STAGE $Stage`n")
  }
}
Write-PreviewStage 'archive'
$repo=(& git -C $PSScriptRoot rev-parse --show-toplevel)
Push-Location $repo
try {
  $sha=(& git rev-parse --verify "$Candidate^{commit}"); if ($sha -cne $Candidate){throw 'Expected a complete checked-in commit'}
  $tree=(& git rev-parse "$sha^{tree}")
  & node -e 'if(process.versions.node.split(".")[0]!=="24")process.exit(1)'
  if ((& initdb --version) -notmatch ' 17\.') {throw 'PostgreSQL 17 binaries must be on PATH'}
  $dir=Join-Path ([IO.Path]::GetTempPath()) ('pms-s06-preview-'+[guid]::NewGuid().ToString('N'))
  [IO.Directory]::CreateDirectory($dir) | Out-Null
  # Restrict inheritance before writing any credential; CI console never receives its content.
  $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  & icacls.exe $dir '/inheritance:r' '/grant:r' ("*"+$sid+':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F' | Out-Null
  $src=Join-Path $dir src; $data=Join-Path $dir pg; $started=$false; $junction=$null
  try {
    New-Item -ItemType Directory -Path $src | Out-Null
    $archive=Join-Path $dir source.tar
    & git archive --format=tar "--output=$archive" $sha
    & tar.exe -xf $archive -C $src
    if (-not (Test-Path (Join-Path $src 'ops/staging/lab.mjs'))) {throw 'Selected candidate predates the preview harness.'}
    if ($env:PMS_PREVIEW_REUSE_DEPS -eq '1') {
      if ((Get-FileHash 'package-lock.json').Hash -ne (Get-FileHash (Join-Path $src 'package-lock.json')).Hash) {throw 'Trusted lockfiles must match'}
      $dependency=(Get-Item (Join-Path $repo 'node_modules')).FullName
      $junction=Join-Path $src node_modules
      New-Item -ItemType Junction -Path $junction -Target $dependency | Out-Null
    }
    Push-Location $src
    try {
      Write-PreviewStage 'dependencies'
      if (-not $junction) {& npm.cmd ci --no-audit --no-fund}
      Write-PreviewStage 'build'
      & npm.cmd run build
      $file=Join-Path $dir 'bootstrap-password'
      [IO.File]::WriteAllText($file,[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant())
      Write-PreviewStage 'initdb'
      & initdb -D $data -U preview_bootstrap -A scram-sha-256 --no-locale -E UTF8 "--pwfile=$file" | Out-Null
      $listener=[System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback,0)
      $listener.Start(); try {$port=$listener.LocalEndpoint.Port} finally {$listener.Stop()}
      Write-PreviewStage 'pg-start'
      & pg_ctl -w -t 60 -D $data -l (Join-Path $dir 'postgres.log') -o "-h 127.0.0.1 -p $port" start | Out-Null
      $started=$true
      Write-PreviewStage 'lab'
      & node ops/staging/lab.mjs $dir "$port" $sha $tree
    } finally {Pop-Location}
  } finally {
    if ($started -or (Test-Path (Join-Path $data 'postmaster.pid'))) {
      Write-PreviewStage 'pg-stop'
      & pg_ctl -w -t 60 -D $data -m fast stop | Out-Null
    }
    Write-PreviewStage 'cleanup'
    # Unlink the junction itself, never recurse into the trusted checkout's dependencies.
    if ($junction -and (Test-Path -LiteralPath $junction)) {[IO.Directory]::Delete($junction)}
    if (Test-Path -LiteralPath $dir) {Remove-Item -LiteralPath $dir -Recurse -Force}
    Write-PreviewStage 'cleanup-done'
  }
} finally {Pop-Location}
