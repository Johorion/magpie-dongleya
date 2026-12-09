# 安装 magpie-dongleya：
# 把插件复制到一个纯 ASCII 路径（magpie 的插件宿主在中文路径下编译会失败），再用 magpie 安装并登录。
#
# 用法：
#   pwsh -File .\install.ps1                 # 默认复制到 D:\magpie-plugins\magpie-dongleya
#   pwsh -File .\install.ps1 -Dest E:\magpie-plugins\magpie-dongleya
#   pwsh -File .\install.ps1 -NoLogin        # 只安装，不登录
param(
    [string]$Dest = 'D:\magpie-plugins\magpie-dongleya',
    [switch]$NoLogin
)

$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path

if ($Dest -match '[^\x00-\x7F]') {
    Write-Host "目标路径含非 ASCII 字符，magpie 插件宿主会在编译时失败：$Dest" -ForegroundColor Yellow
    Write-Host "请换一个纯英文路径，例如 D:\magpie-plugins\magpie-dongleya" -ForegroundColor Yellow
    exit 1
}

New-Item -ItemType Directory -Force -Path $Dest | Out-Null
Copy-Item (Join-Path $src 'index.mjs') $Dest -Force
Copy-Item (Join-Path $src 'dongleya-core.mjs') $Dest -Force
Copy-Item (Join-Path $src 'package.json') $Dest -Force
Copy-Item (Join-Path $src 'README.md') $Dest -Force
Copy-Item (Join-Path $src 'LICENSE') $Dest -Force

Write-Host "插件已复制到 $Dest"
magpie plugin add $Dest
if (-not $NoLogin) {
    Write-Host '接下来选择登录方式：1 = 本机浏览器登录态（需先在浏览器登录 dongleya.qq.com）'
    magpie plugin login dongleya
}
Write-Host '完成。用 magpie quota 看额度，magpie provider test dongleya 测请求。'