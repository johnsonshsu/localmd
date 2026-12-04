# LocalMD — 自架的 HackMD 風格筆記系統

把教學筆記放在自己的主機上：可自行新增筆記、從 HackMD 匯入、用資料夾分類、以瀏覽模式或書本模式閱讀，並可用連結（可加密碼）分享。
後端是 Python (Flask + Waitress + SQLite)，由 IIS 反向代理；前端函式庫全部內建，**不依賴任何外部 CDN**，HackMD 或外部網路中斷時仍可使用。

## 1. 功能

| 功能 | 說明 |
| --- | --- |
| 資料夾分類 | 多層資料夾；筆記與資料夾可拖曳移動；刪除資料夾時內容會移到上一層，不會遺失 |
| 編輯器 | CodeMirror 編輯器，編輯／雙欄／預覽三種模式，自動儲存，工具列與快捷鍵（Ctrl+S / B / I / K） |
| 閱讀模式 | 每篇筆記固定一種閱讀模式（在編輯器工具列的下拉選單設定），閱讀頁與分享頁都依這個設定顯示，讀者無法自行切換 |
| 瀏覽模式 | 乾淨的閱讀頁，左側固定顯示本頁目錄，內容隨視窗寬度伸縮 |
| 書本模式 | 把筆記中「連到其他筆記的連結」當成章節目錄，左側目錄、右側內容，含上一篇／下一篇 |
| 筆記代號 | 每篇筆記可設定一個代號（相當於 HackMD 網址的最後一段）。書本目錄的連結寫成 `https://你的網址/localmd/代號`、`https://hackmd.io/@帳號/代號` 或 `/n/代號` 都會在書本右側開啟該筆記；`https://你的網址/localmd/代號` 本身也是可以直接開啟的網址；編輯預覽會以紅色波浪底線加 ⚠ 標出還沒對應到的連結 |
| 匯入 HackMD | 三種方式：① .md / HackMD 匯出的 ZIP ② 公開筆記網址 ③ HackMD API Token（一次匯入全部，含私人與團隊筆記） |
| 圖片存本機 | 貼上、拖曳或按工具列上傳的圖片存到 `data/uploads/年月/`；匯入時可把 HackMD / imgur 等遠端圖片一併下載到本機 |
| 分享網址 | 有設定代號的筆記，分享連結是好記的 `…/v/代號`；沒有代號才使用亂碼連結 `…/s/亂碼`。代號在所有筆記中不可重複（由資料庫強制） |
| 分享 | 每篇筆記可設定：不分享／知道連結即可看／需要密碼；可重新產生連結讓舊連結失效；密碼錯誤 5 次鎖定 5 分鐘。分享頁不提供列印與下載（列印／另存 PDF、下載 .md、ZIP 備份都只有登入的擁有者能用） |
| HackMD 語法 | 見下方「支援的語法」 |
| 其他 | 全文搜尋、標籤、垃圾桶（可還原）、版本紀錄（自動保留舊版，可還原）、一鍵 ZIP 完整備份、深色模式、手機版面 |

### 1.1 支援的 HackMD 語法

- 基本 Markdown、表格、待辦清單 `- [ ]`、註腳 `[^1]`、定義清單、縮寫 `*[HTML]: ...`
- `==螢光==`、`++底線++`、`H~2~O`、`19^th^`、表情符號 `:smile:`
- 提示區塊 `:::info` `:::success` `:::warning` `:::danger`，摺疊區塊 `:::spoiler 標題`
- 引用式提示區塊 `> [!Note] 標題`，支援 `Note`、`Tip`、`Important`、`Warning`、`Caution`（不分大小寫，標題可省略）
- 程式碼區塊：語法上色、行號 ```` ```python= ````、指定起始行號 ```` ```js=101 ````、自動換行 ```` ```js! ````
- 數學式（KaTeX）：`$E=mc^2$` 與 `$$ ... $$`
- 圖表：```` ```mermaid ````、```` ```graphviz ````；CSV 表格 ```` ```csvpreview {header="true"} ````
- 圖片尺寸 `![](網址 =300x200)`、`[TOC]` 目錄
- 連結預覽卡片 `{%preview 網址 %}`：儲存筆記時由伺服器抓取網頁標題與摘要並快取（抓不到時顯示網址）
- 嵌入：`{%youtube ID %}`、`{%vimeo ID %}`、`{%pdf 網址 %}`（gist / slideshare / speakerdeck 會顯示為連結）
- 引用標籤 `[name=姓名] [time=時間] [color=#907bf7]`
- YAML 前置資料（`title`、`tags`、`breaks`）與 `###### tags: \`標籤\``
- HTML（經過消毒：`<script>`、事件屬性等會被移除）

**尚未支援**（會顯示為一般程式碼區塊）：`sequence`、`flow`、`abc`、`plantuml`、`vega`、`fretboard`，以及簡報模式。
若原本的流程圖是用 `sequence` / `flow` 寫的，建議改寫成 `mermaid`。

### 1.2 匯入後連結會自動對應

匯入的筆記會記住它在 HackMD 的 ID。筆記裡原本指向 `https://hackmd.io/...` 的連結，只要目標筆記也已匯入，
閱讀時就會自動改連到本機的版本 —— 所以 **HackMD 上的「書本」匯入後不必修改就能直接用書本模式閱讀**。
同一篇筆記重複匯入會「更新」而不是產生重複（舊內容會保留在版本紀錄）。

## 2. 快速試用（不經過 IIS）

需要 Python 3.10 以上。

```bat
start.bat
```

開啟 <http://localhost:5080>，第一次會要求設定管理密碼。

## 3. 安裝到 IIS

架構：瀏覽器 → IIS → ARR 反向代理 → Waitress (127.0.0.1:5080) → Flask。
IIS 只負責轉送；真正的程式是一個常駐的 Python 服務（排程工作 `LocalMD`）。

有兩種安裝方式：

| 方式 | 網址範例 | 適用 |
| --- | --- | --- |
| 獨立站台 | `http://localhost:8080/` | 開發機、內部測試 |
| 虛擬目錄 | `https://www.devstudio.idv.tw/localmd/` | 正式主機，掛在既有網站底下 |

### 3.1 前置需求（兩種方式都一樣）

- 已啟用 IIS
- IIS 模組：**URL Rewrite** 與 **Application Request Routing (ARR)**
- Python 3.10 以上（安裝時勾選 Add to PATH，並選「為所有使用者安裝」，因為服務是以 SYSTEM 身分執行）
- 安裝時主機要能連上 PyPI（下載 Flask 等套件）；安裝完成後就不再需要外網

### 3.2 開發機：獨立站台

以「系統管理員身分」開啟 PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File D:\claude\claudedemo\localmd\deploy\install-iis.ps1
```

完成後開啟 <http://localhost:8080>。可加 `-SitePort 80` 改連接埠、`-OpenFirewall` 開放區域網路連線。

### 3.3 正式主機：虛擬目錄 `/localmd`

以下以 `https://www.devstudio.idv.tw/localmd` 為例。

#### 步驟 1：把程式複製到主機

把整個 `localmd` 資料夾複製到主機，例如 `D:\WebApps\localmd`。

- **不要放在既有網站的實體目錄（如 `wwwroot`）底下**，否則上層網站可能把原始碼、資料庫當成靜態檔送出去。
- **不要複製這些資料夾**：`.venv`（綁定原電腦，指令碼會自動重建）、`frontend\node_modules`、`__pycache__`。
- `data` 資料夾：要把開發機上的筆記一起帶過去就複製；想從空白開始就不要帶。

#### 步驟 2：查出既有站台在 IIS 裡的名稱

以「系統管理員身分」開啟 PowerShell：

```powershell
& "$env:windir\System32\inetsrv\appcmd.exe" list site
```

輸出類似 `SITE "Default Web Site" (id:1,bindings:https/*:443:www.devstudio.idv.tw,...)`，引號裡的就是站台名稱。

#### 步驟 3：執行安裝指令碼

```powershell
cd D:\WebApps\localmd\deploy
powershell -ExecutionPolicy Bypass -File .\install-iis.ps1 -VirtualPath localmd -ParentSite "Default Web Site" -Https -DataDir D:\LocalMD-data
```

| 參數 | 說明 |
| --- | --- |
| `-VirtualPath localmd` | 虛擬目錄名稱，決定網址是 `/localmd` |
| `-ParentSite "…"` | 步驟 2 查到的站台名稱 |
| `-Https` | 網站只走 HTTPS 時加上，登入 Cookie 會標記為 Secure。**若網站也允許 HTTP，就不要加**，否則用 HTTP 連線時會無法登入 |
| `-DataDir D:\LocalMD-data` | 資料庫與圖片的存放位置，建議放在有備份的磁碟；省略則放在程式旁的 `data` |
| `-AppPort 5080` | 後端的本機連接埠，5080 被佔用時才需要改 |

指令碼會做這些事：

1. 重建 Python 虛擬環境並安裝套件
2. 開啟 ARR 的 Proxy 開關（伺服器層級設定，只開啟開關，不更動其他選項）
3. 把 `deploy\iis-site\web.config` 的轉送目標改成 `http://127.0.0.1:5080/localmd/{R:1}`
4. 在指定站台底下建立應用程式 `/localmd`，實體路徑指向 `deploy\iis-site`
5. 建立排程工作 `LocalMD`：開機時以 SYSTEM 身分執行 `serve.py --port 5080 --prefix /localmd --https`，當掉會自動重啟

#### 步驟 4：立刻設定管理密碼

開啟 <https://www.devstudio.idv.tw/localmd/>。如果是空白資料，第一個連進來的人可以設定管理密碼，**請安裝完馬上設定**。
若 `data` 是從開發機複製來的，則沿用開發機的密碼。

#### 步驟 5：驗證

- 登入後新增一篇筆記、貼上一張圖片，確認圖片顯示正常
- 把筆記設為分享，用無痕視窗開啟分享連結（連結應為 `https://www.devstudio.idv.tw/localmd/s/…`）
- 主機重開機後再開一次網站，確認服務有自動啟動

#### 虛擬目錄的注意事項

- **路徑前綴必須三處一致**：IIS 應用程式路徑 `/localmd`、`web.config` 轉送網址裡的 `/localmd/`、`serve.py` 的 `--prefix /localmd`。指令碼會一次設好；手動調整時三處都要改。
- **筆記內容不含前綴**：圖片與筆記連結在資料庫裡一律存成 `/uploads/…`、`/n/…`，顯示時才補上 `/localmd`。所以同一份 `data` 可以在開發機（根目錄）與主機（虛擬目錄）之間直接搬移，不必修改筆記。
- **上層網站的設定會被繼承**：`web.config` 已用 `<clear />` 排除上層的 URL Rewrite 規則。若上層網站有其他會攔截請求的模組（例如自訂驗證、強制轉址），可能需要在上層設定中排除 `/localmd`。
- **出現 HTTP 500.19**：通常是上層網站鎖定了某個設定區段，錯誤頁會指出是哪一段；最常見的是 `requestFiltering`，把 `web.config` 裡的 `<security>` 區段刪除即可（上傳上限會回到 IIS 預設的 30 MB）。
- **出現 HTTP 502.3**：IIS 連不到後端。到「工作排程器」確認 `LocalMD` 正在執行，並在主機上測試 `http://127.0.0.1:5080/localmd/login`。
- **出現 HTTP 404.4**：ARR 的 Proxy 沒有啟用。

#### 手動安裝（不使用指令碼時）

1. IIS 管理員 → 伺服器節點 → Application Request Routing Cache → Server Proxy Settings → 勾選 **Enable proxy**
2. 在既有站台上按右鍵 →「新增應用程式」，別名填 `localmd`，實體路徑選 `deploy\iis-site`。
   也可以用指令（以系統管理員身分；站台名稱與路徑請換成實際的值）：
   `& "$env:windir\System32\inetsrv\appcmd.exe" add app /site.name:"Default Web Site" /path:/localmd /physicalPath:"D:\WebApps\localmd\deploy\iis-site"`
3. 編輯 `deploy\iis-site\web.config`，把轉送網址改成 `http://127.0.0.1:5080/localmd/{R:1}`
4. 建立虛擬環境：`python -m venv .venv`，再執行 `.venv\Scripts\python.exe -m pip install -r requirements.txt`
5. 用工作排程器（觸發：系統啟動時；帳戶：SYSTEM）執行
   `.venv\Scripts\python.exe serve.py --port 5080 --prefix /localmd --https --data D:\LocalMD-data`

### 3.4 更新程式

1. 把新版檔案複製到主機覆蓋（不要覆蓋 `data` 與 `deploy\iis-site\web.config`）
2. 以系統管理員身分重新啟動服務：

```powershell
Stop-ScheduledTask -TaskName LocalMD; Start-ScheduledTask -TaskName LocalMD
```

只改到 `static` 底下的 CSS / JS 時不必重啟，瀏覽器按 `Ctrl+F5` 即可。

### 3.5 安全建議

- 正式主機請使用 HTTPS，並在安裝時加上 `-Https`
- 管理密碼請用夠長的密碼；分享給學生時使用「需要密碼」或至少「知道連結」模式
- 後端只監聽 `127.0.0.1`，外部只能經由 IIS 連入，不需要為 5080 開防火牆
- 忘記管理密碼：停止服務後，在程式資料夾執行（資料目錄不是預設位置時，把 `data/localmd.db` 換成實際路徑）
  `.venv\Scripts\python.exe -c "import sqlite3;c=sqlite3.connect('data/localmd.db');c.execute(\"delete from settings where key='admin_pw'\");c.commit()"`
  再開啟網站就會重新要求設定密碼（筆記不受影響）

## 4. 備份與搬家

所有資料都在 **資料目錄**（預設 `data\`，或安裝時 `-DataDir` 指定的位置）：

```
data\
  localmd.db        ← 所有筆記、資料夾、版本紀錄、分享設定
  uploads\202611\   ← 上傳與匯入的圖片
```

- **完整備份**：複製整個資料目錄即可（建議排程定期複製到另一顆磁碟或 NAS）
- **可攜備份**：側邊欄下方的「⬇ 備份」會下載 ZIP，內含依資料夾排列的 `.md` 檔與全部圖片，任何 Markdown 工具都能開
- **從開發機搬到主機**：先停止開發機的服務，把資料目錄整個複製到主機的 `-DataDir` 位置，再啟動主機的服務。
  筆記、圖片、分享設定與管理密碼都會帶過去；分享連結的網域與路徑會變成主機的，需要重新發給讀者

## 5. 從 HackMD 搬家的建議流程

1. 到 HackMD「設定 → API」建立 API Token
2. 在 LocalMD 按「匯入 → HackMD API（全部筆記）」，貼上 Token、讀取清單、全選、匯入（保持勾選「把圖片下載到本機」）
3. 用資料夾整理筆記；原本的書本筆記直接按「書本模式」確認章節連結都正常
4. 之後可定期重複步驟 2 —— 已匯入的筆記只會更新，不會重複

> HackMD API 有流量限制，筆記很多時匯入會花幾分鐘；匯入在背景執行，畫面會顯示進度。
> Token 只在該次匯入使用，不會寫入資料庫。

## 6. 專案結構

```
app.py            Flask 主程式（頁面、API、權限、分享）
importer.py       匯入：檔案 / 網址 / HackMD API、遠端圖片本機化
serve.py          正式環境啟動（Waitress）
templates/        頁面樣板
static/js/        render.js（HackMD 語法解譯）、app.js（管理介面）、view.js（瀏覽／書本模式）
static/vendor/    已打包好的前端函式庫（markdown-it、CodeMirror、KaTeX、highlight.js、mermaid、viz.js）
frontend/         重新打包函式庫用（平常不需要；升級時執行 npm install && npm run build）
deploy/           IIS 站台設定與安裝指令碼
```
