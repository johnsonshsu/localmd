---
title: LocalMD 進階教學：功能、安裝、IIS 部署與使用範例
tags: LocalMD, IIS, Flask, HackMD, 教學
---
# LocalMD 進階教學：功能、安裝、IIS 部署與使用範例

1\. 簡介
===

1.1 LocalMD 是什麼
---

LocalMD 是一套**自架的 HackMD 風格筆記系統**。你可以把教學筆記放在自己的主機上，用資料夾分類、用 HackMD 的 Markdown 語法撰寫、從 HackMD 一次匯入全部筆記，再用連結（可加密碼）分享給學生或同事。

它的後端是 Python（Flask + Waitress + SQLite），正式環境由 Windows 的 IIS 當作「入口」反向代理到後端。前端用到的函式庫（markdown-it、CodeMirror、KaTeX、highlight.js、mermaid、viz.js）全部已經打包在專案裡，**不依賴任何外部 CDN**，所以就算 HackMD 或外部網路中斷，教學內容仍然讀得到。

> 名詞小解釋：**反向代理**就像公司總機，外部訪客只打總機（IIS），總機再把電話轉給真正處理事情的人（Python 後端）。

---

1.2 整體架構與設計理由
---

整個系統由三層組成，每一層只做一件事：

| 層級 | 元件 | 負責的事 |
| --- | --- | --- |
| 入口 | IIS + URL Rewrite + ARR | 對外提供網址、HTTPS 憑證、把請求轉送到後端 |
| 應用程式 | Waitress + Flask（`serve.py`、`app.py`） | 頁面、API、登入、分享、匯入 |
| 資料 | SQLite（`localmd.db`）與 `uploads\` 資料夾 | 筆記、版本紀錄、分享設定、圖片 |

**為什麼要這樣設計？**

- Python 後端只監聽 `127.0.0.1`，外部根本連不到它，攻擊面只剩 IIS 這一個入口。
- IIS 的實體目錄（`deploy\iis-site`）刻意只放一個 `web.config`，與程式碼、資料庫分開，IIS 就不可能把原始碼或資料庫當成靜態檔送出去。
- 後端是一個常駐的 Python 程序（由「工作排程器」啟動），而不是 IIS 的應用程式集區，所以不需要安裝 IIS 的 Python 擴充，升級 Python 也不影響 IIS。

---

>[!Warning] 💡 **重點提示**
>
>---
> 記住這個觀念就能看懂後面的部署：**IIS 只負責轉送，真正的程式是一個叫 `LocalMD` 的排程工作。**
> 網站打不開時，先分辨是「IIS 沒轉對」還是「後端沒在跑」。

---

2\. 功能詳解
===

2.1 資料夾與編輯器
---

- **資料夾分類**：支援多層資料夾，筆記與資料夾都能拖曳移動。刪除資料夾時，裡面的內容會移到上一層，不會遺失。
- **編輯器**：使用 CodeMirror，有「編輯／雙欄／預覽」三種模式，會自動儲存，並提供工具列與快捷鍵（`Ctrl+S` 儲存、`Ctrl+B` 粗體、`Ctrl+I` 斜體、`Ctrl+K` 連結）。
- **圖片存本機**：貼上、拖曳或按工具列上傳的圖片，會存到資料目錄的 `uploads\年月\`。
- **其他**：全文搜尋、標籤、深色模式、手機版面。

---

2.2 閱讀模式與筆記代號
---

LocalMD 的特色是每篇筆記有**固定的一種閱讀模式**，由擁有者在編輯器工具列的下拉選單設定，閱讀頁與分享頁都照這個設定顯示，讀者無法自行切換。

| 模式 | 呈現方式 | 適合 |
| --- | --- | --- |
| 瀏覽模式 | 乾淨的閱讀頁，左側固定顯示本頁目錄，內容隨視窗寬度伸縮 | 單篇教學文章 |
| 書本模式 | 把筆記中「連到其他筆記的連結」當成章節目錄，左側目錄、右側內容，含上一篇／下一篇 | 多篇串成的課程、手冊 |

### 2.2.1 筆記代號

每篇筆記可以設定一個**代號**（相當於 HackMD 網址的最後一段）。書本目錄裡，下列任一種寫法的連結，都會在書本右側開啟對應的筆記：

- `https://你的網址/localmd/代號`
- `https://hackmd.io/@帳號/代號`
- `/n/代號`

代號在所有筆記中不可重複（由資料庫強制）。編輯預覽中，還沒對應到筆記的連結會以紅色波浪底線加上 ⚠ 標示，方便你補漏。

### 2.2.2 資料夾一鍵變書本

在資料夾的選單選擇「產生書本目錄」，系統會替該資料夾（含子資料夾）裡的每篇筆記產生一份目錄筆記，並自動設為書本模式。子資料夾會變成目錄中的小標題。

---

2.3 分享與安全
---

每篇筆記可設定三種分享模式：

| 模式 | 說明 |
| --- | --- |
| 不分享 | 只有登入的擁有者看得到 |
| 知道連結即可看 | 任何拿到連結的人都能閱讀 |
| 需要密碼 | 讀者要輸入分享密碼（至少 4 個字元） |

重點行為：

- 有設定代號的筆記，分享連結是好記的 `…/v/代號`；沒有代號才使用亂碼連結 `…/s/亂碼`。
- 可以「重新產生連結」，讓舊連結立即失效。
- 密碼錯誤 5 次會鎖定 5 分鐘，登入頁也是同樣的規則。
- 受密碼保護的筆記，在解鎖前連標題都不會洩漏（只會顯示「受保護的筆記」）。
- 分享頁不提供列印與下載；列印／另存 PDF、下載 `.md`、ZIP 備份都只有登入的擁有者能用。

---

2.4 支援的 HackMD 語法
---

LocalMD 會解譯大部分常用的 HackMD 語法：

| 類別 | 語法範例 |
| --- | --- |
| 基本 | 表格、待辦清單 `- [ ]`、註腳 `[^1]`、定義清單、縮寫 |
| 行內樣式 | `==螢光==`、`++底線++`、`H~2~O`、`19^th^`、表情符號 `:smile:` |
| 提示區塊 | `:::info`、`:::success`、`:::warning`、`:::danger`、`:::spoiler 標題` |
| 引用式提示 | `> [!Note] 標題`，支援 Note、Tip、Important、Warning、Caution |
| 程式碼 | 語法上色、行號 `python=`、起始行號 `js=101`、自動換行 `js!` |
| 數學與圖表 | KaTeX `$E=mc^2$`、`mermaid`、`graphviz`、`csvpreview` |
| 嵌入 | `{%youtube ID %}`、`{%vimeo ID %}`、`{%pdf 網址 %}`、`{%preview 網址 %}` |
| 其他 | `[TOC]`、圖片尺寸 `=300x200`、YAML 前置資料、HTML（會經過消毒） |

**尚未支援**的有 `sequence`、`flow`、`abc`、`plantuml`、`vega`、`fretboard` 與簡報模式，這些會顯示成一般程式碼區塊。流程圖建議改寫成 `mermaid`。

另外，`{%preview 網址 %}` 的網頁標題與摘要是**儲存筆記時由伺服器抓取並快取**的，抓不到就顯示網址本身。

---

2.5 匯入 HackMD
---

有三種匯入方式：

1. 上傳 `.md` 檔或 HackMD 匯出的 ZIP。
2. 貼上公開筆記的網址。
3. 使用 HackMD API Token，一次匯入全部筆記（含私人與團隊筆記）。

匯入時的細節：

- 匯入的筆記會記住它在 HackMD 的 ID。筆記裡指向 `https://hackmd.io/...` 的連結，只要目標筆記也已匯入，閱讀時就會自動改連到本機版本，所以 **HackMD 上的「書本」匯入後不必修改就能用書本模式閱讀**。
- 同一篇筆記重複匯入是「更新」而不是產生重複，舊內容會保留在版本紀錄。
- 可勾選「把圖片下載到本機」，把 HackMD、imgur 等遠端圖片一併存進 `uploads\`。
- Token 只在該次匯入使用，不會寫入資料庫。

---

2.6 版本、垃圾桶與備份
---

- **版本紀錄**：每次儲存會自動保留舊版，可隨時還原。
- **垃圾桶**：刪除的筆記先進垃圾桶，可還原。
- **ZIP 完整備份**：側邊欄的「備份」會下載 ZIP，內含依資料夾排列的 `.md` 檔與全部圖片，任何 Markdown 工具都能開啟。

---

3\. 安裝與快速試用
===

3.1 系統需求
---

- Windows，並安裝 **Python 3.10 以上**（安裝時勾選 Add to PATH）。
- 依賴套件只有三個，列在 `requirements.txt`：Flask、Waitress、requests。
- 第一次安裝需要能連上 PyPI；安裝完成後就不再需要外網。

---

3.2 啟動方式
---

專案附了 `start.bat`。它會在第一次執行時自動建立 `.venv` 虛擬環境並安裝套件，之後直接啟動 `serve.py`。

:::success
#### `終端機指令：快速啟動 LocalMD`

```powershell!
cd D:\claude\claudedemo\localmd
.\start.bat
```
:::

終端機會顯示 `LocalMD listening on http://127.0.0.1:5080/`。用瀏覽器開啟 <http://localhost:5080>，第一次會要求設定管理密碼，設定後即可登入。

---

3.3 serve.py 參數
---

`start.bat` 後面的參數會原封不動交給 `serve.py`。所有參數也都有對應的環境變數：

| 參數 | 環境變數 | 預設值 | 說明 |
| --- | --- | --- | --- |
| `--host` | `LOCALMD_HOST` | `127.0.0.1` | 監聽位址，正式環境維持預設即可 |
| `--port` | `LOCALMD_PORT` | `5080` | 監聽連接埠 |
| `--data` | `LOCALMD_DATA` | 程式旁的 `data` | 資料目錄（資料庫與圖片） |
| `--prefix` | `LOCALMD_PREFIX` | 空 | 掛在虛擬目錄時的路徑，例如 `/localmd` |
| `--https` | `LOCALMD_HTTPS=1` | 關閉 | 登入 Cookie 標記為 Secure |

:::success
#### `終端機指令：以自訂資料目錄與連接埠啟動`

```powershell!
.\start.bat --port 5081 --data D:\LocalMD-data
```
:::

`--prefix` 與 `--https` 會在下一章的 IIS 部署用到。登入狀態是 Cookie 型的，有效期 30 天；當你用虛擬目錄部署時，Cookie 的路徑也會自動限定在該目錄底下，不會影響同一網站的其他應用程式。

---

4\. 部署到 IIS
===

4.1 運作原理
---

請求的完整路徑如下：

`瀏覽器 → IIS（URL Rewrite 規則）→ ARR 反向代理 → Waitress（127.0.0.1:5080）→ Flask`

- **URL Rewrite**：IIS 的重寫模組。當規則的目標網址帶有 `http://` 開頭時，請求會交給 ARR 處理。
- **ARR（Application Request Routing）**：真正把請求轉送出去的模組。它的 Proxy 功能預設是關閉的，需要在伺服器層級手動啟用。
- **Waitress 的 `url_prefix`**：設定 WSGI 的 `SCRIPT_NAME`，讓後端知道自己被掛在 `/localmd` 底下，產生的連結才會帶正確的前綴。

---

4.2 前置需求
---

兩種部署方式的需求相同：

- 已啟用 IIS（Windows 功能中的 Internet Information Services）。
- 安裝 IIS 模組 **URL Rewrite** 與 **Application Request Routing（ARR）**。
- Python 3.10 以上，並選擇**為所有使用者安裝**，因為背景服務是以 SYSTEM 身分執行，看不到只裝在個人帳號底下的 Python。
- 安裝當下主機要能連上 PyPI。

---

>[!Warning] 💡 **重點提示**
>
>---
> 指令碼一開始就會檢查 `appcmd.exe`、URL Rewrite 與 ARR 是否存在，缺任何一個就直接中止並告訴你缺什麼。
> 所以遇到錯誤訊息先照字面補裝模組，不用懷疑指令碼本身。

---

4.3 方式一：獨立站台（開發機、內部測試）
---

以**系統管理員身分**開啟 PowerShell：

:::success
#### `終端機指令：安裝成獨立站台`

```powershell!
powershell -ExecutionPolicy Bypass -File D:\claude\claudedemo\localmd\deploy\install-iis.ps1
```
:::

完成後開啟 <http://localhost:8080>。可加 `-SitePort 80` 更改站台連接埠，加 `-OpenFirewall` 開放區域網路連線（只有獨立站台模式會建立防火牆規則）。

---

4.4 方式二：虛擬目錄（正式主機）
---

這種方式把 LocalMD 掛在既有網站底下，網址形如 `https://www.example.com/localmd/`。

### 4.4.1 複製程式到主機

把整個 `localmd` 資料夾複製到主機，例如 `D:\WebApps\localmd`，並注意：

- **不要放在既有網站的實體目錄（如 `wwwroot`）底下**，否則上層網站可能把原始碼與資料庫當靜態檔送出去。
- **不要複製** `.venv`（綁定原電腦，指令碼會自動重建）、`frontend\node_modules`、`__pycache__`。
- `data` 資料夾：要帶走開發機的筆記就複製，想從空白開始就不要帶。

### 4.4.2 查出既有站台名稱

:::success
#### `終端機指令：列出 IIS 站台`

```powershell!
& "$env:windir\System32\inetsrv\appcmd.exe" list site
```
:::

輸出類似 `SITE "Default Web Site" (id:1,bindings:...)`，引號裡的文字就是站台名稱。

### 4.4.3 執行安裝指令碼

:::success
#### `終端機指令：安裝成虛擬目錄 /localmd`

```powershell!
cd D:\WebApps\localmd\deploy
powershell -ExecutionPolicy Bypass -File .\install-iis.ps1 -VirtualPath localmd -ParentSite "Default Web Site" -Https -DataDir D:\LocalMD-data
```
:::

| 參數 | 說明 |
| --- | --- |
| `-VirtualPath localmd` | 虛擬目錄名稱，決定網址是 `/localmd` |
| `-ParentSite "…"` | 上一步查到的站台名稱（使用虛擬目錄時必填） |
| `-Https` | 網站只走 HTTPS 時加上，登入 Cookie 會標記 Secure |
| `-DataDir` | 資料庫與圖片的位置，建議放在有備份的磁碟 |
| `-AppPort 5080` | 後端本機連接埠，被佔用時才需要改 |

---

>[!Warning] 💡 **重點提示**
>
>---
> `-Https` 只在**網站完全不允許 HTTP** 時才加。
> Secure Cookie 在 HTTP 連線下不會被瀏覽器送出，若網站同時開放 HTTP 又加了這個參數，會變成永遠無法登入。

---

### 4.4.4 立刻設定管理密碼

開啟 `https://你的網域/localmd/`。如果資料是空白的，**第一個連進來的人可以設定管理密碼**，所以安裝完請馬上設定。若 `data` 是從開發機複製來的，則沿用原本的密碼。

### 4.4.5 驗證

- 登入後新增一篇筆記、貼上一張圖片，確認圖片正常顯示。
- 把筆記設為分享，用無痕視窗開啟連結，網址應為 `https://你的網域/localmd/s/…`。
- 重開機後再開一次網站，確認服務有自動啟動。

---

4.5 安裝指令碼做了什麼
---

了解指令碼的步驟，出問題時才知道從哪裡查。`install-iis.ps1` 依序做這些事：

1. **檢查環境**：確認是系統管理員、IIS、URL Rewrite、ARR 都存在，且 `-ParentSite` 指定的站台確實存在。
2. **重建 Python 虛擬環境**：若 `.venv` 不能匯入 flask、waitress、requests（例如從別台電腦複製來的），就刪掉重建並安裝 `requirements.txt`。
3. **啟用 ARR Proxy**：只開啟伺服器層級的 Proxy 開關，不更動其他選項，以免影響同機的其他站台。
4. **改寫 `web.config` 的轉送目標**：虛擬目錄會變成 `http://127.0.0.1:5080/localmd/{R:1}`。
5. **建立 IIS 站台或應用程式**：實體路徑指向 `deploy\iis-site`；已存在就更新，所以重複執行是安全的。
6. **註冊排程工作 `LocalMD`**：開機時以 SYSTEM 身分執行 `serve.py`，失敗時每分鐘重試，執行時間不設上限。
7. **健康檢查**：請求後端的 `/login`，成功會顯示綠色訊息，失敗則提示去檢查排程工作。

---

4.6 解析 web.config
---

`deploy\iis-site\web.config` 只有短短幾個設定，但每一段都有理由：

:::success
#### `程式碼範例：LocalMD 的 web.config（節錄）`

```xml=
<rewrite>
  <rules>
    <clear />
    <rule name="LocalMD reverse proxy" stopProcessing="true">
      <match url="(.*)" />
      <action type="Rewrite" url="http://127.0.0.1:5080/{R:1}" />
    </rule>
  </rules>
</rewrite>
<security>
  <requestFiltering>
    <requestLimits maxAllowedContentLength="314572800" />
  </requestFiltering>
</security>
<httpErrors existingResponse="PassThrough" />
```
:::

- `<clear />`：清掉上層網站繼承下來的重寫規則，避免上層規則攔截 `/localmd` 的請求。
- `match url="(.*)"` 與 `{R:1}`：把整段路徑原封不動帶到後端。
- `maxAllowedContentLength`：允許最大 300 MB 的上傳（匯入 ZIP、圖片），與 `serve.py` 的 `max_request_body_size` 是同一個數字。
- `existingResponse="PassThrough"`：後端回傳的錯誤頁直接傳給瀏覽器，不被 IIS 的預設錯誤頁蓋掉。

---

>[!Warning] 💡 **重點提示**
>
>---
> 使用虛擬目錄時，**路徑前綴必須三處一致**：IIS 應用程式路徑 `/localmd`、`web.config` 轉送網址裡的 `/localmd/`、`serve.py` 的 `--prefix /localmd`。
> 指令碼會一次設好；手動調整時三處都要改，少一處就會出現找不到頁面或連結錯誤。

---

4.7 手動安裝（不使用指令碼）
---

1. 開啟 IIS 管理員 → 伺服器節點 → Application Request Routing Cache → Server Proxy Settings，勾選 **Enable proxy**。
2. 在既有站台新增應用程式，別名 `localmd`，實體路徑選 `deploy\iis-site`。
3. 編輯 `deploy\iis-site\web.config`，把轉送網址改成 `http://127.0.0.1:5080/localmd/{R:1}`。
4. 建立虛擬環境並安裝套件：

:::success
#### `終端機指令：建立虛擬環境並安裝套件`

```powershell!
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
```
:::

5. 用工作排程器建立工作：觸發條件選「系統啟動時」、帳戶選 SYSTEM，執行下列指令：

:::success
#### `終端機指令：排程工作要執行的指令`

```powershell!
.venv\Scripts\python.exe serve.py --port 5080 --prefix /localmd --https --data D:\LocalMD-data
```
:::

---

4.8 更新程式
---

把新版檔案複製到主機覆蓋，但**不要覆蓋 `data` 與 `deploy\iis-site\web.config`**（後者已被指令碼改成你的前綴與連接埠）。接著以系統管理員身分重新啟動服務：

:::success
#### `終端機指令：重新啟動 LocalMD 服務`

```powershell!
Stop-ScheduledTask -TaskName LocalMD; Start-ScheduledTask -TaskName LocalMD
```
:::

只修改 `static` 底下的 CSS 或 JS 時不必重啟，瀏覽器按 `Ctrl+F5` 即可。

---

4.9 疑難排解
---

| 症狀 | 常見原因與處理 |
| --- | --- |
| HTTP 500.19 | 上層網站鎖定了某個設定區段，錯誤頁會指出是哪一段。最常見的是 `requestFiltering`，把 `web.config` 裡的 `<security>` 區段刪除即可（上傳上限會回到 IIS 預設的 30 MB） |
| HTTP 502.3 | IIS 連不到後端。到工作排程器確認 `LocalMD` 正在執行，並在主機上測試 `http://127.0.0.1:5080/localmd/login` |
| HTTP 404.4 | ARR 的 Proxy 沒有啟用 |
| 加了 `-Https` 卻登不進去 | 網站其實也允許 HTTP；重新執行指令碼且不要加 `-Https` |
| 上層網站有自訂驗證或強制轉址 | 可能攔截 `/localmd`，需在上層設定中排除該路徑 |

:::success
#### `終端機指令：在主機上直接測試後端`

```powershell!
Invoke-WebRequest http://127.0.0.1:5080/localmd/login -UseBasicParsing
```
:::

這個指令回傳 `StatusCode : 200` 代表後端正常，問題出在 IIS 這一層；若連這個都失敗，就是排程工作沒有在跑。

---

5\. 使用範例教學
===

5.1 範例一：寫第一篇筆記並分享
---

1. 登入後按「＋ 新增筆記」，在編輯器貼上下面的內容。

:::success
#### `程式碼範例：第一篇筆記的內容`

````markdown=
---
title: Python 入門
tags: Python, 教學
---

# Python 入門

:::info
這是我的第一篇 LocalMD 筆記。
:::

```python=
print("Hello LocalMD")
```
````
:::

2. 切換到「雙欄」模式，右側會即時顯示提示區塊與有行號的程式碼。
3. 按工具列的「分享」，選擇「需要密碼」，設定至少 4 個字元的密碼。
4. 按「開啟閱讀頁」或複製分享連結，用無痕視窗開啟，會先看到密碼輸入畫面，標題顯示為「受保護的筆記」。

輸入正確密碼後才會看到內容。

---

5.2 範例二：把一個資料夾變成書本
---

假設你有「Python 課程」資料夾，裡面有三篇筆記。

1. 在資料夾的選單選擇「產生書本目錄」。
2. 系統產生一篇目錄筆記，內容像下面這樣，並已自動設為書本模式：

:::success
#### `程式碼範例：自動產生的書本目錄`

```markdown=
# Python 課程

- [變數與型別](/n/a1b2c3)
- [流程控制](/n/d4e5f6)
- [函式](/n/g7h8i9)
```
:::

3. 開啟該筆記的閱讀頁，左側是章節目錄、右側是內容，底部有上一篇／下一篇。

之後想換章節順序，直接在目錄筆記裡調整清單順序即可。若想用好記的網址，替每篇筆記設定代號，目錄就能改寫成 `/n/代號` 的形式。

---

5.3 範例三：從 HackMD 搬家
---

1. 到 HackMD 的「設定 → API」建立 API Token。
2. 在 LocalMD 按「匯入 → HackMD API（全部筆記）」，貼上 Token，讀取清單、全選、開始匯入，並保持勾選「把圖片下載到本機」。
3. 匯入在背景執行，畫面會顯示進度；筆記很多時因為 HackMD API 有流量限制，可能要花幾分鐘。
4. 用資料夾整理筆記，並對原本的書本筆記按「書本模式」確認章節連結都正常。
5. 之後可以定期重複步驟 2，已匯入的筆記只會更新，不會重複。

---

5.4 範例四：備份與搬到正式主機
---

所有資料都在資料目錄，結構如下：

:::success
#### `程式碼範例：資料目錄結構`

```text=
data\
  localmd.db        所有筆記、資料夾、版本紀錄、分享設定
  uploads\202611\   上傳與匯入的圖片
```
:::

- **完整備份**：複製整個資料目錄，建議排程複製到另一顆磁碟或 NAS。
- **可攜備份**：側邊欄的「備份」下載 ZIP，用任何 Markdown 工具都能開。
- **開發機搬到正式主機**：先停止開發機的服務，把資料目錄整個複製到主機的 `-DataDir` 位置，再啟動主機服務。

筆記內容在資料庫裡存的是 `/uploads/…`、`/n/…` 這種不含前綴的路徑，顯示時才補上 `/localmd`，所以同一份資料可以在「根目錄的開發機」與「虛擬目錄的主機」之間直接搬移。分享連結的網域會改變，需要重新發給讀者。

---

6\. 安全與維運建議
===

6.1 安全檢查清單
---

- 正式主機一律使用 HTTPS，並在安裝時加上 `-Https`。
- 管理密碼要夠長；分享給學生時至少使用「知道連結」模式，內容敏感就用「需要密碼」。
- 後端只監聽 `127.0.0.1`，不需要為 5080 開防火牆。
- 資料目錄放在有備份的磁碟，並定期測試還原。

---

6.2 忘記管理密碼
---

先停止服務，再到程式資料夾執行下面的指令。資料目錄不是預設位置時，要把 `data/localmd.db` 換成實際路徑：

:::success
#### `終端機指令：清除管理密碼`

```powershell!
.venv\Scripts\python.exe -c "import sqlite3;c=sqlite3.connect('data/localmd.db');c.execute(\"delete from settings where key='admin_pw'\");c.commit()"
```
:::

再開啟網站就會重新要求設定管理密碼，筆記不受影響。

---

>[!Warning] 💡 **重點提示**
>
>---
> 這個動作等於「重置管理員」，任何能在主機上執行指令的人都做得到，所以務必限制誰能登入這台主機。

---

7\. 總結與延伸資源
===

7.1 總結
---

- LocalMD 把 HackMD 風格的筆記搬到自己的主機：**資料自己掌握、不依賴外部 CDN**。
- 部署的關鍵是三層分工：IIS 負責入口、Waitress 負責執行、SQLite 與資料夾負責資料。
- 虛擬目錄部署務必記得**前綴三處一致**，網站打不開時先分辨是 IIS 還是後端的問題。
- 備份只要複製資料目錄，搬家也只是複製目錄。

---

7.2 延伸資源
---

- [Reverse Proxy with URL Rewrite v2 and Application Request Routing（Microsoft Learn）](https://learn.microsoft.com/en-us/iis/extensions/url-rewrite-module/reverse-proxy-with-url-rewrite-v2-and-application-request-routing)
- [Setup IIS with URL Rewrite as a reverse proxy for real world apps（Microsoft）](https://learn.microsoft.com/en-us/archive/blogs/friis/setup-iis-with-url-rewrite-as-a-reverse-proxy-for-real-world-apps)
- [Using Behind a Reverse Proxy（Waitress 文件）](https://docs.pylonsproject.org/projects/waitress/en/latest/reverse-proxy.html)
- [Arguments to waitress.serve（Waitress 文件）](https://waitress.readthedocs.io/en/stable/arguments.html)
- [Deploying to Production：Waitress（Flask 文件）](https://flask.palletsprojects.com/en/stable/deploying/waitress/)
- 專案內檔案：`README.md`、`deploy\install-iis.ps1`、`deploy\iis-site\web.config`、`serve.py`
