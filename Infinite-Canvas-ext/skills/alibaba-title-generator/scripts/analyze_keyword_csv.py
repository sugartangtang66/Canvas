#!/usr/bin/env python3
"""Analyze large keyword CSV files for Alibaba title-generation profiles."""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import json
import math
import re
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


ENCODINGS = ("utf-8-sig", "utf-8", "gb18030", "gbk", "latin-1")

COLUMN_ALIASES = {
    "keyword": {"关键词", "keyword", "keywords", "search term", "search_term"},
    "base_keyword": {"基词", "base", "base keyword", "base_keyword"},
    "pv": {"年pv指数", "pv", "search volume", "search_volume", "volume"},
    "clicks": {"全站点击", "clicks", "click", "all clicks"},
    "conversion": {"商机转化率", "conversion", "conversion_rate", "conv", "cvr"},
    "ctr": {"年全站点击率", "ctr", "click_rate", "click through rate"},
}

CATEGORY_PATTERNS = {
    "custom_logo_intent": [
        r"\bcustom\b",
        r"\bpersonalizada\b",
        r"\bpersonalized\b",
        r"\blogo\b",
        r"\bprivate label\b",
        r"\boem\b",
        r"\bodm\b",
    ],
    "craft_decoration": [
        r"\bembroider",
        r"\bpatch\b",
        r"\bapplique\b",
        r"\bappliqu",
        r"\bprinting\b",
        r"\bprint\b",
        r"\bwoven label\b",
        r"\bleather patch\b",
        r"\brubber patch\b",
        r"\bpvc patch\b",
    ],
    "audience": [
        r"\bmen\b",
        r"\bmens\b",
        r"\bfor men\b",
        r"\bwomen\b",
        r"\bladies\b",
        r"\bfor women\b",
        r"\bkids\b",
        r"\bchildren\b",
        r"\bbaby\b",
        r"\bunisex\b",
    ],
    "scene_usage": [
        r"\brunning\b",
        r"\bgolf\b",
        r"\bsports?\b",
        r"\boutdoor\b",
        r"\bfishing\b",
        r"\bcamping\b",
        r"\bhiking\b",
        r"\bstreetwear\b",
        r"\bpromotion\b",
        r"\bteam\b",
    ],
    "function": [
        r"\bquick dry\b",
        r"\bdry fit\b",
        r"\bdri fit\b",
        r"\bwaterproof\b",
        r"\bsun protection\b",
        r"\bbreathable\b",
        r"\badjustable\b",
    ],
    "b2b_purchase": [
        r"\bwholesale\b",
        r"\bbulk\b",
        r"\bmanufacturer\b",
        r"\bsupplier\b",
        r"\bfactory\b",
    ],
    "mixed_language": [
        r"\bgorras\b",
        r"\bgorra\b",
        r"\bbon[eé]s\b",
        r"\bsombrero\b",
    ],
    "style": [
        r"\bcamo\b",
        r"\bcamouflage\b",
        r"\bvintage\b",
        r"\bretro\b",
        r"\bluxury\b",
        r"\bdesigner\b",
        r"\bunstructured\b",
        r"\bdistressed\b",
    ],
}

RISK_PATTERNS = [
    r"\bnew era\b",
    r"\b59fifty\b",
    r"\b9forty\b",
    r"\b9fifty\b",
    r"\brichardson\b",
    r"\bnike\b",
    r"\badidas\b",
    r"\bpuma\b",
    r"\bunder armour\b",
    r"\bjordan\b",
    r"\bmlb\b",
    r"\bnba\b",
    r"\bnfl\b",
    r"\bgucci\b",
    r"\blouis vuitton\b",
    r"\bchrome hearts\b",
]

NOISE_PATTERNS_BY_INDUSTRY = {
    "hats": [
        r"\bhoodie",
        r"\bt-?shirt",
        r"\bshirt\b",
        r"\bbottle\b",
        r"\bmachine\b",
        r"\bheadset\b",
        r"\bwheel\b",
        r"\bperfume\b",
        r"\bgloves?\b",
        r"\bjacket\b",
        r"\bjeans\b",
        r"\bpatches\b",
    ],
    "apparel": [
        r"\bbottle\b",
        r"\bwheel\b",
        r"\bperfume\b",
        r"\bheadset\b",
        r"\bmachine\b",
    ],
}

CORE_PRODUCT_PATTERNS_BY_INDUSTRY = {
    "hats": [
        r"\bcap\b",
        r"\bcaps\b",
        r"\bhat\b",
        r"\bhats\b",
        r"\bbaseball cap",
        r"\btrucker hat",
        r"\bsnapback",
        r"\bbucket hat",
        r"\bdad hat",
        r"\bbeanie",
        r"\bvisor",
        r"\bgorras\b",
        r"\bgorra\b",
    ],
    "apparel": [
        r"\bhoodie",
        r"\bt-?shirt",
        r"\bsweatshirt",
        r"\bjacket",
        r"\bpants",
        r"\bshorts",
        r"\bdress",
        r"\btracksuit",
        r"\bactivewear",
        r"\buniform",
    ],
}

TOKEN_STOPWORDS = {
    "a",
    "an",
    "and",
    "the",
    "for",
    "with",
    "of",
    "in",
    "on",
    "to",
    "by",
    "de",
    "la",
    "para",
}


@dataclass
class KeywordStat:
    phrase: str
    count: int = 0
    pv: float = 0.0
    clicks: float = 0.0
    conversion_sum: float = 0.0
    ctr_sum: float = 0.0
    metric_count: int = 0
    samples: list[str] = field(default_factory=list)

    @property
    def avg_conversion(self) -> float:
        return self.conversion_sum / self.metric_count if self.metric_count else 0.0

    @property
    def avg_ctr(self) -> float:
        return self.ctr_sum / self.metric_count if self.metric_count else 0.0

    @property
    def score(self) -> float:
        return self.pv + self.clicks * 25 + self.avg_conversion * 10000 + self.avg_ctr * 3000 + self.count * 5


def read_csv_rows(path: Path) -> tuple[list[dict[str, str]], str]:
    last_error = None
    for encoding in ENCODINGS:
        try:
            with path.open("r", encoding=encoding, newline="") as handle:
                reader = csv.DictReader(handle)
                rows = [dict(row) for row in reader]
            return rows, encoding
        except UnicodeDecodeError as exc:
            last_error = exc
    raise RuntimeError(f"Could not decode CSV: {last_error}")


def normalize_header(header: str) -> str:
    return re.sub(r"\s+", " ", str(header or "").strip().lower())


def map_columns(headers: list[str]) -> dict[str, str]:
    normalized = {normalize_header(header): header for header in headers}
    mapped: dict[str, str] = {}
    for canonical, aliases in COLUMN_ALIASES.items():
        for alias in aliases:
            key = normalize_header(alias)
            if key in normalized:
                mapped[canonical] = normalized[key]
                break
    return mapped


def parse_float(value: Any) -> float:
    if value is None:
        return 0.0
    text = str(value).strip().replace(",", "")
    if not text:
        return 0.0
    try:
        number = float(text)
    except ValueError:
        return 0.0
    if math.isnan(number) or math.isinf(number):
        return 0.0
    return number


def normalize_phrase(text: str) -> str:
    text = str(text or "").lower()
    text = text.replace("men's", "mens").replace("women's", "womens")
    text = re.sub(r"[^a-z0-9\u00c0-\u024f\s-]+", " ", text)
    text = text.replace("-", " ")
    return re.sub(r"\s+", " ", text).strip()


def token_roots(phrase: str) -> list[str]:
    roots = []
    for token in normalize_phrase(phrase).split():
        if len(token) <= 1 or token in TOKEN_STOPWORDS or token.isdigit():
            continue
        roots.append(token)
    return roots


def matches_any(text: str, patterns: list[str]) -> bool:
    return any(re.search(pattern, text, flags=re.I) for pattern in patterns)


def classify_phrase(phrase: str, industry: str) -> list[str]:
    text = normalize_phrase(phrase)
    categories = []

    core_patterns = CORE_PRODUCT_PATTERNS_BY_INDUSTRY.get(industry, [])
    if core_patterns and matches_any(text, core_patterns):
        categories.append("core_product_phrases")

    for category, patterns in CATEGORY_PATTERNS.items():
        if matches_any(text, patterns):
            categories.append(category)

    if matches_any(text, RISK_PATTERNS):
        categories.append("risk_terms")

    noise_patterns = NOISE_PATTERNS_BY_INDUSTRY.get(industry, [])
    if noise_patterns and matches_any(text, noise_patterns):
        categories.append("possible_noise")

    if not categories:
        categories.append("uncategorized")
    return categories


def add_stat(bucket: dict[str, KeywordStat], phrase: str, row: dict[str, str], cols: dict[str, str]) -> None:
    phrase = normalize_phrase(phrase)
    if not phrase:
        return
    stat = bucket.setdefault(phrase, KeywordStat(phrase=phrase))
    pv = parse_float(row.get(cols.get("pv", "")))
    clicks = parse_float(row.get(cols.get("clicks", "")))
    conversion = parse_float(row.get(cols.get("conversion", "")))
    ctr = parse_float(row.get(cols.get("ctr", "")))
    stat.count += 1
    stat.pv += pv
    stat.clicks += clicks
    stat.conversion_sum += conversion
    stat.ctr_sum += ctr
    stat.metric_count += 1
    if len(stat.samples) < 5:
        keyword_col = cols.get("keyword")
        sample = str(row.get(keyword_col, phrase)) if keyword_col else phrase
        if sample and sample not in stat.samples:
            stat.samples.append(sample)


def analyze(rows: list[dict[str, str]], cols: dict[str, str], industry: str) -> dict[str, list[KeywordStat]]:
    phrase_stats: dict[str, KeywordStat] = {}
    root_stats: dict[str, KeywordStat] = {}

    keyword_col = cols.get("keyword")
    if not keyword_col:
        raise RuntimeError("Could not find keyword column in CSV.")

    for row in rows:
        keyword = str(row.get(keyword_col, "")).strip()
        if not keyword:
            continue
        add_stat(phrase_stats, keyword, row, cols)
        for root in set(token_roots(keyword)):
            add_stat(root_stats, root, row, cols)

    grouped: dict[str, list[KeywordStat]] = defaultdict(list)
    for stat in phrase_stats.values():
        for category in classify_phrase(stat.phrase, industry):
            grouped[category].append(stat)

    grouped["hot_roots"] = list(root_stats.values())

    for category in list(grouped.keys()):
        grouped[category] = sorted(grouped[category], key=lambda item: item.score, reverse=True)

    return grouped


def stat_to_dict(stat: KeywordStat) -> dict[str, Any]:
    return {
        "phrase": stat.phrase,
        "count": stat.count,
        "pv": round(stat.pv, 2),
        "clicks": round(stat.clicks, 2),
        "avg_conversion": round(stat.avg_conversion, 4),
        "avg_ctr": round(stat.avg_ctr, 4),
        "score": round(stat.score, 2),
        "samples": stat.samples,
    }


def render_section(title: str, stats: list[KeywordStat], limit: int) -> str:
    lines = [f"## {title}", ""]
    if not stats:
        lines.extend(["No candidates found.", ""])
        return "\n".join(lines)
    lines.append("| Phrase | Score | PV | Clicks | Avg Conv | Count |")
    lines.append("|---|---:|---:|---:|---:|---:|")
    for stat in stats[:limit]:
        phrase = stat.phrase.replace("|", "\\|")
        lines.append(
            f"| `{phrase}` | {stat.score:.1f} | {stat.pv:.0f} | {stat.clicks:.0f} | {stat.avg_conversion:.4f} | {stat.count} |"
        )
    lines.append("")
    return "\n".join(lines)


def render_markdown(
    source: Path,
    industry: str,
    encoding: str,
    rows: list[dict[str, str]],
    cols: dict[str, str],
    grouped: dict[str, list[KeywordStat]],
    limit: int,
) -> str:
    now = dt.datetime.now().strftime("%Y-%m-%d %H:%M")
    lines = [
        f"# Keyword Profile: {industry}",
        "",
        f"- Source: `{source}`",
        f"- Generated: {now}",
        f"- Encoding: `{encoding}`",
        f"- Rows: {len(rows)}",
        f"- Column mapping: `{json.dumps(cols, ensure_ascii=False)}`",
        "",
        "Use this profile as a review artifact. Merge selected generic terms into the relevant industry reference only after checking noise and trademark risk.",
        "",
    ]
    sections = [
        ("Core Product Phrases", "core_product_phrases"),
        ("Custom And Logo Intent", "custom_logo_intent"),
        ("Craft And Decoration", "craft_decoration"),
        ("Audience", "audience"),
        ("Scene And Usage", "scene_usage"),
        ("Function", "function"),
        ("B2B Purchase Intent", "b2b_purchase"),
        ("Mixed Language Traffic", "mixed_language"),
        ("Style", "style"),
        ("Hot Roots", "hot_roots"),
        ("Risk Terms", "risk_terms"),
        ("Possible Noise", "possible_noise"),
        ("Uncategorized", "uncategorized"),
    ]
    for title, key in sections:
        lines.append(render_section(title, grouped.get(key, []), limit))
    return "\n".join(lines).rstrip() + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Analyze Alibaba keyword CSV files into industry keyword profiles.")
    parser.add_argument("csv_path", help="Path to the keyword CSV.")
    parser.add_argument("--industry", default="hats", help="Industry profile name, e.g. hats or apparel.")
    parser.add_argument("--out-dir", default="", help="Output directory. Defaults to CSV parent.")
    parser.add_argument("--limit", type=int, default=30, help="Rows per Markdown section.")
    args = parser.parse_args()

    csv_path = Path(args.csv_path)
    if not csv_path.exists():
        raise SystemExit(f"CSV not found: {csv_path}")

    rows, encoding = read_csv_rows(csv_path)
    if not rows:
        raise SystemExit("CSV has no rows.")
    cols = map_columns(list(rows[0].keys()))
    if "keyword" not in cols:
        raise SystemExit("Could not identify keyword column.")

    industry = normalize_phrase(args.industry) or "general"
    grouped = analyze(rows, cols, industry)
    out_dir = Path(args.out_dir) if args.out_dir else csv_path.parent
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    base = out_dir / f"keyword-profile-{industry}-{stamp}"

    md_path = base.with_suffix(".md")
    json_path = base.with_suffix(".json")
    md_path.write_text(
        render_markdown(csv_path, industry, encoding, rows, cols, grouped, args.limit),
        encoding="utf-8",
    )
    json_payload = {
        "source": str(csv_path),
        "industry": industry,
        "encoding": encoding,
        "row_count": len(rows),
        "columns": cols,
        "categories": {
            key: [stat_to_dict(stat) for stat in stats[: max(args.limit, 100)]]
            for key, stats in grouped.items()
        },
    }
    json_path.write_text(json.dumps(json_payload, ensure_ascii=False, indent=2), encoding="utf-8")

    print(json.dumps({"ok": True, "markdown": str(md_path), "json": str(json_path)}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

