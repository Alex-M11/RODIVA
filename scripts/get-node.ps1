# RODIVA: завантажує портативний Node.js 22 LTS у папку runtime\node (Windows), якщо на комп'ютері його немає.
# Викликається з scripts\ensure-node.bat. Нічого не встановлює в систему й не потребує прав адміністратора.
# Цілісність архіву перевіряється за SHA-256 з офіційного списку SHASUMS256.txt.
# Інше джерело (дзеркало в мережі коледжу): змінна RODIVA_NODE_MIRROR, напр. http://server/node/latest-v22.x/
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $root 'runtime'
$target = Join-Path $runtime 'node'
$base = if ($env:RODIVA_NODE_MIRROR) { $env:RODIVA_NODE_MIRROR } else { 'https://nodejs.org/dist/latest-v22.x/' }
if (-not $base.EndsWith('/')) { $base += '/' }
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }

Write-Host ''
Write-Host '  Node.js не знайдено — завантажую портативну версію для RODIVA (≈ 30 МБ, лише перший раз)…'
$sums = (Invoke-WebRequest -UseBasicParsing -Uri ($base + 'SHASUMS256.txt')).Content
if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
$line = ($sums -split "`r?`n") | Where-Object { $_ -match ("^[0-9a-f]{64}\s+node-v22\.\d+\.\d+-win-" + $arch + "\.zip$") } | Select-Object -First 1
if (-not $line) { throw "У списку $base немає Node.js 22 для Windows ($arch)." }
$parts = $line.Trim() -split '\s+'
$hash = $parts[0]; $file = $parts[1]

$tmp = Join-Path ([IO.Path]::GetTempPath()) ('rodiva-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $zip = Join-Path $tmp $file
  Write-Host "  $file"
  Invoke-WebRequest -UseBasicParsing -Uri ($base + $file) -OutFile $zip
  $actual = (Get-FileHash -Algorithm SHA256 -Path $zip).Hash.ToLower()
  if ($actual -ne $hash) { throw "Контрольна сума архіву не збігається — завантаження пошкоджене або підмінене. Спробуйте ще раз." }
  Expand-Archive -Path $zip -DestinationPath $tmp -Force
  $dir = Get-ChildItem -Path $tmp -Directory | Where-Object { $_.Name -like 'node-v22*' } | Select-Object -First 1
  if (-not $dir) { throw 'Архів Node.js має несподівану структуру.' }
  New-Item -ItemType Directory -Force -Path $runtime | Out-Null
  if (Test-Path $target) { Remove-Item -Recurse -Force $target }
  Move-Item -Path $dir.FullName -Destination $target
  Write-Host ("  Готово: " + $dir.Name + ' (перевірено SHA-256).')
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
