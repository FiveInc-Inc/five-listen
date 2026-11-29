# 五分聽 FiveListen — 全站畫面編碼對照表（Screen Codes）

> 單一事實來源（程式端）：`public/js/screen-code.js`（對外 API：`window.FiveListenScreen`）。
> 只要報出畫面編碼（例如 `FL-BLIND-02`、`FL-CTX-01`、`FLM-WORD`），即可直接對照定位畫面與元件。
> 命名採用 `FL-*`（主畫面與子狀態）與 `FLM-*`（彈窗與覆蓋層），與五分墨主站（`F-*` / `P-*` / `S-*` / `M-*` / `W-*` / `A-*`）完全區隔不撞碼。

## 使用方式（Debug Mode 網址參數）

在網址加上查詢參數即可啟用（與五分墨操作方式完全一致）：

| 參數 | 效果 |
|---|---|
| `?debug=1` 或 `?screen=1`（也支援 `?sc=1`、`?screen_code=1`、`?debug`、`?screen`） | 開啟角落畫面編碼浮標，即時顯示目前畫面編碼、名稱、開啟中彈窗以及目前語音引擎／D1 同步狀態，同步輸出 `console.info('[SCREEN]', ...)`；重整頁面自動保留狀態。 |
| `?debug=list` 或 `?screen=list`（也支援 `=all`） | 開啟浮標並直接展開「五分聽全站畫面編碼對照表」（可搜尋、單列複製、全部複製 Markdown、列印）。 |
| `?debug=print` 或 `?screen=print` | 展開對照表並觸發列印。 |
| `?debug=0` 或 `?screen=0`（或點浮標 `✕`） | 關閉 Debug Mode 並清除暫存狀態與網址參數。 |

範例：
- `https://five-listen.fiveinc.studio/?debug=1`
- `https://five-listen.fiveinc.studio/?debug=list`
- `https://five-listen.fiveinc.studio/?debug=0`

浮標操作（支援宣紙／夜間／電子紙三主題，手機友善）：
- **點編碼與名稱**：一鍵複製（例如 `[FL-BLIND-02] 盲聽四選一｜揭曉與詳解 (MP3/US · D1)`）
- **`📋`**：開啟完整畫面編碼對照表
- **`↗`**：循環切換四個角落位置（左下 → 左上 → 右上 → 右下），避免擋住按鈕
- **`✕`**：關閉並清除參數

---

## 完整對照表（22 項）

### 主畫面與子狀態（`FL-*`）

| 編碼 | 畫面名稱 | 對應位置／狀態 |
|---|---|---|
| `FL-HOME` | 今日首頁｜五分鐘總覽 | `#view-home` |
| `FL-BLIND-01` | 盲聽四選一｜聽音作答中 | `#view-blind`（作答前，隱藏英文拼字） |
| `FL-BLIND-02` | 盲聽四選一｜揭曉與詳解 | `#view-blind`（選答後展開 `#blind-reveal`） |
| `FL-BLIND-03` | 盲聽四選一｜本輪結算與錯題 | `#view-blind`（`#blind-summary`） |
| `FL-BLIND-00` | 盲聽四選一｜空題提示 | `#view-blind`（範圍內無題目） |
| `FL-CTX-01` | 短句語境聽解｜聽句填空作答 | `#view-context`（作答前，目標詞挖空） |
| `FL-CTX-02` | 短句語境聽解｜揭曉與例句詳解 | `#view-context`（選答後展開 `#context-reveal`） |
| `FL-CTX-03` | 短句語境聽解｜本輪結算與錯題 | `#view-context`（`#context-summary`） |
| `FL-CTX-00` | 短句語境聽解｜空題提示 | `#view-context`（範圍內無含例句題目） |
| `FL-COMM-01` | 通勤磨耳朵｜待命與清單設定 | `#view-commute`（未播放／已暫停） |
| `FL-COMM-02` | 通勤磨耳朵｜自動連播進行中 | `#view-commute`（播放中） |
| `FL-LIB-01` | 詞庫探索｜全部／級別詞彙列表 | `#view-library`（`all` 或 `L1–L6`） |
| `FL-LIB-02` | 詞庫探索｜錯題本檢視 | `#view-library`（`mistakes`） |
| `FL-LIB-03` | 詞庫探索｜重音動名 v./n. 專區 | `#view-library`（`stress`） |
| `FL-LIB-04` | 詞庫探索｜已精熟詞彙 | `#view-library`（`mastered`） |

### 彈窗與覆蓋層（`FLM-*`）

開啟時會與底層畫面並列，例如 `FL-LIB-01 / FLM-WORD`：

| 編碼 | 彈窗名稱 | 對應位置／觸發來源 |
|---|---|---|
| `FLM-WORD` | 單字詳情與發音彈窗 | `openWordDetail()` |
| `FLM-LICENSE` | 開源授權與完整版權條款彈窗 | `#btn-open-licenses` 彈窗 |
| `FLM-LINE-SHARE` | LINE 分享連結複製彈窗 | `#btn-share-line` fallback modal |
| `FLM-CONFIRM-SYNC` | 解除跨裝置同步確認視窗 | `#btn-sync-unlink` 確認對話框 |
| `FLM-CONFIRM-RESET` | 清除本機進度確認視窗 | `#btn-reset-progress` 確認對話框 |
| `FLM-DIALOG` | 通用頁內確認／資訊彈窗 | 其他 `openModal()`／`openConfirmModal()` |
| `FLM-INAPP` | LINE／社群內建瀏覽器跳轉橫幅 | `#inapp-banner`（顯示中） |
