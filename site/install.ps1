# Agent Quarter - one-line install for Windows (PowerShell)
#
#   irm https://limulidae.github.io/agent-quarter/install.ps1 | iex
#
# Downloads the latest Windows package from GitHub Releases,
# verifies its SHA256 checksum, installs it under
# %LOCALAPPDATA%\AgentQuarter (no administrator rights needed),
# creates a desktop shortcut, and starts your office.
#
# Your company and settings live in %APPDATA%\AgentQuarter and are
# never touched by this script: running it again upgrades the app
# and keeps your company exactly as it was.
#
# Optional parameters (when run as a file):
#   -Version 0.3.1     install a specific version instead of latest
#   -InstallDir <dir>  install somewhere else
#   -NoLaunch          install only, do not start the office
#   -NoShortcut        skip the desktop / Start menu shortcuts
[CmdletBinding()]
param(
    [string]$Version = '',
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'AgentQuarter'),
    [switch]$NoLaunch,
    [switch]$NoShortcut,
    # Install from a local package instead of GitHub (used by CI to
    # test this script against the package it just built).
    [string]$LocalZip = '',
    [string]$LocalChecksum = '',
    # Print the resolved version + download URLs and stop (CI proof
    # that release resolution works, incl. Windows PowerShell 5.1).
    [switch]$ResolveOnly
)

$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 renders Invoke-WebRequest progress so
# slowly that downloads crawl; silence it.
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$repo = 'limulidae/agent-quarter'
$headers = @{ 'User-Agent' = 'AgentQuarter-Install' }

function Say($message) { Write-Host $message }
function Fail($message) {
    Write-Host ''
    Write-Host "Agent Quarter install failed: $message" -ForegroundColor Red
    Write-Host 'Nothing was changed. Check your connection and try again,'
    Write-Host 'or download the zip by hand from:'
    Write-Host "  https://github.com/$repo/releases/latest"
    exit 1
}

try {
    Say 'Agent Quarter - installing your AI company office...'

    # --- Find the release and its Windows package + checksum ---
    # Primary: GitHub API. Fallback (API rate limit / 403 on shared
    # IPs is common): follow the /releases/latest redirect to learn
    # the tag, then use the fixed asset URL pattern. A pinned
    # -Version never needs the API at all.
    $zipName = $null
    $zipUrl = $null
    $sumUrl = $null
    if (-not $LocalZip) {
        $tag = $null
        if ($Version) {
            $tag = 'v' + $Version.TrimStart('v')
        } else {
            try {
                $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -Headers $headers
                $tag = $release.tag_name
            } catch {
                Say 'GitHub API unavailable, resolving the latest release directly...'
                $request = [Net.HttpWebRequest]::Create("https://github.com/$repo/releases/latest")
                $request.AllowAutoRedirect = $false
                $request.UserAgent = 'AgentQuarter-Install'
                $response = $request.GetResponse()
                try {
                    $location = $response.Headers['Location']
                } finally {
                    $response.Close()
                }
                if ($location -match '/releases/tag/(v[0-9]+\.[0-9]+\.[0-9]+)') {
                    $tag = $Matches[1]
                } else {
                    Fail "could not find the latest release (GitHub API said: $($_.Exception.Message))."
                }
            }
        }
        $plainVersion = $tag.TrimStart('v')
        $zipName = "AgentQuarter-$plainVersion-win-x64.zip"
        $zipUrl = "https://github.com/$repo/releases/download/$tag/$zipName"
        $sumUrl = "$zipUrl.sha256"
        Say "Version: $tag"
        if ($ResolveOnly) {
            Say "Package: $zipUrl"
            Say "Checksum: $sumUrl"
            return
        }
    }

    # --- Download and verify ---
    $work = Join-Path ([IO.Path]::GetTempPath()) ("agent-quarter-install-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force $work | Out-Null
    try {
        if ($LocalZip) {
            $zipPath = (Resolve-Path $LocalZip).Path
            Say "Installing from local package: $zipPath"
            $sumText = if ($LocalChecksum) { Get-Content $LocalChecksum -Raw } else { '' }
            if (-not $sumText) { Fail 'a local package needs its .sha256 checksum file (-LocalChecksum).' }
        } else {
            $zipPath = Join-Path $work $zipName
            Say "Downloading $zipName..."
            # The curl built into Windows 10 1803+ downloads far
            # faster than Windows PowerShell 5.1's Invoke-WebRequest.
            $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
            $downloaded = $false
            if (Test-Path $curl) {
                & $curl -fsSL -A 'AgentQuarter-Install' -o $zipPath $zipUrl
                $downloaded = ($LASTEXITCODE -eq 0)
            }
            if (-not $downloaded) {
                Invoke-WebRequest -Uri $zipUrl -Headers $headers -OutFile $zipPath -UseBasicParsing
            }
            $sumText = (Invoke-WebRequest -Uri $sumUrl -Headers $headers -UseBasicParsing).Content
        }
        if ($sumText -is [byte[]]) { $sumText = [Text.Encoding]::UTF8.GetString($sumText) }
        $expected = ($sumText.Trim() -split '\s+')[0].ToLowerInvariant()
        $actual = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $expected) {
            Fail 'the downloaded file does not match its SHA256 checksum. It may be corrupted or tampered with; nothing was installed.'
        }
        Say 'Checksum verified.'

        # --- Unpack and swap the program folder (data untouched) ---
        $extract = Join-Path $work 'extract'
        New-Item -ItemType Directory -Force $extract | Out-Null
        # The package holds thousands of small files; the tar built
        # into Windows 10 1803+ unpacks it in seconds, while
        # Expand-Archive takes many minutes. tar may still exit
        # nonzero over one odd entry deep in a dependency's test
        # fixtures (a non-ASCII filename); what matters is that the
        # program itself unpacked, so accept tar's result when the
        # exe is there and only fall back when it is missing.
        $newApp = Join-Path $extract 'Agent Quarter'
        $exe = Join-Path $newApp 'Agent Quarter.exe'
        $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
        if (Test-Path $tar) {
            & $tar -xf $zipPath -C $extract
        }
        if (-not (Test-Path $exe)) {
            Expand-Archive -Path $zipPath -DestinationPath $extract -Force
        }
        if (-not (Test-Path $exe)) { Fail 'the package does not contain Agent Quarter.exe; nothing was installed.' }

        New-Item -ItemType Directory -Force $InstallDir | Out-Null
        $appDir = Join-Path $InstallDir 'Agent Quarter'
        $oldDir = Join-Path $InstallDir 'Agent Quarter.old'
        if (Test-Path $oldDir) { Remove-Item $oldDir -Recurse -Force }
        $hadOld = Test-Path $appDir
        if ($hadOld) {
            try {
                Move-Item $appDir $oldDir
            } catch {
                Fail 'the old version is still running. Close the Agent Quarter window, then run this again.'
            }
        }
        try {
            Move-Item $newApp $appDir
        } catch {
            if ($hadOld -and (Test-Path $oldDir)) { Move-Item $oldDir $appDir }
            throw
        }
        if (Test-Path $oldDir) { Remove-Item $oldDir -Recurse -Force -ErrorAction SilentlyContinue }
    } finally {
        Remove-Item $work -Recurse -Force -ErrorAction SilentlyContinue
    }

    $exePath = Join-Path $appDir 'Agent Quarter.exe'
    Say "Installed to: $appDir"

    # --- Shortcuts ---
    if (-not $NoShortcut) {
        $shell = New-Object -ComObject WScript.Shell
        $targets = @(
            (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Agent Quarter.lnk'),
            (Join-Path ([Environment]::GetFolderPath('Programs')) 'Agent Quarter.lnk')
        )
        foreach ($linkPath in $targets) {
            $link = $shell.CreateShortcut($linkPath)
            $link.TargetPath = $exePath
            $link.WorkingDirectory = $appDir
            $link.Description = 'Agent Quarter - your AI company office'
            $link.Save()
        }
        Say 'Desktop shortcut created: Agent Quarter'
    }

    Say ''
    Say 'Done. Your company and settings live in %APPDATA%\AgentQuarter'
    Say 'and survive upgrades. Run this one-liner again to update.'

    if (-not $NoLaunch) {
        Say 'Starting Agent Quarter - your browser will open your office...'
        Start-Process -FilePath $exePath -WorkingDirectory $appDir
    }
} catch {
    if ($_.Exception.Message -like 'Agent Quarter install failed:*') { throw }
    Fail $_.Exception.Message
}
