param(
  [ValidateSet("start", "stop", "stopall", "restart", "status")]
  [string]$Action = "start"
)

$ErrorActionPreference = "Stop"

$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Resolve-Path (Join-Path $ScriptRoot "..\..")
$RunDir = Join-Path $ScriptRoot ".run"
$OpenCodePidFile = Join-Path $RunDir "opencode-managed.pid"
$BridgePidFile = Join-Path $RunDir "bridge.pid"
$OpenCodeOutLog = Join-Path $RunDir "opencode.out.log"
$OpenCodeErrLog = Join-Path $RunDir "opencode.err.log"
$BridgeOutLog = Join-Path $RunDir "bridge.out.log"
$BridgeErrLog = Join-Path $RunDir "bridge.err.log"
$RuntimeTargetFile = Join-Path $RunDir "opencode-runtime.json"
$EnvFile = Join-Path $ScriptRoot ".env"

if (-not (Test-Path $RunDir)) {
  New-Item -Path $RunDir -ItemType Directory | Out-Null
}

function Get-PidFromFile([string]$Path) {
  if (-not (Test-Path $Path)) {
    return $null
  }
  try {
    return [int](Get-Content -Path $Path -Raw).Trim()
  } catch {
    return $null
  }
}

function Get-EnvValue([string]$Name, [string]$Default) {
  if (-not (Test-Path $EnvFile)) {
    return $Default
  }
  $line = Get-Content -Path $EnvFile | Where-Object { $_ -match "^$Name=" } | Select-Object -First 1
  if (-not $line) {
    return $Default
  }
  $value = $line.Substring($Name.Length + 1).Trim()
  if (-not $value) {
    return $Default
  }
  return $value
}

function Set-EnvValue([string]$Name, [string]$Value) {
  $lines = @()
  if (Test-Path $EnvFile) {
    $lines = Get-Content -Path $EnvFile
  }

  $updated = $false
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match "^$Name=") {
      $lines[$i] = "$Name=$Value"
      $updated = $true
      break
    }
  }

  if (-not $updated) {
    $lines += "$Name=$Value"
  }

  Set-Content -Path $EnvFile -Value $lines
}

function Build-BaseUrl([int]$Port) {
  return "http://127.0.0.1:$Port"
}

function Test-PortBindable([int]$Port) {
  $listener = $null
  try {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
    $listener.Start()
    return $true
  } catch {
    return $false
  } finally {
    if ($null -ne $listener) {
      try {
        $listener.Stop()
      } catch {
      }
    }
  }
}

function Is-LocalPortListening([int]$Port) {
  try {
    $listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop | Select-Object -First 1
    return $null -ne $listener
  } catch {
    return $false
  }
}

function Test-OpenCodeApi([string]$BaseUrl) {
  try {
    $target = "$BaseUrl/session"
    $null = Invoke-WebRequest -UseBasicParsing -Uri $target -Method Get -TimeoutSec 4
    return $true
  } catch {
    return $false
  }
}

function Find-HealthyApiPort([int]$StartPort, [int]$EndPort) {
  for ($p = $StartPort; $p -le $EndPort; $p++) {
    $candidateUrl = Build-BaseUrl $p
    if (Test-OpenCodeApi $candidateUrl) {
      return $p
    }
  }
  return $null
}

function Find-FreePort([int]$StartPort, [int]$EndPort) {
  for ($p = $StartPort; $p -le $EndPort; $p++) {
    if (Test-PortBindable $p) {
      return $p
    }
  }
  return $null
}

function Get-RuntimeTarget() {
  if (-not (Test-Path $RuntimeTargetFile)) {
    return $null
  }

  try {
    $raw = Get-Content -Path $RuntimeTargetFile -Raw
    $parsed = $raw | ConvertFrom-Json
    if (-not $parsed) {
      return $null
    }

    $runtimePort = 0
    [void][int]::TryParse([string]$parsed.runtimePort, [ref]$runtimePort)
    $preferredPort = 0
    [void][int]::TryParse([string]$parsed.preferredPort, [ref]$preferredPort)
    $runtimeBaseUrl = [string]$parsed.runtimeBaseUrl
    $preferredBaseUrl = [string]$parsed.preferredBaseUrl

    if (-not $runtimePort -or -not $runtimeBaseUrl) {
      return $null
    }

    return @{
      PreferredPort = $preferredPort
      PreferredBaseUrl = $preferredBaseUrl
      RuntimePort = $runtimePort
      RuntimeBaseUrl = $runtimeBaseUrl
      UpdatedAt = $parsed.updatedAt
    }
  } catch {
    return $null
  }
}

function Set-RuntimeTarget([int]$PreferredPort, [string]$PreferredBaseUrl, [int]$RuntimePort, [string]$RuntimeBaseUrl) {
  $payload = @{
    preferredPort = $PreferredPort
    preferredBaseUrl = $PreferredBaseUrl
    runtimePort = $RuntimePort
    runtimeBaseUrl = $RuntimeBaseUrl
    updatedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  }

  Set-Content -Path $RuntimeTargetFile -Value ($payload | ConvertTo-Json)
}

function Clear-RuntimeTarget() {
  Remove-Item -Path $RuntimeTargetFile -ErrorAction SilentlyContinue
}

function Get-HealthyRuntimeTarget() {
  $runtimeTarget = Get-RuntimeTarget
  if (-not $runtimeTarget) {
    return $null
  }

  if (Test-OpenCodeApi $runtimeTarget.RuntimeBaseUrl) {
    return @{
      Port = [int]$runtimeTarget.RuntimePort
      BaseUrl = [string]$runtimeTarget.RuntimeBaseUrl
    }
  }

  return $null
}

function Get-OpenCodeServeProcessesOnPort([int]$Port) {
  $pattern = "--port\\s+$Port\\b"
  return Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
      $_.CommandLine -and (
        ($_.CommandLine -match "opencode(\\.exe)?\\s+serve") -and
        ($_.CommandLine -match $pattern)
      )
    }
}

function Get-BridgeProcess() {
  $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
      $_.Name -match "node.exe" -and (
        $_.CommandLine -match "src\\main\.js" -and
        $_.CommandLine -match "opencode_discord_bridge"
      )
    }
  return $procs | Select-Object -First 1
}

function Is-PidRunning([int]$TargetPid) {
  if (-not $TargetPid) {
    return $false
  }
  try {
    $null = Get-Process -Id $TargetPid -ErrorAction Stop
    return $true
  } catch {
    return $false
  }
}

function Stop-FromPidFile([string]$PidPath, [string]$Name) {
  $targetPid = Get-PidFromFile $PidPath
  if (-not $targetPid) {
    Write-Host "$Name is not running (no pid file)."
    return
  }
  if (Is-PidRunning $targetPid) {
    Stop-Process -Id $targetPid -Force
    Write-Host "Stopped $Name (PID $targetPid)."
  } else {
    Write-Host "$Name pid file exists but process is not running."
  }
  Remove-Item -Path $PidPath -ErrorAction SilentlyContinue
}

function Get-DescendantPids([int]$RootPid) {
  $all = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
  if (-not $all) {
    return @()
  }

  $pending = New-Object System.Collections.Generic.Queue[int]
  $seen = New-Object 'System.Collections.Generic.HashSet[int]'
  $result = New-Object System.Collections.Generic.List[int]

  $pending.Enqueue($RootPid)
  [void]$seen.Add($RootPid)

  while ($pending.Count -gt 0) {
    $current = $pending.Dequeue()
    $children = $all | Where-Object { $_.ParentProcessId -eq $current }
    foreach ($child in $children) {
      $childPid = [int]$child.ProcessId
      if ($seen.Contains($childPid)) {
        continue
      }
      [void]$seen.Add($childPid)
      $result.Add($childPid) | Out-Null
      $pending.Enqueue($childPid)
    }
  }

  return @($result)
}

function Stop-ManagedOpenCode() {
  $managedPid = Get-PidFromFile $OpenCodePidFile
  if (-not $managedPid) {
    Write-Host "Managed OpenCode is not running (no pid file)."
    return
  }

  $childPids = Get-DescendantPids $managedPid
  foreach ($childPid in ($childPids | Sort-Object -Descending)) {
    if (Is-PidRunning $childPid) {
      Stop-Process -Id $childPid -Force -ErrorAction SilentlyContinue
    }
  }

  if (Is-PidRunning $managedPid) {
    Stop-Process -Id $managedPid -Force -ErrorAction SilentlyContinue
  }

  Remove-Item -Path $OpenCodePidFile -ErrorAction SilentlyContinue
  Write-Host "Stopped managed OpenCode process tree (root PID $managedPid)."
}

function Stop-OrphanOpenCodeServeOnPort([int]$Port) {
  $targets = Get-OpenCodeServeProcessesOnPort -Port $Port

  if (-not $targets) {
    return
  }

  foreach ($proc in $targets) {
    $rootPid = [int]$proc.ProcessId
    $childPids = Get-DescendantPids $rootPid
    foreach ($child in ($childPids | Sort-Object -Descending)) {
      if (Is-PidRunning $child) {
        Stop-Process -Id $child -Force -ErrorAction SilentlyContinue
      }
    }
    if (Is-PidRunning $rootPid) {
      Stop-Process -Id $rootPid -Force -ErrorAction SilentlyContinue
    }
    Write-Host "Stopped orphan OpenCode serve process tree (root PID $rootPid, port $Port)."
  }
}

function Wait-PortRelease([int]$Port, [int]$Seconds = 5) {
  for ($i = 0; $i -lt $Seconds * 5; $i++) {
    if (-not (Is-LocalPortListening $Port)) {
      return $true
    }
    Start-Sleep -Milliseconds 200
  }
  return (-not (Is-LocalPortListening $Port))
}

function Start-IfNeeded(
  [string]$PidPath,
  [string]$Name,
  [string]$WorkDir,
  [string]$FilePath,
  [string[]]$ArgumentList,
  [string]$OutLogPath,
  [string]$ErrLogPath,
  [hashtable]$Environment = $null
) {
  $targetPid = Get-PidFromFile $PidPath
  if ($targetPid -and (Is-PidRunning $targetPid)) {
    Write-Host "$Name already running (PID $targetPid)."
    return
  }

  $previous = @{}
  if ($Environment) {
    foreach ($entry in $Environment.GetEnumerator()) {
      $key = [string]$entry.Key
      $previous[$key] = [Environment]::GetEnvironmentVariable($key, "Process")
      [Environment]::SetEnvironmentVariable($key, [string]$entry.Value, "Process")
    }
  }

  try {
    $proc = Start-Process -FilePath $FilePath `
      -ArgumentList $ArgumentList `
      -WorkingDirectory $WorkDir `
      -RedirectStandardOutput $OutLogPath `
      -RedirectStandardError $ErrLogPath `
      -WindowStyle Hidden `
      -PassThru
  } finally {
    if ($Environment) {
      foreach ($entry in $Environment.GetEnumerator()) {
        $key = [string]$entry.Key
        [Environment]::SetEnvironmentVariable($key, $previous[$key], "Process")
      }
    }
  }

  Set-Content -Path $PidPath -Value $proc.Id
  Write-Host "Started $Name (PID $($proc.Id)). Logs: $OutLogPath / $ErrLogPath"
}

function Start-OpenCodeIfNeeded([int]$PreferredPort, [string]$PreferredBaseUrl, [int]$Port, [string]$BaseUrl) {
  if (Test-OpenCodeApi $BaseUrl) {
    $managedPid = Get-PidFromFile $OpenCodePidFile
    if ($managedPid -and -not (Is-PidRunning $managedPid)) {
      Remove-Item -Path $OpenCodePidFile -ErrorAction SilentlyContinue
      $managedPid = $null
    }

    if (-not $managedPid) {
      $adopt = Get-OpenCodeServeProcessesOnPort -Port $Port | Select-Object -First 1
      if ($adopt) {
        Set-Content -Path $OpenCodePidFile -Value $adopt.ProcessId
        Write-Host "Adopted existing OpenCode serve process on port $Port (PID $($adopt.ProcessId))."
      }
    }

    Set-RuntimeTarget -PreferredPort $PreferredPort -PreferredBaseUrl $PreferredBaseUrl -RuntimePort $Port -RuntimeBaseUrl $BaseUrl
    Write-Host "OpenCode API detected at $BaseUrl"
    return @{ Port = $Port; BaseUrl = $BaseUrl }
  }

  $targetPort = $Port
  $targetBaseUrl = $BaseUrl

  if ((Is-LocalPortListening $Port) -or (-not (Test-PortBindable $Port))) {
    Write-Host "Warning: Port $Port is unavailable for OpenCode at $BaseUrl"
    Write-Host "Attempting safe cleanup of managed/orphan OpenCode processes on that port..."

    $managedPid = Get-PidFromFile $OpenCodePidFile
    if ($managedPid) {
      Stop-ManagedOpenCode
    }
    Stop-OrphanOpenCodeServeOnPort -Port $Port

    if (Wait-PortRelease -Port $Port -Seconds 6) {
      Write-Host "Recovered original port $Port after cleanup."
      $targetPort = $Port
      $targetBaseUrl = $BaseUrl
    } else {
      Write-Host "Port $Port is still unavailable after cleanup; using temporary runtime fallback."

      $healthyAlt = Find-HealthyApiPort -StartPort ($Port + 1) -EndPort ($Port + 30)
      if ($healthyAlt) {
        $targetPort = $healthyAlt
        $targetBaseUrl = Build-BaseUrl $targetPort
        Write-Host "Found healthy OpenCode API on alternate port $targetPort"
        Set-RuntimeTarget -PreferredPort $PreferredPort -PreferredBaseUrl $PreferredBaseUrl -RuntimePort $targetPort -RuntimeBaseUrl $targetBaseUrl
        return @{ Port = $targetPort; BaseUrl = $targetBaseUrl }
      }

      $freeAlt = Find-FreePort -StartPort ($Port + 1) -EndPort ($Port + 30)
      if (-not $freeAlt) {
        Write-Host "No free fallback port found in range $($Port + 1)-$($Port + 30)."
        return @{ Port = $Port; BaseUrl = $BaseUrl }
      }

      $targetPort = $freeAlt
      $targetBaseUrl = Build-BaseUrl $targetPort
      Write-Host "Auto-switching to temporary free fallback port $targetPort"
    }
  }

  $managedPid = Get-PidFromFile $OpenCodePidFile
  if ($managedPid -and (Is-PidRunning $managedPid)) {
    Write-Host "Managed OpenCode process already running (PID $managedPid). Waiting for API..."
  } else {
    $opencodeScript = (Get-Command opencode -ErrorAction Stop).Source
    Start-IfNeeded `
      -PidPath $OpenCodePidFile `
      -Name "OpenCode (managed)" `
      -WorkDir $RepoRoot `
      -FilePath "powershell" `
      -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $opencodeScript, "serve", "--port", "$targetPort") `
      -OutLogPath $OpenCodeOutLog `
      -ErrLogPath $OpenCodeErrLog
  }

  for ($i = 0; $i -lt 12; $i++) {
    Start-Sleep -Seconds 1
    if (Test-OpenCodeApi $targetBaseUrl) {
      Set-RuntimeTarget -PreferredPort $PreferredPort -PreferredBaseUrl $PreferredBaseUrl -RuntimePort $targetPort -RuntimeBaseUrl $targetBaseUrl
      Write-Host "OpenCode API became reachable at $targetBaseUrl"
      return @{ Port = $targetPort; BaseUrl = $targetBaseUrl }
    }
  }

  Write-Host "Warning: OpenCode API still not reachable at $targetBaseUrl"
  Write-Host "See logs:"
  Write-Host "- $OpenCodeOutLog"
  Write-Host "- $OpenCodeErrLog"
  return @{ Port = $targetPort; BaseUrl = $targetBaseUrl }
}

switch ($Action) {
  "stop" {
    Stop-FromPidFile $BridgePidFile "Bridge"
    $bridgeProc = Get-BridgeProcess
    if ($null -ne $bridgeProc) {
      Stop-Process -Id $bridgeProc.ProcessId -Force -ErrorAction SilentlyContinue
      Write-Host "Stopped Bridge (PID $($bridgeProc.ProcessId)) via process scan."
    }
    exit 0
  }
  "stopall" {
    Stop-FromPidFile $BridgePidFile "Bridge"
    $bridgeProc = Get-BridgeProcess
    if ($null -ne $bridgeProc) {
      Stop-Process -Id $bridgeProc.ProcessId -Force -ErrorAction SilentlyContinue
      Write-Host "Stopped Bridge (PID $($bridgeProc.ProcessId)) via process scan."
    }
    $runtimeTarget = Get-RuntimeTarget
    $openCodePort = if ($runtimeTarget) { [int]$runtimeTarget.RuntimePort } else { [int](Get-EnvValue -Name "OPENCODE_PORT" -Default "4096") }
    Stop-ManagedOpenCode
    Stop-OrphanOpenCodeServeOnPort -Port $openCodePort
    Clear-RuntimeTarget
    exit 0
  }
  "restart" {
    Stop-FromPidFile $BridgePidFile "Bridge"
    $bridgeProc = Get-BridgeProcess
    if ($null -ne $bridgeProc) {
      Stop-Process -Id $bridgeProc.ProcessId -Force -ErrorAction SilentlyContinue
      Write-Host "Stopped Bridge (PID $($bridgeProc.ProcessId)) via process scan."
    }
    Stop-ManagedOpenCode
    Start-Sleep -Seconds 1
    $Action = "start"
  }
  "status" {
    $preferredPort = [int](Get-EnvValue -Name "OPENCODE_PORT" -Default "4096")
    $preferredBaseUrl = Get-EnvValue -Name "OPENCODE_BASE_URL" -Default "http://127.0.0.1:$preferredPort"
    $runtimeTarget = Get-RuntimeTarget
    if ($runtimeTarget) {
      $openCodePort = [int]$runtimeTarget.RuntimePort
      $opencodeBaseUrl = [string]$runtimeTarget.RuntimeBaseUrl
    } else {
      $openCodePort = $preferredPort
      $opencodeBaseUrl = $preferredBaseUrl
    }
    $bridgePid = Get-PidFromFile $BridgePidFile
    $openRunning = Test-OpenCodeApi $opencodeBaseUrl -or (Is-LocalPortListening $openCodePort)
    $bridgeProc = Get-BridgeProcess
    $bridgeRunning = Is-PidRunning $bridgePid -or ($null -ne $bridgeProc)

    if ($openRunning) {
      Write-Host "OpenCode API: reachable ($opencodeBaseUrl)"
    } else {
      Write-Host "OpenCode API: unreachable ($opencodeBaseUrl)"
    }

    if ($runtimeTarget) {
      Write-Host "OpenCode preferred target: $preferredBaseUrl"
      Write-Host "OpenCode runtime target:   $opencodeBaseUrl"
    }

    $managedOpenCodePid = Get-PidFromFile $OpenCodePidFile
    $externalOpenCode = Get-OpenCodeServeProcessesOnPort -Port $openCodePort | Select-Object -First 1
    if ($managedOpenCodePid -and (Is-PidRunning $managedOpenCodePid)) {
      Write-Host "OpenCode managed process: running (PID $managedOpenCodePid)"
    } elseif ($managedOpenCodePid) {
      Write-Host "OpenCode managed process: stale pid file"
    } elseif ($externalOpenCode) {
      Write-Host "OpenCode managed process: none (external opencode serve PID $($externalOpenCode.ProcessId) on port $openCodePort)"
    } elseif (Is-LocalPortListening $openCodePort) {
      Write-Host "OpenCode managed process: none (non-opencode listener on port $openCodePort)"
    } else {
      Write-Host "OpenCode managed process: none"
    }

    if ($bridgeRunning) {
      Write-Host "Bridge:   running"
    } else {
      Write-Host "Bridge:   stopped"
    }

    Write-Host "Logs:"
    Write-Host "- $OpenCodeOutLog"
    Write-Host "- $OpenCodeErrLog"
    Write-Host "- $BridgeOutLog"
    Write-Host "- $BridgeErrLog"
    exit 0
  }
}

$preferredPort = [int](Get-EnvValue -Name "OPENCODE_PORT" -Default "4096")
$preferredBaseUrl = Get-EnvValue -Name "OPENCODE_BASE_URL" -Default (Build-BaseUrl $preferredPort)
$runtimeTarget = Get-HealthyRuntimeTarget
$openCodePort = if ($runtimeTarget) { [int]$runtimeTarget.Port } else { $preferredPort }
$opencodeBaseUrl = if ($runtimeTarget) { [string]$runtimeTarget.BaseUrl } else { $preferredBaseUrl }
$nodeCmd = (Get-Command node -ErrorAction Stop).Source

$openCodeTarget = Start-OpenCodeIfNeeded -PreferredPort $preferredPort -PreferredBaseUrl $preferredBaseUrl -Port $openCodePort -BaseUrl $opencodeBaseUrl
if ($openCodeTarget -and $openCodeTarget.BaseUrl) {
  Write-Host "Using OpenCode target: $($openCodeTarget.BaseUrl)"
}

if (-not (Test-OpenCodeApi $openCodeTarget.BaseUrl)) {
  Write-Host "OpenCode API is unavailable at $($openCodeTarget.BaseUrl); bridge start aborted."
  exit 1
}

$bridgeProc = Get-BridgeProcess
if ($null -ne $bridgeProc) {
  Write-Host "Bridge already running (PID $($bridgeProc.ProcessId))."
} else {
  Start-IfNeeded `
    -PidPath $BridgePidFile `
    -Name "Bridge" `
    -WorkDir $ScriptRoot `
    -FilePath $nodeCmd `
    -ArgumentList @("--trace-uncaught", "src/main.js") `
    -OutLogPath $BridgeOutLog `
    -ErrLogPath $BridgeErrLog `
    -Environment @{
      OPENCODE_BASE_URL = $openCodeTarget.BaseUrl
      OPENCODE_PORT = [string]$openCodeTarget.Port
    }
}

Start-Sleep -Seconds 2
$bridgePidAfterStart = Get-PidFromFile $BridgePidFile
$bridgeAlive = (Is-PidRunning $bridgePidAfterStart) -or ($null -ne (Get-BridgeProcess))
if (-not $bridgeAlive) {
  Write-Host "Bridge failed to stay up. Check logs:"
  Write-Host "- $BridgeErrLog"
}

Write-Host ""
Write-Host "Bootstrap complete."
Write-Host "Use '.\\bootstrap.ps1 status' to inspect running state."
Write-Host "Use '.\\bootstrap.ps1 stop' to stop the bridge only."
