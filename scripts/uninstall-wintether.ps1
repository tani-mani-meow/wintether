
param(
    [Parameter(Mandatory = $true)][string]$InstallDirectory
)

$ErrorActionPreference = 'Stop'
$installationRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Wintether'))
$resolvedInstall = (Resolve-Path -LiteralPath $InstallDirectory).ProviderPath
if ((Split-Path -Parent $resolvedInstall) -ne $installationRoot -or
    (Split-Path -Leaf $resolvedInstall) -notmatch '^\d+\.\d+\.\d+$' -or
    ((Get-Item -LiteralPath $resolvedInstall).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Invalid Wintether installation path.'
}
$trayExecutable = Join-Path $resolvedInstall 'runtime\Wintether.exe'
Get-Process -Name Wintether -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -eq $trayExecutable
} | Stop-Process

$registeredPath = [Environment]::GetEnvironmentVariable('Path', 'User')
Remove-Item -LiteralPath $resolvedInstall -Recurse -Force
$pointer = Join-Path $installationRoot 'active-version'
if ((Test-Path -LiteralPath $pointer) -and (Get-Content -LiteralPath $pointer -Raw).Trim() -eq (Split-Path -Leaf $resolvedInstall)) {
    $remaining = Get-ChildItem -LiteralPath $installationRoot -Directory |
        Where-Object { $_.Name -match '^\d+\.\d+\.\d+$' -and
            -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
            (Test-Path -LiteralPath (Join-Path $_.FullName 'runtime\node.exe')) } |
        Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
    if ($remaining) {
        [IO.File]::WriteAllText($pointer, $remaining.Name + "`n")
    } else {
        Remove-Item -LiteralPath $pointer
    }
}
$removeRootPath = -not (Test-Path -LiteralPath $pointer)
if (($registeredPath -split ';') -contains $resolvedInstall -or
    ($removeRootPath -and (($registeredPath -split ';') -contains $installationRoot))) {
    $entries = $registeredPath -split ';' | Where-Object {
        $_ -ne $resolvedInstall -and ($_ -ne $installationRoot -or -not $removeRootPath)
    }
    [Environment]::SetEnvironmentVariable('Path', ($entries -join ';'), 'User')
}
