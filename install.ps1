# pi-piper installer for Windows (container-based).
#
#   irm https://raw.githubusercontent.com/seanmgoodell/pi-piper/main/install.ps1 | iex
#
# Optional environment overrides:
#   $env:PI_PIPER_WORKSPACE  local folder to bind-mount at /workspace (prompts if unset)
#   $env:PI_PIPER_PORT       local loopback port (default: 4747)
#   $env:PI_PIPER_IMAGE      container image (default: ghcr.io/seanmgoodell/pi-piper:latest)
#   $env:PI_PIPER_NO_OPEN    set to "1" to skip opening the browser
$ErrorActionPreference = "Stop"

function Test-RuntimeReady([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) { return $false }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $Name info 2>&1 | Out-Null
    return ($LASTEXITCODE -eq 0)
  } finally {
    $ErrorActionPreference = $prev
  }
}

$DefaultImage = "ghcr.io/seanmgoodell/pi-piper:latest"
$DefaultPort  = 4747
$Container    = if ($env:PI_PIPER_CONTAINER) { $env:PI_PIPER_CONTAINER } else { "pi-piper" }
$Volume       = if ($env:PI_PIPER_VOLUME)    { $env:PI_PIPER_VOLUME }    else { "pi-piper-home" }

$InstallDir = Join-Path $env:LOCALAPPDATA "pi-piper"
$ConfigFile = Join-Path $InstallDir "config.json"
$HelperPs1  = Join-Path $InstallDir "pi-piper.ps1"
$HelperCmd  = Join-Path $InstallDir "pi-piper.cmd"

function Find-Runtime {
  if ($env:PI_PIPER_RUNTIME) {
    if (-not (Get-Command $env:PI_PIPER_RUNTIME -ErrorAction SilentlyContinue)) {
      Write-Error "PI_PIPER_RUNTIME=$($env:PI_PIPER_RUNTIME) not found in PATH."
      exit 1
    }
    if (-not (Test-RuntimeReady $env:PI_PIPER_RUNTIME)) {
      Write-Error "$($env:PI_PIPER_RUNTIME) is not running. Start it and re-run this installer."
      exit 1
    }
    return $env:PI_PIPER_RUNTIME
  }
  foreach ($cand in @("docker", "podman")) {
    if (Test-RuntimeReady $cand) { return $cand }
  }
  return $null
}

# ---- 1. Verify Docker or Podman ----
$rt = Find-Runtime
if (-not $rt) {
  $found = @("docker", "podman") | Where-Object { Get-Command $_ -ErrorAction SilentlyContinue }
  if ($found.Count -gt 0) {
    Write-Error "$($found -join ' and ') installed, but not running. Start it and re-run this installer."
    exit 1
  }
  Write-Error "Docker Desktop or Podman is required. Install Docker Desktop (https://www.docker.com/products/docker-desktop/) or Podman Desktop (https://podman-desktop.io/), then re-run this installer."
  exit 1
}

# ---- 2. Load previous config (if any) ----
$saved = $null
if (Test-Path $ConfigFile) {
  try { $saved = Get-Content $ConfigFile -Raw | ConvertFrom-Json } catch {}
}

$image = if ($env:PI_PIPER_IMAGE) { $env:PI_PIPER_IMAGE } elseif ($saved.image) { $saved.image } else { $DefaultImage }
$port  = if ($env:PI_PIPER_PORT)  { [int]$env:PI_PIPER_PORT } elseif ($saved.port) { [int]$saved.port } else { $DefaultPort }

# ---- 3. Choose the local workspace folder to bind-mount ----
$defaultWs = if ($saved.workspace) { $saved.workspace } else { Join-Path $HOME "projects" }
if ($env:PI_PIPER_WORKSPACE) {
  $workspace = $env:PI_PIPER_WORKSPACE
} elseif ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
  $reply = Read-Host "Local folder to mount as /workspace [$defaultWs]"
  $workspace = if ([string]::IsNullOrWhiteSpace($reply)) { $defaultWs } else { $reply.Trim() }
} else {
  $workspace = $defaultWs
}

if ($workspace -eq "~") {
  $workspace = $HOME
} elseif ($workspace.StartsWith("~/") -or $workspace.StartsWith("~\")) {
  $workspace = Join-Path $HOME $workspace.Substring(2)
}
$workspace = [System.IO.Path]::GetFullPath($workspace)
New-Item -ItemType Directory -Force -Path $workspace | Out-Null

# ---- 4. Save configuration ----
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
@{
  image     = $image
  port      = $port
  workspace = $workspace
  container = $Container
  volume    = $Volume
  runtime   = $rt
} | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8

# ---- 5. Install the `pi-piper` CLI helper ----
@'
param(
  [Parameter(Position = 0)]
  [string]$Command = "start",
  [Parameter(Position = 1)]
  [string]$Arg
)
$ErrorActionPreference = "Stop"

$InstallDir = Join-Path $env:LOCALAPPDATA "pi-piper"
$ConfigFile = Join-Path $InstallDir "config.json"
if (-not (Test-Path $ConfigFile)) {
  Write-Error "pi-piper is not configured; re-run install.ps1"
  exit 1
}
$cfg = Get-Content $ConfigFile -Raw | ConvertFrom-Json

function Test-RuntimeReady([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) { return $false }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $Name info 2>&1 | Out-Null
    return ($LASTEXITCODE -eq 0)
  } finally {
    $ErrorActionPreference = $prev
  }
}

function Invoke-Quiet([scriptblock]$Block) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $Block 2>&1 | Out-Null
    return ($LASTEXITCODE -eq 0)
  } finally {
    $ErrorActionPreference = $prev
  }
}

$rt = $null
if ($cfg.runtime -and (Get-Command $cfg.runtime -ErrorAction SilentlyContinue)) {
  $rt = $cfg.runtime
} elseif (Test-RuntimeReady "docker") {
  $rt = "docker"
} elseif (Test-RuntimeReady "podman") {
  $rt = "podman"
} elseif (Get-Command docker -ErrorAction SilentlyContinue) {
  $rt = "docker"
} elseif (Get-Command podman -ErrorAction SilentlyContinue) {
  $rt = "podman"
} else {
  Write-Error "Neither docker nor podman found in PATH."
  exit 1
}

$url = "http://127.0.0.1:$($cfg.port)"

function Open-Ui {
  if ($env:PI_PIPER_NO_OPEN -eq "1") { return }
  Start-Process $url
}

function Wait-Healthy {
  for ($i = 0; $i -lt 30; $i++) {
    if (Invoke-Quiet { & $rt exec $cfg.container curl -fsS "http://127.0.0.1:$($cfg.port)/healthz" }) { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}

function Start-NewContainer {
  Invoke-Quiet { & $rt rm -f $cfg.container } | Out-Null
  & $rt run -d `
    --name $cfg.container `
    --restart unless-stopped `
    -p "127.0.0.1:$($cfg.port):$($cfg.port)" `
    -e "PI_GUI_PORT=$($cfg.port)" `
    -e "PI_GUI_NOTIFY=0" `
    -v "$($cfg.volume):/home/pi" `
    -v "$($cfg.workspace):/workspace" `
    $cfg.image | Out-Null
}

function Ensure-Running {
  if (-not (Test-RuntimeReady $rt)) {
    Write-Error "$rt is not running. Start $rt first."
    exit 1
  }
  $prev = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $running = (& $rt inspect -f "{{.State.Running}}" $cfg.container 2>$null)
  $ErrorActionPreference = $prev
  if ($running -eq "true") { return }
  if (Invoke-Quiet { & $rt inspect $cfg.container }) {
    & $rt start $cfg.container | Out-Null
  } else {
    Start-NewContainer
  }
  if (-not (Wait-Healthy)) {
    Write-Warning "Container started, still warming up at $url"
  }
}

switch ($Command) {
  "start" {
    Ensure-Running
    Write-Host "pi-piper is running at $url (workspace: $($cfg.workspace))"
    Open-Ui
  }
  "open" {
    Ensure-Running
    Open-Ui
  }
  "stop" {
    Invoke-Quiet { & $rt stop $cfg.container } | Out-Null
    Write-Host "pi-piper stopped."
  }
  "restart" {
    if (-not (Invoke-Quiet { & $rt restart $cfg.container })) { Start-NewContainer }
    Wait-Healthy | Out-Null
    Write-Host "pi-piper restarted at $url"
  }
  "update" {
    Write-Host "Pulling $($cfg.image)..."
    & $rt pull $cfg.image
    Start-NewContainer
    Wait-Healthy | Out-Null
    Write-Host "Updating installed pi extensions and model catalogs..."
    Invoke-Quiet { & $rt exec $cfg.container pi update --extensions } | Out-Null
    Invoke-Quiet { & $rt exec $cfg.container pi update --models } | Out-Null
    Invoke-Quiet { & $rt restart $cfg.container } | Out-Null
    Wait-Healthy | Out-Null
    Write-Host "pi-piper updated and running at $url"
  }
  "login" {
    Ensure-Running
    Write-Host "Starting pi inside the container - type /login to authenticate, then /quit."
    & $rt exec -it $cfg.container pi
  }
  "workspace" {
    if (-not $Arg) {
      Write-Host $cfg.workspace
      break
    }
    $ws = $Arg.Trim()
    if ($ws -eq "~") { $ws = $HOME }
    elseif ($ws.StartsWith("~/") -or $ws.StartsWith("~\")) { $ws = Join-Path $HOME $ws.Substring(2) }
    $ws = [System.IO.Path]::GetFullPath($ws)
    New-Item -ItemType Directory -Force -Path $ws | Out-Null
    $cfg.workspace = $ws
    $cfg | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8
    Start-NewContainer
    Wait-Healthy | Out-Null
    Write-Host "Workspace updated to $ws - pi-piper running at $url"
  }
  "logs" {
    & $rt logs -f $cfg.container
  }
  "status" {
    & $rt ps -a --filter "name=^$($cfg.container)$"
    Write-Host "URL:       $url"
    Write-Host "Workspace: $($cfg.workspace)"
    Write-Host "Image:     $($cfg.image)"
  }
  "uninstall" {
    Invoke-Quiet { & $rt rm -f $cfg.container } | Out-Null
    $shortcut = Join-Path ([Environment]::GetFolderPath("Programs")) "pi-piper.lnk"
    Remove-Item -Force -ErrorAction SilentlyContinue $shortcut, $ConfigFile, (Join-Path $InstallDir "pi-piper.cmd"), (Join-Path $InstallDir "pi-piper.ps1")
    Write-Host "pi-piper uninstalled."
    Write-Host "Your local workspace ($($cfg.workspace)) and login volume ($($cfg.volume)) were kept."
    Write-Host "To delete the login volume too, run: $rt volume rm $($cfg.volume)"
  }
  default {
    Write-Host @"
Usage: pi-piper <command>

Commands:
  start              Start pi-piper (if stopped) and open in browser
  stop               Stop pi-piper (sessions resume on next start)
  restart            Restart the pi-piper container
  update             Pull the latest image and restart
  login              Sign in to a model provider inside the container (/login)
  workspace [path]   Show or change the mounted local folder
  logs               Follow container logs
  status             Show container status and configuration
  open               Open $url in the default browser
  uninstall          Remove container, shortcut, and CLI helper
"@
    exit 1
  }
}
'@ | Set-Content -Path $HelperPs1 -Encoding ASCII

@"
@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%LOCALAPPDATA%\pi-piper\pi-piper.ps1" %*
"@ | Set-Content -Path $HelperCmd -Encoding ASCII

# Add install dir to User PATH if missing
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not ($userPath -split ";" | Where-Object { $_ -eq $InstallDir })) {
  $newPath = if ($userPath) { "$userPath;$InstallDir" } else { $InstallDir }
  [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
}

# ---- 6. Create Start Menu shortcut ----
try {
  $programsDir = [Environment]::GetFolderPath("Programs")
  $shortcutPath = Join-Path $programsDir "pi-piper.lnk"
  $shell = New-Object -ComObject WScript.Shell
  $sc = $shell.CreateShortcut($shortcutPath)
  $sc.TargetPath = "powershell.exe"
  $sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$HelperPs1`" start"
  $sc.WorkingDirectory = $workspace
  $sc.Description = "pi-piper - local web GUI for the pi coding agent"
  $sc.Save()
} catch {
  Write-Warning "Could not create Start Menu shortcut: $_"
}

# ---- 7. Pull image and start container ----
Write-Host "Setting up pi-piper (workspace: $workspace -> /workspace)..."
$prevNoOpen = $env:PI_PIPER_NO_OPEN
$env:PI_PIPER_NO_OPEN = "1"
& $HelperPs1 update
$env:PI_PIPER_NO_OPEN = $prevNoOpen

# ---- 8. First-run login check ----
$prevEap = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& $rt exec $Container test -f /home/pi/.pi/agent/auth.json 2>&1 | Out-Null
$hasAuth = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $prevEap
if (-not $hasAuth) {
  Write-Host ""
  Write-Host "First-time setup: pi needs a model provider login (stored in volume '$Volume')."
  if ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
    $ans = Read-Host "Sign in now with 'pi' (/login)? [Y/n]"
    if ([string]::IsNullOrWhiteSpace($ans) -or $ans -match '^[Yy]') {
      Write-Host "Type /login to configure your provider, then /quit when done."
      & $rt exec -it $Container pi
    } else {
      Write-Host "You can sign in later with: pi-piper login"
    }
  } else {
    Write-Host "Run 'pi-piper login' (or '$rt exec -it $Container pi') and type /login."
  }
}

# ---- 9. Open browser and print summary ----
if ($env:PI_PIPER_NO_OPEN -ne "1") {
  & $HelperPs1 open
}

Write-Host ""
Write-Host "pi-piper is ready at http://127.0.0.1:$port"
Write-Host "  Workspace:  $workspace"
Write-Host "  Start Menu: pi-piper"
Write-Host "  CLI:        pi-piper (start | stop | update | login | workspace | logs)"
