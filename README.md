# 五分聽 FiveListen

> **每天 5 分鐘，用耳朵把高中 6,000 單字記進直覺。**
> 預留正式網址：`https://five-listen.fiveinc.studio`

**五分聽（FiveListen）** 是一個**非營利、開源、手機優先（PWA）**的高中英文詞彙英聽練習工具。完整收錄大考中心《高中英文參考詞彙表（111 學年度起適用）》全 6 級 **5,862 個詞條**（含 10 大類官方附錄），補齊台灣繁體中文釋義、IPA 音標與生活雙語短句，協助學習者從「看字背中文」進階到「聽音即反應」。

---

## 核心功能

1. **盲聽四選一（Blind Listening）**：先自動播音、隱藏英文拼字，逼大腦建立「聲音 → 語意」直覺；支援 0.75x 慢速重播、詞性／字首提示、鍵盤快捷鍵（`1–4` 選答、`Space` 重播、`Enter` 下一題）。
2. **短句語境聽解（Context Listening）**：播放自然生活例句並挖空目標單字，優先搭配首字母與詞性相近的辨音干擾項，專練連音、弱讀與 `v./n.` 重音換位詞。
3. **通勤磨耳朵（Commute Audio Loop）**：免看螢幕自動連播（支援三種節奏模板：`英→停1.5秒回想→例句→中→英` 等）、睡眠定時器（5 / 10 / 15 / 30 分鐘）與手機鎖屏 **Media Session API** 線控。
4. **遺忘曲線排程（SM-2 SRS）＋ 錯題本**：依每次聽辨流暢度與重播次數自動排定下次複習時間，答錯自動進錯題本、連續聽對兩次自動移出；學習進度純存本機，支援 **JSON 匯出／匯入備份**。
5. **三種高對比視覺主題**：日間宣紙、夜間護眼、電子紙（e-ink 零動畫高反差）一鍵切換。

---

## 資料統計（111 學年度起適用完整解析）

| 級別 | 詞條數 | 繁中釋義 | 自然雙語例句 | `v./n.` 雙詞性 | 說明 |
|---|---:|---:|---:|---:|---|
| Level 1 | 977 | 977 (100%) | 972 (99.5%) | 288 | 基礎聽力直覺核心 |
| Level 2 | 975 | 975 (100%) | 950 (97.4%) | 243 | 國中進階～高一 |
| Level 3 | 980 | 980 (100%) | 916 (93.5%) | 231 | 大考英聽高頻主力 |
| Level 4 | 976 | 976 (100%) | 829 (84.9%) | 171 | **大考英聽主力上限（L1–L4 共 3,908 條）** |
| Level 5 | 975 | 975 (100%) | 680 (69.7%) | 188 | 學測進階詞彙 |
| Level 6 | 979 | 979 (100%) | 543 (55.5%) | 165 | 高階聽讀詞彙 |
| **合計** | **5,862** | **5,862 (100%)** | **4,890 (83.4%)** | **1,286** | 另含 10 大類官方附錄 |

---

## 本機執行與驗證

零前端建置依賴（純 HTML / CSS / ES Modules）：

```bash
# 啟動本機預覽伺服器（http://localhost:4173）
npm run dev

# 執行資料完整性檢查、單元測試與前端語法檢查
npm run check
```

---

## 語音引擎架構與預錄真人神經語音（Cloudflare R2）

前端 [`AudioEngine`](public/js/audio-engine.js) 會自動偵測 `https://five-listen-audio.fiveinc.studio/manifest.json`：
- **啟用預錄 MP3（推薦，iPhone 靜音模式／LINE／Android 全裝置 100% 有聲）**：
  1. 在 Cloudflare R2 建立 Bucket（例如 `five-listen-audio`）。
  2. 在該 Bucket 的 **Settings → Public access → Custom Domains** 綁定一層子網域 **`five-listen-audio.fiveinc.studio`**（注意：使用一層子網域可直接免費套用 Cloudflare Universal SSL），並在 `fiveinc.studio` 的 Workers Routes 確認 `five-listen-audio.fiveinc.studio/*` 設為 **`None`**。
  3. 從本專案獨立語音分支 **`audio-packs`**（不影響 `main` 體積）下載全 6 級美音＋英音壓縮檔並執行一鍵上傳腳本：
     ```bash
     git clone --depth 1 --branch audio-packs https://github.com/FiveInc-Inc/five-listen.git ./audio_dl
     mkdir -p ./audio_dist
     for f in ./audio_dl/audio-*.tar.gz; do tar -xzf "$f" -C ./audio_dist; done
     cp ./audio_dl/manifest.json ./audio_dist/manifest.json
     ./scripts/upload_audio_r2.sh ./audio_dist r2:five-listen-audio
     ```
  4. 上傳完成後**無需重新部署 Pages**，全站會自動切換為微軟神經語音真人 MP3。
- **未上傳前**：自動退回瀏覽器內建 Web Speech API。

---

## 跨裝置匿名雲端同步（獨立 D1，免帳號免個資）

專案內建 Cloudflare Pages Function [`functions/api/sync.js`](functions/api/sync.js) 與 Migration [`migrations/0001_sync_profiles.sql`](migrations/0001_sync_profiles.sql)：
1. 在 Cloudflare **Storage & Databases → D1 SQL Database** 建立一顆專屬獨立庫（例如 `five-listen-d1`，切勿與五分墨主站共用）。
2. 在該 D1 的 **Console** 貼上執行 [`migrations/0001_sync_profiles.sql`](migrations/0001_sync_profiles.sql)。
3. 在 `five-listen` Pages 專案 → **Settings → Bindings → Add → D1 database**：
   - **Variable name**：`DB`
   - **D1 database**：選 `five-listen-d1`
4. 存檔後重整網站，即可在「詞庫 → ☁️ 跨裝置雲端同步」產生匿名同步碼（例如 `FL-7K9M-2P4X-8Q3R`），手機與電腦輸入同一組碼即可自動無損雙向合併進度。

---

## 部署至 `five-listen.fiveinc.studio`（Cloudflare Pages）

1. 於 Cloudflare Pages 建立專案並連結 `FiveInc-Inc/five-listen`。
2. Build command 留空，Build output directory 填 **`public`**。
3. 於 Custom domains 綁定已保留的 **`five-listen.fiveinc.studio`**，並在 `fiveinc.studio` 的 Workers Routes 設定 `five-listen.fiveinc.studio/*` → **`None`**。

---

## 著作權與資料來源聲明（非營利使用）

- **詞彙分級表**：依據財團法人大學入學考試中心基金會《高中英文參考詞彙表（111 學年度起適用）》。原詞彙表著作權屬大考中心基金會所有，**僅供非營利目的使用，轉載註明出處**；若欲作營利使用，應事前經大考中心書面授權。
- **音標與繁體中文釋義**：參考自 [ECDICT](https://github.com/skywind3000/ECDICT)（Copyright (c) 2025 Linwei / `skywind3000`，MIT License），並經 [OpenCC](https://github.com/BYVoid/OpenCC)（Apache-2.0，`s2twp`）轉換為台灣繁體中文與精煉。
- **自然雙語例句**：參考自 [Tatoeba Project](https://tatoeba.org/)（[CC BY 2.0 FR](https://creativecommons.org/licenses/by/2.0/fr/)）。
- **第三方完整授權條文**：見 [`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md)。
- **本專案程式碼**：採 MIT License 開源釋出（見 [`LICENSE`](LICENSE)）。
