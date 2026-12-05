<#
  measure-vertion.ps1 - repeatable resource measurements for Vertion on Windows.

  Vertion is not one process: vertion.exe (Rust) starts a WebView2 "browser"
  process, which starts a GPU process, utility processes and one renderer per
  window. This script finds that whole process tree and sums it.

  Modes
    -Mode idle    : sample CPU time + memory of an already-running Vertion over -Seconds
    -Mode startup : launch -Exe, time until the window exists and until the tree
                    goes quiet (CPU < 2% of one core for 3s in a row), then report memory
  Examples
    .\measure-vertion.ps1 -Mode idle -Seconds 120
    .\measure-vertion.ps1 -Mode startup -Exe C:\path\to\vertion.exe
#>
param(
  [ValidateSet('idle', 'startup')] [string]$Mode = 'idle',
  [int]$Seconds = 60,
  [string]$Exe = ''
)

function Get-VertionTree([int]$RootId) {
  $all = Get-CimInstance Win32_Process
  $ids = @($RootId)
  do {
    $count = $ids.Count
    $children = $all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object ProcessId
    $ids = @($ids + $children) | Select-Object -Unique
  } while ($ids.Count -ne $count)
  $all | Where-Object { $ids -contains $_.ProcessId }
}

function Get-TreeSnapshot([int]$RootId) {
  $procs = Get-VertionTree $RootId
  $cpu = 0.0; $private = 0; $ws = 0; $n = 0
  foreach ($p in $procs) {
    $live = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
    if (-not $live) { continue }
    $cpu += $live.TotalProcessorTime.TotalSeconds
    $private += $live.PrivateMemorySize64
    $ws += $live.WorkingSet64
    $n++
  }
  [pscustomobject]@{ Cpu = $cpu; PrivateMB = [math]::Round($private / 1MB, 1); WorkingSetMB = [math]::Round($ws / 1MB, 1); Processes = $n }
}

if ($Mode -eq 'idle') {
  $root = Get-Process vertion -ErrorAction Stop | Select-Object -First 1
  $a = Get-TreeSnapshot $root.Id
  $t = [Diagnostics.Stopwatch]::StartNew()
  Start-Sleep -Seconds $Seconds
  $b = Get-TreeSnapshot $root.Id
  $elapsed = $t.Elapsed.TotalSeconds
  [pscustomobject]@{
    SampleSeconds        = [math]::Round($elapsed, 1)
    'CPU % of one core'  = [math]::Round(100 * ($b.Cpu - $a.Cpu) / $elapsed, 3)
    'CPU ms per minute'  = [math]::Round(1000 * 60 * ($b.Cpu - $a.Cpu) / $elapsed, 1)
    'Private MB (sum)'   = $b.PrivateMB
    'Working set MB (sum)' = $b.WorkingSetMB
    Processes            = $b.Processes
  } | Format-List
  return
}

# startup mode
if (Get-Process vertion -ErrorAction SilentlyContinue) { throw 'Vertion is already running; quit it first (single-instance lock).' }
$t = [Diagnostics.Stopwatch]::StartNew()
$proc = Start-Process -FilePath $Exe -PassThru
$windowMs = $null
while ($t.Elapsed.TotalSeconds -lt 30) {
  $proc.Refresh()
  if ($proc.MainWindowHandle -ne 0) { $windowMs = $t.ElapsedMilliseconds; break }
  Start-Sleep -Milliseconds 10
}
# "settled" = whole tree under 2% of one core for 3 consecutive 1s samples
$quiet = 0; $settledMs = $null
$prev = Get-TreeSnapshot $proc.Id; $prevT = $t.Elapsed.TotalSeconds
while ($t.Elapsed.TotalSeconds -lt 60) {
  Start-Sleep -Milliseconds 1000
  $now = Get-TreeSnapshot $proc.Id; $nowT = $t.Elapsed.TotalSeconds
  $pct = 100 * ($now.Cpu - $prev.Cpu) / ($nowT - $prevT)
  if ($pct -lt 2) { $quiet++ } else { $quiet = 0 }
  if ($quiet -ge 3) { $settledMs = [int](($nowT - 3) * 1000); break }
  $prev = $now; $prevT = $nowT
}
$final = Get-TreeSnapshot $proc.Id
[pscustomobject]@{
  'Window created (ms)'     = $windowMs
  'Startup settled (ms)'    = $settledMs
  'Total CPU s to settle'   = [math]::Round($final.Cpu, 2)
  'Private MB after settle' = $final.PrivateMB
  'Working set MB after settle' = $final.WorkingSetMB
  Processes                 = $final.Processes
} | Format-List
