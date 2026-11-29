#!/usr/bin/env bash
# 五分聽 FiveListen — 預錄神經語音 MP3 一鍵上傳 Cloudflare R2 腳本
#
# 前置需求：
#   1. 在 Cloudflare R2 建立 Bucket（例如：five-listen-audio）
#   2. 於該 Bucket Settings -> Public access -> Custom Domains 綁定：
#        five-listen-audio.fiveinc.studio
#      （注意：請用一層子網域 five-listen-audio.fiveinc.studio，Cloudflare 免費通用 SSL 可直接簽發 HTTPS）
#   3. 本機安裝 rclone（brew install rclone / apt install rclone）並設定 R2 remote（例如名稱 r2）
#
# 用法：
#   # 1) 從獨立語音分支 audio-packs 下載壓縮檔並解壓到 ./audio_dist
#   git clone --depth 1 --branch audio-packs https://github.com/FiveInc-Inc/five-listen.git ./audio_dl
#   mkdir -p ./audio_dist
#   for f in ./audio_dl/audio-*.tar.gz; do tar -xzf "$f" -C ./audio_dist; done
#   cp ./audio_dl/manifest.json ./audio_dist/manifest.json
#
#   # 2) 高速並行上傳至 Cloudflare R2（帶永久快取標頭，約 2-4 分鐘）
#   ./scripts/upload_audio_r2.sh ./audio_dist r2:five-listen-audio

set -euo pipefail

SRC_DIR="${1:-./audio_dist}"
R2_DEST="${2:-r2:five-listen-audio}"

if [ ! -d "$SRC_DIR" ] || [ ! -f "$SRC_DIR/manifest.json" ]; then
  echo "錯誤：找不到 $SRC_DIR/manifest.json，請先解壓 GitHub Release audio-v1 檔案。" >&2
  exit 1
fi

if ! command -v rclone >/dev/null 2>&1; then
  echo "錯誤：請先安裝 rclone（macOS: brew install rclone；Linux: sudo apt install rclone）" >&2
  exit 1
fi

echo "1/2 上傳 MP3 音檔到 $R2_DEST（Cache-Control: 1 年不可變快取）..."
rclone copy "$SRC_DIR" "$R2_DEST" \
  --exclude "manifest.json" \
  --header-upload "Cache-Control: public, max-age=31536000, immutable" \
  --transfers 32 \
  --checkers 32 \
  --fast-list \
  --progress

echo "2/2 上傳 manifest.json（短快取 5 分鐘，讓前端立即偵測切換成自然語音 MP3）..."
rclone copyto "$SRC_DIR/manifest.json" "$R2_DEST/manifest.json" \
  --header-upload "Cache-Control: public, max-age=300" \
  --header-upload "Content-Type: application/json; charset=utf-8"

echo "完成！前端 https://five-listen.fiveinc.studio 會自動偵測 https://five-listen-audio.fiveinc.studio/manifest.json 並切換為真人語音 MP3。"
