# agy-auth wrapper: adds `agy-auth gateway on|off|status` and a rotate fallback.
#
# gateway on|off|status
#   Flips the `gateway.enabled` boolean in two places:
#     * live config:  $HOME\.gemini\config\config.json (the Antigravity app
#       2.30+ / agy GenAI gateway block; url / apiKey / wireProtocol are never
#       touched)
#     * dotfiles override: $HOME\dotfiles\config\agy\config.local.json, which
#       merge_json.mjs applies AFTER the tracked source, so re-running the
#       dotfiles setup does not reset the toggle. Skipped when that directory
#       does not exist.
#   Override the paths with AGY_GATEWAY_CONFIG / AGY_GATEWAY_LOCAL_OVERRIDE.
#
# rotate
#   Runs the real `agy-auth rotate` unchanged (stdout/stderr/exit code are
#   preserved) and, when it fails with `no_candidate_available` ("no stored
#   accounts have remaining quota"), turns the gateway on. Set
#   AGY_AUTH_GATEWAY_FALLBACK=0 to only print a hint instead.
#
# Verified against agy 1.5.22:
#   * gateway beats OAuth when it is active
#   * a gateway block WITHOUT `enabled` is treated as ACTIVE, so "off" must be
#     written explicitly as "enabled": false
#   * an invalid block is ignored by agy ("Ignoring admin settings") and agy
#     silently falls back to OAuth
#   * agy reads the block at startup: restart agy after toggling
#
# Everything other than `gateway` / `gw` / `rotate` is forwarded to the real
# agy-auth. Global flags may precede the subcommand (`agy-auth --json rotate`).
#
# Proxy: agy-auth talks to Google endpoints (login / rotate / usage / switch /
# list ...), so it runs with the system proxy by default, like the coding-agent
# wrappers do:
#   * `--no-proxy` / `--no_proxy` anywhere in the args forces a direct run
#     (proxy variables are unset for that call only).
#   * Pure-local subcommands (help, version, path, import/export, ...) and a
#     bare `agy-auth` never touch the network and skip the proxy.
#   * `gateway` / `gw` only edit JSON files and never use the proxy.

function Get-AgyAuthReal {
    # npm installs several shims (agy-auth, agy-auth.cmd, agy-auth.ps1), so
    # Get-Command can return more than one; pick exactly one, preferring .cmd/.exe/.bat.
    $apps = @(Get-Command agy-auth -CommandType Application -ErrorAction SilentlyContinue)
    $pick = $apps | Where-Object { $_.Source -match '\.(cmd|exe|bat)$' } | Select-Object -First 1
    if (-not $pick) { $pick = $apps | Select-Object -First 1 }
    if (-not $pick) {
        $pick = Get-Command agy-auth -CommandType ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if ($pick) { return $pick.Source }
    return $null
}

function Get-AgyGatewayPaths {
    $live = if (-not [string]::IsNullOrWhiteSpace($env:AGY_GATEWAY_CONFIG)) {
        $env:AGY_GATEWAY_CONFIG
    } else {
        Join-Path $HOME '.gemini\config\config.json'
    }
    $local = if (-not [string]::IsNullOrWhiteSpace($env:AGY_GATEWAY_LOCAL_OVERRIDE)) {
        $env:AGY_GATEWAY_LOCAL_OVERRIDE
    } else {
        Join-Path $HOME 'dotfiles\config\agy\config.local.json'
    }
    return [pscustomobject]@{ Live = $live; Local = $local }
}

function Write-AgyGatewayLine {
    param([string]$Text, [string]$Color, [switch]$ToError)

    if ($ToError) { [Console]::Error.WriteLine($Text); return }
    if ($Color) { Write-Host $Text -ForegroundColor $Color } else { Write-Host $Text }
}

function Read-AgyJson {
    param([string]$Path)

    $raw = [System.IO.File]::ReadAllText($Path)
    $hasBom = $raw.Length -gt 0 -and $raw[0] -eq [char]0xFEFF
    try {
        $cfg = $raw | ConvertFrom-Json
    } catch {
        throw "$Path`: not valid JSON: $_"
    }
    if ($null -eq $cfg -or $cfg -is [array] -or $cfg -is [string]) {
        throw "$Path`: top level must be a JSON object"
    }
    return [pscustomobject]@{ Cfg = $cfg; Bom = $hasBom }
}

function Write-AgyJson {
    param([string]$Path, $Cfg, [bool]$Bom)

    # Normalize to LF: ConvertTo-Json emits CRLF on Windows, which would make
    # merge_json.mjs rewrite the file on every run (it compares raw text).
    $json = (($Cfg | ConvertTo-Json -Depth 20) -replace "`r`n", "`n") + "`n"
    $enc = New-Object System.Text.UTF8Encoding($Bom)
    $tmp = "$Path.tmp"
    [System.IO.File]::WriteAllText($tmp, $json, $enc)
    try {
        Move-Item -LiteralPath $tmp -Destination $Path -Force
    } catch {
        [System.IO.File]::WriteAllText($Path, $json, $enc)
        Remove-Item -LiteralPath $tmp -ErrorAction SilentlyContinue
    }
}

function Get-AgyGatewayState {
    param($Gateway)

    if ($null -eq $Gateway -or $Gateway -is [array] -or $Gateway -is [string]) {
        return 'not configured'
    }
    $names = $Gateway.PSObject.Properties.Name
    $hasEnabled = $names -contains 'enabled'
    $effective = if ($hasEnabled) { [bool]$Gateway.enabled } else { $true }   # absent `enabled` counts as active
    $label = if ($effective) { 'ON' } else { 'off' }
    $url = if ($names -contains 'url') { $Gateway.url } else { '-' }
    $proto = if ($names -contains 'wireProtocol') { $Gateway.wireProtocol } else { '-' }
    $note = if ($hasEnabled) { '' } else { '  (no `enabled` key: treated as ON)' }
    return ("{0}  url={1}  wireProtocol={2}{3}" -f $label, $url, $proto, $note)
}

function Invoke-AgyGateway {
    param([string]$Mode = 'status', [switch]$ToError)

    if ($Mode -notin @('on', 'off', 'status')) {
        Write-AgyGatewayLine -Text 'usage: agy-auth gateway on|off|status' -Color Red -ToError:$ToError
        return 2
    }

    $paths = Get-AgyGatewayPaths
    $live = $paths.Live
    $local = $paths.Local

    if ($Mode -eq 'status') {
        if (-not (Test-Path -LiteralPath $live)) {
            Write-AgyGatewayLine -Text "gateway: not configured ($live does not exist)" -ToError:$ToError
        } else {
            try {
                $doc = Read-AgyJson -Path $live
                Write-AgyGatewayLine -Text ("gateway: {0}" -f (Get-AgyGatewayState -Gateway $doc.Cfg.gateway)) -ToError:$ToError
            } catch {
                Write-AgyGatewayLine -Text "gateway: $_" -Color Red -ToError:$ToError
            }
        }
        if ($local) {
            if (Test-Path -LiteralPath $local) {
                try {
                    $ldoc = Read-AgyJson -Path $local
                    $lgw = $ldoc.Cfg.gateway
                    $lval = if ($null -ne $lgw -and $lgw.PSObject.Properties.Name -contains 'enabled') { $lgw.enabled } else { 'unset' }
                    Write-AgyGatewayLine -Text ("dotfiles override: enabled={0}  ({1})" -f $lval, $local) -ToError:$ToError
                } catch {
                    Write-AgyGatewayLine -Text "dotfiles override: $_" -Color Red -ToError:$ToError
                }
            } elseif (Test-Path -LiteralPath (Split-Path -Parent $local)) {
                Write-AgyGatewayLine -Text "dotfiles override: not present ($local)" -ToError:$ToError
            }
        }
        return 0
    }

    if (-not (Test-Path -LiteralPath $live)) {
        Write-AgyGatewayLine -Text "$live does not exist; create it with a gateway block first" -Color Red -ToError:$ToError
        return 1
    }

    try {
        $doc = Read-AgyJson -Path $live
    } catch {
        Write-AgyGatewayLine -Text $_ -Color Red -ToError:$ToError
        return 1
    }
    $cfg = $doc.Cfg
    $hasGw = $cfg.PSObject.Properties.Name -contains 'gateway'
    $gw = if ($hasGw) { $cfg.gateway } else { $null }
    $gwIsObject = ($null -ne $gw) -and ($gw -isnot [array]) -and ($gw -isnot [string])
    $gwUrl = if ($gwIsObject -and $gw.PSObject.Properties.Name -contains 'url') { [string]$gw.url } else { '' }
    if ([string]::IsNullOrWhiteSpace($gwUrl)) {
        Write-AgyGatewayLine -Text "$live has no usable gateway block (url is required). Add one first, e.g." -Color Red -ToError:$ToError
        Write-AgyGatewayLine -Text '  {"gateway":{"enabled":true,"url":"http://127.0.0.1:37123/gemini","apiKey":"<any placeholder>","wireProtocol":"genai"}}' -ToError:$ToError
        return 1
    }

    $value = ($Mode -eq 'on')
    if ($gw.PSObject.Properties.Name -contains 'enabled') {
        $gw.enabled = $value
    } else {
        $gw | Add-Member -NotePropertyName 'enabled' -NotePropertyValue $value
    }
    Write-AgyJson -Path $live -Cfg $cfg -Bom $doc.Bom

    if ($value) { Write-AgyGatewayLine -Text 'gateway -> ON  (agy uses the gateway; restart agy)' -ToError:$ToError }
    else { Write-AgyGatewayLine -Text 'gateway -> off (agy uses OAuth; restart agy)' -ToError:$ToError }

    $localDir = if ($local) { Split-Path -Parent $local } else { $null }
    if ($local -and $localDir -and (Test-Path -LiteralPath $localDir)) {
        try {
            if (Test-Path -LiteralPath $local) {
                $ldoc = Read-AgyJson -Path $local
                $lcfg = $ldoc.Cfg
                $lbom = $ldoc.Bom
            } else {
                $lcfg = [pscustomobject]@{}
                $lbom = $false
            }
            $lhasGw = $lcfg.PSObject.Properties.Name -contains 'gateway'
            $lgw = if ($lhasGw) { $lcfg.gateway } else { $null }
            if ($null -eq $lgw -or $lgw -is [array] -or $lgw -is [string]) {
                $lgw = [pscustomobject]@{}
                $lcfg | Add-Member -NotePropertyName 'gateway' -NotePropertyValue $lgw -Force
            }
            if ($lgw.PSObject.Properties.Name -contains 'enabled') {
                $lgw.enabled = $value
            } else {
                $lgw | Add-Member -NotePropertyName 'enabled' -NotePropertyValue $value
            }
            Write-AgyJson -Path $local -Cfg $lcfg -Bom $lbom
            Write-AgyGatewayLine -Text "dotfiles override updated: $local" -ToError:$ToError
        } catch {
            Write-AgyGatewayLine -Text "dotfiles override not updated: $_" -Color Red -ToError:$ToError
        }
    } elseif ($local) {
        Write-AgyGatewayLine -Text "dotfiles override skipped (no $localDir); a dotfiles merge may reset the toggle" -ToError:$ToError
    }

    return 0
}

function Invoke-AgyGatewayFallback {
    [Console]::Error.WriteLine('agy-auth: every stored account is out of quota (no_candidate_available)')
    if ($env:AGY_AUTH_GATEWAY_FALLBACK -eq '0') {
        [Console]::Error.WriteLine("  auto-switch disabled (AGY_AUTH_GATEWAY_FALLBACK=0); run: agy-auth gateway on")
        return
    }
    # -ToError keeps the confirmation out of stdout so `rotate --json | ...` stays parseable.
    if ((Invoke-AgyGateway -Mode 'on' -ToError) -eq 0) {
        [Console]::Error.WriteLine("  gateway enabled automatically; run 'agy-auth gateway off' once quota is back")
    } else {
        [Console]::Error.WriteLine('  could not enable the gateway (see the error above)')
    }
}

# Run the real agy-auth with the system proxy enabled by default.
# Mirrors _agy_auth_with_proxy in zsh/lib/agy-auth-gw.zsh:
#   --no-proxy / --no_proxy    -> run directly (proxy variables unset)
#   local subcommand / no args -> run directly
#   anything else              -> run with system_proxy
# Redirection stays on the native call so stdout/stderr behave exactly as before.
function Invoke-AgyAuthWithProxy {
    param(
        [string[]]$AuthArgs = @(),
        [switch]$Quiet,
        [string]$OutFile,
        [string]$ErrFile
    )

    $real = Get-AgyAuthReal
    if (-not $real) {
        [Console]::Error.WriteLine('agy-auth executable not found on PATH')
        $global:LASTEXITCODE = 127
        return
    }

    $forceNoProxy = $false
    $restArgs = @()
    foreach ($item in $AuthArgs) {
        if ($item -eq '--no-proxy' -or $item -eq '--no_proxy') { $forceNoProxy = $true }
        else { $restArgs += [string]$item }
    }

    # Locate the subcommand, skipping leading global flags (--json, --no-color).
    $sub = ''
    foreach ($item in $restArgs) {
        if ($item -notlike '-*') { $sub = $item; break }
    }

    $localRe = '^(help|-h|--help|version|-v|--version|path|paths|clean|alias|config|import|export|remove|rm|status)$'
    $useProxy = $false
    if (-not $forceNoProxy -and $sub -and ($sub -notmatch $localRe)) { $useProxy = $true }

    if ($useProxy -and -not $Quiet) { Write-Host 'Setting agy-auth with proxy...' }

    $oldHttpProxy = $env:HTTP_PROXY
    $oldHttpsProxy = $env:HTTPS_PROXY
    $oldAllProxy = $env:ALL_PROXY
    try {
        if ($forceNoProxy) {
            if (Get-Command unset_proxy -ErrorAction SilentlyContinue) { unset_proxy 6> $null }
        } elseif ($useProxy) {
            if (Get-Command system_proxy -ErrorAction SilentlyContinue) { system_proxy 6> $null }
        }

        if ($OutFile -and $ErrFile) {
            & $real @restArgs > $OutFile 2> $ErrFile
        } elseif ($ErrFile) {
            & $real @restArgs 2> $ErrFile
        } else {
            & $real @restArgs
        }
    } finally {
        $env:HTTP_PROXY = $oldHttpProxy
        $env:HTTPS_PROXY = $oldHttpsProxy
        $env:ALL_PROXY = $oldAllProxy
    }
}

function Invoke-AgyAuthRotate {
    param([string[]]$RotateArgs = @())

    if ($null -eq $RotateArgs) { $RotateArgs = @() }
    $hasJson = $RotateArgs -contains '--json'
    $errFile = [System.IO.Path]::GetTempFileName()
    $outFile = if ($hasJson) { [System.IO.Path]::GetTempFileName() } else { $null }

    try {
        # 'rotate' is prepended so the proxy helper sees the subcommand.
        $fullArgs = @('rotate') + $RotateArgs
        if ($hasJson) {
            Invoke-AgyAuthWithProxy -AuthArgs $fullArgs -Quiet -OutFile $outFile -ErrFile $errFile
        } else {
            # stdout is left alone so it reaches the caller; only stderr is captured.
            Invoke-AgyAuthWithProxy -AuthArgs $fullArgs -Quiet -ErrFile $errFile
        }
        $rc = $LASTEXITCODE

        if ($hasJson) {
            $out = Get-Content -LiteralPath $outFile -Raw
            if ($out) { Write-Output $out }
        }
        $err = Get-Content -LiteralPath $errFile -Raw
        if ($err) { [Console]::Error.Write($err) }

        $exhausted = $false
        if ($hasJson) {
            # JSON errors go to stdout: {"schema_version":1,"command":"rotate","error":{"code":...}}
            try {
                $doc = (Get-Content -LiteralPath $outFile -Raw) | ConvertFrom-Json
                if ($null -ne $doc.error -and $doc.error.code -eq 'no_candidate_available') { $exhausted = $true }
            } catch { $exhausted = $false }
        } elseif ($err -and $err -match 'no stored accounts have remaining quota') {
            $exhausted = $true
        }

        if ($exhausted) { Invoke-AgyGatewayFallback }
        $global:LASTEXITCODE = $rc
    } finally {
        Remove-Item -LiteralPath $errFile -ErrorAction SilentlyContinue
        if ($outFile) { Remove-Item -LiteralPath $outFile -ErrorAction SilentlyContinue }
    }
}

function agy-auth {
    # Locate the subcommand, skipping leading global flags (--json, --no-color).
    $idx = -1
    for ($i = 0; $i -lt $args.Count; $i++) {
        if ($args[$i] -notlike '-*') { $idx = $i; break }
    }

    if ($idx -ge 0) {
        $sub = [string]$args[$idx]

        if ($sub -in @('gateway', 'gw')) {
            $mode = if ($idx + 1 -lt $args.Count) { [string]$args[$idx + 1] } else { 'status' }
            $global:LASTEXITCODE = Invoke-AgyGateway -Mode $mode
            return
        }
        if ($sub -eq 'rotate') {
            # Keep every argument except the subcommand token itself.
            $rest = @()
            for ($j = 0; $j -lt $args.Count; $j++) {
                if ($j -ne $idx) { $rest += [string]$args[$j] }
            }
            Invoke-AgyAuthRotate -RotateArgs $rest
            return
        }
    }

    Invoke-AgyAuthWithProxy -AuthArgs ([string[]]$args)
}
