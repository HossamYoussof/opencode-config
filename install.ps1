<#
.SYNOPSIS
    OpenCode Installer for native Windows (PowerShell).
.DESCRIPTION
    Installs opencode and deploys opencode.json + oh-my-opencode-slim.json
    to the global config directory.
.PARAMETER Type
    Installation type: 'Terminal', 'Desktop', or 'Both'.
.PARAMETER Terminal
    Install OpenCode Terminal (CLI) only.
.PARAMETER Desktop
    Install OpenCode Desktop (GUI App) only.
.PARAMETER Both
    Install both Terminal and Desktop.
.PARAMETER GithubPat
    Optional GitHub PAT (SecureString preferred, plain string accepted).
    Falls back to $env:GITHUB_PAT when omitted.
.PARAMETER NonInteractive
    Skip all interactive prompts (credentials + star). Param/env values are
    still honored; missing values are skipped with an info message.
.PARAMETER SkipStar
    Skip only the "star the repo" prompt.
.PARAMETER SkipSkills
    Skip installing SDLC agent-skills.
.PARAMETER SkipSkills
    Skip installing SDLC agent-skills.
.EXAMPLE
    .\install.ps1 -NonInteractive
.EXAMPLE
    .\install.ps1 -Type Desktop
.EXAMPLE
    .\install.ps1 -Both
#>

#Requires -Version 5.1

param(
    [Parameter()][ValidateSet("Terminal", "Desktop", "Both")][string]$Type = "",
    [Parameter()][switch]$Terminal,
    [Parameter()][switch]$Desktop,
    [Parameter()][switch]$Both,
    [Parameter()][object]$GithubPat = $null,
    [Parameter()][switch]$NonInteractive,
    [Parameter()][switch]$SkipStar,
    [Parameter()][switch]$SkipSkills
)

$ErrorActionPreference = "Stop"

$ScriptDir = $PSScriptRoot
$ConfigFiles = @("opencode.json", "oh-my-opencode-slim.json", "oh-my-opencode-slim/orchestrator_append.md")
$AgentSkillsRepo = "https://github.com/addyosmani/agent-skills.git"

# Tracks whether THIS run persisted any MCP secret to User env.
# Set to $true only inside Save-McpSecretToUserEnv when a new/changed
# value is actually written. Gates the auto service-restart below.
$script:SavedSecrets = $false

# Colours
$Cyan   = "Cyan"
$Green  = "Green"
$Yellow = "Yellow"
$Red    = "Red"

function Write-Info  { Write-Host "INFO: $args" -ForegroundColor $Cyan }
function Write-Ok    { Write-Host "OK: $args" -ForegroundColor $Green }
function Write-Warn  { Write-Host "WARN: $args" -ForegroundColor $Yellow }
function Write-Err   { Write-Host "ERROR: $args" -ForegroundColor $Red; exit 1 }

# Determine global config directory
function Get-ConfigDir {
    if ($env:APPDATA) {
        return "$env:APPDATA\opencode"
    }
    return "$env:USERPROFILE\.config\opencode"
}

# Detect install method.
# NOTE: For opencode v2, Windows package managers (winget/scoop/choco)
# install the old v1 build and are NOT supported. The only supported
# native-Windows method is npm.
function Get-InstallMethod {
    if (Get-Command npm -ErrorAction SilentlyContinue) {
        return "npm"
    }

    Write-Err "npm is required to install opencode v2 on Windows. Please install Node.js/npm from https://nodejs.org/ and re-run this script, OR use WSL and run: curl -fsSL https://opencode.ai/v2/install | bash"
}

# PATH handling: refresh session PATH + persist well-known dirs on User PATH
function Refresh-SessionPath {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($machine -and $user) {
        $env:PATH = $machine + ';' + $user
    } elseif ($machine) {
        $env:PATH = $machine
    } elseif ($user) {
        $env:PATH = $user
    }
}

function Ensure-InstallLocationsOnPath {
    $candidates = @()
    if ($env:USERPROFILE) {
        $candidates += "$env:USERPROFILE\scoop\shims"
        $candidates += "$env:USERPROFILE\.opencode\bin"
    }
    if ($env:APPDATA) {
        $candidates += "$env:APPDATA\npm"
    }
    if (Get-Command npm -ErrorAction SilentlyContinue) {
        try {
            $prefix = (& npm config get prefix 2>$null | Out-String).Trim()
            if ($prefix -and (Test-Path -Path $prefix)) {
                $candidates += $prefix
            }
        } catch {
            Write-Warn "Could not determine npm prefix."
        }
    }
    $candidates = @($candidates | Select-Object -Unique)
    if ($candidates.Count -eq 0) { return }

    # Single User-PATH registry read; append missing dirs in memory; single
    # write. Session PATH is updated inline (no registry cost).
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($null -eq $userPath) { $userPath = '' }
    $known = @()
    foreach ($p in ($userPath -split ';')) {
        $t = $p.Trim().TrimEnd('\', '/')
        if ($t) { $known += $t.ToLowerInvariant() }
    }
    $added = @()
    foreach ($d in $candidates) {
        if ([string]::IsNullOrWhiteSpace($d)) { continue }
        $dir = $d.Trim().TrimEnd('\', '/')
        if ([string]::IsNullOrWhiteSpace($dir)) { continue }
        if (-not (Test-Path -Path $dir)) { continue }
        if ($known -notcontains $dir.ToLowerInvariant()) {
            if ([string]::IsNullOrWhiteSpace($userPath)) {
                $userPath = $dir
            } else {
                $userPath = $userPath.TrimEnd(';') + ';' + $dir
            }
            $known += $dir.ToLowerInvariant()
            $added += $dir
        }
        $inSession = $false
        foreach ($p in ($env:PATH -split ';')) {
            if ($p.Trim().TrimEnd('\', '/') -ieq $dir) { $inSession = $true; break }
        }
        if (-not $inSession) {
            $env:PATH = $dir + ';' + $env:PATH
        }
    }
    if ($added.Count -gt 0) {
        [Environment]::SetEnvironmentVariable('Path', $userPath, 'User')
        foreach ($a in $added) {
            Write-Ok "Added to User PATH: $a"
        }
    }
}

# Compare two semantic versions (major.minor.patch).
# Returns -1 if v1 < v2, 0 if v1 == v2, 1 if v1 > v2, or $null if invalid.
function Compare-Version {
    param([string]$v1, [string]$v2)

    if ($v1 -notmatch '^\d+\.\d+\.\d+$') { return $null }
    if ($v2 -notmatch '^\d+\.\d+\.\d+$') { return $null }

    $a1 = $v1 -split '\.'
    $a2 = $v2 -split '\.'

    for ($i = 0; $i -lt 3; $i++) {
        $n1 = [int]$a1[$i]
        $n2 = [int]$a2[$i]
        if ($n1 -lt $n2) { return -1 }
        if ($n1 -gt $n2) { return 1 }
    }
    return 0
}

# Get the latest available version from npm.
# Returns version string (e.g., "1.2.3") on success, empty string on failure.
function Get-LatestNpmVersion {
    try {
        $version = npm view @opencode/cli version 2>$null
        return $version.Trim()
    } catch {
        return ""
    }
}

# Install opencode
function Install-Opencode {
    param([string]$Method)

    $latestVersion = Get-LatestNpmVersion

    if (Get-Command opencode -ErrorAction SilentlyContinue) {
        $currentVersionRaw = & opencode --version 2>$null
        if (-not $currentVersionRaw) { $currentVersionRaw = "unknown" }
        # Strip "opencode v" prefix if present (e.g., "opencode v2.1.2" -> "2.1.2")
        $currentVersion = $currentVersionRaw -replace '^opencode v', ''

        if ($latestVersion -and $currentVersion -ne "unknown") {
            $cmp = Compare-Version -v1 $currentVersion -v2 $latestVersion
            if ($null -eq $cmp) {
                Write-Warn "Could not compare versions (current: $currentVersion, latest: $latestVersion)."
            } elseif ($cmp -lt 0) {
                Write-Info "Update available: $currentVersion → $latestVersion"
            } else {
                Write-Ok "opencode is up to date (version: $currentVersion). Skipping install."
                Refresh-SessionPath
                Ensure-InstallLocationsOnPath
                return
            }
        } else {
            Write-Warn "opencode is already installed (version: $currentVersion). Skipping install."
            Refresh-SessionPath
            Ensure-InstallLocationsOnPath
            return
        }
    } else {
        if ($latestVersion) {
            Write-Info "opencode not found. Installing latest version ($latestVersion)..."
        } else {
            Write-Info "opencode not found. Installing latest version..."
        }
    }

    Write-Info "Installing opencode via ${Method}..."

    switch ($Method) {
        "npm" {
            npm install -g @opencode/cli
        }
        default {
            Write-Err "Unsupported install method: $Method. opencode v2 on Windows requires npm (`npm install -g @opencode/cli`). Windows package managers (winget/scoop/choco) install v1 and are not supported."
        }
    }

    Write-Info "Refreshing PATH for the current session..."
    Refresh-SessionPath
    Ensure-InstallLocationsOnPath

    # Verify
    if (-not (Get-Command opencode -ErrorAction SilentlyContinue)) {
        Write-Err "opencode not found on PATH after install. Restart your terminal, then check the install output above."
    }

    $version = & opencode --version 2>$null
    if (-not $version) { $version = "installed" }
    Write-Ok "opencode installed: $version"
}

# Persist an MCP credential to the User environment without ever baking it
# into opencode.json. Never writes the value to the console.
function Save-McpSecretToUserEnv {
    param([string]$Name, [string]$Value, [switch]$NonInteractive)

    if ([string]::IsNullOrWhiteSpace($Name)) { return }
    if ([string]::IsNullOrWhiteSpace($Value)) { return }
    $trimmed = $Value.Trim()
    if ([string]::IsNullOrWhiteSpace($trimmed)) { return }
    $existing = [Environment]::GetEnvironmentVariable($Name, 'User')
    if ($existing -ceq $trimmed) {
        Write-Ok "$Name already up to date in User environment."
        Set-Item -Path ("Env:" + $Name) -Value $trimmed -ErrorAction SilentlyContinue
        return
    }
    if (-not [string]::IsNullOrWhiteSpace($existing)) {
        if (-not $NonInteractive) {
            $answer = ""
            try { $answer = Read-Host ("Overwrite existing $Name" + "? [y/N]") } catch { $answer = "" }
            if ($answer -notmatch '^[yY]') {
                Write-Info ("Keeping existing $Name" + "; skipped overwrite.")
                Set-Item -Path ("Env:" + $Name) -Value $existing -ErrorAction SilentlyContinue
                return
            }
        }
    }
    [Environment]::SetEnvironmentVariable($Name, $trimmed, 'User')
    Set-Item -Path ("Env:" + $Name) -Value $trimmed
    $script:SavedSecrets = $true
    if ([string]::IsNullOrWhiteSpace($existing)) {
        Write-Ok "Saved $Name to User environment (current session updated)."
    } else {
        Write-Ok "Updated $Name in User environment (old value replaced; current session updated)."
    }
}

# Convert a SecureString to plaintext for env persistence only.
# Caller must clear the returned plaintext ASAP. Never Write-Host it.
# PS 5.1 compatible.
function Convert-SecureStringToPlainText {
    param([System.Security.SecureString]$Secure)

    if ($null -eq $Secure) { return "" }
    $bstr = [IntPtr]::Zero
    try {
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
        $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
        if ($null -eq $plain) { return "" }
        return $plain
    } catch {
        return ""
    } finally {
        if ($bstr -ne [IntPtr]::Zero) {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        }
    }
}

# Normalize a -GithubPat argument that may be a SecureString or
# a plain string. Returns plaintext the caller must clear ASAP. Never logs it.
function ConvertTo-PlainSecret {
    param([object]$Secret)

    if ($null -eq $Secret) { return "" }
    if ($Secret -is [System.Security.SecureString]) {
        return Convert-SecureStringToPlainText -Secure $Secret
    }
    if ($Secret -is [string]) { return $Secret }
    return [string]$Secret
}

# Prompt for optional credentials and return opencode.json path.
# All prompts are optional (Enter to skip). Never aborts the install.
# Secrets go to User env only; the JSON keeps {env:...} placeholders.
function Get-CustomizedOpencodeJson {
    param(
        [string]$SrcPath,
        [object]$GithubPatParam = $null,
        [switch]$NonInteractive
    )

    if (-not (Test-Path -Path $SrcPath)) { return $SrcPath }

    # Plaintext secret: cleared in finally + right after saving. Never logged.
    $githubPat = ""
    try {
        # Resolve value: explicit param > process env > interactive prompt.
        $githubPat = ConvertTo-PlainSecret -Secret $GithubPatParam
        if ([string]::IsNullOrWhiteSpace($githubPat) -and -not [string]::IsNullOrWhiteSpace($env:GITHUB_PAT)) {
            $githubPat = $env:GITHUB_PAT
            Write-Info "Using GITHUB_PAT from process environment."
        }

        # Optional prompt. Empty/error just skips customization.
        # Secrets use SecureString so keystrokes are not echoed.
        if ([string]::IsNullOrWhiteSpace($githubPat)) {
            if ($NonInteractive) {
                Write-Info "Skipping GitHub PAT prompt (non-interactive); pass -GithubPat or set GITHUB_PAT to include it."
            } else {
                try {
                    $githubSecure = Read-Host "GitHub PAT (optional, Enter to skip)" -AsSecureString
                    if ($null -ne $githubSecure) { $githubPat = Convert-SecureStringToPlainText -Secure $githubSecure }
                    $githubSecure = $null
                } catch { $githubPat = "" }
            }
        }
        if ($null -eq $githubPat) { $githubPat = "" } else { $githubPat = $githubPat.Trim() }

        $hasGithubPat = -not [string]::IsNullOrWhiteSpace($githubPat)
        if (-not $hasGithubPat) {
            Write-Info "No custom credentials entered; deploying opencode.json as-is."
            return $SrcPath
        }

        # Secrets are NEVER baked into JSON. Placeholder
        # (Bearer {env:GITHUB_PAT}) stays as-is in the template;
        # raw value goes to User env only.
        Save-McpSecretToUserEnv -Name 'GITHUB_PAT' -Value $githubPat -NonInteractive:$NonInteractive
        $githubPat = ""
        return $SrcPath
    } catch {
        Write-Warn "Skipping credential customization; deploying opencode.json as-is."
        return $SrcPath
    } finally {
        # Clear plaintext ASAP.
        $githubPat = ""
    }
}


# Deploy config files
function Deploy-Configs {
    param(
        [string]$TargetDir,
        [object]$GithubPat = $null,
        [switch]$NonInteractive
    )

    Write-Info "Config directory: $TargetDir"

    $null = New-Item -ItemType Directory -Path $TargetDir -Force

    $timestamp = Get-Date -Format "yyyyMMddHHmmss"

    $opencodeSrc = Join-Path -Path $ScriptDir -ChildPath "opencode.json"
    $stagedOpencodeJson = Get-CustomizedOpencodeJson -SrcPath $opencodeSrc -GithubPatParam $GithubPat -NonInteractive:$NonInteractive

    foreach ($file in $ConfigFiles) {
        $src = Join-Path -Path $ScriptDir -ChildPath $file
        if ($file -eq "opencode.json" -and $stagedOpencodeJson -and (Test-Path -Path $stagedOpencodeJson)) {
            $src = $stagedOpencodeJson
        }
        $dst = Join-Path -Path $TargetDir -ChildPath $file

        if (-not (Test-Path -Path $src)) {
            Write-Err "Source file not found: $src"
        }

        if (Test-Path -Path $dst) {
            $backup = "${dst}.bak.${timestamp}"
            Copy-Item -Path $dst -Destination $backup
            Write-Warn "Existing $file backed up to $backup"
        }

        $null = New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force
        Copy-Item -Path $src -Destination $dst
        Write-Ok "Deployed $file to $dst"
    }

    if ($stagedOpencodeJson -and ($stagedOpencodeJson -ne $opencodeSrc) -and (Test-Path -Path $stagedOpencodeJson)) {
        Remove-Item -Path $stagedOpencodeJson -ErrorAction SilentlyContinue
    }

    Write-Warn "If the opencode background service is running, it still has the old environment."
    Write-Info "Restart it with: opencode service restart ; then verify with: opencode mcp list"
}

function Install-AgentSkills {
    param(
        [string]$TargetDir,
        [switch]$Skip
    )

    if ($Skip) {
        Write-Info "Skipping agent-skills installation (-SkipSkills)."
        return
    }

    $skillsDir = Join-Path -Path $TargetDir -ChildPath "skills"
    $null = New-Item -ItemType Directory -Path $skillsDir -Force

    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ($gitCmd) {
        $tmpDir = Join-Path -Path ([System.IO.Path]::GetTempPath()) -ChildPath ("opencode-skills-" + [System.Guid]::NewGuid().ToString("N"))
        Write-Info "Installing SDLC agent-skills from $AgentSkillsRepo..."
        try {
            $null = New-Item -ItemType Directory -Path $tmpDir -Force
            $repoDir = Join-Path -Path $tmpDir -ChildPath "agent-skills"
            $global:LASTEXITCODE = $null
            & git clone --depth 1 $AgentSkillsRepo $repoDir 2>$null
            if (($null -eq $LASTEXITCODE) -or ($LASTEXITCODE -eq 0)) {
                $srcSkillsRoot = Join-Path -Path $repoDir -ChildPath "skills"
                $count = 0
                if (Test-Path -Path $srcSkillsRoot) {
                    Get-ChildItem -Path $srcSkillsRoot -Directory | ForEach-Object {
                        $dstSkill = Join-Path -Path $skillsDir -ChildPath $_.Name
                        if (Test-Path -Path $dstSkill) {
                            Remove-Item -Path $dstSkill -Recurse -Force
                        }
                        Copy-Item -Path $_.FullName -Destination $dstSkill -Recurse -Force
                        $count++
                    }
                }
                Write-Ok "Installed $count SDLC skills to $skillsDir"
                return
            }
        } catch {
            Write-Warn "Could not clone ${AgentSkillsRepo}: $_"
        } finally {
            if (Test-Path -Path $tmpDir) {
                Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    $npxCmd = Get-Command npx -ErrorAction SilentlyContinue
    if ($npxCmd) {
        Write-Info "Falling back to npx skills installer..."
        try {
            $global:LASTEXITCODE = $null
            & npx -y skills add addyosmani/agent-skills -g -y
            if (($null -eq $LASTEXITCODE) -or ($LASTEXITCODE -eq 0)) {
                Write-Ok "Installed SDLC agent-skills via npx skills."
                return
            }
        } catch {
            Write-Warn "npx skills install failed: $_"
        }
    }

    Write-Warn "Skipped agent-skills install (git/npx unavailable or offline). Install manually: npx skills add addyosmani/agent-skills"
}

# Install SDLC agent-skills into the global OpenCode skills directory
function Install-AgentSkills {
    param(
        [string]$TargetDir,
        [switch]$Skip
    )

    if ($Skip) {
        Write-Info "Skipping agent-skills installation (-SkipSkills)."
        return
    }

    $skillsDir = Join-Path -Path $TargetDir -ChildPath "skills"
    $null = New-Item -ItemType Directory -Path $skillsDir -Force

    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ($gitCmd) {
        $tmpDir = Join-Path -Path ([System.IO.Path]::GetTempPath()) -ChildPath ("opencode-agent-skills-" + [System.Guid]::NewGuid().ToString("N"))
        $repoDir = Join-Path -Path $tmpDir -ChildPath "agent-skills"
        Write-Info "Installing SDLC agent-skills from $AgentSkillsRepo..."
        try {
            $global:LASTEXITCODE = $null
            & git clone --depth 1 --quiet $AgentSkillsRepo $repoDir
            if (($null -ne $LASTEXITCODE) -and ($LASTEXITCODE -eq 0)) {
                $srcSkillsDir = Join-Path -Path $repoDir -ChildPath "skills"
                $count = 0
                if (Test-Path -Path $srcSkillsDir) {
                    foreach ($dir in Get-ChildItem -Path $srcSkillsDir -Directory) {
                        $dstSkill = Join-Path -Path $skillsDir -ChildPath $dir.Name
                        if (Test-Path -Path $dstSkill) {
                            Remove-Item -Path $dstSkill -Recurse -Force
                        }
                        Copy-Item -Path $dir.FullName -Destination $dstSkill -Recurse -Force
                        $count++
                    }
                }
                Write-Ok "Installed $count agent-skills to $skillsDir"
            } else {
                Write-Warn "Failed to clone $AgentSkillsRepo; skipping agent-skills installation."
            }
        } catch {
            Write-Warn "Failed to install agent-skills: $_"
        } finally {
            if (Test-Path -Path $tmpDir) {
                Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
        return
    }

    $npxCmd = Get-Command npx -ErrorAction SilentlyContinue
    if ($npxCmd) {
        Write-Info "git not found; installing agent-skills via npx..."
        try {
            $global:LASTEXITCODE = $null
            & npx -y skills add addyosmani/agent-skills -g -y
            if (($null -ne $LASTEXITCODE) -and ($LASTEXITCODE -eq 0)) {
                Write-Ok "Installed agent-skills via npx."
            } else {
                Write-Warn "npx skills installation failed; install manually with: npx skills add addyosmani/agent-skills"
            }
        } catch {
            Write-Warn "npx skills installation failed: $_"
        }
        return
    }

    Write-Warn "Neither git nor npx found; skipping agent-skills installation."
}

function Install-AgentSkills {
    param(
        [string]$TargetDir,
        [switch]$Skip
    )

    if ($Skip) {
        Write-Info "Skipping agent-skills installation (-SkipSkills)."
        return
    }

    $skillsDir = Join-Path -Path $TargetDir -ChildPath "skills"
    $null = New-Item -ItemType Directory -Path $skillsDir -Force

    if (Get-Command git -ErrorAction SilentlyContinue) {
        $tmpDir = Join-Path -Path ([System.IO.Path]::GetTempPath()) -ChildPath ("agent-skills-" + [System.Guid]::NewGuid().ToString("N"))
        Write-Info "Installing SDLC agent-skills from $AgentSkillsRepo..."
        try {
            $global:LASTEXITCODE = $null
            & git clone --depth 1 $AgentSkillsRepo $tmpDir 2>$null
            if (($null -ne $LASTEXITCODE) -and ($LASTEXITCODE -eq 0)) {
                $srcSkillsRoot = Join-Path -Path $tmpDir -ChildPath "skills"
                if (Test-Path -Path $srcSkillsRoot) {
                    $count = 0
                    foreach ($skillDir in (Get-ChildItem -Path $srcSkillsRoot -Directory)) {
                        $dstSkill = Join-Path -Path $skillsDir -ChildPath $skillDir.Name
                        if (Test-Path -Path $dstSkill) {
                            Remove-Item -Path $dstSkill -Recurse -Force
                        }
                        Copy-Item -Path $skillDir.FullName -Destination $dstSkill -Recurse -Force
                        $count++
                    }
                    Write-Ok "Installed $count SDLC skills to $skillsDir"
                    return
                }
            }
            Write-Warn "Could not clone $AgentSkillsRepo."
        } finally {
            if (Test-Path -Path $tmpDir) {
                Remove-Item -Path $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }

    if (Get-Command npx -ErrorAction SilentlyContinue) {
        Write-Info "Falling back to npx skills installer..."
        $global:LASTEXITCODE = $null
        & npx -y skills add addyosmani/agent-skills -g -y
        if (($null -ne $LASTEXITCODE) -and ($LASTEXITCODE -eq 0)) {
            Write-Ok "Installed SDLC agent-skills via npx skills."
            return
        }
    }

    Write-Warn "Skipped agent-skills install (git/npx unavailable or offline). Install manually: npx skills add addyosmani/agent-skills"
}

# Resolve desktop installer download URL and target filename for Windows
function Get-DesktopDownloadInfo {
    $isArm = ($env:PROCESSOR_ARCHITECTURE -eq "ARM64")
    $targetFile = if ($isArm) { "opencode-desktop-win-arm64.exe" } else { "opencode-desktop-win-x64.exe" }
    $apiUrl = "https://opencode.ai/update/api/latest/desktop"
    $downloadUrl = ""

    try {
        $response = Invoke-RestMethod -Uri $apiUrl -Method Get -TimeoutSec 10 -ErrorAction Stop
        if ($response.artifacts -and $response.artifacts[0].metadata -and $response.artifacts[0].metadata.files) {
            $files = $response.artifacts[0].metadata.files
            if ($files.PSObject.Properties[$targetFile]) {
                $downloadUrl = $files.$targetFile.url
            }
        }
    } catch {
        Write-Warn "Could not fetch latest desktop release metadata from API: $_"
    }

    if ([string]::IsNullOrWhiteSpace($downloadUrl)) {
        $fallbackVersion = "2.4.1"
        $downloadUrl = "https://opencode.ai/files/bin/$fallbackVersion/$targetFile"
    }

    return @{
        Url = $downloadUrl
        Filename = $targetFile
    }
}

# Check if OpenCode Desktop is already installed on Windows
function Find-DesktopApp {
    $candidates = @()
    if ($env:LOCALAPPDATA) {
        $candidates += Join-Path -Path $env:LOCALAPPDATA -ChildPath "Programs\OpenCode\OpenCode.exe"
        $candidates += Join-Path -Path $env:LOCALAPPDATA -ChildPath "OpenCode\OpenCode.exe"
    }
    if ($env:ProgramFiles) {
        $candidates += Join-Path -Path $env:ProgramFiles -ChildPath "OpenCode\OpenCode.exe"
    }
    if (${env:ProgramFiles(x86)}) {
        $candidates += Join-Path -Path ${env:ProgramFiles(x86)} -ChildPath "OpenCode\OpenCode.exe"
    }

    foreach ($path in $candidates) {
        if ($path -and (Test-Path -Path $path -PathType Leaf)) {
            return $path
        }
    }

    $cmd = Get-Command opencode-desktop -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }

    return $null
}

# Download and execute the OpenCode Desktop installer
function Download-And-Install-Desktop {
    $existingApp = Find-DesktopApp
    if ($existingApp) {
        Write-Ok "OpenCode Desktop is already installed ($existingApp). Skipping download."
        return
    }

    Write-Info "Resolving OpenCode Desktop download..."
    $info = Get-DesktopDownloadInfo
    $downloadUrl = $info.Url
    $filename = $info.Filename

    $downloadDir = Join-Path -Path $env:USERPROFILE -ChildPath "Downloads"
    if (-not (Test-Path -Path $downloadDir)) {
        $downloadDir = [IO.Path]::GetTempPath()
    }

    $targetPath = Join-Path -Path $downloadDir -ChildPath $filename
    Write-Info "Downloading OpenCode Desktop ($filename) to $downloadDir..."

    try {
        Invoke-WebRequest -Uri $downloadUrl -OutFile $targetPath -UseBasicParsing
        Write-Ok "Downloaded OpenCode Desktop → $targetPath"
        Write-Info "Launching installer..."
        Start-Process -FilePath $targetPath
        Write-Ok "OpenCode Desktop installer launched. Follow the setup wizard to complete installation."
    } catch {
        Write-Err "Failed to download OpenCode Desktop from $downloadUrl: $_"
    }
}

# Determine the installation type: Terminal, Desktop, or Both
function Get-InstallType {
    if ($Both) { return "Both" }
    if ($Desktop) { return "Desktop" }
    if ($Terminal) { return "Terminal" }
    if (-not [string]::IsNullOrWhiteSpace($Type)) {
        switch ($Type.Trim().ToLowerInvariant()) {
            "desktop" { return "Desktop" }
            "both"    { return "Both" }
            default   { return "Terminal" }
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($env:OPENCODE_INSTALL_TYPE)) {
        switch ($env:OPENCODE_INSTALL_TYPE.Trim().ToLowerInvariant()) {
            "desktop" { return "Desktop" }
            "both"    { return "Both" }
            default   { return "Terminal" }
        }
    }

    if ($NonInteractive) {
        Write-Info "Non-interactive mode: defaulting to Terminal installation."
        return "Terminal"
    }

    Write-Host ""
    Write-Info "What type of OpenCode installation would you like?"
    Write-Host "  1) Terminal (CLI) [default]"
    Write-Host "  2) Desktop (GUI App)"
    Write-Host "  3) Both"
    $choice = ""
    try { $choice = Read-Host "Enter choice [1-3, default: 1]" } catch { $choice = "1" }
    switch ($choice.Trim()) {
        "2" { return "Desktop" }
        "3" { return "Both" }
        default { return "Terminal" }
    }
}

# Main
function Main {
    Write-Host ""
    Write-Host "OpenCode Installer Script" -ForegroundColor $Cyan
    Write-Host ""

    $installType = Get-InstallType
    Write-Info "Install type: $installType"

    $cfgDir = Get-ConfigDir
    Write-Info "Config directory: $cfgDir"

    # Step 1 - Install opencode CLI if requested
    if ($installType -eq "Terminal" -or $installType -eq "Both") {
        $method = Get-InstallMethod
        Write-Info "Install method: $method"
        Install-Opencode -Method $method
    }

    # Step 2 - Download and install desktop if requested
    if ($installType -eq "Desktop" -or $installType -eq "Both") {
        Download-And-Install-Desktop
    }

    # Step 3 - Deploy config files (applies to Terminal, Desktop, and Both)
    Deploy-Configs -TargetDir $cfgDir -GithubPat $GithubPat -NonInteractive:$NonInteractive
    Install-AgentSkills -TargetDir $cfgDir -Skip:$SkipSkills

    # Background service restart (only when CLI is available)
    if ($installType -eq "Terminal" -or $installType -eq "Both" -or (Get-Command opencode -ErrorAction SilentlyContinue)) {
        if ($script:SavedSecrets) {
            Write-Info "MCP secrets are set in this session - restarting the background service so it picks them up..."
            try {
                $global:LASTEXITCODE = $null
                & opencode service restart
                if (($null -ne $LASTEXITCODE) -and ($LASTEXITCODE -eq 0)) {
                    Write-Ok "opencode service restarted with the new credentials."
                    Write-Info "Verifying MCP servers..."
                    $global:LASTEXITCODE = $null
                    & opencode mcp list
                    if (($null -eq $LASTEXITCODE) -or ($LASTEXITCODE -ne 0)) {
                        Write-Warn "Could not list MCP servers - run 'opencode mcp list' manually to verify."
                    }
                } else {
                    Write-Warn "Could not restart opencode service automatically. Run 'opencode service restart' manually, then 'opencode mcp list' to verify."
                }
            } catch {
                Write-Warn "Could not restart opencode service automatically. Run 'opencode service restart' manually, then 'opencode mcp list' to verify."
            }
            Write-Warn "This terminal still has the old env - open a new terminal so it picks up the new User environment."
        } else {
            Write-Info "If the opencode background service is running, restart it manually: opencode service restart ; then verify with: opencode mcp list"
        }
    }

    Write-Host ""
    Write-Ok "★ OpenCode setup complete!"
    Write-Host ""
    Write-Host "Next steps:"
    Write-Host ""
    Write-Host "  1. Log in to the provider(s) you want to use:"
    Write-Host "     > opencode auth login"
    Write-Host ""
    Write-Host "  2. Refresh the models OpenCode can see:"
    Write-Host "     > opencode models"
    Write-Host ""
    Write-Host "  3. Review your deployed configuration:"
    Write-Host "     $cfgDir\opencode.json"
    Write-Host "     $cfgDir\oh-my-opencode-slim.json"
    Write-Host "     $cfgDir\oh-my-opencode-slim\orchestrator_append.md"
    Write-Host "     $cfgDir\skills\"
    Write-Host ""
    if ($installType -eq "Desktop") {
        Write-Host "  4. Open OpenCode Desktop to get started."
    } else {
        Write-Host "  4. Start OpenCode:"
        Write-Host "     > opencode"
    }
    Write-Host ""
    Write-Host "  5. Verify MCP servers (optional):"
    Write-Host "     > opencode mcp list"
    Write-Host ""

    if ($SkipStar -or $NonInteractive) {
        Write-Info "Skipping star prompt."
        Write-Host ""
        return
    }
    try { $star = Read-Host "★ Star the repo on GitHub? [Y/n]" } catch { $star = "n" }
    if ([string]::IsNullOrWhiteSpace($star) -or $star -match '^[yY]') {
        $starred = $false
        $gh = Get-Command gh -ErrorAction SilentlyContinue
        if ($gh) {
            $global:LASTEXITCODE = $null
            gh auth status 2>$null
            if (($null -ne $LASTEXITCODE) -and ($LASTEXITCODE -eq 0)) {
                $global:LASTEXITCODE = $null
                gh api -X PUT "user/starred/HossamYoussof/opencode-config" --silent 2>$null
                if (($null -ne $LASTEXITCODE) -and ($LASTEXITCODE -eq 0)) {
                    Write-Ok "Thanks for starring! ★"
                    $starred = $true
                }
            }
        }
        if (-not $starred) {
            Write-Warn "Couldn't star automatically via gh CLI."
        }
    }
    Write-Host ""
}

# Entry point
Main
