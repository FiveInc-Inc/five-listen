#!/usr/bin/env python3
"""
五分聽 FiveListen — 高品質神經網路語音（Edge Neural TTS）批次產檔工具（預留升級腳本）

當想從瀏覽器內建 Web Speech API 升級為自然真人感語音（美音 / 英音多口音、
手機鎖屏穩定播放、零延遲）時，執行本腳本將分級 JSON 轉為 MP3 音檔，
放到 public/audio/<accent>/<id>.mp3（單字）與 <id>_ex.mp3（例句），
並在 public/audio/manifest.json 標記可用級別，前端 AudioEngine 會自動優先播放！

安裝依賴：
  pip install edge-tts

範例用法：
  # 先生成 Level 1 美音單字與例句
  python3 scripts/generate_audio.py --levels 1 --accent us

  # 生成 Level 1-4 英聽核心（同時生成美音與英音）
  python3 scripts/generate_audio.py --levels 1 2 3 4 --accent us uk --concurrency 8
"""

from __future__ import annotations

import argparse
import asyncio
import json
from pathlib import Path

VOICES = {
    "us": "en-US-AriaNeural",
    "uk": "en-GB-SoniaNeural",
}


async def synthesize_one(edge_tts, text: str, voice: str, out_path: Path, sem: asyncio.Semaphore) -> bool:
    if out_path.exists() and out_path.stat().st_size > 256:
        return False
    out_path.parent.mkdir(parents=True, exist_ok=True)
    async with sem:
        communicate = edge_tts.Communicate(text=text, voice=voice)
        await communicate.save(str(out_path))
    return True


async def run_batch(data_dir: Path, out_dir: Path, levels: list[int], accents: list[str], concurrency: int, limit: int) -> None:
    try:
        import edge_tts
    except ImportError as exc:
        raise SystemExit("請先安裝 edge-tts：pip install edge-tts") from exc

    sem = asyncio.Semaphore(concurrency)
    manifest_path = out_dir / "manifest.json"
    manifest = {"available": {}}
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    for accent in accents:
        voice = VOICES[accent]
        avail_levels = set(manifest.setdefault("available", {}).get(accent, []))
        for lvl in levels:
            items = json.loads((data_dir / f"level-{lvl}.json").read_text(encoding="utf-8"))
            if limit > 0:
                items = items[:limit]

            tasks = []
            for item in items:
                word_path = out_dir / accent / f"{item['id']}.mp3"
                tasks.append(synthesize_one(edge_tts, item["h"], voice, word_path, sem))
                if item.get("ex") and item["ex"].get("en"):
                    ex_path = out_dir / accent / f"{item['id']}_ex.mp3"
                    tasks.append(synthesize_one(edge_tts, item["ex"]["en"], voice, ex_path, sem))

            print(f"[{accent.upper()} / {voice}] Level {lvl}: 準備處理 {len(tasks)} 個音檔...")
            results = await asyncio.gather(*tasks, return_exceptions=True)
            created = sum(1 for r in results if r is True)
            errors = [r for r in results if isinstance(r, Exception)]
            print(f"  完成：新生成 {created} 筆，略過已存在 {len(tasks) - created - len(errors)} 筆，失敗 {len(errors)} 筆")

            if not errors and limit == 0:
                avail_levels.add(lvl)

        manifest["available"][accent] = sorted(avail_levels)

    out_dir.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"已更新音檔清單：{manifest_path}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Batch-generate Edge Neural TTS audio for FiveListen")
    parser.add_argument("--data-dir", type=Path, default=Path("public/data"))
    parser.add_argument("--out-dir", type=Path, default=Path("public/audio"))
    parser.add_argument("--levels", type=int, nargs="+", default=[1])
    parser.add_argument("--accent", choices=["us", "uk"], nargs="+", default=["us"])
    parser.add_argument("--concurrency", type=int, default=6)
    parser.add_argument("--limit", type=int, default=0, help="僅測試前 N 筆（0 = 全部）")
    args = parser.parse_args()
    asyncio.run(run_batch(args.data_dir, args.out_dir, args.levels, args.accent, args.concurrency, args.limit))


if __name__ == "__main__":
    main()
