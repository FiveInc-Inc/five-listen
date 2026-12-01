#!/usr/bin/env python3
"""
五分聽 FiveListen — 高品質神經網路語音（Azure AI Speech / Edge TTS）批次產檔工具

將 public/data/level-1..6.json 的所有單字與例句，批次轉為 48kbps 24kHz 自然真人感 MP3：
  - 美音 (us): en-US-AriaNeural
  - 英音 (uk): en-GB-SoniaNeural

預設當環境變數 AZURE_SPEECH_KEY 與 AZURE_SPEECH_REGION 皆存在時，自動使用微軟官方
Azure AI Speech REST API（https://<region>.tts.speech.microsoft.com/cognitiveservices/v1）；
亦可透過 --provider azure|edge 顯式指定。

內建：
  - 斷點續傳（預設跳過已存在且 >256 bytes 的有效 MP3，--force 可強制重產）
  - 429 Retry-After 與指數退避自動重試；401/403 驗證或配額錯誤立即快速中止
  - MP3 檔頭校驗與原子寫入（.mp3.part -> .mp3）
  - 生成完成後寫入 manifest.json（含 version / provider / available）

範例：
  AZURE_SPEECH_KEY=... AZURE_SPEECH_REGION=eastasia python3 scripts/generate_audio.py \
    --provider azure \
    --levels 1 2 3 4 5 6 \
    --accent us uk \
    --out-dir /tmp/fivelisten_audio \
    --base-url "" \
    --version azure-v2 \
    --concurrency 20
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import random
import sys
import time
from pathlib import Path
from xml.sax.saxutils import escape as xml_escape

VOICES = {
    "us": ("en-US", "en-US-AriaNeural"),
    "uk": ("en-GB", "en-GB-SoniaNeural"),
}

AZURE_OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3"


class FatalTTSError(RuntimeError):
    """不可重試的致命錯誤（例如 401 金鑰／區域錯誤、403 配額已滿）。"""


def is_valid_mp3_bytes(data: bytes) -> bool:
    if len(data) <= 256:
        return False
    # 檢查 ID3 標籤或 MPEG 音訊同步幀 (0xFFE0)
    if data[:3] == b"ID3":
        return True
    return data[0] == 0xFF and (data[1] & 0xE0) == 0xE0


def build_ssml(text: str, lang: str, voice: str) -> bytes:
    escaped = xml_escape(text)
    ssml = (
        f"<speak version='1.0' xml:lang='{lang}'>"
        f"<voice xml:lang='{lang}' name='{voice}'>{escaped}</voice>"
        f"</speak>"
    )
    return ssml.encode("utf-8")


async def synthesize_one_azure(
    session,
    endpoint: str,
    api_key: str,
    text: str,
    lang: str,
    voice: str,
    out_path: Path,
    sem: asyncio.Semaphore,
    *,
    force: bool = False,
    retries: int = 8,
    abort_event: asyncio.Event | None = None,
) -> tuple[str, str]:
    if not force and out_path.exists() and out_path.stat().st_size > 256:
        return "skipped", ""

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(".mp3.part")
    ssml_bytes = build_ssml(text, lang, voice)
    headers = {
        "Ocp-Apim-Subscription-Key": api_key,
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": AZURE_OUTPUT_FORMAT,
        "User-Agent": "FiveListen-AzureTTS/2.0",
    }

    last_err = ""
    for attempt in range(retries):
        if abort_event is not None and abort_event.is_set():
            return "failed", "aborted"
        try:
            async with sem:
                if abort_event is not None and abort_event.is_set():
                    return "failed", "aborted"
                async with session.post(endpoint, data=ssml_bytes, headers=headers) as resp:
                    status = resp.status
                    if status == 200:
                        data = await resp.read()
                        if not is_valid_mp3_bytes(data):
                            raise RuntimeError(f"invalid_mp3_payload(len={len(data)})")
                        tmp_path.write_bytes(data)
                        tmp_path.replace(out_path)
                        return "created", ""

                    err_text = (await resp.text())[:240].strip()
                    if status == 401:
                        if abort_event is not None:
                            abort_event.set()
                        raise FatalTTSError(f"Azure Speech 401 Unauthorized（請檢查 AZURE_SPEECH_KEY 與 AZURE_SPEECH_REGION）：{err_text}")
                    if status == 403:
                        if abort_event is not None:
                            abort_event.set()
                        raise FatalTTSError(f"Azure Speech 403 Forbidden（可能已達免費 F0 配額上限或區域停用）：{err_text}")
                    if status == 400:
                        last_err = f"HTTP 400: {err_text}"
                        break  # 單筆輸入錯誤無須重試多次

                    last_err = f"HTTP {status}: {err_text}"
                    retry_after = resp.headers.get("Retry-After")
                    if status == 429 and retry_after:
                        try:
                            wait_s = max(1.0, min(65.0, float(retry_after))) + random.uniform(0.2, 1.0)
                        except ValueError:
                            wait_s = min(60.0, 2.0 * (2**attempt)) + random.uniform(0.2, 1.2)
                    else:
                        wait_s = min(60.0, 1.5 * (2**attempt)) + random.uniform(0.1, 0.8)
            if attempt + 1 < retries:
                await asyncio.sleep(wait_s)
        except FatalTTSError:
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
            raise
        except Exception as exc:
            last_err = str(exc)
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
            if attempt + 1 >= retries:
                return "failed", last_err
            await asyncio.sleep(min(30.0, 1.5 * (2**attempt)) + random.uniform(0.1, 0.6))

    if tmp_path.exists():
        tmp_path.unlink(missing_ok=True)
    return "failed", last_err


async def synthesize_one_edge(
    edge_tts,
    text: str,
    voice: str,
    out_path: Path,
    sem: asyncio.Semaphore,
    *,
    force: bool = False,
    retries: int = 4,
) -> tuple[str, str]:
    if not force and out_path.exists() and out_path.stat().st_size > 256:
        return "skipped", ""

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(".mp3.part")
    last_err = ""

    for attempt in range(retries):
        try:
            async with sem:
                communicate = edge_tts.Communicate(text=text, voice=voice)
                await communicate.save(str(tmp_path))
            if tmp_path.exists() and tmp_path.stat().st_size > 256:
                tmp_path.replace(out_path)
                return "created", ""
            raise RuntimeError("empty audio output")
        except Exception as exc:
            last_err = str(exc)
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
            if attempt + 1 >= retries:
                return "failed", last_err
            await asyncio.sleep(1.2 * (2**attempt))
    return "failed", last_err


async def probe_azure(session, endpoint: str, api_key: str) -> None:
    lang, voice = VOICES["us"]
    ssml = build_ssml("hello", lang, voice)
    headers = {
        "Ocp-Apim-Subscription-Key": api_key,
        "Content-Type": "application/ssml+xml",
        "X-Microsoft-OutputFormat": AZURE_OUTPUT_FORMAT,
        "User-Agent": "FiveListen-AzureTTS/2.0",
    }
    t0 = time.time()
    async with session.post(endpoint, data=ssml, headers=headers) as resp:
        if resp.status != 200:
            err = (await resp.text())[:300].strip()
            diag = {
                k: v
                for k, v in resp.headers.items()
                if k.lower() in ("retry-after", "x-ms-error-code", "x-ratelimit-remaining", "x-ratelimit-reset", "www-authenticate")
            }
            diag_str = f" | headers={diag}" if diag else ""
            raise FatalTTSError(f"Azure Speech 探測失敗 (HTTP {resp.status})：{err}{diag_str}")
        data = await resp.read()
        if not is_valid_mp3_bytes(data):
            raise FatalTTSError(f"Azure Speech 探測回傳非有效 MP3 (bytes={len(data)})")
        print(
            f"[Azure Speech Probe] OK | {len(data):,} bytes | {time.time() - t0:.2f}s | format={AZURE_OUTPUT_FORMAT}",
            flush=True,
        )


async def run_batch(
    data_dir: Path,
    out_dir: Path,
    levels: list[int],
    accents: list[str],
    concurrency: int,
    limit: int,
    base_url: str,
    provider: str,
    version: str,
    force: bool,
    probe_only: bool,
) -> int:
    azure_key = os.environ.get("AZURE_SPEECH_KEY", "").strip()
    azure_region = os.environ.get("AZURE_SPEECH_REGION", "").strip()

    if provider == "auto":
        provider = "azure" if (azure_key and azure_region) else "edge"

    edge_tts = None
    aiohttp = None
    endpoint = ""

    if provider == "azure":
        if not azure_key or not azure_region:
            raise SystemExit("使用 Azure Speech 時請先設定環境變數 AZURE_SPEECH_KEY 與 AZURE_SPEECH_REGION")
        try:
            import aiohttp as _aiohttp
        except ImportError as exc:
            raise SystemExit("請先安裝 aiohttp：pip install aiohttp") from exc
        aiohttp = _aiohttp
        endpoint = f"https://{azure_region}.tts.speech.microsoft.com/cognitiveservices/v1"
        print(f"[TTS Provider] Azure AI Speech (region={azure_region}, concurrency={concurrency})", flush=True)
    else:
        try:
            import edge_tts as _edge_tts
        except ImportError as exc:
            raise SystemExit("請先安裝 edge-tts：pip install edge-tts") from exc
        edge_tts = _edge_tts
        print(f"[TTS Provider] Edge Neural TTS (concurrency={concurrency})", flush=True)

    sem = asyncio.Semaphore(concurrency)
    manifest_path = out_dir / "manifest.json"
    manifest: dict = {"baseUrl": base_url, "available": {}}
    if version:
        manifest["version"] = version
    manifest["provider"] = provider

    if manifest_path.exists():
        try:
            old = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["available"] = old.get("available", {})
            if not base_url and old.get("baseUrl") and base_url != "":
                manifest["baseUrl"] = old["baseUrl"]
        except Exception:
            pass

    total_created = total_skipped = total_failed = total_chars = 0
    grand_t0 = time.time()

    async def execute_all(session=None) -> int:
        nonlocal total_created, total_skipped, total_failed, total_chars
        if provider == "azure":
            await probe_azure(session, endpoint, azure_key)
            if probe_only:
                return 0

        abort_event = asyncio.Event()

        for accent in accents:
            lang, voice = VOICES[accent]
            avail_levels = set(manifest["available"].get(accent, []))
            for lvl in levels:
                t0 = time.time()
                items = json.loads((data_dir / f"level-{lvl}.json").read_text(encoding="utf-8"))
                if limit > 0:
                    items = items[:limit]

                jobs: list[tuple[str, Path]] = []
                for item in items:
                    jobs.append((item["h"], out_dir / accent / f"{item['id']}.mp3"))
                    if item.get("ex") and item["ex"].get("en"):
                        jobs.append((item["ex"]["en"], out_dir / accent / f"{item['id']}_ex.mp3"))

                lvl_chars = sum(len(txt) for txt, _ in jobs)
                total_chars += lvl_chars
                print(
                    f"[{accent.upper()} / {voice}] Level {lvl}: 開始處理 {len(jobs)} 個音檔（{lvl_chars:,} 字元）...",
                    flush=True,
                )

                created = skipped = failed = 0
                sample_errors: list[str] = []
                chunk_size = 200
                for start in range(0, len(jobs), chunk_size):
                    batch = jobs[start : start + chunk_size]
                    if provider == "azure":
                        results = await asyncio.gather(
                            *(
                                synthesize_one_azure(
                                    session,
                                    endpoint,
                                    azure_key,
                                    txt,
                                    lang,
                                    voice,
                                    p,
                                    sem,
                                    force=force,
                                    abort_event=abort_event,
                                )
                                for txt, p in batch
                            )
                        )
                    else:
                        results = await asyncio.gather(
                            *(synthesize_one_edge(edge_tts, txt, voice, p, sem, force=force) for txt, p in batch)
                        )

                    for status, err_msg in results:
                        if status == "created":
                            created += 1
                        elif status == "skipped":
                            skipped += 1
                        else:
                            failed += 1
                            if err_msg and len(sample_errors) < 5:
                                sample_errors.append(err_msg)

                    done = min(start + chunk_size, len(jobs))
                    if done % 600 == 0 or done == len(jobs):
                        elapsed = time.time() - t0
                        rate = done / elapsed if elapsed > 0 else 0
                        print(
                            f"  Level {lvl} ({accent.upper()}): {done}/{len(jobs)} | 新建 {created} / 略過 {skipped} / 失敗 {failed} | {elapsed:.1f}s ({rate:.1f}/s)",
                            flush=True,
                        )

                total_created += created
                total_skipped += skipped
                total_failed += failed

                if sample_errors:
                    print(f"  [WARN] Level {lvl} ({accent.upper()}) 失敗範例：{sample_errors[:3]}", flush=True)

                if failed == 0 and limit == 0:
                    avail_levels.add(lvl)

                manifest["available"][accent] = sorted(avail_levels)
                out_dir.mkdir(parents=True, exist_ok=True)
                manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

        elapsed_all = time.time() - grand_t0
        print(
            f"\n全部處理完畢（{elapsed_all:.1f}s）| 字元總數 {total_chars:,} | 新建 {total_created} / 略過 {total_skipped} / 失敗 {total_failed} | 清單：{manifest_path}",
            flush=True,
        )
        return 1 if total_failed > 0 else 0

    if provider == "azure":
        connector = aiohttp.TCPConnector(limit=max(concurrency + 4, 24), ttl_dns_cache=300)
        timeout = aiohttp.ClientTimeout(total=30, connect=10)
        async with aiohttp.ClientSession(connector=connector, timeout=timeout) as session:
            return await execute_all(session)
    else:
        return await execute_all(None)


def main() -> None:
    parser = argparse.ArgumentParser(description="Batch-generate Azure AI Speech / Edge Neural TTS audio for FiveListen")
    parser.add_argument("--data-dir", type=Path, default=Path("public/data"))
    parser.add_argument("--out-dir", type=Path, default=Path("/tmp/fivelisten_audio"))
    parser.add_argument("--levels", type=int, nargs="+", default=[1, 2, 3, 4, 5, 6])
    parser.add_argument("--accent", choices=["us", "uk"], nargs="+", default=["us", "uk"])
    parser.add_argument("--provider", choices=["auto", "azure", "edge"], default="auto")
    parser.add_argument("--concurrency", type=int, default=20)
    parser.add_argument("--limit", type=int, default=0, help="僅測試前 N 筆（0 = 全部）")
    parser.add_argument("--base-url", type=str, default="")
    parser.add_argument("--version", type=str, default="azure-v2", help="寫入 manifest.json 供前端快取換版")
    parser.add_argument("--force", action="store_true", help="忽略既有檔案強制重新產生")
    parser.add_argument("--probe-only", action="store_true", help="僅送出 1 次探測請求確認金鑰與區域正常")
    args = parser.parse_args()
    try:
        rc = asyncio.run(
            run_batch(
                args.data_dir,
                args.out_dir,
                args.levels,
                args.accent,
                args.concurrency,
                args.limit,
                args.base_url,
                args.provider,
                args.version,
                args.force,
                args.probe_only,
            )
        )
    except FatalTTSError as exc:
        print(f"::error::{exc}", file=sys.stderr, flush=True)
        sys.exit(2)
    sys.exit(rc)


if __name__ == "__main__":
    main()
