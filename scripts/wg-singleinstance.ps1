# ============================================================
#  wg-singleinstance.ps1 —— 给 Node/Electron 用的具名对象助手
#  ============================================================
#  为什么需要它：WPF 线用 .NET 的 System.Threading.Mutex / EventWaitHandle
#  来做「单实例 + 让位」。Node 侧**没有** CreateMutex / OpenEvent 这类 API，
#  所以这里借 PowerShell 起一个**子进程持有具名 Mutex**，父进程（Electron）
#  还活着它就活着；Electron 一退，它随之退出，Mutex 随之释放。
#
#  ⚠️ 对象名刻意用 **Electron 专属前缀**：
#     PS 线   = Global\WhaleGirl_SingleInstance       / Global\WhaleGirl_ExitSignal_<user>
#     WPF 线  = Global\WhaleGirl_WPF_SingleInstance   / Global\WhaleGirl_WPF_ExitSignal_<user>
#     本助手  = Global\WhaleGirl_Electron_*           ← 第三套，绝不复用上面两套
#  这样 Electron 开发期**不可能**给正在值班的 WPF/PS 实例发让位信号。
#
#  用法：
#    -Mode hold   -ParentPid <pid>   # 抢锁并持有；抢不到立即退出码 2
#    -Mode test                      # 锁被占则退出码 10，空闲则 0
#    -Mode signal -Kind exit|takeover # 给持有者发信号
#    -Mode wait   -Kind exit -TimeoutSec <n>  # 等信号，收到退出码 0，超时 3
#
#  -LockSuffix <s>：给三个对象名加后缀，**自成一套命名空间**。
#    为什么需要：自检要真的起两个进程来验接管，但线上正有一个值守实例握着
#    默认那把锁 —— 用默认名字做自检要么抢不到锁、要么把**线上实例赶下线**。
#    测试一律传 `-LockSuffix _test`（main.js 侧是 `--lock-suffix=_test`），
#    与线上零交集。生产不传，用的还是原来那套名字。
# ============================================================
param(
  [Parameter(Mandatory = $true)][ValidateSet('hold', 'test', 'signal', 'wait')][string]$Mode,
  [int]$ParentPid = 0,
  [ValidateSet('exit', 'takeover')][string]$Kind = 'exit',
  [int]$TimeoutSec = 30,
  [string]$LockSuffix = '',
  [switch]$WatchExit
)

$ErrorActionPreference = 'Stop'
$user = [Environment]::UserName
$MutexName = "Global\WhaleGirl_Electron_SingleInstance$LockSuffix"
$ExitEventName = "Global\WhaleGirl_Electron_ExitSignal_$user$LockSuffix"
$TakeoverEventName = "Global\WhaleGirl_Electron_Takeover_$user$LockSuffix"

function New-NamedEvent([string]$name) {
  return New-Object System.Threading.EventWaitHandle(
    $false, [System.Threading.EventResetMode]::AutoReset, $name)
}

switch ($Mode) {
  'hold' {
    $m = New-Object System.Threading.Mutex($false, $MutexName)
    $owned = $false
    try { $owned = $m.WaitOne(0, $false) } catch { $owned = $false }
    if (-not $owned) {
      Write-Output 'BUSY'
      exit 2
    }
    # 顺便把两个事件建出来，供 signal/wait 用（AutoReset，对齐 PS/WPF）
    $e1 = New-NamedEvent $ExitEventName
    $e2 = New-NamedEvent $TakeoverEventName
    Write-Output 'ACQUIRED'
    [Console]::Out.Flush()
    # 父进程还活着就继续持有；父进程没了立刻退出 → Mutex 自动释放
    while ($true) {
      if ($WatchExit) {
        if ($e1.WaitOne(250)) {
          Write-Output 'SIGNALED_EXIT'
          [Console]::Out.Flush()
          break
        }
      } else {
        Start-Sleep -Milliseconds 250
      }
      if ($ParentPid -gt 0) {
        $p = Get-Process -Id $ParentPid -ErrorAction SilentlyContinue
        if (-not $p) { break }
      }
    }
    try { $m.ReleaseMutex() } catch { }
    $m.Dispose(); $e1.Dispose(); $e2.Dispose()
    exit 0
  }
  'test' {
    try {
      $m = New-Object System.Threading.Mutex($false, $MutexName)
      $owned = $false
      try { $owned = $m.WaitOne(0, $false) } catch { $owned = $false }
      if ($owned) { try { $m.ReleaseMutex() } catch { }; $m.Dispose(); Write-Output 'FREE'; exit 0 }
      $m.Dispose(); Write-Output 'HELD'; exit 10
    } catch { Write-Output "ERR $_"; exit 1 }
  }
  'signal' {
    $name = if ($Kind -eq 'exit') { $ExitEventName } else { $TakeoverEventName }
    try {
      $ev = [System.Threading.EventWaitHandle]::OpenExisting($name)
      $ev.Set() | Out-Null
      $ev.Dispose()
      Write-Output 'SIGNALED'
      exit 0
    } catch {
      # 对方没在监听是正常情况（没人持有）→ 不算失败
      Write-Output 'NO_LISTENER'
      exit 0
    }
  }
  'wait' {
    $name = if ($Kind -eq 'exit') { $ExitEventName } else { $TakeoverEventName }
    try {
      $ev = New-NamedEvent $name
      $ok = $ev.WaitOne($TimeoutSec * 1000)
      $ev.Dispose()
      if ($ok) { Write-Output 'SIGNALED'; exit 0 }
      Write-Output 'TIMEOUT'; exit 3
    } catch { Write-Output "ERR $_"; exit 1 }
  }
}
