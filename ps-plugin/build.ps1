# CleanPlate Photoshop .8bf + .8li 插件构建与安装脚本
# 用法：
#   powershell -ExecutionPolicy Bypass -File ps-plugin\build.ps1
#   powershell -ExecutionPolicy Bypass -File ps-plugin\build.ps1 -Install
param(
    [switch]$Install,
    [string]$PsPlugInsDir = ""
)

$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BuildDir = Join-Path $PSScriptRoot "build"
New-Item -ItemType Directory -Force -Path $BuildDir | Out-Null

# 1. 自动查找 Photoshop C++ SDK（third_party/photoshop_sdk 下任意版本目录）
$SdkRoot = Get-ChildItem (Join-Path $Root "third_party\photoshop_sdk") -Recurse -Filter "PIFilter.h" -ErrorAction SilentlyContinue |
    Select-Object -First 1 |
    ForEach-Object { (Resolve-Path (Join-Path $_.Directory.FullName "..\..")).Path }

if (-not $SdkRoot) {
    throw "未找到 Adobe Photoshop C++ SDK（请将官方 SDK 解压至 third_party\photoshop_sdk\）"
}
Write-Host "[SDK] Photoshop API: $SdkRoot"

# 2. 自动查找 Microsoft.Web.WebView2 C++ 头文件与静态库
$Wv2Inc = Get-ChildItem (Join-Path $Root "third_party\webview2") -Recurse -Filter "WebView2.h" -ErrorAction SilentlyContinue |
    Select-Object -First 1 |
    ForEach-Object { $_.Directory.FullName }
$Wv2Lib = Get-ChildItem (Join-Path $Root "third_party\webview2") -Recurse -Filter "WebView2LoaderStatic.lib" -ErrorAction SilentlyContinue |
    Select-Object -First 1 |
    ForEach-Object { $_.FullName }

if (-not $Wv2Inc -or -not $Wv2Lib) {
    throw "未找到 Microsoft.Web.WebView2 头文件/静态库（third_party\webview2\）"
}
Write-Host "[SDK] WebView2 Inc : $Wv2Inc"
Write-Host "[SDK] WebView2 Lib : $Wv2Lib"

# 3. 自动查找 Visual Studio 2022/2026 vcvars64.bat
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vsPath = ""
if (Test-Path $vswhere) {
    $vsPath = & $vswhere -latest -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
}
$vcvars = Join-Path $vsPath "VC\Auxiliary\Build\vcvars64.bat"
if (-not (Test-Path $vcvars)) {
    throw "未找到 Visual Studio x64 C++ 工具链（vcvars64.bat）"
}
Write-Host "[VS ] $vcvars"

# 4. 生成批处理在 MSVC x64 环境下完成 CleanPlate.8bf 与 CleanPlateLayer.8li 编译
$Out8bf = Join-Path $BuildDir "CleanPlate.8bf"
$Res8bf = Join-Path $BuildDir "CleanPlate.res"
$Out8li = Join-Path $BuildDir "CleanPlateLayer.8li"
$Res8li = Join-Path $BuildDir "CleanPlateLayer.res"
$CmdFile = Join-Path $BuildDir "_do_build.cmd"

$incPs = Join-Path $SdkRoot "photoshopapi"
$incPs2 = Join-Path $SdkRoot "photoshopapi\photoshop"
$incPica = Join-Path $SdkRoot "photoshopapi\pica_sp"

$cmdLines = @(
    "@echo off",
    "call `"$vcvars`" >nul",
    "if errorlevel 1 exit /b 1",
    "cd /d `"$PSScriptRoot`"",
    "rc /nologo /fo `"$Res8bf`" `"CleanPlate.rc`"",
    "if errorlevel 1 exit /b 1",
    "cl /nologo /std:c++17 /O2 /MT /EHsc /W3 /wd4828 /utf-8 /DNOMINMAX /DWIN32=1 /D_WINDOWS /D_USRDLL /DNDEBUG ^",
    "  /I`"$incPs`" /I`"$incPs2`" /I`"$incPica`" /I`"$Wv2Inc`" /I`"src`" ^",
    "  /Fo`"$BuildDir\\`" /Fd`"$BuildDir\\CleanPlate.pdb`" ^",
    "  src\CleanPlateFilter.cpp src\BackendClient.cpp src\WebViewModal.cpp ^",
    "  /link /DLL /MACHINE:X64 /DEF:`"CleanPlate.def`" /OUT:`"$Out8bf`" ^",
    "  `"$Res8bf`" `"$Wv2Lib`" winhttp.lib dwmapi.lib ole32.lib shell32.lib user32.lib gdi32.lib advapi32.lib shlwapi.lib version.lib",
    "if errorlevel 1 exit /b 1",
    "rc /nologo /fo `"$Res8li`" `"CleanPlateLayer.rc`"",
    "if errorlevel 1 exit /b 1",
    "cl /nologo /std:c++17 /O2 /MT /EHsc /W3 /wd4828 /utf-8 /DNOMINMAX /DWIN32=1 /D_WINDOWS /D_USRDLL /DNDEBUG ^",
    "  /I`"$incPs`" /I`"$incPs2`" /I`"$incPica`" /I`"src`" ^",
    "  /Fo`"$BuildDir\\`" /Fd`"$BuildDir\\CleanPlateLayer.pdb`" ^",
    "  src\CleanPlateLayer.cpp ^",
    "  /link /DLL /MACHINE:X64 /DEF:`"CleanPlateLayer.def`" /OUT:`"$Out8li`" ^",
    "  `"$Res8li`" user32.lib",
    "exit /b %errorlevel%"
)
Set-Content -Path $CmdFile -Value $cmdLines -Encoding ASCII

Write-Host "[BUILD] Compiling CleanPlate.8bf + CleanPlateLayer.8li (x64 Release)..."
cmd /c "`"$CmdFile`""
if ($LASTEXITCODE -ne 0) {
    throw "编译失败，退出码 $LASTEXITCODE"
}

$fi1 = Get-Item $Out8bf
$fi2 = Get-Item $Out8li
Write-Host "[OK] Built: $($fi1.FullName) ($([Math]::Round($fi1.Length / 1KB, 1)) KB)"
Write-Host "[OK] Built: $($fi2.FullName) ($([Math]::Round($fi2.Length / 1KB, 1)) KB)"

# 5. 安装到 Photoshop Plug-Ins 目录（默认自动探测本机 Photoshop 安装路径）
if ($Install) {
    if (-not $PsPlugInsDir) {
        $reg = Get-ChildItem "HKLM:\SOFTWARE\Adobe\Photoshop" -ErrorAction SilentlyContinue |
            Sort-Object { [double]($_.PSChildName -replace '[^0-9.]', '') } -Descending |
            Select-Object -First 1
        if ($reg) {
            $props = Get-ItemProperty $reg.PSPath -ErrorAction SilentlyContinue
            if ($props.PluginPath -and (Test-Path $props.PluginPath)) {
                $PsPlugInsDir = $props.PluginPath
            }
        }
    }
    if (-not $PsPlugInsDir) {
        throw "未能自动探测 Photoshop Plug-Ins 目录，请传 -PsPlugInsDir 指定"
    }
    $destDir = Join-Path $PsPlugInsDir "CleanPlate"
    New-Item -ItemType Directory -Force -Path $destDir | Out-Null
    Copy-Item -Force $Out8bf (Join-Path $destDir "CleanPlate.8bf")
    Copy-Item -Force $Out8li (Join-Path $destDir "CleanPlateLayer.8li")
    # 写入 CleanPlate 根目录路径（UTF-8 无 BOM），便于插件免配置自动启动引擎
    [System.IO.File]::WriteAllText(
        (Join-Path $destDir "cleanplate_dir.txt"),
        $Root,
        (New-Object System.Text.UTF8Encoding($false))
    )
    Write-Host "[INSTALL] Installed to: $destDir"
    Write-Host "          Restart Photoshop -> 滤镜 -> CleanPlate -> CleanPlate..."
}
