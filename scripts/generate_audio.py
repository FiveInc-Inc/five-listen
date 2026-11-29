#!/usr/bin/env python3
"""
五分聽 FiveListen — 高品質神經網路語音（Edge Neural TTS）批次產檔工具

將 public/data/level-1..6.json 的所有單字與例句，批次轉為 48kbps 24kHz 自然真人感 MP3：
  - 美音 (us): en-US-AriaNeural
  - 英音 (uk): en-GB-SoniaNeural

內建斷點續傳（已存在且 >256 bytes 的檔自動跳過）與指數退避自動重試，
生成完成後自動寫入 manifest.json（可搭配 --base-url 指向 Cloudflare R2 公開網址）。

範例：
  python3 scripts/generate_audio.py \
    --levels 1 2 3 4 5 6 \
    --accent us uk \
    --out-dir /tmp/fivelisten_audio \
    --base-url https://five-listen-audio.fiveinc.studio \
    --concurrency 16
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from pathlib import Path

VOICES = {
    "us": "en-US-AriaNeural",
    "uk": "en-GB-SoniaNeural",
}


async def synthesize_one(
    edge_tts,
    text: str,
    voice: str,
    out_path: Path,
    sem: asyncio.Semaphore,
    retries: int = 4,
) -> str:
    if out_path.exists() and out_path.stat().st_size > 256:
        return "skipped"

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(".mp3.part")

    for attempt in range(retries):
        try:
            async with sem:
                communicate = edge_tts.Communicate(text=text, voice=voice)
                await communicate.save(str(tmp_path))
            if tmp_path.exists() and tmp_path.stat().st_size > 256:
                tmp_path.replace(out_path)
                return "created"
            raise RuntimeError("empty audio output")
        except Exception:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            if attempt + 1 >= retries:
                return "failed"
            await asyncio.sleep(1.2 * (2**attempt))
    return "failed"


async def run_batch(
    data_dir: Path,
    out_dir: Path,
    levels: list[int],
    accents: list[str],
    concurrency: int,
    limit: int,
    base_url: str,
) -> None:
    try:
        import edge_tts
    except ImportError as exc:
        raise SystemExit("請先安裝 edge-tts：pip install edge-tts") from exc

    sem = asyncio.Semaphore(concurrency)
    manifest_path = out_dir / "manifest.json"
    manifest = {"baseUrl": base_url, "available": {}}
    if manifest_path.exists():
        try:
            old = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["available"] = old.get("available", {})
            if not base_url and old.get("baseUrl"):
                manifest["baseUrl"] = old["baseUrl"]
        except Exception:
            pass

    for accent in accents:
        voice = VOICES[accent]
        avail_levels = set(manifest["available"].get(accent, []))
        for lvl in levels:
            t0 = time.time()
            items = json.loads((data_dir / f"level-{lvl}.json").read_text(encoding="utf-8"))
            if limit > 0:
                items = items[:limit]

            jobs = []
            for item in items:
                jobs.append((item["h"], out_dir / accent / f"{item['id']}.mp3"))
                if item.get("ex") and item["ex"].get("en"):
                    jobs.append((item["ex"]["en"], out_dir / accent / f"{item['id']}_ex.mp3"))

            print(f"[{accent.upper()} / {voice}] Level {lvl}: 開始處理 {len(jobs)} 個音檔...", flush=True)

            created = skipped = failed = 0
            # 分批執行避免一次建立太多 coroutine
            chunk_size = 200
            for start in range(0, len(jobs), chunk_size):
                batch = jobs[start : start + chunk_size]
                results = await asyncio.gather(
                    *(synthesize_one(edge_tts, txt, voice, p, sem) for txt, p in batch)
                )
                for r in results:
                    if r == "created":
                        created += 1
                    elif r == "skipped":
                        skipped += 1
                    else:
                        failed += 1
                done = min(start + chunk_size, len(jobs))
                if done % 600 == 0 or done == len(jobs):
                    print(
                        f"  Level {lvl} ({accent.upper()}): {done}/{len(jobs)} | 新建 {created} / 略過 {skipped} / 失敗 {failed} | {time.time() - t0:.1f}s",
                        flush=True,
                    )

            if failed == 0 and limit == 0:
                avail_levels.add(lvl)

            manifest["available"][accent] = sorted(avail_levels)
            out_dir.mkdir(parents=True, exist_ok=True)
            manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"\n全部完成！清單已寫入：{manifest_path}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Batch-generate Edge Neural TTS audio for FiveListen")
    parser.add_argument("--data-dir", type=Path, default=Path("public/data"))
    parser.add_argument("--out-dir", type=Path, default=Path("/tmp/fivelisten_audio"))
    parser.add_argument("--levels", type=int, nargs="+", default=[1, 2, 3, 4, 5, 6])
    parser.add_argument("--accent", choices=["us", "uk"], nargs="+", default=["us", "uk"])
    parser.add_argument("--concurrency", type=int, default=16)
    parser.add_argument("--limit", type=int, default=0, help="僅測試前 N 筆（0 = 全部）")
    parser.add_argument("--base-url", type=str, default="https://five-listen-audio.fiveinc.studio")
    args = parser.parse_args()
    asyncio.run(
        run_batch(args.data_dir, args.out_dir, args.levels, args.accent, args.concurrency, args.limit, args.base_url)
    )


if __name__ == "__main__":
    main()
