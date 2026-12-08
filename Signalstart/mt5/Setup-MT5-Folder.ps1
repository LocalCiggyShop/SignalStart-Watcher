[CmdletBinding(SupportsShouldProcess)]
param()

$ErrorActionPreference = 'Stop'

function Find-Mt5DataFolder {
    $processes = @(Get-CimInstance Win32_Process -Filter "Name = 'terminal64.exe' OR Name = 'terminal.exe'")
    if ($processes.Count -ne 1 -or !$processes[0].ExecutablePath -or !$processes[0].CommandLine) {
        return
    }

    $terminal = $processes[0]
    $installFolder = Split-Path -Parent $terminal.ExecutablePath
    if ($terminal.CommandLine -match '(?:^|\s)"?/portable"?(?:\s|$)') {
        return $installFolder
    }

    $dataRoot = Join-Path $env:APPDATA 'MetaQuotes\Terminal'
    if (!(Test-Path -LiteralPath $dataRoot -PathType Container)) {
        return
    }

    $candidates = @(foreach ($folder in Get-ChildItem -LiteralPath $dataRoot -Directory) {
        $origin = Join-Path $folder.FullName 'origin.txt'
        $experts = Join-Path $folder.FullName 'MQL5\Experts'
        if ((Test-Path -LiteralPath $origin -PathType Leaf) -and
            (Test-Path -LiteralPath $experts -PathType Container)) {
            $originPath = [string](Get-Content -LiteralPath $origin -Raw)
            if ($originPath.Trim().TrimEnd('\') -eq $installFolder.TrimEnd('\')) {
                $folder.FullName
            }
        }
    })
    if ($candidates.Count -eq 1) {
        return $candidates[0]
    }
}

function New-Mt5Junction($link, $target) {
    # mklink refuses an occupied path, including an empty directory.
    $command = New-Object System.Diagnostics.ProcessStartInfo
    $command.FileName = Join-Path ([Environment]::GetFolderPath('System')) 'cmd.exe'
    $command.Arguments = '/d /v:off /c mklink /J "%SIGNALSTART_MT5_LINK%" "%SIGNALSTART_MT5_TARGET%"'
    $command.UseShellExecute = $false
    $command.RedirectStandardOutput = $true
    $command.RedirectStandardError = $true
    $command.EnvironmentVariables['SIGNALSTART_MT5_LINK'] = $link
    $command.EnvironmentVariables['SIGNALSTART_MT5_TARGET'] = $target

    $process = [Diagnostics.Process]::Start($command)
    try {
        $result = $process.StandardOutput.ReadToEnd().Trim()
        $errorText = $process.StandardError.ReadToEnd().Trim()
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) {
            throw "Windows could not create the folder link at $link. $errorText $result".TrimEnd()
        }
    } finally {
        $process.Dispose()
    }
}

function Connect-Mt5Folder($dataFolder, $documents) {
    if (!(Test-Path -LiteralPath (Join-Path $dataFolder 'MQL5\Experts') -PathType Container)) {
        throw 'Choose the folder MT5 opens from File > Open Data Folder.'
    }

    $files = Join-Path $dataFolder 'MQL5\Files'
    $link = Join-Path $files 'SignalStartBridge'
    $existing = if (Test-Path -LiteralPath $files -PathType Container) {
        Get-ChildItem -LiteralPath $files -Force | Where-Object Name -eq 'SignalStartBridge'
    }
    if ($existing.LinkType -eq 'Junction') {
        $target = [string]($existing.Target | Select-Object -First 1)
        if ($target -and (Test-Path -LiteralPath $target -PathType Container)) {
            return $target
        }
        throw "The existing folder link points to an unavailable location. Check $link."
    }

    if ($existing) {
        throw "There is already a file or folder at $link. Setup stopped with that path untouched."
    }

    $id = [guid]::NewGuid().ToString('N').Substring(0, 12)
    $target = Join-Path $documents "SignalStart MT5 Cache - $id"
    if ($PSCmdlet.ShouldProcess($link, "Create the trade folder at $target and link it")) {
        [IO.Directory]::CreateDirectory($files) | Out-Null
        New-Item -ItemType Directory -Path $target | Out-Null
        New-Mt5Junction $link $target
        return $target
    }
}

try {
    $dataFolder = Find-Mt5DataFolder
    if (!$dataFolder) {
        $dataFolder = (Read-Host 'In the receiving MT5, choose File > Open Data Folder, then paste that folder path here').Trim().Trim('"')
        if (!$dataFolder) { throw 'An MT5 data folder is required.' }
    }

    $tradeFolder = Connect-Mt5Folder $dataFolder ([Environment]::GetFolderPath('MyDocuments'))
    if (!$tradeFolder) { return }
    Write-Host "Trade folder: $tradeFolder"
    if (!(Test-Path -LiteralPath (Join-Path $tradeFolder 'receiver.tsv') -PathType Leaf)) {
        Write-Host 'In MT5, log in to the receiving account, attach SignalStartBridge and click Refresh on its chart panel.'
        Write-Host 'Wait for receiver.tsv to appear in the trade folder before selecting it in the browser.'
    }
    Write-Host 'In the browser extension, choose MT5 connection > Choose MT5 trade folder and select the path above.'
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
} finally {
    [void](Read-Host 'Press Enter to close')
}
