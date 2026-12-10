param([Parameter(Mandatory=$true)][ValidateSet('Build','Start','Stop')][string]$Mode)
$ErrorActionPreference='Stop'
$checkout=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
if (-not $env:DURABLE_PREVIOUS_RUN) { throw 'Set DURABLE_PREVIOUS_RUN to the local offline experiment directory' }
$toolchain=(Resolve-Path (Join-Path $env:DURABLE_PREVIOUS_RUN 'toolchain')).Path
if (-not $env:DURABLE_EVIDENCE_DIR) { throw 'Set DURABLE_EVIDENCE_DIR to an independent output directory' }
$root=[IO.Path]::GetFullPath($env:DURABLE_EVIDENCE_DIR)
$logs=Join-Path $root 'logs'
$build=Join-Path $root 'local-build'
$null=New-Item -ItemType Directory -Path $build,$logs -Force
$go=Join-Path $toolchain 'go\bin\go.exe'
$temporal=Join-Path $toolchain 'temporal\temporal.exe'
$server=Join-Path $build 'server.exe'
$frontend=Join-Path $checkout 'frontend-react'
$backend=Join-Path $checkout 'backend'
$pidFile=Join-Path $logs 'processes.json'
$liveKey=$null
if ($Mode -eq 'Start') {
  foreach ($scope in 'Process','User','Machine') {
    $liveKey=[Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY',[EnvironmentVariableTarget]$scope)
    if (-not [string]::IsNullOrWhiteSpace($liveKey)) { break }
  }
  if ([string]::IsNullOrWhiteSpace($liveKey)) { throw 'Live mode requires DEEPSEEK_API_KEY in the local environment' }
}
$env:OFFLINE_MODE='false'
$env:GOTOOLCHAIN='local'
$env:GOMODCACHE=Join-Path $toolchain 'go-mod-mirror'
$env:GOCACHE=Join-Path $toolchain 'go-cache'
$env:GOPROXY='https://goproxy.cn|https://goproxy.io'
$env:GOFLAGS='-mod=readonly'
$env:GIT_TERMINAL_PROMPT='0'
$env:TEMPORAL_ADDRESS='127.0.0.1:7233'
$env:PORT='8000'
foreach($name in 'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','GOOGLE_API_KEY','GEMINI_API_KEY','GOOGLE_APPLICATION_CREDENTIALS','GOOGLE_GENAI_USE_VERTEXAI','OPENAI_API_KEY','DEEPSEEK_API_KEY','ANTHROPIC_API_KEY'){
  Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
}
if ($Mode -eq 'Build'){
  $original=Join-Path $backend 'cmd\server\main.go'
  $source=[IO.File]::ReadAllText($original)
  $old='addr := "0.0.0.0:" + port'
  $new='addr := "127.0.0.1:" + port'
  if (($source.Split([string[]]@($old),[StringSplitOptions]::None).Count - 1) -ne 1) { throw 'Could not uniquely locate BFF listen address' }
  $overlaySource=Join-Path $build 'server-bind-loopback.go'
  [IO.File]::WriteAllText($overlaySource,$source.Replace($old,$new))
  $overlayMap=Join-Path $build 'server-overlay.json'
  @{Replace=@{$original=$overlaySource}} | ConvertTo-Json -Depth 3 | Set-Content -Encoding utf8 $overlayMap
  $note=@("Original source SHA-256: $((Get-FileHash -LiteralPath $original).Hash)",'Go build overlay replaces exactly one bind-address line.',
    ('Original: '+$old),('Experiment: '+$new),
    'The pinned checkout is untouched. Business code, messages, and workflow are unchanged by the overlay.')
  $note | Set-Content -Encoding utf8 (Join-Path $logs 'loopback-overlay.log')
  Push-Location $backend
  try {
    $buildLog=Join-Path $logs 'server-build.log'
    "START_UTC=$([DateTimeOffset]::UtcNow.ToString('o'))" | Set-Content -Encoding utf8 $buildLog
    'COMMAND=go build -overlay <loopback-only map> -o <toolchain>/server.exe ./cmd/server' | Add-Content -Encoding utf8 $buildLog
    & $go build -overlay $overlayMap -o $server ./cmd/server *>> $buildLog
    $rc=$LASTEXITCODE
    "EXIT_CODE=$rc" | Add-Content -Encoding utf8 $buildLog
    "END_UTC=$([DateTimeOffset]::UtcNow.ToString('o'))" | Add-Content -Encoding utf8 $buildLog
    Get-Content -LiteralPath $buildLog -Tail 18
    if ($rc -ne 0) { exit $rc }
  } finally { Pop-Location }
  return
}
if ($Mode -eq 'Stop'){
  if (-not (Test-Path -LiteralPath $pidFile)) { return }
  $processes=Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json -DateKind String
  foreach($entry in @($processes)[-1..(-@($processes).Count)]){
    $process=Get-Process -Id $entry.pid -ErrorAction SilentlyContinue
    if ($process -and $process.Path -eq $entry.path -and $process.StartTime.ToUniversalTime().ToString('o') -eq $entry.startUtc) {
      Stop-Process -Id $entry.pid
      "Stopped $($entry.label) PID=$($entry.pid)" | Add-Content -Encoding utf8 (Join-Path $logs 'service-stop.log')
    }
  }
  return
}
function Wait-Http([string]$url,[int]$seconds){
  $deadline=[DateTimeOffset]::UtcNow.AddSeconds($seconds)
  do {
    try {
      $response=Invoke-WebRequest -Uri $url -NoProxy -TimeoutSec 2
      if ($response.StatusCode -eq 200) { return $response }
    } catch {}
    Start-Sleep -Milliseconds 600
  } while ([DateTimeOffset]::UtcNow -lt $deadline)
  throw "Local readiness timeout: $url"
}
function Save-Process([string]$label,[string]$exe,[string]$dir,[string[]]$argv){
  $args=@{
    FilePath=$exe;WorkingDirectory=$dir;RedirectStandardOutput=(Join-Path $logs "$label.stdout.log")
    RedirectStandardError=(Join-Path $logs "$label.stderr.log");WindowStyle='Hidden';PassThru=$true
  }
  if ($argv.Count) { $args.ArgumentList=$argv }
  if ($label -eq 'bff') { $args.Environment=@{DEEPSEEK_API_KEY=$liveKey} }
  $process=Start-Process @args
  $script:started+=@{label=$label;pid=$process.Id;path=$exe;startUtc=$process.StartTime.ToUniversalTime().ToString('o')}
  ConvertTo-Json -InputObject @($script:started) -Depth 3 | Set-Content -Encoding utf8 $pidFile
  $process
}

$script:started=@()
try {
  $t=Save-Process -label 'temporal' -exe $temporal -dir $toolchain -argv @('server','start-dev','--ip','127.0.0.1','--port','7233','--headless','--log-level','warn')
  $deadline=[DateTimeOffset]::UtcNow.AddSeconds(40)
  $ready=$false
  do {
    if ($t.HasExited) { throw 'Temporal exited during startup' }
    $check=[Net.Sockets.TcpClient]::new()
    try { $check.Connect('127.0.0.1',7233); $ready=$true } catch {} finally { $check.Dispose() }
    if (-not $ready) { Start-Sleep -Milliseconds 500 }
  } while (-not $ready -and [DateTimeOffset]::UtcNow -lt $deadline)
  if (-not $ready) { throw 'Temporal TCP readiness timeout' }

  $null=Save-Process -label 'bff' -exe $server -dir $backend -argv @()
  $health=Wait-Http 'http://127.0.0.1:8000/api/health' 40
  $health.Content | Set-Content -Encoding utf8 (Join-Path $logs 'health.json')
  if (($health.Content | ConvertFrom-Json).worker -ne 'running' -and ($health.Content | ConvertFrom-Json).worker -ne $true) {
    $health.Content
    throw 'Workflow worker did not report running'
  }
  foreach($p in 9001,9002){
    $card=Wait-Http "http://127.0.0.1:$p/.well-known/agent-card.json" 12
    $card.Content | Set-Content -Encoding utf8 (Join-Path $logs "a2a-card-$p.json")
  }
  $node=(Get-Command node.exe).Source
  $nodeModules=Join-Path $frontend 'node_modules'
  if (-not (Test-Path -LiteralPath $nodeModules)) {
    $sha='b68bdc5cf4baf864f73e3f183ef9263704280d8f'
    $offlineNodeModules=Join-Path $env:DURABLE_PREVIOUS_RUN "archive\durable-a2ui-$sha\frontend-react\node_modules"
    $null=New-Item -Path $nodeModules -ItemType Junction -Target $offlineNodeModules
  }
  $null=Save-Process -label 'frontend' -exe $node -dir $frontend -argv @('node_modules/vite/bin/vite.js','--host','127.0.0.1','--strictPort')
  $null=Wait-Http 'http://127.0.0.1:5173/ai-concierge' 35
  Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalPort -in 5173,7233,8000,9001,9002,9003,9004 } |
    Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json |
    Set-Content -Encoding utf8 (Join-Path $logs 'listeners.json')
  'Local Concierge live-mode platform ready.'
} catch {
  $_ | Out-String | Add-Content -Encoding utf8 (Join-Path $logs 'service-start-error.log')
  if ($script:started.Count) { & $PSCommandPath Stop }
  throw
}
