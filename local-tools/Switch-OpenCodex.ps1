[CmdletBinding(SupportsShouldProcess)]
param([ValidateSet('Dev', 'Stable', 'Status')][string]$Action = 'Status')

$ErrorActionPreference = 'Stop'
$stableState = Join-Path $env:USERPROFILE '.opencodex'
$legacyDevState = Join-Path $env:LOCALAPPDATA 'OpenCodex-dev\10100'
$activeInstanceFile = Join-Path $env:LOCALAPPDATA 'OpenCodex-dev\active-instance'
$sharedConfig = Join-Path $stableState 'config.json'
$repo = Split-Path -Parent $PSScriptRoot
$bun = Join-Path $repo 'node_modules\bun\bin\bun.exe'
$entry = Join-Path $repo 'src\cli\index.ts'
$devProcessHelper = Join-Path $PSScriptRoot 'dev-switch-process.ts'
$serviceHelper = Join-Path $PSScriptRoot 'windows-proxy-service.ts'
$stablePackage = Join-Path $env:APPDATA 'npm\node_modules\@bitkyc08\opencodex'
$stableBun = Join-Path $stablePackage 'node_modules\bun\bin\bun.exe'
$stableEntry = Join-Path $stablePackage 'src\cli\index.ts'
$port = 10100
$taskName = 'opencodex-proxy'
$taskPath = '\'

function Get-ListenerOwner([int]$ListenPort) {
    $owners = @(Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq $ListenPort |
        Select-Object -ExpandProperty OwningProcess -Unique)
    if ($owners.Count -gt 1) { throw "Mehrere Prozesse lauschen auf Port $ListenPort." }
    if ($owners.Count) { return $owners[0] }
    return 0
}

function Read-ProxyPid([string]$State) {
    $file = Join-Path $State 'ocx.pid'
    if (!(Test-Path -LiteralPath $file)) { return 0 }
    $text = (Get-Content -LiteralPath $file -Raw).Trim()
    $value = 0
    if ([int]::TryParse($text, [ref]$value)) { return $value }
    return 0
}

function Get-PortState {
    $owner = Get-ListenerOwner $port
    if (!$owner) { return 'Free' }
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $owner"
    $sharedOwner = Read-ProxyPid $stableState
    $legacyOwner = Read-ProxyPid $legacyDevState
    $kind = if ($process.ExecutablePath -eq $bun -and $process.CommandLine -like "*$entry*") {
        if ($owner -eq $sharedOwner) { 'Dev' }
        elseif ($owner -eq $legacyOwner) { 'LegacyDev' }
        else { 'Starting' }
    } elseif ($process.ExecutablePath -eq $stableBun -and $process.CommandLine -like "*$stableEntry*") {
        if ($owner -eq $sharedOwner) { 'Stable' } else { 'Starting' }
    } else {
        'Unknown'
    }
    if ($kind -in @('Unknown', 'Starting')) { return $kind }
    try {
        $health = Invoke-RestMethod "http://127.0.0.1:$port/healthz" -TimeoutSec 2
        if ($health.status -eq 'ok' -and $health.pid -eq $owner -and $health.port -eq $port) { return $kind }
    } catch {}
    return 'Starting'
}

function Wait-PortState([string]$Expected, [int]$ClaudePort = 0) {
    $deadline = [datetime]::UtcNow.AddSeconds(25)
    do {
        $state = Get-PortState
        if ($state -eq 'Unknown') {
            $owner = Get-ListenerOwner $port
            if ($owner) { throw "Ein anderer Prozess belegt Port $port (PID $owner)." }
        }
        if ($state -eq $Expected) {
            if (!$ClaudePort) { return }
            $owner = Get-ListenerOwner $port
            if ($owner -and (Get-ListenerOwner $ClaudePort) -eq $owner) { return }
        }
        Start-Sleep -Milliseconds 400
    } while ([datetime]::UtcNow -lt $deadline)
    if ($state -eq $Expected -and $ClaudePort) { throw "$Expected hat den Claude-Proxyport $ClaudePort nicht rechtzeitig uebernommen." }
    throw "Port $port hat den erwarteten Zustand $Expected nicht rechtzeitig erreicht."
}

function Get-ProxyTask {
    $task = Get-ScheduledTask -TaskName $taskName -TaskPath $taskPath
    $launcher = Join-Path $stableState 'opencodex-service-launcher'
    if ($task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ne "$env:SystemRoot\System32\wscript.exe" -or
        $task.Actions[0].Arguments -notin @("/b /nologo `"$launcher.vbs`"", "/b /nologo `"$launcher.js`"")) {
        throw 'Die Windows-Aufgabe verweist nicht auf den erwarteten OpenCodex-Launcher.'
    }
    return $task
}

function Set-ActiveInstance([string]$Name) {
    $dir = Split-Path -Parent $activeInstanceFile
    if (!(Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    Set-Content -LiteralPath $activeInstanceFile -Value $Name -NoNewline -Encoding ASCII
}

function Read-ServiceState {
    Get-Content -LiteralPath (Join-Path $stableState 'service-state.json') -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Get-ServiceInstance($State) {
    if ($state.opencodexHome -ne $stableState -or $state.backend -ne 'scheduler' -or !$state.codexHome) {
        throw 'Der installierte Dienst verwendet eine andere Konfiguration.'
    }
    if ($state.cliPath -eq $entry -and $state.bunPath -eq $bun) { return 'Dev' }
    if ($state.cliPath -eq $stableEntry -and $state.bunPath -eq $stableBun) { return 'Stable' }
    throw 'Der installierte Dienst verweist auf eine andere OpenCodex-Installation.'
}

function Get-StartupInstance {
    # The task runs this generated wrapper even when active-instance says otherwise.
    $script = Join-Path $stableState 'opencodex-service.cmd'
    if (!(Test-Path -LiteralPath $script)) { return 'Unbekannt' }
    $paths = @{}
    $pinned = $false
    foreach ($line in Get-Content -LiteralPath $script -Encoding UTF8) {
        if ($line -eq 'set "OCX_DELEGATED_ONCE=1"') { $pinned = $true }
        if ($line -match '^set "OCX_(BUN|CLI)=(.+)"$') {
            $paths[$Matches[1]] = [Environment]::ExpandEnvironmentVariables($Matches[2])
        }
    }
    $target = if ($paths.CLI -eq $entry -and $paths.BUN -eq $bun) { 'Dev' }
        elseif ($paths.CLI -eq $stableEntry -and $paths.BUN -eq $stableBun) { 'Stable' }
        else { return 'Unbekannt' }
    if (!$pinned) { return "$target (automatische Versionswahl)" }
    return $target
}

function Set-SharedEnvironment($State) {
    $env:OPENCODEX_HOME = $state.opencodexHome
    $env:CODEX_HOME = $state.codexHome
    $env:CODEX_SQLITE_HOME = $state.codexSqliteHome
    $env:OCX_SERVICE = $null
    $env:OCX_SERVICE_MANAGED = $null
    $env:OCX_WINDOWS_WRAPPER_PROTOCOL = $null
}

function Confirm-SharedConfig([string]$Runtime, [string]$Cli) {
    $config = Get-Content -LiteralPath $sharedConfig -Raw | ConvertFrom-Json
    if ($config.runtimeRole -ne 'standalone' -or $config.port -ne $port) {
        throw 'Die gemeinsame Konfiguration muss ein eigenstaendiger Proxy auf Port 10100 sein.'
    }
    & $Runtime $Cli config validate $sharedConfig --json | Out-Null
    if ($LASTEXITCODE) { throw 'Die Zielversion hat die gemeinsame Konfiguration abgelehnt.' }

    if ($config.claudeCode.enabled -eq $false -or $config.claudeCode.intercept.enabled -eq $false) { return 0 }
    if ($config.claudeCode.intercept.port) { return [int]$config.claudeCode.intercept.port }
    return ($port + 100)
}

function Restart-ProxyService([string]$Target, [int]$ClaudePort) {
    # service restart verifies the old proxy, rewrites the scheduler assets and
    # records the CLI that should also run on logon, unlock and child restart.
    if ($Target -eq 'Dev') { $root = $repo; $runtime = $bun }
    else { $root = $stablePackage; $runtime = $stableBun }
    Push-Location -LiteralPath $root
    try {
        & $runtime $serviceHelper restart
        if ($LASTEXITCODE) { throw "Der Dienst konnte nicht mit $Target gestartet werden." }
    } finally {
        Pop-Location
    }
    Wait-PortState $Target $ClaudePort
    if ((Get-ProxyTask).State -ne 'Running' -or (Get-ServiceInstance (Read-ServiceState)) -ne $Target -or (Get-StartupInstance) -ne $Target) {
        throw "Der Windows-Autostart fuer $Target konnte nicht bestaetigt werden."
    }
}

function Invoke-DevProcessHelper([string]$Mode, [int]$ProcessId) {
    & $bun run $devProcessHelper $Mode $ProcessId
    if ($LASTEXITCODE) { throw "Dev-Prozessaktion fuer PID $ProcessId fehlgeschlagen." }
}

$mutex = $null
$locked = $false
try {
    if ($Action -eq 'Status') {
        $description = switch (Get-PortState) {
            'Dev' { 'Dev (gemeinsame Konfiguration)' }
            'Stable' { 'Stable (gemeinsame Konfiguration)' }
            'LegacyDev' { 'Dev (bisherige separate Konfiguration)' }
            'Starting' { 'OpenCodex antwortet noch nicht' }
            'Free' { 'frei' }
            default { "belegt durch einen unbekannten Prozess (PID $(Get-ListenerOwner $port))" }
        }
        Write-Host "Port ${port}: $description"
        $task = Get-ProxyTask
        Write-Host "Windows-Autostart: $(Get-StartupInstance) ($($task.State))"
        return
    }
    $mutex = New-Object Threading.Mutex($false, 'Local\JakobM7.OpenCodexSwitch10100')
    try { $locked = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'Ein Proxy-Wechsel laeuft bereits.' }
    $task = Get-ProxyTask
    if ($task.State -notin @('Ready', 'Running')) { throw 'Der OpenCodex-Dienst ist deaktiviert oder nicht startbereit.' }
    $serviceState = Read-ServiceState
    $installed = Get-ServiceInstance $serviceState
    $current = Get-PortState
    # A broken checkout can leave the task retrying with no listener. Allow
    # switching away from it via the checked service restart in that case.
    if ($task.State -eq 'Running' -and ($current -eq 'Starting' -or ($current -eq 'Free' -and $Action -eq $installed))) {
        Wait-PortState $installed
        $current = Get-PortState
    }
    if ($current -eq $Action -and $task.State -eq 'Running' -and $installed -eq $Action -and (Get-StartupInstance) -eq $Action) {
        if ($PSCmdlet.ShouldProcess($activeInstanceFile, "Auswahl $Action speichern")) {
            Set-ActiveInstance ($Action.ToLowerInvariant())
        }
        Write-Host "$Action laeuft bereits auf Port $port und ist im Windows-Autostart eingerichtet."
        return
    }
    if ($current -eq 'Starting') { throw "OpenCodex auf Port $port antwortet noch nicht. Warte kurz und waehle erneut." }
    if ($current -eq 'Unknown') { throw "Port $port ist durch einen unbekannten Prozess belegt (PID $(Get-ListenerOwner $port))." }
    if ($current -eq 'LegacyDev' -and $task.State -ne 'Ready') {
        throw 'Der OpenCodex-Dienst ist aktiv. Die Migration kann erst bei inaktivem Dienst beginnen.'
    }
    if ($current -eq 'Stable' -and $task.State -ne 'Running') {
        throw 'Der installierte Stable-Dienst ist nicht fuer den Wechsel verfuegbar.'
    }
    if (!(Test-Path -LiteralPath $serviceHelper)) { throw 'Der Helfer fuer den Windows-Dienst fehlt.' }
    foreach ($file in $stableBun, $stableEntry) {
        if (!(Test-Path -LiteralPath $file)) { throw 'Die installierte Stable-Version ist nicht vollstaendig.' }
    }
    if ($Action -eq 'Dev' -or $current -eq 'LegacyDev') {
        foreach ($file in $bun, $entry, $devProcessHelper) {
            if (!(Test-Path -LiteralPath $file)) { throw 'Bun oder der Dev-Checkout fehlt.' }
        }
    }
    Set-SharedEnvironment $serviceState
    $stableClaudePort = Confirm-SharedConfig $stableBun $stableEntry
    $interceptPort = if ($Action -eq 'Dev') { Confirm-SharedConfig $bun $entry } else { $stableClaudePort }
    if ($interceptPort -and (Get-ListenerOwner $interceptPort) -notin @(0, (Get-ListenerOwner $port))) {
        throw "Claude-Proxyport $interceptPort ist von einem anderen Prozess belegt."
    }
    $legacyOwner = 0
    if ($current -eq 'LegacyDev') {
        $legacyOwner = Get-ListenerOwner $port
        Invoke-DevProcessHelper 'verify-legacy' $legacyOwner
    }
    if (!$PSCmdlet.ShouldProcess("OpenCodex auf Port $port", "Auf $Action wechseln")) { return }

    try {
        if ($legacyOwner) {
            Write-Host 'Stelle die bisherige Dev-Instanz auf die gemeinsame Konfiguration um.'
            if ((Get-ProxyTask).State -ne 'Ready' -or (Get-PortState) -ne 'LegacyDev' -or (Get-ListenerOwner $port) -ne $legacyOwner) {
                throw 'Die Ausgangslage hat sich geaendert. Waehle den Wechsel erneut.'
            }
            Invoke-DevProcessHelper 'stop-legacy' $legacyOwner
            Wait-PortState 'Free'
        }
        Restart-ProxyService $Action $interceptPort
        Set-ActiveInstance ($Action.ToLowerInvariant())
        Write-Host "$Action laeuft auf Port $port und bleibt im Windows-Autostart eingerichtet."
    } catch {
        $failure = $_.Exception.Message
        $live = Get-PortState
        if ($live -notin @('Free', 'Dev', 'Stable') -or $installed -eq $Action) { throw }
        if ($live -eq $installed -and (Get-ServiceInstance (Read-ServiceState)) -eq $installed -and (Get-ProxyTask).State -eq 'Running') { throw }
        try {
            $previousPort = if ($installed -eq 'Dev') { Confirm-SharedConfig $bun $entry } else { $stableClaudePort }
            Restart-ProxyService $installed $previousPort
        } catch {
            throw "$failure $installed konnte nicht wiederhergestellt werden. $($_.Exception.Message)"
        }
        throw "$failure $installed wurde wiederhergestellt."
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
