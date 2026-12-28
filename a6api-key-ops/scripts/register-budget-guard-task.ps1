$ErrorActionPreference = "Stop"
$Project = Split-Path -Parent $PSScriptRoot
$Node = (Get-Command node).Source
$Entry = Join-Path $Project "bin\a6ops.mjs"
$TaskName = "A6API-Key-Ops-Budget-Guard"
$Action = New-ScheduledTaskAction -Execute $Node -Argument "`"$Entry`" guard --apply" -WorkingDirectory $Project
# Price and health can change intraday; run the guard every 15 minutes.
$Start = (Get-Date).AddMinutes(1)
$Trigger = New-ScheduledTaskTrigger -Once -At $Start -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Days 3650)
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Description "A6API budget-first route guard: keep only stable channels forecast within CNY 1.5/100M (primary and peak), keep multiple budget-safe channels for concurrency, disable global smart fallback. No inference probes." -Force | Out-Null
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State
Get-ScheduledTaskInfo -TaskName $TaskName | Select-Object NextRunTime
