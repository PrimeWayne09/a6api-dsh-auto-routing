$ErrorActionPreference = "Stop"
$Project = Split-Path -Parent $PSScriptRoot
$Node = (Get-Command node).Source
$Entry = Join-Path $Project "bin\a6ops.mjs"
$TaskName = "A6API-Key-Ops-Daily"
$Action = New-ScheduledTaskAction -Execute $Node -Argument "`"$Entry`" quality-run" -WorkingDirectory $Project
# Task Scheduler uses host local clock (Asia/Shanghai). Start shortly after the Beijing-day
# evaluation ledger resets. The worker only writes official evidence; guard --apply is the
# single automatic route writer. Ledger hard-caps ALL evaluation spend at CNY 1/day.
$Trigger = New-ScheduledTaskTrigger -Daily -At 00:10
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 72) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Description "A6API Key Ops daily official-benchmark certification: complete lm-eval MMLU-Pro/IFEval splits, hard-capped at CNY 1/day. Up to 6 jobs/run (~19h at 4 requests/min for two suppliers); heartbeat lock prevents duplicate paid runs. Writes quality evidence only; never edits A6 routes." -Force | Out-Null
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State
Get-ScheduledTaskInfo -TaskName $TaskName | Select-Object NextRunTime
