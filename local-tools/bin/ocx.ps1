#!/usr/bin/env pwsh
$bun = Join-Path $PSScriptRoot '..\..\node_modules\bun\bin\bun.exe'
$dispatch = Join-Path $PSScriptRoot '..\ocx-dispatch.ts'
if ((Test-Path -LiteralPath $bun) -and (Test-Path -LiteralPath $dispatch)) {
  if ($MyInvocation.ExpectingInput) {
    $input | & $bun $dispatch @args
  } else {
    & $bun $dispatch @args
  }
  exit $LASTEXITCODE
}
$stableBin = Join-Path $env:APPDATA 'npm\node_modules\@bitkyc08\opencodex\bin\ocx.mjs'
if ($MyInvocation.ExpectingInput) {
  $input | & node $stableBin @args
} else {
  & node $stableBin @args
}
exit $LASTEXITCODE
