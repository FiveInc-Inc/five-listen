#!/usr/bin/env python3
"""
五分聽 FiveListen — 大考中心 111 高中英文參考詞彙表資料建置管線

資料來源與授權說明：
1. 詞彙分級表：財團法人大學入學考試中心基金會《高中英文參考詞彙表（111學年度起適用）》
   - 著作權屬大考中心所有，僅供非營利目的使用，轉載註明出處。
2. 音標與釋義：ECDICT (MIT License) + OpenCC (Apache-2.0) 轉台灣繁體中文 (s2twp)
3. 雙語例句：Tatoeba Project (CC BY 2.0 FR) 英中平行語料

用法：
  python3 scripts/build_dataset.py \
    --pdf /tmp/ceec_vocab.pdf \
    --ecdict /tmp/fivelisten_src/stardict.db \
    --tatoeba-dir /tmp/fivelisten_src \
    --out public/data
"""

from __future__ import annotations

import argparse
import bz2
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import urllib.request
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from pathlib import Path

from opencc import OpenCC

CEEC_PDF_URL = (
    "https://www.ceec.edu.tw/files/file_pool/1/0k213571061045122620/"
    "%e9%ab%98%e4%b8%ad%e8%8b%b1%e6%96%87%e5%8f%83%e8%80%83%e8%a9%9e%e5%bd%99%e8%a1%a8"
    "%28111%e5%ad%b8%e5%b9%b4%e5%ba%a6%e8%b5%b7%e9%81%a9%e7%94%a8%29.pdf"
)

# 常見高中英聽／日常重音換位詞（動詞重音在後、名詞/形容詞重音在前）
KNOWN_STRESS_SHIFT = {
    "abstract", "accent", "addict", "address", "ally", "attribute", "combat",
    "combine", "compact", "compound", "compress", "conduct", "conflict",
    "console", "construct", "content", "contest", "contract", "contrast",
    "convert", "convict", "decrease", "default", "defect", "desert", "detail",
    "digest", "discharge", "discount", "escort", "exploit", "export", "extract",
    "finance", "frequent", "impact", "implant", "import", "impress", "increase",
    "insert", "insult", "misconduct", "object", "perfect", "perfume", "permit",
    "pervert", "present", "proceed", "produce", "progress", "project", "protest",
    "rebel", "recall", "recap", "record", "refund", "refuse", "reject", "relay",
    "remake", "repeat", "research", "segment", "subject", "survey", "suspect",
    "transfer", "transform", "transplant", "transport", "update", "upgrade",
    "upset",
}

POS_MAP_ZH = {
    "n.": "名",
    "v.": "動",
    "adj.": "形",
    "adv.": "副",
    "prep.": "介",
    "conj.": "連",
    "pron.": "代",
    "art.": "冠",
    "aux.": "助",
    "(n.)": "(名)",
}

# 詞形展開（簡易規則，供 Tatoeba 句中精準比對用）
def generate_inflections(word: str) -> set[str]:
    w = word.lower().strip()
    forms = {w}
    if not re.fullmatch(r"[a-z]+", w) or len(w) < 2:
        return forms
    # plural / 3rd singular
    forms.add(w + "s")
    if w.endswith(("s", "x", "z", "ch", "sh", "o")):
        forms.add(w + "es")
    if w.endswith("y") and len(w) > 2 and w[-2] not in "aeiou":
        forms.add(w[:-1] + "ies")
        forms.add(w[:-1] + "ied")
        forms.add(w[:-1] + "ier")
        forms.add(w[:-1] + "iest")
    # past / gerund / comparative
    if w.endswith("e"):
        forms.add(w + "d")
        forms.add(w[:-1] + "ing")
        forms.add(w + "r")
        forms.add(w + "st")
    else:
        forms.add(w + "ed")
        forms.add(w + "ing")
        forms.add(w + "er")
        forms.add(w + "est")
        # CVC doubling heuristic
        if len(w) >= 3 and w[-1] in "bdgmnprt" and w[-2] in "aeiou" and w[-3] not in "aeiou":
            forms.add(w + w[-1] + "ed")
            forms.add(w + w[-1] + "ing")
    return forms


def expand_ceec_word(raw_word: str) -> tuple[str, list[str]]:
    """
    將 CEEC 詞條展開為 (主查詢詞, 所有展開形態清單)。
    範例：
      'amuse(ment)' -> ('amuse', ['amuse', 'amusement'])
      'argue (argument)' -> ('argue', ['argue', 'argument'])
      'advertise(ment)/ad' -> ('advertise', ['advertise', 'advertisement', 'ad'])
      'veterinarian/vet' -> ('veterinarian', ['veterinarian', 'vet'])
      'wood(s)' -> ('wood', ['wood', 'woods'])
      'you (your, yours, yourself, yourselves)' -> ('you', ['you', 'your', 'yours', 'yourself', 'yourselves'])
    """
    s = raw_word.strip()
    forms: list[str] = []

    # 處理斜線分隔
    slash_parts = [p.strip() for p in s.split("/") if p.strip()]
    for part in slash_parts:
        # 例：you (your, yours, yourself, yourselves)
        m_list = re.match(r"^([A-Za-z' -]+?)\s+\(([^)]+)\)$", part)
        if m_list:
            base = m_list.group(1).strip()
            inside = m_list.group(2).strip()
            forms.append(base)
            for sub in [x.strip() for x in inside.split(",") if x.strip()]:
                forms.append(sub)
            continue

        # 例：amuse(ment), wood(s), gray(grey), honor(u)r
        m_suffix = re.match(r"^([A-Za-z'-]+)\(([A-Za-z'-]+)\)$", part)
        if m_suffix:
            base, suf = m_suffix.group(1), m_suffix.group(2)
            forms.append(base)
            forms.append(base + suf)
            continue

        # 其他括號形態：移除括號保留基本詞
        cleaned = re.sub(r"\([^)]*\)", "", part).strip()
        if cleaned:
            forms.append(cleaned)
        else:
            forms.append(part)

    # 去重保序
    uniq: list[str] = []
    seen = set()
    for f in forms:
        k = f.lower()
        if k not in seen:
            seen.add(k)
            uniq.append(f)

    head = uniq[0] if uniq else s
    return head, uniq


def parse_ceec_pdf(pdf_path: Path) -> tuple[list[dict], list[dict]]:
    """從 CEEC 111 PDF 抽取全部 5,731 詞條與附錄。"""
    with tempfile.NamedTemporaryFile(suffix=".xml", delete=False) as tmp:
        xml_path = Path(tmp.name)

    try:
        subprocess.run(
            ["pdftotext", "-f", "63", "-l", "116", "-bbox-layout", str(pdf_path), str(xml_path)],
            check=True,
        )
        tree = ET.parse(xml_path)
    finally:
        if xml_path.exists():
            xml_path.unlink()

    root = tree.getroot()
    ns = {"x": "http://www.w3.org/1999/xhtml"}

    raw_entries: list[str] = []
    appendix_pages_lines: list[list[str]] = []
    in_appendix = False

    for p_idx, page in enumerate(root.findall(".//x:page", ns), start=63):
        all_text = " ".join(w.text for w in page.findall(".//x:word", ns) if w.text)
        if "附錄" in all_text and "Cardinal Numbers" in all_text:
            in_appendix = True
        if p_idx == 63 and not in_appendix and "依字母排序" not in all_text:
            continue

        lines = []
        for line in page.findall(".//x:line", ns):
            x_min = float(line.attrib["xMin"])
            y_min = float(line.attrib["yMin"])
            words = [w.text for w in line.findall("x:word", ns) if w.text]
            txt = " ".join(words).strip()
            if not txt or y_min < 70 or y_min > 790:
                continue
            lines.append((x_min, y_min, txt))

        if in_appendix:
            lines.sort(key=lambda r: (r[1], r[0]))
            appendix_pages_lines.append([t for _, _, t in lines])
            continue

        # 依字母排序頁面為 3 欄排版（A4 寬 595）
        cols: list[list[tuple[float, float, str]]] = [[], [], []]
        for x, y, t in lines:
            if x < 210:
                cols[0].append((x, y, t))
            elif x < 380:
                cols[1].append((x, y, t))
            else:
                cols[2].append((x, y, t))

        for col in cols:
            col.sort(key=lambda r: r[1])
            buf = ""
            for _, _, t in col:
                if re.fullmatch(r"[A-Z]", t) or t in ("高中英文參考詞彙表", "依字母排序"):
                    continue
                buf = (buf + " " + t) if buf else t
                # 正常詞條皆以級別數字 1-6 結尾（包含換行獨立的數字如 discourage(ment) v./(n.) \n 4）
                if re.search(r"(?:^|\s)[1-6]$", buf):
                    raw_entries.append(buf.strip())
                    buf = ""
            if buf:
                raise RuntimeError(f"PDF 解析出現未完成殘留詞條: {buf!r} (page {p_idx})")

    entries: list[dict] = []
    pos_re = re.compile(
        r"^(.+?)\s+((?:n\.?|v\.?|adj\.?|adv\.?|prep\.?|conj\.?|pron\.?|art\.?|aux\.?|det\.?|num\.|modal|\(n\.\)|\(v\.\)|\(adj\.\)|\(adv\.\)|\/)+)\s+([1-6])$"
    )
    for idx, raw in enumerate(raw_entries, start=1):
        m = pos_re.match(raw)
        if not m:
            raise RuntimeError(f"無法解析詞條格式: {raw!r}")
        word_raw, pos_raw, lvl_str = m.groups()
        # 修正原表唯一一筆漏掉句點的 n -> n.
        pos_list = [p if p.endswith(".") or p.endswith(")") else p + "." for p in pos_raw.split("/")]
        head, forms = expand_ceec_word(word_raw)
        lvl = int(lvl_str)
        is_vn = ("v." in pos_list and "n." in pos_list)
        stress_shift = head.lower() in KNOWN_STRESS_SHIFT

        entries.append(
            {
                "id": f"L{lvl}-{idx:04d}",
                "word": word_raw.strip(),
                "head": head,
                "forms": forms,
                "pos": pos_list,
                "posStr": "/".join(pos_list),
                "level": lvl,
                "isVN": is_vn,
                "stressShift": stress_shift,
            }
        )

    # 解析附錄 10 大類
    appendix_headings = {
        "Cardinal Numbers": "基數（數字）",
        "Ordinal Numbers": "序數",
        "Days of the Week": "星期",
        "Months": "月份",
        "Seasons": "季節",
        "Countries and Areas": "國家與地區",
        "Continents": "世界各大洲",
        "The Principal Oceans of the World": "世界主要海洋",
        "Religions": "常見宗教",
        "Parts of Speech": "詞類縮寫",
    }
    appendix: list[dict] = []
    cur_title = None
    cur_buf: list[str] = []
    for page_lines in appendix_pages_lines:
        for line in page_lines:
            if line in ("附錄",):
                continue
            if line in appendix_headings:
                if cur_title:
                    appendix.append(
                        {
                            "titleEn": cur_title,
                            "titleZh": appendix_headings[cur_title],
                            "items": _split_appendix_items(" ".join(cur_buf)),
                        }
                    )
                cur_title = line
                cur_buf = []
            elif cur_title:
                cur_buf.append(line)
    if cur_title:
        appendix.append(
            {
                "titleEn": cur_title,
                "titleZh": appendix_headings[cur_title],
                "items": _split_appendix_items(" ".join(cur_buf)),
            }
        )

    return entries, appendix


def _split_appendix_items(text: str) -> list[str]:
    # 處理 PDF 斷行連字號 (twenty- three -> twenty-three)
    cleaned = re.sub(r"-\s+", "-", text).strip()
    parts = [p.strip() for p in cleaned.split(",") if p.strip()]
    return parts


def clean_zh_translation(raw_trans: str, target_pos: list[str], cc: OpenCC) -> tuple[str, str]:
    """
    將 ECDICT 釋義轉成台灣繁體中文，並產出：
    - short_zh: 簡潔清晰的 1-3 個核心意思（供盲聽四選一按鈕顯示）
    - full_zh: 完整各詞性釋義（供單字卡詳情頁閱讀）
    """
    if not raw_trans:
        return "", ""

    lines = [l.strip() for l in raw_trans.replace("\\n", "\n").splitlines() if l.strip()]
    converted_lines: list[str] = []
    scored_meanings: list[tuple[int, str]] = []

    target_pos_norm = {p.replace("(", "").replace(")", "").lower() for p in target_pos}

    for line in lines:
        # 過濾掉過於冷僻的專科行（如 [人名]、[地名]）
        if re.match(r"^\[(?:人名|地名|姓氏|網|電影)\]", line):
            continue
        tw_line = cc.convert(line)
        # 台灣用語細節微調
        tw_line = tw_line.replace("資訊息", "資訊").replace("計算機", "電腦")
        converted_lines.append(tw_line)

        m = re.match(r"^([a-z]+\.)\s*(.+)$", tw_line)
        line_pos = m.group(1).lower() if m else ""
        body = m.group(2) if m else tw_line

        # 去掉 [醫] [化] [計] [機] 等行內標記
        body_clean = re.sub(r"\[[^\]]+\]\s*", "", body)
        body_clean = re.sub(r"（[^）]{12,}）", "", body_clean)
        body_clean = re.sub(r"\([^)]{12,}\)", "", body_clean)

        chunks = [c.strip(" ；;，,") for c in re.split(r"[;；]", body_clean) if c.strip(" ；;，,")]
        # 權重：詞性吻合原表優先
        pos_match = 0
        if line_pos in target_pos_norm:
            pos_match = 2
        elif (line_pos in ("vt.", "vi.") and "v." in target_pos_norm) or (
            line_pos == "a." and "adj." in target_pos_norm
        ):
            pos_match = 2
        elif not line_pos:
            pos_match = 1

        for idx, ch in enumerate(chunks[:3]):
            if len(ch) < 1:
                continue
            # 過濾古怪或太長的解釋
            if len(ch) > 26:
                sub_parts = [s.strip() for s in re.split(r"[，,、]", ch) if s.strip()]
                ch = "、".join(sub_parts[:2])[:24]
            if ch:
                scored_meanings.append((pos_match * 10 - idx, ch))

    # 選出最多 2-3 個不重複的核心釋義
    scored_meanings.sort(key=lambda x: -x[0])
    picked: list[str] = []
    seen = set()
    for _, m_txt in scored_meanings:
        key = re.sub(r"\s+", "", m_txt)
        if key in seen:
            continue
        # 避免重複子字串
        if any(key in s or s in key for s in seen):
            continue
        seen.add(key)
        picked.append(m_txt)
        if len(picked) >= 3 or sum(len(x) for x in picked) >= 18:
            break

    short_zh = "；".join(picked[:3]) if picked else (converted_lines[0][:24] if converted_lines else "")
    full_zh = " / ".join(converted_lines[:4])
    return short_zh, full_zh


def lookup_ecdict(conn: sqlite3.Connection, forms: list[str], raw_word: str) -> dict | None:
    cur = conn.cursor()
    candidates = []
    for f in forms:
        norm = f.replace("\u2019", "'").replace("\u2018", "'")
        candidates.append(norm)
        candidates.append(norm.lower())
        if "-" in norm:
            candidates.append(norm.replace("-", " "))
    norm_raw = raw_word.replace("\u2019", "'").replace("\u2018", "'")
    candidates.append(norm_raw)
    candidates.append(norm_raw.lower())

    seen = set()
    for cand in candidates:
        if not cand or cand in seen:
            continue
        seen.add(cand)
        row = cur.execute(
            "SELECT word, phonetic, translation, definition, collins, oxford, frq FROM stardict WHERE word = ? LIMIT 1",
            (cand,),
        ).fetchone()
        if row and (row[2] or row[1]):
            return {
                "word": row[0],
                "phonetic": row[1] or "",
                "translation": row[2] or "",
                "definition": row[3] or "",
                "collins": row[4] or 0,
                "oxford": row[5] or 0,
                "frq": row[6] or 0,
            }
    return None


def load_tatoeba_index(tatoeba_dir: Path, target_tokens: set[str], cc: OpenCC) -> dict[str, list[tuple[int, str, str, str]]]:
    """
    載入 Tatoeba 英中平行句子，建立目標單字倒排索引。
    回傳：token_lower -> [(score, en, zh_tw, matched_surface), ...]
    """
    links_file = tatoeba_dir / "eng_cmn_links.tsv.bz2"
    eng_file = tatoeba_dir / "eng_sentences.tsv.bz2"
    cmn_file = tatoeba_dir / "cmn_sentences.tsv.bz2"

    print("  [Tatoeba] 讀取 eng-cmn 對應表...")
    eng_to_cmn: dict[int, int] = {}
    needed_cmn: set[int] = set()
    with bz2.open(links_file, "rt", encoding="utf-8") as f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            if len(parts) < 2:
                continue
            eid, cid = int(parts[0]), int(parts[1])
            if eid not in eng_to_cmn:
                eng_to_cmn[eid] = cid
                needed_cmn.add(cid)

    print(f"  [Tatoeba] 有效英中對應句數: {len(eng_to_cmn):,}，載入中文句子...")
    cmn_map: dict[int, str] = {}
    with bz2.open(cmn_file, "rt", encoding="utf-8") as f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            if len(parts) < 3:
                continue
            cid = int(parts[0])
            if cid in needed_cmn:
                cmn_map[cid] = parts[2].strip()

    print(f"  [Tatoeba] 載入英文句子並建立例句索引...")
    # 每個候選 token 最多保留 8 個最高分句子（節省記憶體與加速）
    index: dict[str, list[tuple[int, str, str, str]]] = defaultdict(list)
    word_re = re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)?")

    with bz2.open(eng_file, "rt", encoding="utf-8") as f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            if len(parts) < 3:
                continue
            eid = int(parts[0])
            cid = eng_to_cmn.get(eid)
            if cid is None:
                continue
            zh_raw = cmn_map.get(cid)
            if not zh_raw:
                continue
            en = parts[2].strip()
            # 篩選適合高中英聽的清晰自然短句（不要太短也不要冗長）
            en_len = len(en)
            if en_len < 22 or en_len > 115:
                continue
            if not en[0].isupper() or en[-1] not in ".?!":
                continue
            if any(ch in en for ch in ('"', "http", "@", "#", "[", "]", "*", "_", "19", "20")):
                continue

            tokens = word_re.findall(en)
            n_words = len(tokens)
            if n_words < 5 or n_words > 18:
                continue

            # 評分：接近 8-12 詞最佳；避免太多 Tom/Mary 洗版句（仍可用但降權）
            score = 100 - abs(n_words - 10) * 5
            if "Tom" in tokens or "Mary" in tokens:
                score -= 18
            if "?" in en:
                score += 4  # 問句對英聽很實用
            if len(zh_raw) > 50 or len(zh_raw) < 4:
                score -= 15

            matched_any = False
            seen_tok = set()
            for tok in tokens:
                tl = tok.lower()
                if tl in target_tokens and tl not in seen_tok:
                    seen_tok.add(tl)
                    matched_any = True
                    bucket = index[tl]
                    if len(bucket) < 8:
                        bucket.append((score, en, zh_raw, tok))
                    else:
                        # 替換目前最低分
                        min_i = min(range(len(bucket)), key=lambda i: bucket[i][0])
                        if score > bucket[min_i][0]:
                            bucket[min_i] = (score, en, zh_raw, tok)

    # 排序並只對實際被選入候選的中文做繁體轉換
    for tl in index:
        index[tl].sort(key=lambda x: -x[0])

    print(f"  [Tatoeba] 索引涵蓋不重複詞形數: {len(index):,}")
    return index


def pick_examples(
    entry: dict,
    tatoeba_index: dict[str, list[tuple[int, str, str, str]]],
    cc: OpenCC,
    max_examples: int = 1,
) -> list[dict]:
    """為單字挑選出最佳的生活短句例句（優先完全符合原形，其次常見曲折變化）。"""
    candidates: list[tuple[int, str, str, str]] = []
    head_l = entry["head"].lower()

    # 1. 精確原形（加分 +25）
    for f in entry["forms"]:
        fl = f.lower()
        for sc, en, zh_raw, surf in tatoeba_index.get(fl, []):
            bonus = 25 if fl == head_l else 15
            candidates.append((sc + bonus, en, zh_raw, surf))

    # 2. 常見曲折變化（複數/過去式/進行式）
    if len(candidates) < 2:
        for inf in generate_inflections(head_l):
            if inf == head_l:
                continue
            for sc, en, zh_raw, surf in tatoeba_index.get(inf, []):
                candidates.append((sc, en, zh_raw, surf))

    if not candidates:
        return []

    candidates.sort(key=lambda x: -x[0])
    picked: list[dict] = []
    seen_en = set()
    for _, en, zh_raw, surf in candidates:
        if en in seen_en:
            continue
        seen_en.add(en)
        zh_tw = cc.convert(zh_raw)
        picked.append({"en": en, "zh": zh_tw, "match": surf})
        if len(picked) >= max_examples:
            break
    return picked


# 極少數 ECDICT 缺漏之高頻／合成／新詞手動補強表
MANUAL_ZH_FALLBACK: dict[str, tuple[str, str]] = {
    "a/an": ("eɪ / ən", "一個；任一（不定冠詞）"),
    "aircraft": ("ˈerkræft", "飛機；航空器"),
    "airline": ("ˈerlaɪn", "航空公司；航線"),
    "airmail": ("ˈermeɪl", "航空郵件"),
    "alarm clock": ("əˈlɑːrm klɑːk", "鬧鐘"),
    "all right": ("ɔːl raɪt", "好的；沒問題；安好"),
    "anymore": ("ˌeniˈmɔːr", "再也不；不再"),
    "babysit": ("ˈbeɪbisɪt", "當保母；照看小孩"),
    "babysitter": ("ˈbeɪbisɪtər", "保母"),
    "backyard": ("ˌbækˈjɑːrd", "後院"),
    "barbershop": ("ˈbɑːrbərʃɑːp", "理髮店"),
    "bathroom": ("ˈbæθruːm", "浴室；洗手間"),
    "bookstore": ("ˈbʊkstɔːr", "書店"),
    "breakup": ("ˈbreɪkʌp", "分手；破裂；解散"),
    "cellphone": ("ˈselfoʊn", "手機；行動電話"),
    "checkup": ("ˈtʃekʌp", "健康檢查；體檢"),
    "classmate": ("ˈklæsmeɪt", "同班同學"),
    "co-worker": ("ˌkoʊˈwɜːrkər", "同事"),
    "coworker": ("ˌkoʊˈwɜːrkər", "同事"),
    "database": ("ˈdeɪtəbeɪs", "資料庫"),
    "drugstore": ("ˈdrʌɡstɔːr", "藥妝店；藥局"),
    "e-mail": ("ˈiːmeɪl", "電子郵件"),
    "email": ("ˈiːmeɪl", "電子郵件"),
    "firefighter": ("ˈfaɪərfaɪtər", "消防員"),
    "french fries": ("frentʃ fraɪz", "炸薯條"),
    "high school": ("haɪ skuːl", "高中"),
    "hot dog": ("hɑːt dɔːɡ", "熱狗"),
    "ice cream": ("aɪs kriːm", "冰淇淋"),
    "junior high school": ("ˈdʒuːnjər haɪ skuːl", "國中"),
    "living room": ("ˈlɪvɪŋ ruːm", "客廳"),
    "midterm": ("ˈmɪdtɜːrm", "期中考試；期中的"),
    "milkshake": ("ˈmɪlkʃeɪk", "奶昔"),
    "online": ("ˌɑːnˈlaɪn", "線上的；在網路上"),
    "post office": ("poʊst ˈɔːfɪs", "郵局"),
    "raincoat": ("ˈreɪnkoʊt", "雨衣"),
    "restroom": ("ˈrestruːm", "洗手間；廁所"),
    "role model": ("roʊl ˈmɑːdl", "榜樣；楷模"),
    "senior high school": ("ˈsiːnjər haɪ skuːl", "高中"),
    "sidewalk": ("ˈsaɪdwɔːk", "人行道"),
    "smartphone": ("ˈsmɑːrtfoʊn", "智慧型手機"),
    "soy sauce": ("sɔɪ sɔːs", "醬油"),
    "teammate": ("ˈtiːmmeɪt", "隊友"),
    "textbook": ("ˈtekstbʊk", "教科書；課本"),
    "toothbrush": ("ˈtuːθbrʌʃ", "牙刷"),
    "toothpaste": ("ˈtuːθpeɪst", "牙膏"),
    "website": ("ˈwebsaɪt", "網站"),
    "weekday": ("ˈwiːkdeɪ", "平日；工作日"),
    "weekend": ("ˈwiːkend", "週末"),
    "workbook": ("ˈwɜːrkbʊk", "練習本；習作"),
    "workforce": ("ˈwɜːrkfɔːrs", "勞動力；全體員工"),
    "workout": ("ˈwɜːrkaʊt", "健身；鍛鍊"),
    "workplace": ("ˈwɜːrkpleɪs", "職場；工作場所"),
}


def main() -> None:
    parser = argparse.ArgumentParser(description="Build FiveListen CEEC-111 vocabulary dataset")
    parser.add_argument("--pdf", type=Path, default=Path("/tmp/ceec_vocab.pdf"))
    parser.add_argument("--ecdict", type=Path, default=Path("/tmp/fivelisten_src/stardict.db"))
    parser.add_argument("--tatoeba-dir", type=Path, default=Path("/tmp/fivelisten_src"))
    parser.add_argument("--out", type=Path, default=Path("public/data"))
    args = parser.parse_args()

    if not args.pdf.exists():
        print(f"下載大考中心 PDF 到 {args.pdf} ...")
        args.pdf.parent.mkdir(parents=True, exist_ok=True)
        urllib.request.urlretrieve(CEEC_PDF_URL, args.pdf)

    print("1/4 解析大考中心 111 詞彙表 PDF ...")
    entries, appendix = parse_ceec_pdf(args.pdf)
    print(f"  成功解析 {len(entries)} 個詞條、{len(appendix)} 類附錄")
    if len(entries) != 5862:
        print(f"  警告：預期 5862 詞條，實際 {len(entries)}", file=sys.stderr)

    cc = OpenCC("s2twp")

    print("2/4 準備目標詞形表並建立 Tatoeba 雙語短句索引 ...")
    target_tokens: set[str] = set()
    for e in entries:
        for f in e["forms"]:
            target_tokens.add(f.lower())
        target_tokens.update(generate_inflections(e["head"]))

    tatoeba_index = load_tatoeba_index(args.tatoeba_dir, target_tokens, cc)

    print("3/4 查詢 ECDICT 補齊 IPA 音標與台灣繁體中文釋義 ...")
    conn = sqlite3.connect(str(args.ecdict))
    stats = Counter()
    missing_zh = []

    by_level: dict[int, list[dict]] = defaultdict(list)

    for e in entries:
        info = lookup_ecdict(conn, e["forms"], e["word"])
        ipa = ""
        zh = ""
        zh_full = ""
        if info:
            ipa = info["phonetic"].strip()
            zh, zh_full = clean_zh_translation(info["translation"], e["pos"], cc)

        # 手動補強表（若缺漏或空值）
        key_l = e["word"].lower()
        head_l = e["head"].lower()
        if not zh:
            fb = MANUAL_ZH_FALLBACK.get(key_l) or MANUAL_ZH_FALLBACK.get(head_l)
            if fb:
                ipa = ipa or fb[0]
                zh = fb[1]
                zh_full = fb[1]

        examples = pick_examples(e, tatoeba_index, cc, max_examples=1)

        if ipa:
            stats["has_ipa"] += 1
        if zh:
            stats["has_zh"] += 1
        else:
            missing_zh.append(e["word"])
        if examples:
            stats["has_example"] += 1
            if e["level"] <= 4:
                stats["l14_has_example"] += 1

        if e["level"] <= 4:
            stats["l14_total"] += 1

        record = {
            "id": e["id"],
            "w": e["word"],       # 官方原表寫法，例如 amuse(ment)
            "h": e["head"],       # 主發音字，例如 amuse
            "f": e["forms"],      # 展開變體，例如 ["amuse", "amusement"]
            "p": e["posStr"],     # 詞性，例如 v./(n.)
            "l": e["level"],      # 級別 1-6
            "ipa": ipa,           # IPA 音標
            "zh": zh,             # 精煉台灣繁體中文（四選一用）
            "zhFull": zh_full,    # 完整多詞性繁中釋義
            "vn": e["isVN"],      # 是否同時具 v./n. 詞性
            "ss": e["stressShift"],  # 是否為高頻重音換位詞
            "ex": examples[0] if examples else None,  # 最佳自然短句 {en, zh, match}
        }
        by_level[e["level"]].append(record)

    conn.close()

    print("4/4 輸出分級 JSON 與中繼資料 ...")
    args.out.mkdir(parents=True, exist_ok=True)
    level_meta = []
    for lvl in range(1, 7):
        items = by_level[lvl]
        out_file = args.out / f"level-{lvl}.json"
        with open(out_file, "w", encoding="utf-8") as f:
            json.dump(items, f, ensure_ascii=False, separators=(",", ":"))
        size_kb = out_file.stat().st_size / 1024
        ex_cnt = sum(1 for x in items if x["ex"])
        zh_cnt = sum(1 for x in items if x["zh"])
        vn_cnt = sum(1 for x in items if x["vn"])
        level_meta.append(
            {
                "level": lvl,
                "count": len(items),
                "zhCount": zh_cnt,
                "exampleCount": ex_cnt,
                "vnCount": vn_cnt,
                "sizeKb": round(size_kb, 1),
                "file": f"data/level-{lvl}.json",
            }
        )
        print(f"  Level {lvl}: {len(items)} 條 | 中文 {zh_cnt} | 例句 {ex_cnt} | v./n. {vn_cnt} | {size_kb:.1f} KB")

    meta = {
        "project": "五分聽 FiveListen",
        "domain": "https://five-listen.fiveinc.studio",
        "version": "1.0.0",
        "totalEntries": len(entries),
        "levels": level_meta,
        "appendix": appendix,
        "attribution": {
            "ceec": "詞彙分級依據：財團法人大學入學考試中心基金會《高中英文參考詞彙表（111學年度起適用）》（著作權屬大考中心所有，本專案僅供非營利學習用途）。",
            "ecdict": "音標與詞彙釋義參考自 ECDICT（MIT License），並經 OpenCC 轉換為台灣繁體中文。",
            "tatoeba": "生活短句例句參考自 Tatoeba Project（CC BY 2.0 FR）。",
        },
    }
    with open(args.out / "meta.json", "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)

    print("\n=== 資料品質總結 ===")
    print(f"總詞條數: {len(entries)}")
    print(f"中文覆蓋: {stats['has_zh']}/{len(entries)} ({stats['has_zh']/len(entries)*100:.2f}%)")
    print(f"音標覆蓋: {stats['has_ipa']}/{len(entries)} ({stats['has_ipa']/len(entries)*100:.2f}%)")
    print(f"全 6 級自然例句覆蓋: {stats['has_example']}/{len(entries)} ({stats['has_example']/len(entries)*100:.2f}%)")
    print(f"Level 1-4 英聽核心例句覆蓋: {stats['l14_has_example']}/{stats['l14_total']} ({stats['l14_has_example']/stats['l14_total']*100:.2f}%)")
    if missing_zh:
        print(f"缺少中文 ({len(missing_zh)}): {missing_zh[:30]}")


if __name__ == "__main__":
    main()
