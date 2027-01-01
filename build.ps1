# Gets the newest code of Agent Quarter, builds it on this computer, and starts your office. The same line does it every time:
#   irm https://raw.githubusercontent.com/limulidae/AgentQuarter/main/build.ps1 | iex
# Or in the folder with the code: .\build.ps1
# The code is in the folder AgentQuarter of your own folder. It needs Git and Node.js 20 or newer: what is missing or too old, WinGet
# installs. Your company and settings stay. When something goes wrong, the office that you have goes on.
& {
  param($self, $here)
  $ErrorActionPreference = 'Stop'
  function Say($words, $color = 'Gray') { Write-Host "  $words" -ForegroundColor $color }
  function Done($words) { Say "ok  $words" Green }
  # Runs a program and gives what it says. What programs say on the way is no mistake of this script.
  function Run { $ErrorActionPreference = 'Continue'; $program = $args[0]; $more = @($args | Select-Object -Skip 1); & $program @more 2>&1 | ForEach-Object { "$_" } }
  function Must($words) { $said = Run @args; if ($LASTEXITCODE) { throw "$words`n$($said | Select-Object -Last 15 | Out-String)".TrimEnd() }; $said }
  # A terminal that is open does not know what was installed since.
  function Look-Again { foreach ($of in 'Machine', 'User') { foreach ($p in [Environment]::GetEnvironmentVariable('Path', $of) -split ';') { if ($p -and ($env:Path -split ';') -notcontains $p) { $env:Path += ";$p" } } } }
  function Is-There($name) { [bool](Get-Command $name -CommandType Application -ErrorAction SilentlyContinue) }
  function Get-It($name, $id, $page) {
    if (-not (Is-There winget)) { throw "$name is missing, and so is WinGet, which would install it. Install $name from $page, and then do this again." }
    Say "Installing $name with WinGet. Windows may ask whether it may do that..."
    & winget install --id $id --exact --source winget --silent | Out-Host
    $code = $LASTEXITCODE
    Look-Again
    $code
  }

  $clock = [Diagnostics.Stopwatch]::StartNew()
  Write-Host ''
  Write-Host '  Agent Quarter, from its newest code' -ForegroundColor Cyan
  Write-Host ''
  try {
    # Git, and the code.
    Look-Again
    if (-not (Is-There git)) {
      $code = Get-It Git Git.Git https://git-scm.com
      if (-not (Is-There git)) { throw "Git was not installed ($code). Install it from https://git-scm.com, and then do this again." }
    }
    Done "$(Run git --version)"
    $at = if ($here -and (Test-Path (Join-Path $here '.git'))) { $here } elseif ($env:AQ_CODE) { $env:AQ_CODE } else { Join-Path $env:USERPROFILE 'AgentQuarter' }
    $from = if ($env:AQ_REPO) { $env:AQ_REPO } else { 'https://github.com/limulidae/AgentQuarter' }
    if (-not (Test-Path $at) -or -not (Get-ChildItem $at -Force)) {
      Say 'Getting the code...'
      $null = Must 'The code could not be fetched.' git clone -q $from $at
    } else {
      if (-not (Test-Path (Join-Path $at '.git')) -or -not (Test-Path (Join-Path $at 'build.ps1')) -and "$(Run git -C $at remote -v)" -notmatch 'agentquarter') { throw "The folder $at is there, and it is not the code of Agent Quarter. Give it another name, and then do this again." }
      $on = "$(Run git -C $at rev-parse --abbrev-ref HEAD)"
      if ($on -ne 'main') { throw "The folder $at is on `"$on`" and not on main. Nothing was changed. To go on: git -C `"$at`" switch main" }
      $script = Join-Path $at 'build.ps1'; $was = if (Test-Path $script) { [IO.File]::ReadAllText($script) }
      $null = Must 'The newest code could not be fetched.' git -C $at fetch -q origin main
      $said = Run git -C $at merge -q --ff-only FETCH_HEAD
      if ($LASTEXITCODE) { throw "There are changes of your own in $at. They stay, and nothing was built. Put them away with: git -C `"$at`" stash`n$($said -join "`n")" }
      # A newer version of this script takes over.
      if ($self -and $was -ne [IO.File]::ReadAllText($script) -and -not $env:AQ_AGAIN) {
        try { $env:AQ_AGAIN = '1'; & $script; if ($LASTEXITCODE) { exit 1 }; return } finally { Remove-Item Env:AQ_AGAIN -ErrorAction SilentlyContinue }
      }
    }
    # Line endings alone are no change of your own: start.bat is CRLF
    # on Windows by design, and git may call that modified.
    $own = @(Run git -C $at diff HEAD --name-only --ignore-cr-at-eol | Where-Object { $_ }).Count -gt 0
    $commit = "$(Run git -C $at log -1 --format=%h --abbrev=7)$(if ($own) { '+' })"
    $full = "$(Run git -C $at rev-parse HEAD)"
    Done "The newest code: $commit, $(Run git -C $at log -1 --format=%s)"
    if ($own) { Say "There are changes of your own in $at. They are a part of this." Yellow }

    # Node.js 20 or newer, with npm.
    function Node-Is { if ((Is-There node) -and "$(Run node --version)" -match 'v(\d+)') { [int]$Matches[1] } }
    if (-not ((Node-Is) -ge 20) -or -not (Is-There npm)) {
      $code = Get-It 'Node.js' OpenJS.NodeJS.LTS https://nodejs.org
      if (Test-Path "$env:ProgramFiles\nodejs\node.exe") { $env:Path = "$env:ProgramFiles\nodejs;$env:Path" } # Before an older one that is somewhere else.
      if (-not ((Node-Is) -ge 20) -or -not (Is-There npm)) { throw "Node.js 20 or newer was not installed ($code). Install the LTS version from https://nodejs.org, and then do this again." }
    }
    Done "Node.js $(Run node --version), npm $(Run npm --version)"

    # The same code as last time needs no building again. The stamp
    # names the commit that was built; your own changes always build.
    $stamp = Join-Path $at '.aq-code-build-stamp'
    $built = if (Test-Path $stamp) { ([IO.File]::ReadAllText($stamp)).Trim() }
    $ready = (Test-Path (Join-Path $at 'dist\index.html')) -and (Test-Path (Join-Path $at 'dist-server\server\index.js'))
    if (-not $own -and $built -eq $full -and $ready) {
      Done 'Already the newest code, and it is built. Nothing to build.'
    } else {
      # What the code needs, only when that list changed.
      $lock = Join-Path $at 'package-lock.json'
      $lockHash = (Get-FileHash $lock -Algorithm SHA256).Hash
      $depsStamp = Join-Path $at '.aq-code-deps-stamp'
      $depsBuilt = if (Test-Path $depsStamp) { ([IO.File]::ReadAllText($depsStamp)).Trim() }
      Push-Location $at
      try {
        if ($depsBuilt -ne $lockHash -or -not (Test-Path (Join-Path $at 'node_modules\.package-lock.json'))) {
          Say 'Getting what the code needs (this can take a minute)...'
          $null = Must 'What the code needs could not be fetched. Your office stays as it was.' npm ci --no-audit --no-fund
          [IO.File]::WriteAllText($depsStamp, $lockHash)
        }
        Say 'Building it...'
        $null = Must 'It could not be built. Your office stays as it was.' npm run build
      } finally { Pop-Location }
      if (-not $own) { [IO.File]::WriteAllText($stamp, $full) }
      Done "It is built. That took $([int]$clock.Elapsed.TotalSeconds) seconds."
    }

    # Where the office answers: the same PORT and key the server uses,
    # read the same way start.bat reads them (.env included).
    Push-Location $at
    try { $envLines = Run node scripts/start-env.mjs bat } finally { Pop-Location }
    $port = 4600; $tokenQ = ''; $tokenFile = Join-Path $at 'data\.session-token'
    foreach ($line in $envLines) {
      if ($line -match '^PORT=(\d+)$') { $port = [int]$Matches[1] }
      elseif ($line -match '^TOKENQ=(.*)$') { $tokenQ = $Matches[1] }
      elseif ($line -match '^TOKEN_FILE=(.*)$') { $tokenFile = $Matches[1] }
    }
    $url = "http://127.0.0.1:$port"
    function Answers { try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 "$url/api/health").StatusCode -eq 200 } catch { $false } }
    if (Answers) {
      Done "Your office already runs at $url"
    } else {
      Say 'Starting your office...'
      $log = Join-Path $at 'aq-server.log'
      $proc = Start-Process node -ArgumentList 'dist-server/server/index.js' -WorkingDirectory $at -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError (Join-Path $at 'aq-server.err.log') -PassThru
      for ($i = 0; $i -lt 120 -and -not (Answers); $i++) {
        if ($proc.HasExited) { throw "The office did not start. What it said is in $log" }
        Start-Sleep -Milliseconds 500
      }
      if (-not (Answers)) { throw "The office did not answer at $url. What it said is in $log" }
      [IO.File]::WriteAllText((Join-Path $at 'aq-server.pid'), "$($proc.Id)")
      Done "Your office runs at $url"
      Say "It runs in the background, with no window. What it says goes to $log"
      Say "To stop it: Stop-Process -Id $($proc.Id)"
    }
    if (-not $env:AQ_NO_OPEN) {
      # Sign the browser in once, the way start.bat does: with the key
      # from the environment, or the one the server made for this
      # computer. The key itself is never printed here.
      $open = $url
      if ($tokenQ) { $open = "$url/?token=$tokenQ" }
      elseif (Test-Path $tokenFile) {
        $made = ([IO.File]::ReadAllText($tokenFile)).Trim()
        if ($made) { $open = "$url/?token=$([Uri]::EscapeDataString($made))" }
      }
      Start-Process $open
      Done 'Its page is open in your browser.'
    }
    Write-Host ''
    $global:LASTEXITCODE = 0
  } catch {
    Write-Host ''
    $_.Exception.Message -split "`n" | ForEach-Object { Say $_ Red }
    Write-Host ''
    if ($self) { exit 1 }
    $global:LASTEXITCODE = 1
  }
} ($PSCommandPath -like '*build.ps1') $PSScriptRoot
