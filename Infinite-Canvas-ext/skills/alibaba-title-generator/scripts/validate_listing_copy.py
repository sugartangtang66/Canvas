#!/usr/bin/env python3
"""Validate Alibaba title, subtitle, product keyword, and translation candidates."""

from __future__ import annotations

import argparse
import html
import json
import re
import sys
from dataclasses import dataclass, field
from typing import Any


TITLE_LIMIT = 128
SUBTITLE_LIMIT = 128
PRODUCT_KEYWORDS_LIMIT = 384
KEYWORD_INTRO_LIMIT = PRODUCT_KEYWORDS_LIMIT
TITLE_MIN = 90
SUBTITLE_MIN = 70
PRODUCT_KEYWORDS_MIN = 260

SUPPORTED_TRANSLATION_LANGUAGES: dict[str, str] = {
    "de": "German",
    "es": "Spanish",
    "fr": "French",
    "it": "Italian",
    "pt": "Portuguese",
    "ru": "Russian",
    "ja": "Japanese",
    "ar": "Arabic",
    "ko": "Korean",
    "tr": "Turkish",
    "th": "Thai",
    "vi": "Vietnamese",
    "nl": "Dutch",
    "id": "Indonesian",
    "he": "Hebrew",
    "hi": "Hindi",
    "zh": "Simplified Chinese",
}

LANGUAGE_SCRIPT_PATTERNS: dict[str, str] = {
    "zh": r"[\u4e00-\u9fff]",
    "ja": r"[\u3040-\u30ff\u4e00-\u9fff]",
    "ko": r"[\uac00-\ud7af]",
    "ru": r"[\u0400-\u04ff]",
    "ar": r"[\u0600-\u06ff]",
    "he": r"[\u0590-\u05ff]",
    "th": r"[\u0e00-\u0e7f]",
    "hi": r"[\u0900-\u097f]",
}

LATIN_LANGUAGE_CODES = {"de", "es", "fr", "it", "pt", "tr", "vi", "nl", "id"}

MOJIBAKE_PATTERNS: tuple[tuple[str, str], ...] = (
    (r"�", "Unicode replacement character detected."),
    (r"锛|銆|鈥|鐢|涓|绾|Ã|Â|â€|â€™|â€œ|â€\x9d", "Likely mojibake detected."),
    (r"\\u[0-9a-fA-F]{4}", "Escaped Unicode sequence leaked as plain text."),
    (r"&(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);", "HTML entity leaked as plain text."),
)

SPECIAL_SYMBOL_PATTERN = re.compile(r"[@!?$^{}\[\]~\\]")
CONTACT_PATTERN = re.compile(
    r"(?i)(whats\s*app|wechat|telegram|skype|email|e-mail|phone|tel[:：]?|"
    r"\+?\d[\d\s().-]{7,}\d|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})"
)

RISK_TERMS = {
    "new era": "Trademark risk: New Era",
    "59fifty": "Trademark/model risk: 59FIFTY",
    "9forty": "Trademark/model risk: 9FORTY",
    "9fifty": "Trademark/model risk: 9FIFTY",
    "richardson": "Trademark risk: Richardson",
    "nike": "Trademark risk: Nike",
    "adidas": "Trademark risk: Adidas",
    "puma": "Trademark risk: Puma",
    "under armour": "Trademark risk: Under Armour",
    "jordan": "Trademark risk: Jordan",
    "mlb": "League trademark risk: MLB",
    "nba": "League trademark risk: NBA",
    "nfl": "League trademark risk: NFL",
    "ncaa": "League trademark risk: NCAA",
    "gucci": "Trademark risk: Gucci",
    "louis vuitton": "Trademark risk: Louis Vuitton",
    "chrome hearts": "Trademark risk: Chrome Hearts",
    "melin": "Trademark risk: Melin",
}

TIGHT_PHRASES = (
    ("custom logo embroidered", 3),
    ("custom embroidered", 4),
    ("custom logo", 4),
    ("quick dry", 4),
    ("dry fit", 4),
    ("for men", 4),
    ("for women", 4),
    ("baseball cap", 5),
    ("running cap", 5),
    ("golf cap", 5),
    ("sports cap", 5),
    ("trucker hat", 5),
    ("trucker cap", 5),
    ("bucket hat", 5),
    ("private label", 4),
    ("screen print", 4),
    ("oem odm", 4),
)

LOW_VALUE_REPEAT_ROOTS = (
    ("cap", 8),
    ("hat", 8),
    ("custom", 6),
    ("logo", 6),
    ("sports", 6),
    ("wholesale", 5),
    ("manufacturer", 5),
)


@dataclass
class TranslationReport:
    language: str
    language_name: str
    title: str
    subtitle: str
    product_keywords: str
    title_length: int
    subtitle_length: int
    product_keywords_length: int
    encoding_ok: bool
    ok: bool
    warnings: list[str] = field(default_factory=list)


@dataclass
class CandidateReport:
    title: str
    subtitle: str
    product_keywords: str
    keyword_intro: str
    title_length: int
    subtitle_length: int
    product_keywords_length: int
    keyword_intro_length: int
    ok: bool
    warnings: list[str] = field(default_factory=list)
    risk_terms: list[str] = field(default_factory=list)
    coverage: list[str] = field(default_factory=list)
    translation_reports: dict[str, dict[str, Any]] = field(default_factory=dict)


def normalize_space(text: Any) -> str:
    return re.sub(r"\s+", " ", str(text or "")).strip()


def tokenize(text: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", text.lower())


def is_mostly_uppercase(text: str) -> bool:
    letters = re.findall(r"[A-Za-z]", text)
    if len(letters) < 8:
        return False
    upper = sum(1 for char in letters if char.isupper())
    return upper / len(letters) >= 0.86


def find_risk_terms(text: str) -> list[str]:
    lowered = text.lower()
    found = []
    for term, message in RISK_TERMS.items():
        if re.search(rf"(?<![a-z0-9]){re.escape(term)}(?![a-z0-9])", lowered):
            found.append(message)
    return found


def find_mojibake_warnings(text: str) -> list[str]:
    warnings = []
    if html.unescape(text) != text and re.search(MOJIBAKE_PATTERNS[-1][0], text):
        warnings.append(MOJIBAKE_PATTERNS[-1][1])
    for pattern, message in MOJIBAKE_PATTERNS:
        if re.search(pattern, text):
            warnings.append(message)
    return list(dict.fromkeys(warnings))


def find_platform_warnings(text: str, field_name: str) -> list[str]:
    warnings = []
    if CONTACT_PATTERN.search(text):
        warnings.append(f"{field_name} contains contact information, which is not allowed.")
    if SPECIAL_SYMBOL_PATTERN.search(text):
        warnings.append(f"{field_name} contains risky special symbols.")
    if is_mostly_uppercase(text):
        warnings.append(f"{field_name} should not be written in all caps.")
    warnings.extend(f"{field_name}: {warning}" for warning in find_mojibake_warnings(text))
    return warnings


def find_repetition_warnings(text: str) -> list[str]:
    warnings = []
    lowered = text.lower()
    tokens = tokenize(lowered)

    for root, threshold in LOW_VALUE_REPEAT_ROOTS:
        count = tokens.count(root)
        if count >= threshold:
            warnings.append(f"Potential keyword stuffing: `{root}` appears {count} times.")

    for phrase, threshold in TIGHT_PHRASES:
        count = lowered.count(phrase)
        if count >= threshold:
            warnings.append(f"Repeated tight phrase: `{phrase}` appears {count} times.")

    if re.search(r"\b(cap hat cap|hat cap hat|custom logo custom|logo custom logo)\b", lowered):
        warnings.append("Awkward repeated phrase order detected.")

    return warnings


def find_order_warnings(text: str) -> list[str]:
    lowered = text.lower()
    warnings = []
    if "custom" in lowered and "logo" in lowered:
        custom_pos = lowered.find("custom")
        logo_pos = lowered.find("logo")
        if logo_pos < custom_pos and "custom logo" not in lowered:
            warnings.append("Keyword order may be weak: prefer `custom logo`.")
    if "quick" in lowered and "dry" in lowered and "quick dry" not in lowered:
        warnings.append("Keyword order may be weak: prefer `quick dry`.")
    if "baseball" in lowered and "cap" in lowered and "baseball cap" not in lowered:
        warnings.append("Keyword order may be weak: prefer `baseball cap`.")
    if "trucker" in lowered and "cap" in lowered and "trucker cap" not in lowered and "trucker hat" not in lowered:
        warnings.append("Keyword order may be weak: prefer `trucker cap` or `trucker hat`.")
    return warnings


def find_keyword_paragraph_warnings(product_keywords: str) -> list[str]:
    warnings = []
    if not product_keywords:
        return warnings

    comma_count = product_keywords.count(",") + product_keywords.count("，")
    if comma_count > 2:
        warnings.append("product_keywords should be one flowing keyword paragraph, not a comma-heavy list.")

    fragments = [part.strip() for part in re.split(r"[,，;；|]+", product_keywords) if part.strip()]
    if len(fragments) >= 4:
        short_fragments = [part for part in fragments if len(part.split()) <= 5]
        if len(short_fragments) >= 3:
            warnings.append("product_keywords looks like scattered keyword fragments; combine them into readable phrase order.")

    if re.search(r"(?im)^\s*[-*]\s+", product_keywords):
        warnings.append("product_keywords should not use bullet-list formatting.")

    return warnings


def find_title_subtitle_relationship_warnings(title: str, subtitle: str) -> list[str]:
    warnings = []
    if not title or not subtitle:
        return warnings
    title_tokens = set(tokenize(title))
    subtitle_tokens = set(tokenize(subtitle))
    if title_tokens and subtitle_tokens:
        overlap = len(title_tokens & subtitle_tokens) / len(title_tokens | subtitle_tokens)
        if overlap >= 0.82:
            warnings.append("subtitle is too similar to title; use it to expand variants, scenes, or selling points.")
    product_roots = {"cap", "caps", "hat", "hats", "gorras", "hoodie", "shirt", "jacket", "pants", "dress"}
    if not (title_tokens & product_roots):
        warnings.append("title must contain a clear product root.")
    if subtitle and not (subtitle_tokens & product_roots):
        warnings.append("subtitle should contain a clear product root or product-root variant.")
    return warnings


def detect_coverage(text: str) -> list[str]:
    lowered = text.lower()
    coverage = []
    checks = [
        "custom",
        "custom logo",
        "logo",
        "embroidered",
        "embroidery",
        "running",
        "golf",
        "sports",
        "outdoor",
        "quick dry",
        "dry fit",
        "waterproof",
        "for men",
        "for women",
        "wholesale",
        "manufacturer",
        "supplier",
        "oem odm",
        "gorras",
        "gorra",
        "private label",
        "screen print",
        "hoodie",
        "t-shirt",
        "jacket",
        "baseball cap",
        "trucker cap",
        "snapback",
        "dad hat",
        "5 panel camp cap",
        "bucket hat",
        "running cap",
        "golf cap",
        "sports cap",
    ]
    for phrase in checks:
        if phrase in lowered:
            coverage.append(phrase)
    return coverage


def translation_script_warnings(language: str, combined_text: str) -> list[str]:
    if not combined_text:
        return []
    if language in LANGUAGE_SCRIPT_PATTERNS and not re.search(LANGUAGE_SCRIPT_PATTERNS[language], combined_text):
        return [f"{language} translation does not contain the expected script characters."]
    if language in LATIN_LANGUAGE_CODES and not re.search(r"[A-Za-zÀ-ɏ]", combined_text):
        return [f"{language} translation does not contain Latin text."]
    return []


def validate_translation(language: str, translation: dict[str, Any]) -> TranslationReport:
    language = normalize_space(language).lower()
    title = normalize_space(translation.get("title", ""))
    subtitle = normalize_space(translation.get("subtitle", ""))
    product_keywords = normalize_space(translation.get("product_keywords") or translation.get("keyword_intro") or "")
    combined = normalize_space(f"{title} {subtitle} {product_keywords}")
    warnings = []

    if language not in SUPPORTED_TRANSLATION_LANGUAGES:
        warnings.append(f"Unsupported translation language: {language}.")
    if not title:
        warnings.append("Missing translated title.")
    if not subtitle:
        warnings.append("Missing translated subtitle.")
    if not product_keywords:
        warnings.append("Missing translated product_keywords.")
    if len(title) >= TITLE_LIMIT:
        warnings.append(f"translated title must be less than {TITLE_LIMIT} characters; got {len(title)}.")
    if len(subtitle) >= SUBTITLE_LIMIT:
        warnings.append(f"translated subtitle must be less than {SUBTITLE_LIMIT} characters; got {len(subtitle)}.")
    if len(product_keywords) >= PRODUCT_KEYWORDS_LIMIT:
        warnings.append(
            f"translated product_keywords must be less than {PRODUCT_KEYWORDS_LIMIT} characters; got {len(product_keywords)}."
        )
    warnings.extend(find_platform_warnings(combined, f"{language} translation"))
    warnings.extend(translation_script_warnings(language, combined))
    risk_terms = find_risk_terms(combined)
    warnings.extend(risk_terms)
    warnings = list(dict.fromkeys(warnings))
    encoding_ok = not any(
        "mojibake" in warning.lower()
        or "replacement character" in warning.lower()
        or "escaped unicode" in warning.lower()
        or "html entity" in warning.lower()
        or "expected script" in warning.lower()
        for warning in warnings
    )

    return TranslationReport(
        language=language,
        language_name=SUPPORTED_TRANSLATION_LANGUAGES.get(language, "Unknown"),
        title=title,
        subtitle=subtitle,
        product_keywords=product_keywords,
        title_length=len(title),
        subtitle_length=len(subtitle),
        product_keywords_length=len(product_keywords),
        encoding_ok=encoding_ok,
        ok=not warnings,
        warnings=warnings,
    )


def validate_candidate(candidate: dict[str, Any]) -> CandidateReport:
    title = normalize_space(candidate.get("title", ""))
    subtitle = normalize_space(candidate.get("subtitle", ""))
    product_keywords = normalize_space(candidate.get("product_keywords") or candidate.get("keyword_intro") or "")
    keyword_intro = normalize_space(candidate.get("keyword_intro") or product_keywords)
    combined = f"{title} {subtitle} {product_keywords}"
    warnings = []

    if not title:
        warnings.append("Missing title.")
    if not product_keywords:
        warnings.append("Missing product_keywords/keyword_intro.")
    if len(title) >= TITLE_LIMIT:
        warnings.append(f"title must be less than {TITLE_LIMIT} characters; got {len(title)}.")
    if title and len(title) < TITLE_MIN:
        warnings.append(f"title should be at least {TITLE_MIN} characters for stronger coverage; got {len(title)}.")
    if subtitle:
        if len(subtitle) >= SUBTITLE_LIMIT:
            warnings.append(f"subtitle must be less than {SUBTITLE_LIMIT} characters; got {len(subtitle)}.")
        if len(subtitle) < SUBTITLE_MIN:
            warnings.append(f"subtitle should usually be at least {SUBTITLE_MIN} characters for stronger coverage; got {len(subtitle)}.")
    if len(product_keywords) >= PRODUCT_KEYWORDS_LIMIT:
        warnings.append(
            f"product_keywords must be less than {PRODUCT_KEYWORDS_LIMIT} characters; got {len(product_keywords)}."
        )
    if product_keywords and len(product_keywords) < PRODUCT_KEYWORDS_MIN:
        warnings.append(
            f"product_keywords should be at least {PRODUCT_KEYWORDS_MIN} characters for stronger coverage; got {len(product_keywords)}."
        )
    if len(title.split()) < 4 and title:
        warnings.append("Title looks too thin for Alibaba search coverage.")

    warnings.extend(find_platform_warnings(title, "title"))
    if subtitle:
        warnings.extend(find_platform_warnings(subtitle, "subtitle"))
    warnings.extend(find_platform_warnings(product_keywords, "product_keywords"))
    warnings.extend(find_repetition_warnings(combined))
    warnings.extend(find_order_warnings(combined))
    warnings.extend(find_keyword_paragraph_warnings(product_keywords))
    warnings.extend(find_title_subtitle_relationship_warnings(title, subtitle))
    risk_terms = find_risk_terms(combined)
    warnings.extend(risk_terms)

    translation_reports: dict[str, dict[str, Any]] = {}
    translations = candidate.get("translations") or {}
    if isinstance(translations, dict):
        for language, translation in translations.items():
            if isinstance(translation, dict):
                report = validate_translation(language, translation)
                translation_reports[language] = report.__dict__
                if not report.ok:
                    warnings.append(f"translation `{language}` failed validation.")
            else:
                warnings.append(f"translation `{language}` must be an object.")

    warnings = list(dict.fromkeys(warnings))
    return CandidateReport(
        title=title,
        subtitle=subtitle,
        product_keywords=product_keywords,
        keyword_intro=keyword_intro,
        title_length=len(title),
        subtitle_length=len(subtitle),
        product_keywords_length=len(product_keywords),
        keyword_intro_length=len(keyword_intro),
        ok=not warnings,
        warnings=warnings,
        risk_terms=list(dict.fromkeys(risk_terms)),
        coverage=detect_coverage(combined),
        translation_reports=translation_reports,
    )


def load_payload(args: argparse.Namespace) -> Any:
    if args.json:
        return json.loads(args.json)
    if args.file:
        with open(args.file, "r", encoding="utf-8-sig") as handle:
            return json.load(handle)
    raw = sys.stdin.read().strip()
    if raw:
        return json.loads(raw)
    raise SystemExit("Provide --json, --file, or JSON through stdin.")


def coerce_candidates(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, dict) and isinstance(payload.get("titles"), list):
        return [item for item in payload["titles"] if isinstance(item, dict)]
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if isinstance(payload, dict) and any(key in payload for key in ("title", "subtitle", "product_keywords", "keyword_intro", "translations")):
        return [payload]
    raise SystemExit("JSON must be a candidate object, a list, or an object with a `titles` list.")


def validate_payload(payload: Any, *, translations_only: bool = False) -> dict[str, Any]:
    candidates = coerce_candidates(payload)
    if translations_only:
        translation_reports: list[dict[str, Any]] = []
        for candidate_index, candidate in enumerate(candidates):
            translations = candidate.get("translations") or {}
            if isinstance(translations, dict):
                for language, translation in translations.items():
                    if isinstance(translation, dict):
                        report = validate_translation(language, translation).__dict__
                    else:
                        report = {
                            "language": language,
                            "language_name": SUPPORTED_TRANSLATION_LANGUAGES.get(language, "Unknown"),
                            "title": "",
                            "subtitle": "",
                            "product_keywords": "",
                            "title_length": 0,
                            "subtitle_length": 0,
                            "product_keywords_length": 0,
                            "encoding_ok": False,
                            "ok": False,
                            "warnings": [f"translation `{language}` must be an object."],
                        }
                    report["candidate_index"] = candidate_index
                    translation_reports.append(report)
        ok = bool(translation_reports) and all(report.get("ok") for report in translation_reports)
        return {
            "ok": ok,
            "translation_count": len(translation_reports),
            "translation_reports": translation_reports,
        }

    reports = [validate_candidate(candidate) for candidate in candidates]
    ok = all(report.ok for report in reports)
    return {
        "ok": ok,
        "count": len(reports),
        "reports": [report.__dict__ for report in reports],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate Alibaba title, subtitle, keyword, and translation candidates.")
    parser.add_argument("--json", help="JSON payload string.")
    parser.add_argument("--file", help="Path to a JSON payload file.")
    parser.add_argument("--translations-only", action="store_true", help="Validate only translations in the payload.")
    args = parser.parse_args()

    payload = load_payload(args)
    output = validate_payload(payload, translations_only=args.translations_only)
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0 if output.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
