param(
    [string]$Version = "",
    [string]$Notes = "Обновление MyDiscord"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    $env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
}

if ($Version -ne "") {
    Write-Host "Обновление версии до $Version..." -ForegroundColor Cyan
    (Get-Content "$root\package.json" -Raw) -replace '"version":\s*"[^"]+"', "`"version`": `"$Version`"" | Set-Content "$root\package.json" -NoNewline
    (Get-Content "$root\src-tauri\tauri.conf.json" -Raw) -replace '"version":\s*"[^"]+"', "`"version`": `"$Version`"" | Set-Content "$root\src-tauri\tauri.conf.json" -NoNewline
    (Get-Content "$root\src-tauri\Cargo.toml" -Raw) -replace '(?m)^version\s*=\s*"[^"]+"', "version = `"$Version`"" | Set-Content "$root\src-tauri\Cargo.toml" -NoNewline
}

$tauriConf = Get-Content "$root\src-tauri\tauri.conf.json" -Raw | ConvertFrom-Json
$ver = $tauriConf.version

if (-not (Get-Command rc.exe -ErrorAction SilentlyContinue)) {
    $rcPath = Get-ChildItem "C:\Program Files (x86)\Windows Kits\10\bin" -Filter "rc.exe" -Recurse -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -like "*\x64\rc.exe" } |
        Select-Object -First 1
    if ($rcPath) {
        $env:RC = $rcPath.FullName
        $env:Path = "$($rcPath.DirectoryName);$env:Path"
    }
}

Write-Host "Сборка MyDiscord v$ver..." -ForegroundColor Cyan
npm run tauri build
if ($LASTEXITCODE -ne 0) {
    throw "Сборка tauri build завершилась с кодом $LASTEXITCODE"
}

$bundleDir = "$root\src-tauri\target\release\bundle\nsis"
$exe = Get-ChildItem -Path $bundleDir -Filter "*_${ver}_*setup.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $exe) {
    throw "Не найден установщик v$ver в $bundleDir"
}

$outDir = "$root\release-artifacts"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$destExe = Join-Path $outDir $exe.Name
Copy-Item -Force $exe.FullName $destExe

$hash = (Get-FileHash -Path $destExe -Algorithm SHA256).Hash.ToLower()
"$hash  $($exe.Name)" | Set-Content -Path "$destExe.sha256" -Encoding ASCII

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$meta = @{
    version  = $ver
    fileName = $exe.Name
    sha256   = $hash
    notes    = $Notes
} | ConvertTo-Json -Depth 3
[System.IO.File]::WriteAllText("$outDir\latest-meta.json", $meta, $utf8NoBom)

# Copy into local MyDiscord updates folder so friends get it over P2P immediately!
$localUpdates = Join-Path $env:LOCALAPPDATA "leonlando\MyDiscord\data\updates"
New-Item -ItemType Directory -Force -Path $localUpdates | Out-Null
$seedExe = Join-Path $localUpdates $exe.Name
Copy-Item -Force $destExe $seedExe

$localMeta = @{
    version   = $ver
    fileName  = $exe.Name
    fileSize  = (Get-Item $seedExe).Length
    sha256    = $hash
    localPath = $seedExe
    notes     = $Notes
} | ConvertTo-Json -Depth 3
[System.IO.File]::WriteAllText("$localUpdates\local-update.json", $localMeta, $utf8NoBom)

Write-Host ""
Write-Host "Готово! MyDiscord v$ver собран." -ForegroundColor Green
Write-Host "1) Для P2P-раздачи друзьям: уже скопировано в $localUpdates" -ForegroundColor Green
Write-Host "2) Для GitHub Releases (резерв): загрузите файлы из $outDir в релиз v${ver}:" -ForegroundColor Yellow
Write-Host "   - $($exe.Name)"
Write-Host "   - $($exe.Name).sha256"
Write-Host "   - latest-meta.json"
