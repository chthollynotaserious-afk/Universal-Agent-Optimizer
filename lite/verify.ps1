param([Parameter(Mandatory=$true)][string]$Zip)
$ErrorActionPreference = 'Stop'
$target = Join-Path $env:TEMP ("UAO " + [char]0x4E2D + [char]0x6587 + " " + [guid]::NewGuid())
Get-FileHash -Algorithm SHA256 -LiteralPath $Zip
Expand-Archive -LiteralPath $Zip -DestinationPath $target
$node = Join-Path $target 'runtime\node.exe'
& $node -p "process.version + ' ' + process.arch"
if ($LASTEXITCODE -ne 0) { throw "Node failed" }
& $node (Join-Path $PSScriptRoot 'smoke.mjs') $target
if ($LASTEXITCODE -ne 0) { throw "Smoke failed in $target" }
Write-Output "PASS. Discard test extraction at $target. Use a fresh copy for manual testing."
