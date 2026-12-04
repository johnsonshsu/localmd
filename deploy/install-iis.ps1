<#
.SYNOPSIS
    把 LocalMD 安裝到本機 IIS，並註冊開機自動啟動的背景服務（排程工作）。

.DESCRIPTION
    必須以「系統管理員身分」執行 PowerShell。有兩種安裝方式：

    A. 獨立站台（預設）：建立新的 IIS 站台，例如 http://主機:8080/
    B. 虛擬目錄：掛在既有站台底下，例如 https://www.example.com/localmd
       —— 加上 -VirtualPath localmd 與 -ParentSite "既有站台名稱"

    指令碼會：
      1. 啟用 ARR 的 Proxy 功能（伺服器層級，只開啟開關，不更動其他選項）
      2. 建立 IIS 站台或應用程式，實體路徑為 deploy\iis-site（內含 web.config 反向代理規則）
      3. 建立排程工作「LocalMD」：開機時以 SYSTEM 身分執行 serve.py，並立刻啟動
    重複執行是安全的：已存在的站台 / 應用程式 / 排程工作會被更新。

.EXAMPLE
    .\install-iis.ps1                                    # 獨立站台 http://<主機>:8080
    .\install-iis.ps1 -SitePort 80 -OpenFirewall
    .\install-iis.ps1 -VirtualPath localmd -ParentSite "Default Web Site" -Https -DataDir D:\LocalMD-data
#>
[CmdletBinding()]   # 打錯或不支援的參數會直接報錯，而不是被默默忽略
param(
    [string]$SiteName = 'LocalMD',
    [int]$SitePort = 8080,
    [int]$AppPort = 5080,
    [string]$DataDir = '',
    [string]$VirtualPath = '',      # 例如 localmd  ->  https://網域/localmd
    [string]$ParentSite = '',       # 虛擬目錄要掛在哪個既有 IIS 站台底下
    [switch]$Https,                 # 站台只走 HTTPS 時加上（登入 Cookie 標記 Secure）
    [switch]$OpenFirewall
)
$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
           ).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw '請以「系統管理員身分」執行 PowerShell 後再執行這個指令碼。' }

$appDir  = Split-Path -Parent $PSScriptRoot
$siteDir = Join-Path $PSScriptRoot 'iis-site'
$python  = Join-Path $appDir '.venv\Scripts\python.exe'
$appcmd  = Join-Path $env:windir 'System32\inetsrv\appcmd.exe'
$prefix  = $VirtualPath.Trim('/')          # '' 或 'localmd'

if (-not (Test-Path $appcmd)) { throw '找不到 IIS (appcmd.exe)，請先啟用 Windows 功能中的 Internet Information Services。' }
if (-not (Test-Path (Join-Path $env:windir 'System32\inetsrv\rewrite.dll'))) { throw '尚未安裝 IIS URL Rewrite 模組。' }
if (-not (Test-Path (Join-Path $env:ProgramFiles 'IIS\Application Request Routing'))) { throw '尚未安裝 IIS Application Request Routing (ARR)。' }
if ($prefix -and -not $ParentSite) { throw '使用 -VirtualPath 時必須同時用 -ParentSite 指定既有的 IIS 站台名稱（可用 appcmd list site 查詢）。' }
if ($prefix -and ((& $appcmd list site /name:"$ParentSite") -eq $null)) { throw "找不到 IIS 站台「$ParentSite」。可用 appcmd list site 查詢站台名稱。" }

# 虛擬環境綁定建立它的那台電腦；從別台電腦複製過來的 .venv 無法使用，要重建
$venvOk = $false
if (Test-Path $python) { try { & $python -c "import flask, waitress, requests" 2>$null; $venvOk = ($LASTEXITCODE -eq 0) } catch { $venvOk = $false } }
if (-not $venvOk) {
    Write-Host '建立 Python 虛擬環境並安裝套件…'
    if (Test-Path (Join-Path $appDir '.venv')) { Remove-Item -Recurse -Force (Join-Path $appDir '.venv') }
    & python -m venv (Join-Path $appDir '.venv')
    & $python -m pip install -q -r (Join-Path $appDir 'requirements.txt')
    if ($LASTEXITCODE -ne 0) { throw '安裝 Python 套件失敗，請確認這台主機可以連上 PyPI。' }
}

# --- 1. ARR proxy ------------------------------------------------------------
Write-Host '啟用 ARR Proxy…'
# 只開啟 Proxy 開關；這是伺服器層級的設定，其餘選項不更動，以免影響同一台主機上的其他站台
& $appcmd set config -section:system.webServer/proxy /enabled:"True" /commit:apphost | Out-Null

# --- 2. IIS site or application ---------------------------------------------
# 反向代理的目標要帶著相同的路徑前綴，後端 (serve.py --prefix) 才知道自己掛在哪裡
$target = if ($prefix) { "http://127.0.0.1:$AppPort/$prefix/" } else { "http://127.0.0.1:$AppPort/" }
$config = Join-Path $siteDir 'web.config'
$xml = (Get-Content $config -Raw -Encoding UTF8) -replace 'url="http://127\.0\.0\.1:\d+/[^{"]*\{R:1\}"', "url=`"$target{R:1}`""
[IO.File]::WriteAllText($config, $xml, (New-Object Text.UTF8Encoding($true)))

if ($prefix) {
    $appId = "$ParentSite/$prefix"
    # 注意：appcmd list app "名稱" 在找不到時會印出錯誤訊息而不是空白，所以改成列出全部再比對
    $appExists = [bool]((& $appcmd list app) | Where-Object { $_ -like "APP `"$appId`" *" })
    if ($appExists) {
        Write-Host "更新 IIS 應用程式 $appId…"
        & $appcmd set vdir /vdir.name:"$appId/" /physicalPath:"$siteDir" | Out-Null
    } else {
        Write-Host "在站台「$ParentSite」底下建立應用程式 /$prefix…"
        & $appcmd add app /site.name:"$ParentSite" /path:"/$prefix" /physicalPath:"$siteDir" | Out-Null
    }
    if ($LASTEXITCODE -ne 0) { throw "設定 IIS 應用程式 $appId 失敗（appcmd 結束代碼 $LASTEXITCODE）。" }
    if (-not ((& $appcmd list app) | Where-Object { $_ -like "APP `"$appId`" *" })) { throw "IIS 應用程式 $appId 沒有建立成功。" }
} else {
    if ((& $appcmd list site /name:"$SiteName") -ne $null) {
        Write-Host "更新 IIS 站台 $SiteName…"
        & $appcmd set site /site.name:"$SiteName" /bindings:"http/*:${SitePort}:" | Out-Null
        & $appcmd set vdir /vdir.name:"$SiteName/" /physicalPath:"$siteDir" | Out-Null
    } else {
        Write-Host "建立 IIS 站台 $SiteName (連接埠 $SitePort)…"
        & $appcmd add site /name:"$SiteName" /bindings:"http/*:${SitePort}:" /physicalPath:"$siteDir" | Out-Null
    }
    & $appcmd start site /site.name:"$SiteName" | Out-Null
}

# --- 3. background service (scheduled task) ---------------------------------
Write-Host '註冊開機自動啟動的排程工作 LocalMD…'
$arguments = "`"$(Join-Path $appDir 'serve.py')`" --port $AppPort"
if ($prefix) { $arguments += " --prefix /$prefix" }
if ($Https)  { $arguments += ' --https' }
if ($DataDir) {
    New-Item -ItemType Directory -Force $DataDir | Out-Null
    $arguments += " --data `"$DataDir`""
}
$action    = New-ScheduledTaskAction -Execute $python -Argument $arguments -WorkingDirectory $appDir
$trigger   = New-ScheduledTaskTrigger -AtStartup
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
                 -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName 'LocalMD' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Stop-ScheduledTask -TaskName 'LocalMD' -ErrorAction SilentlyContinue
Start-ScheduledTask -TaskName 'LocalMD'

if ($OpenFirewall -and -not $prefix) {
    Write-Host "開啟防火牆連接埠 $SitePort…"
    if (-not (Get-NetFirewallRule -DisplayName "LocalMD ($SitePort)" -ErrorAction SilentlyContinue)) {
        New-NetFirewallRule -DisplayName "LocalMD ($SitePort)" -Direction Inbound -Protocol TCP -LocalPort $SitePort -Action Allow | Out-Null
    }
}

# --- 4. check ----------------------------------------------------------------
Start-Sleep -Seconds 4
$backend = "http://127.0.0.1:$AppPort/" + $(if ($prefix) { "$prefix/" } else { '' }) + 'login'
try {
    $r = Invoke-WebRequest $backend -UseBasicParsing -TimeoutSec 15 -MaximumRedirection 5
    Write-Host "後端服務正常 ($backend -> HTTP $($r.StatusCode))" -ForegroundColor Green
} catch {
    Write-Warning "後端服務沒有回應：$($_.Exception.Message)"
    Write-Warning '請到「工作排程器」確認工作 LocalMD 正在執行。'
}
if ($prefix) {
    Write-Host "完成！請用瀏覽器開啟站台「$ParentSite」的網址加上 /$prefix/ ，例如 https://你的網域/$prefix/" -ForegroundColor Green
} else {
    try {
        $r = Invoke-WebRequest "http://localhost:$SitePort/login" -UseBasicParsing -TimeoutSec 15 -MaximumRedirection 5
        Write-Host "完成！請開啟 http://localhost:$SitePort  (HTTP $($r.StatusCode))" -ForegroundColor Green
    } catch {
        Write-Warning "站台已建立，但測試連線失敗：$($_.Exception.Message)"
    }
}
