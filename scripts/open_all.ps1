# Opens both desks: Atlas's stock leaderboard (weekdays) and the Kalshi dashboard (trading/). Each keeps its own launcher and server.
Start-Process powershell -WindowStyle Hidden -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", (Join-Path $PSScriptRoot "open_leaderboard.ps1")
Start-Process powershell -WindowStyle Hidden -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", (Join-Path $PSScriptRoot "..\trading\scripts\open-dashboard.ps1")
