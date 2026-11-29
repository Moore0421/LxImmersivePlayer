param(
  [string]$Output = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
if (-not $Output) {
  $Output = Join-Path $root "dist\LxImmersivePlayerLauncher.exe"
}

$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
  $csc = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe"
}
if (-not (Test-Path $csc)) {
  throw "未找到 .NET Framework C# 编译器 csc.exe"
}

$source = Join-Path $PSScriptRoot "Launcher.cs"
$icon = Join-Path $root "build\icon.ico"
$arguments = @(
  "/nologo",
  "/target:winexe",
  "/optimize+",
  "/out:$Output",
  "/r:System.dll",
  "/r:System.Core.dll",
  "/r:System.Windows.Forms.dll"
)
if (Test-Path $icon) {
  $arguments += "/win32icon:$icon"
}
$arguments += $source

& $csc $arguments
if ($LASTEXITCODE -ne 0) {
  throw "启动器编译失败，退出码 $LASTEXITCODE"
}

Write-Host "启动器已生成: $Output"
