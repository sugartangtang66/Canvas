#!/usr/bin/env python3
"""Generate Alibaba title copy with per-store ledger allocation."""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import math
import os
import re
import sys
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from functools import lru_cache
from pathlib import Path
from typing import Any

try:
    from validate_listing_copy import validate_candidate, validate_payload
except Exception:  # pragma: no cover - keeps the engine importable in unusual paths.
    validate_candidate = None
    validate_payload = None


TITLE_LIMIT = 128
SUBTITLE_LIMIT = 128
KEYWORD_INTRO_LIMIT = 384
SELLING_POINTS_LIMIT = 320
TITLE_TARGET_MIN = 90
SUBTITLE_TARGET_MIN = 70
KEYWORD_INTRO_TARGET_MIN = 260
SELLING_POINTS_TARGET_MIN = 120
DEFAULT_LEDGER_ROOT = Path("E:/Works/title_ledgers/alibaba")
TERM_TARGET_BASE = 100
SUPPORTED_TRANSLATION_LANGUAGES = (
    "de",
    "es",
    "fr",
    "it",
    "pt",
    "ru",
    "ja",
    "ar",
    "ko",
    "tr",
    "th",
    "vi",
    "nl",
    "id",
    "he",
    "hi",
    "zh",
)
ANGLE_IDS = (
    "craft_led",
    "scene_led",
    "b2b_led",
    "material_led",
    "market_language_led",
    "style_led",
)
CORE_HOT_CATEGORIES = {"custom", "b2b", "product", "mixed"}
LOW_VALUE_PROFILE_NOISE = {
    "hoodie",
    "hoodies",
    "t shirt",
    "t-shirt",
    "shirt",
    "jacket",
    "patches",
    "bottle",
    "machine",
    "perfume",
    "wheel",
    "solar",
    "pixel",
    "wig",
    "caja",
    "cajas",
    "box",
    "boxes",
    "new",
    "era",
    "fitted",
}
PROFILE_NOISE_SUBSTRINGS = (
    "hoodie",
    "t shirt",
    "t-shirt",
    "shirt",
    "jacket",
    "jeans",
    "bottle",
    "machine",
    "perfume",
    "wheel",
    "solar",
    "pixel",
    "patch cord",
    "distressed jeans",
    "custom pins",
    "pins for hats",
    "machine",
    "maquina",
    "bordar",
    "key caps",
    "costum",
    "originales",
    "planas",
    "premium",
    "wig cap",
    "hd wig",
    "caja",
    "cajas",
    "weight loss",
    "lenticular",
    "camouflage",
    "barbas",
    "dandy",
)
PROFILE_REQUIREMENT_PATTERNS = (
    (("baseball",), ("baseball",)),
    (("beisbol", "bisbol", "béisbol"), ("baseball",)),
    (("fedora",), ("fedora",)),
    (("trucker",), ("trucker",)),
    (("bucket",), ("bucket",)),
    (("snapback", "snap back"), ("snapback", "snap back")),
    (("beanie",), ("beanie",)),
    (("boonie",), ("boonie",)),
    (("dad hat", "dad cap"), ("dad hat", "dad cap")),
    (("5 panel", "five panel", "5 paneles", "camp cap"), ("5 panel", "five panel", "camp cap")),
    (("6 panel", "six panel"), ("6 panel", "six panel")),
    (("unstructured",), ("unstructured",)),
    (("structured",), ("structured",)),
    (("golf",), ("golf",)),
    (("running",), ("running",)),
    (("sports", "sport", "deportiva", "deportivas"), ("sports", "outdoor sports", "running", "golf", "fishing", "camping")),
    (("fishing",), ("fishing",)),
    (("camping",), ("camping",)),
    (("kids", "kid", "baby", "child", "children"), ("kids", "baby", "child", "children")),
    (("women", "woman", "womens", "ladies"), ("women", "woman", "ladies")),
    (("men", "mens", "man", "hombre", "hombres"), ("men", "mens", "man", "hombre", "hombres")),
    (("waterproof",), ("waterproof",)),
    (("quick dry", "dry fit", "dryfit"), ("quick dry", "dry fit", "dryfit")),
    (("sun protection", "uv protection"), ("sun protection", "uv protection")),
    (("breathable",), ("breathable",)),
    (("rubber patch",), ("rubber",)),
    (("pvc patch",), ("pvc",)),
    (("leather patch",), ("leather",)),
    (("woven patch", "woven label"), ("woven",)),
    (("embroidered", "embroidery"), ("embroidery", "embroidered", "applique", "patch")),
    (("adjustable",), ("adjustable", "buckle", "closure", "metal buckle")),
    (("camo",), ("camo",)),
    (("vintage",), ("vintage",)),
    (("distressed",), ("distressed",)),
    (("luxury",), ("luxury",)),
    (("designer",), ("designer",)),
    (("straw",), ("straw",)),
    (("blank", "plain"), ("blank", "plain")),
    (("fitted",), ("fitted",)),
    (("velcro",), ("velcro", "hook loop")),
)
PROFILE_NOISE_PHRASES = {
    "custom patches",
    "custom pins for hats",
    "gorras g5",
    "gorras barbas hats",
    "gorras dandy hat s",
    "barbas hats",
    "dandy hat s",
    "dandy hat s caps",
    "gorras top quality",
    "gorras originales",
    "gorras planas",
    "gorras premium",
    "gorra de bisbol",
    "gorra de béisbol",
    "gorra dandy",
    "gorra barbas",
    "maquina de bordar gorras",
    "hd wig caps wholesale",
    "cajas personalizadas para gorras",
    "gorras beisbol",
    "camouflage caps",
    "weight loss patch",
    "lenticular patch",
    "custom key caps",
    "caps costum logo",
    "patches custom embroidery machine",
    "patches custom embroidery",
    "snapback cap printing",
    "shower caps for women waterproof",
}
HAT_STYLE_MARKERS = {
    "baseball": ("baseball", "beisbol", "bisbol", "béisbol"),
    "trucker": ("trucker",),
    "bucket": ("bucket",),
    "snapback": ("snapback", "snap back"),
    "golf": ("golf",),
    "running": ("running",),
    "fedora": ("fedora",),
    "beanie": ("beanie",),
    "boonie": ("boonie",),
    "dad hat": ("dad hat", "dad cap"),
    "5 panel": ("5 panel", "five panel", "camp cap", "5 paneles"),
    "visor": ("visor",),
    "sun": ("sun hat", "sun cap"),
}
HAT_TYPES = (
    "baseball cap",
    "trucker hat",
    "bucket hat",
    "golf cap",
    "running cap",
    "snapback cap",
    "beanie hat",
    "5 panel camp cap",
    "dad hat",
    "visor cap",
    "sun hat",
)
HAT_TYPE_TO_STYLE_KEY = {
    "baseball cap": "baseball",
    "trucker hat": "trucker",
    "bucket hat": "bucket",
    "golf cap": "golf",
    "running cap": "running",
    "snapback cap": "snapback",
    "beanie hat": "beanie",
    "5 panel camp cap": "5 panel",
    "dad hat": "dad hat",
    "visor cap": "visor",
    "sun hat": "sun",
}
STYLE_KEY_TO_HAT_TYPES: dict[str, tuple[str, ...]] = {
    "baseball": ("baseball cap",),
    "trucker": ("trucker hat",),
    "bucket": ("bucket hat",),
    "golf": ("golf cap",),
    "running": ("running cap",),
    "snapback": ("snapback cap",),
    "beanie": ("beanie hat",),
    "5 panel": ("5 panel camp cap",),
    "dad hat": ("dad hat",),
    "visor": ("visor cap",),
    "sun": ("sun hat",),
}
HAT_TRAFFIC_CENTER_ALIASES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("5 panel camp cap", ("5 panel camp cap", "5 panel cap", "five panel cap", "five panel camp cap", "camp cap", "5 panel", "five panel", "5 paneles")),
    ("snapback cap", ("snapback cap", "snapback caps", "snapback hat", "snapback hats", "snapback", "snap back")),
    ("dad hat", ("dad hat", "dad hats", "dad cap", "dad caps")),
    ("trucker hat", ("trucker hat", "trucker hats", "trucker cap", "trucker caps", "mesh trucker")),
    ("bucket hat", ("bucket hat", "bucket hats", "bucket cap", "bucket caps", "fisherman hat")),
    ("baseball cap", ("baseball cap", "baseball caps", "baseball hat", "baseball hats", "ball cap", "ball caps")),
    ("golf cap", ("golf cap", "golf caps", "golf hat", "golf hats")),
    ("running cap", ("running cap", "running caps", "running hat", "running hats", "sports running cap")),
    ("beanie hat", ("beanie hat", "beanie hats", "beanie", "knit beanie")),
    ("visor cap", ("visor cap", "visor caps", "visor hat", "visor hats", "sun visor")),
    ("sun hat", ("sun hat", "sun hats", "sun cap", "sun caps")),
)
HAT_TRAFFIC_CENTER_DISPLAY = {
    "baseball cap": "baseball caps",
    "snapback cap": "snapback hats",
    "dad hat": "dad hats",
    "trucker hat": "trucker hats",
    "bucket hat": "bucket hats",
    "golf cap": "golf caps",
    "running cap": "running caps",
    "beanie hat": "beanie hats",
    "visor cap": "visor caps",
    "sun hat": "sun hats",
    "5 panel camp cap": "5 panel camp cap",
}
DEFAULT_HAT_HUB_CENTERS = ("baseball cap", "snapback cap", "dad hat", "5 panel camp cap", "trucker hat", "bucket hat")
APPAREL_TRAFFIC_CENTERS = (
    "hoodie",
    "t-shirt",
    "sweatshirt",
    "jacket",
    "pants",
    "shorts",
    "dress",
    "tracksuit",
    "activewear",
    "uniform",
)
HAT_TYPE_TERM_GROUPS: dict[str, dict[str, list[str]]] = {
    "baseball": {
        "scene": ["promotion", "team merchandise"],
        "function": ["lightweight"],
        "style": ["structured", "curved brim", "flat brim"],
        "craft": ["flat embroidery", "3d embroidery", "woven label"],
    },
    "trucker": {
        "scene": ["streetwear", "casual wear", "fishing", "beach"],
        "function": ["mesh back", "ventilated", "lightweight"],
        "style": ["foam front", "plastic mesh"],
        "craft": ["screen print", "rubber patch", "PVC patch"],
    },
    "bucket": {
        "scene": ["fishing", "camping", "beach", "outdoor hiking"],
        "function": ["sun protection", "wide brim", "breathable mesh"],
        "style": ["boonie", "rain bucket", "military style"],
        "craft": ["brim stitching", "waterproof coating", "tie dye"],
    },
    "golf": {
        "scene": ["golf course", "country club", "sports tournament"],
        "function": ["performance fabric", "sweatband", "lightweight", "windproof"],
        "style": ["performance cap", "tournament cap", "luxury golf"],
        "craft": ["premium embroidery", "contrast stitching"],
    },
    "running": {
        "scene": ["marathon", "trail running", "hiking"],
        "function": ["quick dry", "dry fit", "moisture wicking", "lightweight", "reflective"],
        "style": ["performance running", "athletic fit", "elastic band"],
        "craft": ["mesh panel", "seamless construction", "reflective print"],
    },
    "snapback": {
        "scene": ["streetwear", "hip hop", "skateboard", "festival"],
        "function": ["structured", "high profile", "low profile"],
        "style": ["flat brim", "curved brim", "high crown", "retro 90s"],
        "craft": ["3d embroidery", "sublimation print", "woven label"],
    },
    "beanie": {
        "scene": ["winter sports", "skiing", "snowboard", "casual winter"],
        "function": ["thermal", "fleece lined", "double layered", "stretch fit"],
        "style": ["cuffed", "slouchy", "pom pom", "knit pattern", "ribbed"],
        "craft": ["cable knit", "rib knit", "fair isle"],
    },
    "5 panel": {
        "scene": ["outdoor sports", "fishing", "hiking", "camping", "promotion"],
        "function": ["low profile", "pre curved brim", "lightweight"],
        "style": ["low profile", "retro", "dad style"],
        "craft": ["flat embroidery", "screen print", "woven patch"],
    },
    "dad hat": {
        "scene": ["casual wear", "streetwear", "promotion"],
        "function": ["low profile", "soft crown", "adjustable"],
        "style": ["vintage", "washed cotton", "curved brim"],
        "craft": ["flat embroidery", "woven label", "screen print"],
    },
}
MATERIAL_TERMS: dict[str, list[str]] = {
    "cotton": ["cotton fabric", "cotton cap"],
    "polyester": ["polyester fabric", "polyester cap"],
    "nylon": ["nylon fabric", "nylon cap"],
    "denim": ["denim fabric", "denim cap"],
    "leather": ["leather material", "leather cap"],
    "straw": ["straw weave", "paper straw", "raffia"],
    "wool": ["wool fabric", "wool cap"],
    "acrylic": ["acrylic knit", "soft acrylic"],
    "canvas": ["canvas fabric", "canvas cap"],
    "corduroy": ["corduroy fabric", "soft corduroy"],
    "suede": ["suede finish", "brushed suede"],
    "mesh": ["mesh fabric", "mesh cap"],
}
STRICT_PRODUCT_CLAIM_ROOTS = (
    "waterproof",
    "water resistant",
    "quick dry",
    "dry fit",
    "dryfit",
    "sun protection",
    "uv protection",
    "breathable",
    "windproof",
    "reflective",
    "moisture wicking",
    "thermal",
    "fleece lined",
    "double layered",
    "stretch fit",
    "lightweight",
    "mesh back",
    "mesh panel",
    "plastic mesh",
    "foam front",
    "flat brim",
    "curved brim",
    "pre curved brim",
    "wide brim",
    "low profile",
    "high profile",
    "soft crown",
    "structured",
    "unstructured",
    "elastic band",
    "sweatband",
    "ripstop",
    "metal buckle",
    "fishing",
    "camping",
    "hiking",
    "outdoor hiking",
    "outdoor sports",
    "golf",
    "golf course",
    "running",
    "marathon",
    "trail running",
    "cycling",
    "beach",
    "streetwear",
    "dad style",
    "country club",
    "sports tournament",
    "screen print",
    "flat embroidery",
    "3d embroidery",
    "premium embroidery",
    "woven label",
    "woven patch",
    "rubber patch",
    "pvc patch",
    "brim stitching",
    "contrast stitching",
    "sublimation print",
    "reflective print",
    "seamless construction",
    "skiing",
    "snowboard",
    "winter sports",
    "rain",
)
TOKEN_EQUIVALENTS = {
    "caps": "cap",
    "hats": "hat",
    "patches": "patch",
    "embroidered": "embroidery",
    "embroider": "embroidery",
    "embroideries": "embroidery",
    "gorras": "gorra",
}
PHRASE_ALIAS_GROUPS = (
    ("cap", "caps"),
    ("hat", "hats"),
    ("gorra", "gorras"),
    ("baseball cap", "baseball caps", "baseball hat", "baseball hats"),
    ("5 panel camp cap", "5 panel", "five panel", "camp cap", "gorra 5 paneles"),
    ("applique patch", "applique embroidery patch", "embroidered patch", "custom embroidered patch"),
    ("metal buckle", "metal buckle adjustable closure", "adjustable closure"),
)
GENERIC_AUDIT_ROOTS = {
    "cap",
    "caps",
    "hat",
    "hats",
    "custom",
    "logo",
    "patch",
    "patches",
    "panel",
    "embroidery",
    "embroidered",
}
GENERIC_RECOMMENDATION_PREFIXES = (
    "high quality",
    "top quality",
)
GENERIC_RECOMMENDATION_PHRASES = {
    "hat manufacturer",
    "cap manufacturer",
    "cap supplier",
    "hat custom",
    "cap custom",
    "hat factory",
    "cap factory",
    "caps wholesale",
    "hats wholesale",
    "wholesale caps",
    "wholesale hats",
    "baseball caps wholesale",
    "wholesale baseball caps",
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
    r"\bncaa\b",
    r"\bgucci\b",
    r"\blouis vuitton\b",
    r"\bchrome hearts\b",
    r"\bmelin\b",
]

CHINESE_VALUE_MAP = {
    "贴布绣": "applique embroidery",
    "平绣": "flat embroidery",
    "3d绣": "3d embroidery",
    "毛巾绣": "chenille embroidery",
    "皮章": "leather patch",
    "胶章": "rubber patch",
    "织唛章": "woven label patch",
    "丝印": "screen print",
    "烫画": "heat transfer print",
    "聚酯纤维": "polyester",
    "涤纶": "polyester",
    "棉": "cotton",
    "金属扣": "metal buckle",
    "铜扣": "metal buckle",
    "魔术贴": "hook loop closure",
    "塑料扣": "plastic snap closure",
    "五页顶": "5 panel",
    "五片帽": "5 panel",
    "瓜皮帽": "camp cap",
    "棒球帽": "baseball cap",
    "卡车帽": "trucker hat",
    "渔夫帽": "bucket hat",
    "运动": "sports",
    "跑步": "running",
    "高尔夫": "golf",
    "户外": "outdoor",
    "男": "men",
    "女": "women",
    "儿童": "kids",
}

TITLE_CASE_OVERRIDES = {
    "oem": "OEM",
    "odm": "ODM",
    "oem odm": "OEM ODM",
    "4u": "4U",
    "4ugear": "4UGEAR",
    "pvc": "PVC",
    "3d": "3D",
    "rf": "RF",
    "dtg": "DTG",
    "uv": "UV",
    "usa": "USA",
}


@dataclass(frozen=True)
class KeywordTerm:
    phrase: str
    category: str
    heat: float = 50.0
    requires: tuple[str, ...] = ()
    excludes: tuple[str, ...] = ()
    high_repeat: bool = False
    source: str = "builtin"
    tier: str = "mid_tail"
    raw_score: float = 0.0


@dataclass
class ProductFacts:
    industry: str
    product_type: str
    product_id: str
    traffic_center: str = ""
    center_terms: list[str] = field(default_factory=list)
    listing_mode: str = "single_product"
    hat_type: str = ""
    material: str = ""
    craft: str = ""
    closure: str = ""
    audience: str = ""
    usage: str = ""
    function: str = ""
    brand_terms: list[str] = field(default_factory=list)
    required_terms: list[str] = field(default_factory=list)
    custom_terms: list[str] = field(default_factory=list)
    mixed_terms: list[str] = field(default_factory=list)
    raw_text: str = ""
    product_fingerprint: str = ""


BUILTIN_HAT_TERMS = [
    KeywordTerm("custom", "custom", 95, high_repeat=True),
    KeywordTerm("custom logo", "custom", 92, high_repeat=True),
    KeywordTerm("personalized", "custom", 72, high_repeat=True),
    KeywordTerm("personalizada", "custom", 78, high_repeat=True),
    KeywordTerm("wholesale", "b2b", 90, high_repeat=True),
    KeywordTerm("manufacturer", "b2b", 82, high_repeat=True),
    KeywordTerm("supplier", "b2b", 72, high_repeat=True),
    KeywordTerm("OEM ODM", "b2b", 78, high_repeat=True),
    KeywordTerm("private label", "b2b", 66, high_repeat=True),
    KeywordTerm("bulk order", "b2b", 68, high_repeat=True),
    KeywordTerm("gorras", "mixed", 88, requires=("hats",), high_repeat=True),
    KeywordTerm("gorra", "mixed", 72, requires=("hats",), high_repeat=True),
    KeywordTerm("baseball cap", "product", 88, requires=("hats",), high_repeat=True),
    KeywordTerm("baseball hats", "product", 84, requires=("hats",), high_repeat=True),
    KeywordTerm("baseball caps", "product", 84, requires=("hats",), high_repeat=True),
    KeywordTerm("caps", "product", 80, requires=("hats",), high_repeat=True),
    KeywordTerm("hats", "product", 80, requires=("hats",), high_repeat=True),
    KeywordTerm("gorras hats", "mixed", 82, requires=("hats",), high_repeat=True),
    KeywordTerm("5 panel camp cap", "style", 86, requires=("5 panel", "camp cap")),
    KeywordTerm("camp cap", "style", 76, requires=("camp cap",)),
    KeywordTerm("applique patch", "craft", 82, requires=("applique",)),
    KeywordTerm("applique embroidery patch", "craft", 80, requires=("applique",)),
    KeywordTerm("embroidered patch", "craft", 78, requires=("patch", "applique", "badge")),
    KeywordTerm("custom embroidered", "craft", 76, requires=("embroidery",), high_repeat=True),
    KeywordTerm("metal buckle", "closure", 80, requires=("metal buckle",)),
    KeywordTerm("adjustable closure", "closure", 75, requires=("buckle", "closure")),
    KeywordTerm("flat brim", "style", 60, requires=("flat brim",)),
    KeywordTerm("unstructured", "style", 58, requires=("unstructured",)),
    KeywordTerm("streetwear", "scene", 63),
    KeywordTerm("outdoor sports", "scene", 70),
    KeywordTerm("promotion", "scene", 64),
    KeywordTerm("team merchandise", "scene", 55, requires=("team",)),
    KeywordTerm("running", "scene", 74, requires=("running",)),
    KeywordTerm("golf", "scene", 74, requires=("golf",)),
    KeywordTerm("fishing", "scene", 68, requires=("fishing",)),
    KeywordTerm("camping", "scene", 66, requires=("camping",)),
    KeywordTerm("for men", "audience", 72, requires=("men",)),
    KeywordTerm("for women", "audience", 70, requires=("women",)),
    KeywordTerm("unisex", "audience", 62, requires=("unisex",)),
    KeywordTerm("kids", "audience", 66, requires=("kids",)),
    KeywordTerm("polyester", "material", 62, requires=("polyester",)),
    KeywordTerm("cotton", "material", 62, requires=("cotton",)),
    KeywordTerm("breathable", "function", 60, requires=("breathable",)),
    KeywordTerm("quick dry", "function", 66, requires=("quick dry",)),
    KeywordTerm("waterproof", "function", 64, requires=("waterproof",)),
    KeywordTerm("sun protection", "function", 60, requires=("sun protection",)),
    KeywordTerm("fashion cap", "style", 58, requires=("fashion",)),
]

BUILTIN_APPAREL_TERMS = [
    KeywordTerm("custom", "custom", 95, high_repeat=True),
    KeywordTerm("custom logo", "custom", 92, high_repeat=True),
    KeywordTerm("private label", "b2b", 84, high_repeat=True),
    KeywordTerm("wholesale", "b2b", 90, high_repeat=True),
    KeywordTerm("manufacturer", "b2b", 82, high_repeat=True),
    KeywordTerm("supplier", "b2b", 72, high_repeat=True),
    KeywordTerm("OEM ODM", "b2b", 78, high_repeat=True),
    KeywordTerm("embroidered", "craft", 72, requires=("embroidery",)),
    KeywordTerm("screen print", "craft", 70, requires=("print",)),
    KeywordTerm("hoodie", "product", 80, requires=("hoodie",)),
    KeywordTerm("t-shirt", "product", 80, requires=("t-shirt",)),
    KeywordTerm("jacket", "product", 78, requires=("jacket",)),
    KeywordTerm("activewear", "scene", 72),
    KeywordTerm("streetwear", "scene", 70),
    KeywordTerm("sports", "scene", 68),
    KeywordTerm("for men", "audience", 72, requires=("men",)),
    KeywordTerm("for women", "audience", 70, requires=("women",)),
    KeywordTerm("unisex", "audience", 62, requires=("unisex",)),
    KeywordTerm("polyester", "material", 62, requires=("polyester",)),
    KeywordTerm("cotton", "material", 62, requires=("cotton",)),
    KeywordTerm("fleece", "material", 62, requires=("fleece",)),
    KeywordTerm("heavyweight", "function", 64, requires=("heavyweight",)),
    KeywordTerm("quick dry", "function", 66, requires=("quick dry",)),
    KeywordTerm("waterproof", "function", 64, requires=("waterproof",)),
]

TEMPLATE_IDS = [
    "core_structure_craft_b2b",
    "brand_market_product_feature",
    "craft_first_long_tail",
    "b2b_private_label_scene",
    "multilang_market_rotation",
]


def normalize_space(text: Any) -> str:
    return re.sub(r"\s+", " ", str(text or "")).strip()


def debug_trace(label: str) -> None:
    path = os.environ.get("TITLE_ENGINE_TRACE")
    if not path:
        return
    try:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(f"{dt.datetime.now().isoformat()} {label}\n")
    except Exception:
        pass


def normalize_phrase(text: Any) -> str:
    return normalize_space(text).lower()


def tokenize(text: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", text.lower())


def canonical_token(token: str) -> str:
    lowered = token.lower()
    return TOKEN_EQUIVALENTS.get(lowered, lowered)


def canonical_tokens(text: str) -> list[str]:
    return [canonical_token(token) for token in tokenize(text)]


@lru_cache(maxsize=8192)
def canonical_phrase_cached(text: str) -> str:
    return " ".join(canonical_tokens(str(text or "")))


def canonical_phrase(text: Any) -> str:
    return canonical_phrase_cached(normalize_phrase(text))


def token_sequence_present(haystack_tokens: list[str], needle_tokens: list[str]) -> bool:
    if not needle_tokens:
        return False
    if len(needle_tokens) == 1:
        return needle_tokens[0] in set(haystack_tokens)
    needle_len = len(needle_tokens)
    return any(haystack_tokens[index:index + needle_len] == needle_tokens for index in range(0, len(haystack_tokens) - needle_len + 1))


@lru_cache(maxsize=8192)
def phrase_aliases_cached(phrase_key: str) -> frozenset[str]:
    phrase_key = normalize_phrase(phrase_key)
    canonical_key = canonical_phrase(phrase_key)
    aliases = {phrase_key, canonical_key}
    for group in PHRASE_ALIAS_GROUPS:
        group_keys = {normalize_phrase(item) for item in group}
        group_canonical = {canonical_phrase(item) for item in group}
        if phrase_key in group_keys or canonical_key in group_canonical:
            aliases.update(group_keys)
            aliases.update(group_canonical)
    return frozenset(alias for alias in aliases if alias)


def phrase_aliases(phrase: Any) -> set[str]:
    return set(phrase_aliases_cached(normalize_phrase(phrase)))


def phrase_matches_text(phrase: Any, text: Any) -> bool:
    haystack_tokens = canonical_tokens(str(text or ""))
    if not haystack_tokens:
        return False
    return any(token_sequence_present(haystack_tokens, canonical_tokens(alias)) for alias in phrase_aliases(phrase))


def phrase_directly_present(phrase: Any, text: Any) -> bool:
    return token_sequence_present(canonical_tokens(str(text or "")), canonical_tokens(str(phrase or "")))


def phrases_equivalent(left: Any, right: Any) -> bool:
    left_aliases = phrase_aliases(left)
    right_aliases = phrase_aliases(right)
    return bool(left_aliases & right_aliases)


def phrase_covered_by_list(phrase: Any, coverage: list[str]) -> bool:
    phrase_key = normalize_phrase(phrase)
    phrase_alias_set = phrase_aliases(phrase_key)
    for existing in coverage:
        existing_key = normalize_phrase(existing)
        if not existing_key:
            continue
        if phrase_key == existing_key or phrase_key in existing_key:
            return True
        if phrase_alias_set & phrase_aliases(existing_key):
            return True
        if phrase_matches_text(phrase_key, existing_key):
            return True
    return False


def coverage_alias_set(coverage: list[str]) -> set[str]:
    aliases: set[str] = set()
    for item in coverage:
        aliases.update(phrase_aliases(item))
    return aliases


def phrase_covered_by_aliases(phrase: Any, aliases: set[str]) -> bool:
    phrase_key = normalize_phrase(phrase)
    return bool(phrase_aliases(phrase_key) & aliases)


def ascii_word_ratio(text: str) -> float:
    chars = [char for char in str(text or "") if not char.isspace()]
    if not chars:
        return 0.0
    asciiish = sum(1 for char in chars if char.isascii() and (char.isalnum() or char in "-+/&."))
    return asciiish / len(chars)


def is_clean_keyword_phrase(phrase: Any, *, max_words: int = 8) -> bool:
    text = normalize_space(phrase)
    if not text:
        return False
    if is_risky_phrase(text):
        return False
    tokens = tokenize(text)
    if not tokens or len(tokens) > max_words:
        return False
    if ascii_word_ratio(text) < 0.72:
        return False
    if any(len(token) > 24 for token in tokens):
        return False
    if re.search(r"[^\x00-\x7F]", text) and not any(term in normalize_phrase(text) for term in ("gorra", "gorras")):
        return False
    return True


def phrase_style_keys(phrase: Any) -> set[str]:
    phrase_key = normalize_phrase(phrase)
    styles: set[str] = set()
    for style, markers in HAT_STYLE_MARKERS.items():
        if any(requirement_matches(marker, phrase_key) for marker in markers):
            styles.add(style)
    return styles


def center_style_keys(facts: "ProductFacts") -> set[str]:
    styles: set[str] = set()
    for center in [facts.traffic_center, facts.hat_type, *facts.center_terms]:
        center_key = normalize_phrase(center)
        if not center_key:
            continue
        style = HAT_TYPE_TO_STYLE_KEY.get(center_key)
        if style:
            styles.add(style)
        styles.update(phrase_style_keys(center_key))
    return styles


def term_conflicts_traffic_center(term: KeywordTerm, facts: "ProductFacts") -> bool:
    if facts.industry != "hats":
        return False
    phrase_styles = phrase_style_keys(term.phrase)
    if not phrase_styles:
        return False
    center_styles = center_style_keys(facts)
    if not center_styles:
        return False
    return not bool(phrase_styles & center_styles)


def canonical_center_display(center: str, listing_mode: str = "single_product") -> str:
    center_key = normalize_phrase(center)
    if listing_mode == "traffic_hub" and center_key in HAT_TRAFFIC_CENTER_DISPLAY:
        return HAT_TRAFFIC_CENTER_DISPLAY[center_key]
    return center_key


def clean_center_terms(phrases: list[str], industry: str, listing_mode: str = "single_product") -> list[str]:
    result: list[str] = []
    for phrase in phrases:
        key = normalize_phrase(phrase)
        if not key:
            continue
        if industry == "hats":
            if key in HAT_TYPE_TO_STYLE_KEY:
                result.append(key)
                continue
            for center, aliases in HAT_TRAFFIC_CENTER_ALIASES:
                if any(requirement_matches(alias, key) for alias in aliases):
                    result.append(center)
            continue
        if industry == "apparel" and key in APPAREL_TRAFFIC_CENTERS:
            result.append(key)
            continue
        if is_clean_keyword_phrase(key, max_words=5) and len(tokenize(key)) >= 2:
            result.append(key)
    return dedupe_phrases(result)


def remove_repeated_adjacent_words(text: str) -> str:
    words = normalize_space(text).split()
    if not words:
        return ""
    changed = True
    while changed:
        changed = False
        lowered = [word.lower() for word in words]
        for run_len in range(min(4, len(words) // 2), 0, -1):
            idx = 0
            new_words: list[str] = []
            while idx < len(words):
                if idx + run_len * 2 <= len(words) and lowered[idx:idx + run_len] == lowered[idx + run_len:idx + run_len * 2]:
                    new_words.extend(words[idx:idx + run_len])
                    idx += run_len * 2
                else:
                    new_words.append(words[idx])
                    idx += 1
            if len(new_words) < len(words):
                words = new_words
                changed = True
                break
    return normalize_space(" ".join(words))


def clean_generated_copy_text(text: str) -> str:
    cleaned = remove_repeated_adjacent_words(text)
    replacements = [
        (r"\b(Gorras)\s+\1\b", r"\1"),
        (r"\b(Gorra)\s+\1\b", r"\1"),
        (r"\b(Camp Cap)\s+\1\b", r"\1"),
        (r"\b(Baseball Cap)\s+\1\b", r"\1"),
        (r"\b(Baseball Caps)\s+\1\b", r"\1"),
        (r"\b(Hats)\s+\1\b", r"\1"),
        (r"\b(Caps)\s+\1\b", r"\1"),
        (r"\b(Custom Logo)\s+\1\b", r"\1"),
    ]
    for pattern, repl in replacements:
        cleaned = re.sub(pattern, repl, cleaned, flags=re.I)
    return normalize_space(cleaned)


def audit_term_kind(term: "KeywordTerm") -> str:
    token_count = len(canonical_tokens(term.phrase))
    if term.category == "hot_root" or token_count <= 1 or normalize_phrase(term.phrase) in GENERIC_AUDIT_ROOTS:
        return "root"
    return "phrase"


def title_signature(text: str) -> str:
    tokens = [token for token in tokenize(text) if token not in {"for", "with", "and", "the", "a", "an"}]
    return " ".join(tokens)


def prefix_signature(text: str, length: int = 60) -> str:
    return title_signature(text[:length])


def term_tier_for(term: "KeywordTerm") -> str:
    if term.category in CORE_HOT_CATEGORIES or term.high_repeat or term.heat >= 88:
        return "core_hot"
    if term.heat >= 76:
        return "high_tail"
    if term.heat >= 62:
        return "mid_tail"
    return "low_tail"


def tier_targets(item_count: int) -> dict[str, tuple[float, float]]:
    scale = max(1.0, item_count / TERM_TARGET_BASE)
    return {
        "core_hot": (0.0, float("inf")),
        "high_tail": (20.0 * scale, 35.0 * scale),
        "mid_tail": (8.0 * scale, 18.0 * scale),
        "low_tail": (3.0 * scale, 8.0 * scale),
    }


def term_usage_count(ledger: dict[str, Any], phrase: str) -> int:
    return int((ledger.get("term_usage") or {}).get(normalize_phrase(phrase), 0))


def hat_type_item_count(ledger: dict[str, Any], hat_type: str) -> int:
    if not hat_type:
        return len(ledger.get("items", []))
    return sum(1 for item in ledger.get("items", []) if item.get("hat_type") == hat_type)


def material_item_count(ledger: dict[str, Any], hat_type: str, material: str) -> int:
    if not material:
        return hat_type_item_count(ledger, hat_type)
    return sum(
        1
        for item in ledger.get("items", [])
        if item.get("hat_type") == hat_type and item.get("material") == material
    )


def term_usage_for_pool(ledger: dict[str, Any], phrase: str, hat_type: str, material: str = "") -> int:
    phrase_key = normalize_phrase(phrase)
    if not hat_type:
        return term_usage_count(ledger, phrase)
    count = 0
    for item in ledger.get("items", []):
        if item.get("hat_type") != hat_type:
            continue
        if material and item.get("material") != material:
            continue
        item_terms = {normalize_phrase(term) for term in item.get("core_terms", [])}
        item_terms.update(normalize_phrase(term) for term in item.get("long_tail_terms", []))
        item_terms.update(normalize_phrase(term) for term in item.get("long_tail_package", []))
        if phrase_key in item_terms:
            count += 1
    return count


def angle_usage_count(ledger: dict[str, Any], angle: str, facts: "ProductFacts" | None = None) -> int:
    count = 0
    for item in ledger.get("items", [])[-500:]:
        if facts is not None and item.get("product_fingerprint") != facts.product_fingerprint:
            continue
        if item.get("selected_angle") == angle:
            count += 1
    return count


def safe_store_slug(store_key: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", normalize_phrase(store_key)).strip("-")
    return slug[:96] or "unknown-store"


def title_case_phrase(phrase: str) -> str:
    words = []
    for word in normalize_space(phrase).split():
        clean = word.strip()
        lowered = clean.lower()
        if lowered in TITLE_CASE_OVERRIDES:
            words.append(TITLE_CASE_OVERRIDES[lowered])
        elif re.fullmatch(r"[0-9]+[a-z]*", clean, re.I):
            words.append(clean.upper() if clean.lower() in {"4u", "4ugear"} else clean)
        elif "-" in clean and lowered not in TITLE_CASE_OVERRIDES:
            words.append("-".join(part.capitalize() for part in clean.split("-") if part))
        else:
            words.append(clean.capitalize())
    return " ".join(words)


def intro_phrase(phrase: str) -> str:
    phrase = normalize_space(phrase)
    lowered = phrase.lower()
    if lowered in TITLE_CASE_OVERRIDES:
        return TITLE_CASE_OVERRIDES[lowered]
    if re.fullmatch(r"(4u|4ugear|oem|odm|oem odm|pvc|3d|uv|dtg)(\s+(4u|4ugear|oem|odm))*", lowered):
        return " ".join(TITLE_CASE_OVERRIDES.get(part, part.upper()) for part in lowered.split())
    return lowered


def translate_value(value: Any) -> str:
    text = normalize_space(value)
    if not text:
        return ""
    lowered = text.lower()
    pieces = [lowered]
    for cn, en in CHINESE_VALUE_MAP.items():
        if cn in text:
            pieces.append(en)
    # Preserve existing English fragments while adding mapped English terms.
    ascii_fragments = re.findall(r"[A-Za-z0-9][A-Za-z0-9 /+-]*", text)
    pieces.extend(fragment.lower().strip() for fragment in ascii_fragments if fragment.strip())
    return normalize_space(" ".join(dict.fromkeys(part for part in pieces if part)))


def flatten_product_text(product: dict[str, Any]) -> str:
    parts: list[str] = []

    def walk(value: Any) -> None:
        if isinstance(value, dict):
            for item in value.values():
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)
        elif value is not None:
            parts.append(str(value))

    walk(product)
    translated = [translate_value(part) for part in parts]
    return normalize_space(" ".join(parts + translated)).lower()


def split_keyword_text(value: Any) -> list[str]:
    if value is None:
        return []
    raw_items = value if isinstance(value, list) else [value]
    output: list[str] = []
    for raw in raw_items:
        if isinstance(raw, dict):
            raw = raw.get("phrase") or raw.get("keyword") or raw.get("name") or ""
        text = normalize_space(raw)
        if not text:
            continue
        if re.search(r"\boem\s*/\s*odm\b", text, re.I):
            output.append("OEM ODM")
            text = re.sub(r"\boem\s*/\s*odm\b", " ", text, flags=re.I)
        for item in re.split(r"[,，;；|、/]+", text):
            item = normalize_space(item)
            if item:
                output.append(item)
    return dedupe_phrases(output)


def dedupe_phrases(phrases: list[str]) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for phrase in phrases:
        cleaned = normalize_space(phrase)
        if not cleaned:
            continue
        key = normalize_phrase(cleaned)
        if key in seen:
            continue
        seen.add(key)
        result.append(cleaned)
    return result


def is_risky_phrase(phrase: str) -> bool:
    lowered = normalize_phrase(phrase)
    return any(re.search(pattern, lowered) for pattern in RISK_PATTERNS)


def infer_profile_requires(phrase: str, category: str, industry: str) -> tuple[str, ...]:
    phrase_key = normalize_phrase(phrase)
    if industry != "hats":
        return ()
    inferred: list[str] = []
    for triggers, requirements in PROFILE_REQUIREMENT_PATTERNS:
        if any(requirement_matches(trigger, phrase_key) for trigger in triggers):
            inferred.extend(requirements)
    if inferred:
        return tuple(dict.fromkeys(inferred))
    if category in {"custom", "b2b", "mixed", "hot_root"}:
        return ()
    return ()


def is_low_value_profile_phrase(phrase: str, industry: str) -> bool:
    phrase_key = normalize_phrase(phrase)
    if phrase_key in LOW_VALUE_PROFILE_NOISE or phrase_key in PROFILE_NOISE_PHRASES:
        return True
    if industry == "hats" and any(noise in phrase_key for noise in PROFILE_NOISE_SUBSTRINGS):
        return True
    return False


def is_low_value_recommendation(term: KeywordTerm) -> bool:
    phrase_key = normalize_phrase(term.phrase)
    if phrase_key in GENERIC_RECOMMENDATION_PHRASES:
        return True
    if any(phrase_key.startswith(prefix) for prefix in GENERIC_RECOMMENDATION_PREFIXES):
        return True
    if term.category == "b2b" and any(root in phrase_key for root in ("manufacturer", "supplier")):
        return True
    return False


def profile_phrase_conflicts_product(term: KeywordTerm, facts: ProductFacts) -> bool:
    if facts.industry != "hats" or term.source != "profile":
        return False
    phrase_key = normalize_phrase(term.phrase)
    product_type = normalize_phrase(facts.product_type)
    current_styles = {
        style
        for style, markers in HAT_STYLE_MARKERS.items()
        if any(requirement_matches(marker, product_type) for marker in markers)
    }
    if not current_styles:
        current_styles = {
            style
            for style, markers in HAT_STYLE_MARKERS.items()
            if any(requirement_matches(marker, facts.raw_text) for marker in markers)
        }
    phrase_styles = {
        style
        for style, markers in HAT_STYLE_MARKERS.items()
        if any(requirement_matches(marker, phrase_key) for marker in markers)
    }
    if not current_styles or not phrase_styles:
        return False
    return not bool(current_styles & phrase_styles)


def phrase_conflicts_single_product_center(phrase: Any, facts: ProductFacts) -> bool:
    if facts.industry != "hats" or facts.listing_mode == "traffic_hub":
        return False
    phrase_styles = phrase_style_keys(phrase)
    if not phrase_styles:
        return False
    center_styles = center_style_keys(facts)
    if not center_styles:
        return False
    return not bool(phrase_styles & center_styles)


def requirement_matches(requirement: str, haystack: str) -> bool:
    return phrase_matches_text(requirement, haystack)


def is_audience_requirement(requirement: str) -> bool:
    return normalize_phrase(requirement) in {
        "men",
        "mens",
        "man",
        "hombre",
        "hombres",
        "women",
        "woman",
        "ladies",
        "kids",
        "baby",
        "child",
        "children",
    }


def is_strict_style_requirement(requirement: str) -> bool:
    return normalize_phrase(requirement) in {
        "baseball",
        "fedora",
        "trucker",
        "bucket",
        "snapback",
        "snap back",
        "beanie",
        "boonie",
        "dad hat",
        "dad cap",
        "running",
        "golf",
        "fishing",
        "camping",
    }


def find_risk_warnings(text: str) -> list[str]:
    lowered = normalize_phrase(text)
    warnings = []
    labels = {
        "new era": "New Era",
        "59fifty": "59FIFTY",
        "9forty": "9FORTY",
        "9fifty": "9FIFTY",
        "richardson": "Richardson",
        "nike": "Nike",
        "adidas": "Adidas",
        "puma": "Puma",
        "under armour": "Under Armour",
        "jordan": "Jordan",
        "mlb": "MLB",
        "nba": "NBA",
        "nfl": "NFL",
        "ncaa": "NCAA",
        "gucci": "Gucci",
        "louis vuitton": "Louis Vuitton",
        "chrome hearts": "Chrome Hearts",
        "melin": "Melin",
    }
    for key, label in labels.items():
        if re.search(rf"(?<![a-z0-9]){re.escape(key)}(?![a-z0-9])", lowered):
            warnings.append(f"Source product information contains risk term `{label}`; it was excluded from generated title copy.")
    return warnings


def detect_industry(product: dict[str, Any], raw_text: str) -> str:
    explicit = normalize_phrase(product.get("industry") or product.get("category_hint") or "")
    if any(term in explicit for term in ("cap", "hat", "gorras", "gorra", "帽")):
        return "hats"
    if any(term in raw_text for term in ("cap", "hat", "gorras", "gorra", "五页", "瓜皮帽", "棒球帽", "帽")):
        return "hats"
    if any(term in raw_text for term in ("hoodie", "t-shirt", "shirt", "jacket", "pants", "dress", "apparel", "服装")):
        return "apparel"
    return "general"


def resolve_product_type(product: dict[str, Any], raw_text: str, industry: str) -> str:
    specs = product.get("core_specs") or {}
    seed = translate_value(product.get("product_name_seed") or "")
    category = translate_value(product.get("category_hint") or "")
    cap_style = translate_value(specs.get("cap_style") or specs.get("style") or "")
    combined = normalize_space(f"{seed} {category} {cap_style} {raw_text}").lower()
    if industry == "hats":
        if "5 panel" in combined or "camp cap" in combined:
            return "5 panel camp cap"
        if "trucker" in combined:
            return "trucker hat"
        if "snapback" in combined:
            return "snapback cap"
        if "dad hat" in combined or "dad cap" in combined:
            return "dad hat"
        if "bucket" in combined:
            return "bucket hat"
        if "beanie" in combined:
            return "beanie hat"
        if "visor" in combined:
            return "visor cap"
        if "golf" in combined:
            return "golf cap"
        if "running" in combined:
            return "running cap"
        if "sun hat" in combined or "sun cap" in combined:
            return "sun hat"
        return "baseball cap"
    if industry == "apparel":
        for phrase in ("hoodie", "t-shirt", "sweatshirt", "jacket", "pants", "shorts", "dress", "tracksuit", "activewear", "uniform"):
            if phrase in combined:
                return phrase
        return "custom apparel"
    return normalize_phrase(product.get("category_hint") or product.get("product_name_seed") or "custom product")


def resolve_traffic_center(product_type: str, industry: str) -> str:
    if industry == "hats" and product_type in HAT_TYPES:
        return product_type
    if industry == "apparel":
        return product_type
    return product_type or "custom product"


def resolve_traffic_centers(
    product: dict[str, Any],
    raw_text: str,
    industry: str,
    product_type: str,
    listing_mode: str,
) -> list[str]:
    specs = product.get("core_specs") or {}
    text_parts = [
        product.get("product_name_seed"),
        product.get("category_hint"),
        product.get("title_keywords"),
        product.get("keywords"),
        specs.get("cap_style"),
        specs.get("style"),
        raw_text,
    ]
    combined = normalize_phrase(" ".join(translate_value(part) for part in text_parts if part is not None))
    centers: list[str] = []
    if industry == "hats":
        for center, aliases in HAT_TRAFFIC_CENTER_ALIASES:
            if any(requirement_matches(alias, combined) for alias in aliases):
                centers.append(center)
        if product_type in HAT_TYPES:
            centers.insert(0, product_type)
        centers = clean_center_terms(centers, industry, listing_mode)
        if listing_mode != "traffic_hub" and product_type in HAT_TYPES:
            return [product_type]
        if listing_mode == "traffic_hub":
            generic_hub = any(
                term in combined
                for term in ("collection", "custom hat", "custom cap", "hats", "caps", "gorras", "supplier", "manufacturer")
            )
            if generic_hub or len(centers) < 2:
                for center in DEFAULT_HAT_HUB_CENTERS:
                    if center not in centers:
                        centers.append(center)
            return centers[:6]
        return centers[:1] or [product_type if product_type in HAT_TYPES else "baseball cap"]
    if industry == "apparel":
        for center in APPAREL_TRAFFIC_CENTERS:
            if requirement_matches(center, combined):
                centers.append(center)
        if product_type:
            centers.insert(0, product_type)
        centers = clean_center_terms(centers, industry, listing_mode)
        if listing_mode == "traffic_hub":
            return centers[:5] or list(APPAREL_TRAFFIC_CENTERS[:4])
        return centers[:1] or [product_type or "custom apparel"]
    return clean_center_terms([product_type], industry, listing_mode) or [product_type or "custom product"]


def extract_facts(product: dict[str, Any], product_id: str | None = None) -> ProductFacts:
    raw_text = flatten_product_text(product)
    industry = detect_industry(product, raw_text)
    specs = product.get("core_specs") or {}
    product_type = resolve_product_type(product, raw_text, industry)
    listing_mode = normalize_phrase(product.get("listing_mode") or product.get("mode") or "single_product")
    if listing_mode in {"hub", "traffic hub", "general custom", "comprehensive", "综合", "综合定制"}:
        listing_mode = "traffic_hub"
    if listing_mode not in {"single_product", "traffic_hub"}:
        listing_mode = "single_product"
    traffic_centers = resolve_traffic_centers(product, raw_text, industry, product_type, listing_mode)
    traffic_center = traffic_centers[0] if traffic_centers else resolve_traffic_center(product_type, industry)
    required_terms = split_keyword_text(product.get("title_keywords") or product.get("keywords"))

    custom_terms = []
    mixed_terms = []
    brand_terms = []
    for term in required_terms:
        lowered = normalize_phrase(term)
        if lowered in {"custom", "personalized", "personalised", "personalizada", "logo", "custom logo", "private label"}:
            custom_terms.append(term)
        elif lowered in {"gorras", "gorra", "bones", "bonés", "sombrero"}:
            mixed_terms.append(term)
        else:
            brand_terms.append(term)

    if not custom_terms and ("custom" in raw_text or "support" in normalize_phrase(product.get("services", {}))):
        custom_terms.append("custom")
    if not custom_terms:
        custom_terms.append("custom logo")
    if industry == "hats" and not mixed_terms and ("gorras" in raw_text or "gorra" in raw_text):
        mixed_terms.append("gorras")

    material = choose_first_english(translate_value(specs.get("material") or ""))
    craft = choose_first_english(translate_value(specs.get("craft") or ""))
    closure = choose_first_english(translate_value(specs.get("closure") or ""))
    usage = choose_first_english(translate_value(specs.get("usage") or ""))
    audience = choose_first_english(translate_value(specs.get("audience") or ""))
    function = choose_first_english(translate_value(specs.get("function") or ""))

    if "applique" in raw_text and "applique" not in craft:
        craft = normalize_space(f"{craft} applique embroidery")
    if "polyester" in raw_text and not material:
        material = "polyester"
    if "metal buckle" in raw_text and not closure:
        closure = "metal buckle"

    center_terms: list[str] = [*traffic_centers, traffic_center, product_type]
    if listing_mode == "traffic_hub" or industry != "hats":
        for facts_term in [product.get("category_hint"), product.get("product_name_seed")]:
            if facts_term:
                center_terms.append(translate_value(facts_term))
    center_terms = clean_center_terms(center_terms, industry, listing_mode)
    if industry == "hats" and listing_mode != "traffic_hub" and traffic_center:
        center_terms = [traffic_center]

    product_id = product_id or normalize_space(str(product.get("product_id") or product.get("sku") or ""))
    hat_type = product_type if industry == "hats" and product_type in HAT_TYPES else ""
    fingerprint_parts = [
        f"industry:{industry}",
        f"type:{product_type}",
        f"traffic_center:{traffic_center}",
        f"listing_mode:{listing_mode}",
        f"hat_type:{hat_type}",
        f"material:{normalize_phrase(material)}",
        f"craft:{normalize_phrase(craft)}",
        f"closure:{normalize_phrase(closure)}",
        f"usage:{normalize_phrase(usage)}",
        f"audience:{normalize_phrase(audience)}",
        f"required:{'|'.join(normalize_phrase(term) for term in required_terms)}",
    ]
    return ProductFacts(
        industry=industry,
        product_type=product_type,
        product_id=product_id,
        traffic_center=traffic_center,
        center_terms=center_terms,
        listing_mode=listing_mode,
        hat_type=hat_type,
        material=material,
        craft=craft,
        closure=closure,
        audience=audience,
        usage=usage,
        function=function,
        brand_terms=dedupe_phrases(brand_terms),
        required_terms=dedupe_phrases(required_terms),
        custom_terms=dedupe_phrases(custom_terms),
        mixed_terms=dedupe_phrases(mixed_terms),
        raw_text=raw_text,
        product_fingerprint="|".join(fingerprint_parts),
    )


def choose_first_english(text: str) -> str:
    text = normalize_space(text)
    if not text:
        return ""
    # Prefer mapped English phrases over the original Chinese-bearing value.
    candidates = re.findall(r"[a-z0-9][a-z0-9 +.-]*(?:\s+[a-z0-9][a-z0-9 +.-]*)*", text.lower())
    cleaned = [normalize_space(item) for item in candidates if normalize_space(item)]
    if cleaned:
        best = max(cleaned, key=len)
        for noisy in ("gong yi", "mian liao", "wei kou"):
            best = best.replace(noisy, "")
        return normalize_space(best)
    return text


def default_ledger(store_key: str | None, store_slug: str | None = None) -> dict[str, Any]:
    return {
        "store_key": store_key or "",
        "store_slug": store_slug or (safe_store_slug(store_key or "unknown-store")),
        "items": [],
        "term_usage": {},
        "template_usage": {},
    }


def ledger_path_for(root: Path, store_key: str) -> Path:
    return root / safe_store_slug(store_key) / "title-ledger.json"


def load_ledger(root: Path | str | None, store_key: str | None) -> tuple[dict[str, Any], Path | None]:
    if not root or not store_key:
        return default_ledger(store_key), None
    root_path = Path(root)
    path = ledger_path_for(root_path, store_key)
    if not path.exists():
        return default_ledger(store_key, path.parent.name), path
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict):
        data = default_ledger(store_key, path.parent.name)
    data.setdefault("store_key", store_key)
    data.setdefault("store_slug", path.parent.name)
    data.setdefault("items", [])
    data.setdefault("term_usage", {})
    data.setdefault("template_usage", {})
    return data, path


def save_ledger(path: Path, ledger: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(ledger, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def condition_matches(term: KeywordTerm, facts: ProductFacts) -> bool:
    if term_conflicts_traffic_center(term, facts) and facts.listing_mode != "traffic_hub":
        return False
    haystack = normalize_space(
        f"{facts.raw_text} {facts.product_type} {facts.material} {facts.craft} "
        f"{facts.closure} {facts.usage} {facts.audience} {facts.function}"
    ).lower()
    raw_haystack = normalize_space(f"{facts.raw_text} {facts.audience}").lower()
    if term.requires:
        if term.source == "profile":
            if any(is_audience_requirement(req) for req in term.requires):
                audience_requirements = [req for req in term.requires if is_audience_requirement(req)]
                other_requirements = [req for req in term.requires if not is_audience_requirement(req)]
                return (
                    any(requirement_matches(req, raw_haystack) for req in audience_requirements)
                    and all(requirement_matches(req, haystack) for req in other_requirements)
                )
            if any(is_strict_style_requirement(req) for req in term.requires):
                strict_requirements = [req for req in term.requires if is_strict_style_requirement(req)]
                other_requirements = [req for req in term.requires if not is_strict_style_requirement(req)]
                return (
                    all(requirement_matches(req, raw_haystack) for req in strict_requirements)
                    and all(requirement_matches(req, haystack) for req in other_requirements)
                )
            if not all(requirement_matches(req, haystack) for req in term.requires):
                return False
        elif term.category in {"scene", "audience", "function"}:
            if not any(requirement_matches(req, haystack) for req in term.requires):
                return False
        elif not any(requirement_matches(req, haystack) for req in term.requires):
            return False
    if term.excludes and any(requirement_matches(ex, haystack) for ex in term.excludes):
        return False
    phrase_key = normalize_phrase(term.phrase)
    unsupported_claim_roots = [
        root
        for root in STRICT_PRODUCT_CLAIM_ROOTS
        if root in phrase_key and not requirement_matches(root, haystack)
    ]
    if unsupported_claim_roots:
        return False
    if term.phrase in {"gorras", "gorra"} and facts.industry != "hats":
        return False
    if term.category == "function":
        strict_roots = ("waterproof", "quick dry", "dry fit", "sun protection", "breathable")
        if any(root in phrase_key for root in strict_roots):
            return any(requirement_matches(root, haystack) for root in strict_roots)
    if facts.industry != "hats" and term.category == "mixed":
        return False
    return True


def builtin_terms_for(industry: str) -> list[KeywordTerm]:
    if industry == "apparel":
        terms = list(BUILTIN_APPAREL_TERMS)
    else:
        terms = list(BUILTIN_HAT_TERMS)
    return [
        KeywordTerm(
            phrase=term.phrase,
            category=term.category,
            heat=term.heat,
            requires=term.requires,
            excludes=term.excludes,
            high_repeat=term.high_repeat,
            source=term.source,
            tier=term_tier_for(term),
            raw_score=term.raw_score,
        )
        for term in terms
    ]


def load_keyword_profile_terms(path: str | Path | None, industry: str) -> list[KeywordTerm]:
    if not path:
        return []
    profile_path = Path(path)
    if not profile_path.exists():
        raise FileNotFoundError(f"Keyword profile not found: {profile_path}")
    data = json.loads(profile_path.read_text(encoding="utf-8-sig"))
    categories = data.get("categories") or {}
    if not isinstance(categories, dict):
        return []
    allowed = {
        "core_product_phrases",
        "mixed_language",
        "audience",
        "custom_logo_intent",
        "scene_usage",
        "style",
        "craft_decoration",
        "b2b_purchase",
        "function",
        "hot_roots",
    }
    terms: list[KeywordTerm] = []
    max_score = 1.0
    for items in categories.values():
        if isinstance(items, list):
            for item in items[:30]:
                if isinstance(item, dict):
                    max_score = max(max_score, float(item.get("score") or 0.0))
    for category, items in categories.items():
        if category not in allowed or not isinstance(items, list):
            continue
        mapped_category = {
            "core_product_phrases": "product",
            "custom_logo_intent": "custom",
            "craft_decoration": "craft",
            "scene_usage": "scene",
            "b2b_purchase": "b2b",
            "mixed_language": "mixed",
            "hot_roots": "hot_root",
        }.get(category, category)
        for item in items[:25]:
            if not isinstance(item, dict):
                continue
            phrase = normalize_phrase(item.get("phrase") or "")
            if not phrase or is_risky_phrase(phrase):
                continue
            if len(phrase.split()) > 5:
                continue
            if is_low_value_profile_phrase(phrase, industry):
                continue
            raw_score = float(item.get("score") or 0.0)
            heat = 45 + min(50, math.sqrt(raw_score / max_score) * 50)
            requires = infer_profile_requires(phrase, mapped_category, industry)
            draft = KeywordTerm(
                phrase=phrase,
                category=mapped_category,
                heat=heat,
                requires=requires,
                source="profile",
                high_repeat=heat >= 88 or mapped_category in CORE_HOT_CATEGORIES,
                raw_score=raw_score,
            )
            terms.append(
                KeywordTerm(
                    phrase=draft.phrase,
                    category=draft.category,
                    heat=draft.heat,
                    requires=draft.requires,
                    excludes=draft.excludes,
                    high_repeat=draft.high_repeat,
                    source=draft.source,
                    tier=term_tier_for(draft),
                    raw_score=raw_score,
                )
            )
    return terms


_KEYWORD_POOL_CACHE: dict[tuple[str, str, float, int, str, str], list[KeywordTerm]] = {}


def build_builtin_terms_for_hat_type(style_key: str) -> list[KeywordTerm]:
    terms = builtin_terms_for("hats")
    groups = HAT_TYPE_TERM_GROUPS.get(style_key, {})
    for category, phrases in groups.items():
        for phrase in phrases:
            phrase_key = normalize_phrase(phrase)
            if any(normalize_phrase(term.phrase) == phrase_key for term in terms):
                continue
            requirements = [style_key]
            for root in STRICT_PRODUCT_CLAIM_ROOTS:
                if root in phrase_key and root != style_key:
                    requirements.append(root)
            draft = KeywordTerm(
                phrase=phrase,
                category=category,
                heat=58,
                requires=tuple(dict.fromkeys(requirements)),
                source="builtin",
            )
            terms.append(
                KeywordTerm(
                    phrase=draft.phrase,
                    category=draft.category,
                    heat=draft.heat,
                    requires=draft.requires,
                    excludes=draft.excludes,
                    high_repeat=draft.high_repeat,
                    source=draft.source,
                    tier=term_tier_for(draft),
                    raw_score=draft.raw_score,
                )
            )
    return terms


def keyword_pool_for(
    industry: str,
    keyword_profile: str | Path | None = None,
    hat_type: str = "",
    material: str = "",
) -> list[KeywordTerm]:
    profile_key = ""
    profile_mtime = 0.0
    profile_size = 0
    if keyword_profile:
        profile_path = Path(keyword_profile)
        if profile_path.exists():
            stat = profile_path.stat()
            profile_key = str(profile_path.resolve()).lower()
            profile_mtime = stat.st_mtime
            profile_size = stat.st_size
        else:
            profile_key = str(profile_path).lower()
    cache_key = (industry, profile_key, profile_mtime, profile_size, normalize_phrase(hat_type), normalize_phrase(material))
    cached = _KEYWORD_POOL_CACHE.get(cache_key)
    if cached is not None:
        return cached
    style_key = HAT_TYPE_TO_STYLE_KEY.get(hat_type, "") if industry == "hats" else ""
    if industry == "hats" and style_key:
        terms = build_builtin_terms_for_hat_type(style_key)
    else:
        terms = builtin_terms_for(industry)
    material_key = normalize_phrase(material)
    if industry == "hats" and material_key in MATERIAL_TERMS:
        for phrase in MATERIAL_TERMS[material_key]:
            if any(normalize_phrase(root) in normalize_phrase(phrase) for root in STRICT_PRODUCT_CLAIM_ROOTS):
                continue
            draft = KeywordTerm(
                phrase=phrase,
                category="material",
                heat=60,
                requires=(material_key,),
                source="builtin",
            )
            terms.append(
                KeywordTerm(
                    phrase=draft.phrase,
                    category=draft.category,
                    heat=draft.heat,
                    requires=draft.requires,
                    excludes=draft.excludes,
                    high_repeat=draft.high_repeat,
                    source=draft.source,
                    tier=term_tier_for(draft),
                    raw_score=draft.raw_score,
                )
            )
    terms.extend(load_keyword_profile_terms(keyword_profile, industry))
    by_phrase: dict[str, KeywordTerm] = {}
    for term in terms:
        key = normalize_phrase(term.phrase)
        if key not in by_phrase or term.heat > by_phrase[key].heat:
            by_phrase[key] = term
    pool = list(by_phrase.values())
    _KEYWORD_POOL_CACHE[cache_key] = pool
    return pool


def deterministic_tie_break(store_key: str | None, product_id: str, phrase: str) -> float:
    seed = f"{store_key or ''}|{product_id}|{phrase}".encode("utf-8")
    digest = hashlib.sha1(seed).hexdigest()
    return int(digest[:6], 16) / 16**6


def term_same_fingerprint_usage(ledger: dict[str, Any], facts: ProductFacts, phrase: str) -> int:
    count = 0
    phrase_key = normalize_phrase(phrase)
    for item in ledger.get("items", [])[-500:]:
        if item.get("product_fingerprint") != facts.product_fingerprint:
            continue
        item_terms = [normalize_phrase(term) for term in item.get("long_tail_terms", [])]
        if phrase_key in item_terms:
            count += 1
    return count


def score_term(term: KeywordTerm, facts: ProductFacts, ledger: dict[str, Any], store_key: str | None) -> float:
    if is_risky_phrase(term.phrase) or profile_phrase_conflicts_product(term, facts) or not condition_matches(term, facts):
        return -9999.0
    haystack = normalize_space(
        f"{facts.raw_text} {facts.product_type} {facts.material} {facts.craft} "
        f"{facts.closure} {facts.usage} {facts.audience} {facts.function}"
    ).lower()
    phrase = normalize_phrase(term.phrase)
    score = term.heat
    if phrase in haystack:
        score += 30
    elif all(token in haystack for token in tokenize(phrase)):
        score += 18
    elif term.category in {"b2b", "custom", "mixed"}:
        score += 12
    elif term.category in {"scene", "style"} and not term.requires:
        score += 5

    tier = term.tier or term_tier_for(term)
    if facts.hat_type:
        item_count = material_item_count(ledger, facts.hat_type, facts.material) if facts.material else hat_type_item_count(ledger, facts.hat_type)
        term_usage = term_usage_for_pool(ledger, phrase, facts.hat_type, facts.material)
    else:
        item_count = len(ledger.get("items", []))
        term_usage = term_usage_count(ledger, phrase)
    same_fp_usage = term_same_fingerprint_usage(ledger, facts, phrase)
    if term_usage == 0:
        score += 14
    else:
        score += max(0.0, 10.0 - term_usage * 1.25)

    _, target_high = tier_targets(item_count).get(tier, (0.0, 12.0))
    if math.isfinite(target_high) and term_usage > target_high:
        score -= (term_usage - target_high) * 3.5

    if tier == "core_hot":
        score -= term_usage * 0.35
    elif tier == "high_tail":
        score -= term_usage * 1.15
    elif tier == "mid_tail":
        score -= term_usage * 2.0
    else:
        score -= term_usage * 3.2
    score -= same_fp_usage * 12
    score += deterministic_tie_break(store_key, facts.product_id, phrase) * 0.1
    return score


def select_terms(
    facts: ProductFacts,
    ledger: dict[str, Any],
    store_key: str | None,
    keyword_profile: str | Path | None = None,
    rank_offset: int = 0,
    terms_pool: list[KeywordTerm] | None = None,
) -> list[KeywordTerm]:
    terms = terms_pool if terms_pool is not None else keyword_pool_for(
        facts.industry,
        keyword_profile,
        hat_type=facts.hat_type,
        material=facts.material,
    )
    scored = [
        (score_term(term, facts, ledger, store_key), term)
        for term in terms
    ]
    scored = [(score, term) for score, term in scored if score > -1000]
    scored.sort(key=lambda item: item[0], reverse=True)
    if rank_offset:
        # Rotate only after scoring; score remains dominant and the rotation is deterministic.
        head = scored[: min(len(scored), 5 + rank_offset)]
        if head:
            shift = rank_offset % len(head)
            scored[: len(head)] = head[shift:] + head[:shift]
    return [term for _, term in scored]


def phrase_present(phrase: str, phrases: list[str]) -> bool:
    key = normalize_phrase(phrase)
    key_tokens = canonical_tokens(key)
    return any(
        key == normalize_phrase(existing)
        or key in normalize_phrase(existing)
        or normalize_phrase(existing) in key
        or phrases_equivalent(key, existing)
        or (key_tokens and token_sequence_present(canonical_tokens(existing), key_tokens))
        for existing in phrases
    )


def slot(phrase: str, priority: int) -> tuple[str, int]:
    return (normalize_space(phrase), priority)


def fit_title(slots: list[tuple[str, int]], fillers: list[tuple[str, int]]) -> str:
    active = [(phrase, priority) for phrase, priority in slots if phrase]
    active = [(title_case_phrase(phrase), priority) for phrase, priority in active]
    active = dedupe_title_slots(active)
    active_phrases = [phrase for phrase, _ in active]
    if any("Gorras Hats Caps" in phrase for phrase in active_phrases):
        active = [
            (phrase, priority)
            for phrase, priority in active
            if normalize_phrase(phrase) not in {"gorras", "gorra", "gorras hats", "hats caps"}
        ]

    def build(items: list[tuple[str, int]]) -> str:
        return normalize_space(" ".join(phrase for phrase, _ in items))

    title = build(active)
    while len(title) >= TITLE_LIMIT and active:
        removable = [
            (idx, priority)
            for idx, (_, priority) in enumerate(active)
            if priority < 95
        ]
        if not removable:
            break
        idx, _ = min(removable, key=lambda item: (item[1], -item[0]))
        active.pop(idx)
        title = build(active)

    for filler, priority in fillers:
        candidate_slot = (title_case_phrase(filler), priority)
        if phrase_present(candidate_slot[0], [phrase for phrase, _ in active]):
            continue
        candidate = build(active + [candidate_slot])
        if len(candidate) < TITLE_LIMIT:
            active.append(candidate_slot)
            title = candidate
        if len(title) >= TITLE_TARGET_MIN:
            break

    return clean_generated_copy_text(title)


def fit_compact_copy(
    slots: list[tuple[str, int]],
    fillers: list[tuple[str, int]],
    *,
    limit: int,
    target_min: int,
    title_case: bool = True,
) -> str:
    active = [(phrase, priority) for phrase, priority in slots if phrase]
    if title_case:
        active = [(title_case_phrase(phrase), priority) for phrase, priority in active]
    active = dedupe_title_slots(active)

    def build(items: list[tuple[str, int]]) -> str:
        return normalize_space(" ".join(phrase for phrase, _ in items))

    copy = build(active)
    while len(copy) >= limit and active:
        removable = [
            (idx, priority)
            for idx, (_, priority) in enumerate(active)
            if priority < 95
        ]
        if not removable:
            break
        idx, _ = min(removable, key=lambda item: (item[1], -item[0]))
        active.pop(idx)
        copy = build(active)

    for filler, priority in fillers:
        phrase = title_case_phrase(filler) if title_case else intro_phrase(filler)
        candidate_slot = (phrase, priority)
        if phrase_present(candidate_slot[0], [phrase for phrase, _ in active]):
            continue
        candidate = build(active + [candidate_slot])
        if len(candidate) < limit:
            active.append(candidate_slot)
            copy = candidate
        if len(copy) >= target_min:
            break

    return clean_generated_copy_text(copy)


def dedupe_title_slots(slots: list[tuple[str, int]]) -> list[tuple[str, int]]:
    selected: list[tuple[int, str, int]] = []
    seen: set[str] = set()
    indexed = [(idx, phrase, priority) for idx, (phrase, priority) in enumerate(slots)]
    for original_index, phrase, priority in sorted(indexed, key=lambda item: (item[2], -item[0]), reverse=True):
        cleaned = remove_repeated_adjacent_words(phrase)
        key = normalize_phrase(cleaned)
        if not key or key in seen:
            continue
        key_tokens = canonical_tokens(key)
        should_skip = False
        for existing_index, existing, existing_priority in list(selected):
            existing_key = normalize_phrase(existing)
            existing_tokens = canonical_tokens(existing_key)
            if key == existing_key or phrases_equivalent(key, existing_key):
                should_skip = True
                break
            if key_tokens and token_sequence_present(existing_tokens, key_tokens):
                should_skip = True
                break
            if existing_tokens and token_sequence_present(key_tokens, existing_tokens) and priority >= existing_priority:
                selected.remove((existing_index, existing, existing_priority))
                seen.discard(existing_key)
        if should_skip:
            continue
        seen.add(key)
        selected.append((original_index, cleaned, priority))
    selected.sort(key=lambda item: item[0])
    return [(phrase, priority) for _, phrase, priority in selected]


def pick_by_category(terms: list[KeywordTerm], category: str, limit: int = 2) -> list[str]:
    result: list[str] = []
    for term in terms:
        if term.category == category and term.phrase not in result:
            result.append(term.phrase)
        if len(result) >= limit:
            break
    return result


def angle_category_preferences(angle: str) -> list[str]:
    return {
        "craft_led": ["craft", "closure", "material", "style", "scene", "mixed"],
        "scene_led": ["scene", "style", "audience", "function", "mixed", "b2b"],
        "b2b_led": ["b2b", "custom", "mixed", "craft", "scene", "style"],
        "material_led": ["material", "function", "craft", "closure", "scene", "style"],
        "market_language_led": ["mixed", "custom", "b2b", "product", "scene", "style"],
        "style_led": ["style", "scene", "craft", "closure", "audience", "mixed"],
    }.get(angle, ["craft", "scene", "style", "b2b", "mixed"])


def score_angle(angle: str, facts: ProductFacts, terms: list[KeywordTerm], ledger: dict[str, Any]) -> float:
    score = 20.0
    categories = angle_category_preferences(angle)
    term_categories = {term.category for term in terms[:20]}
    score += sum(5.0 for category in categories[:3] if category in term_categories)
    if angle == "craft_led" and facts.craft:
        score += 18
    if angle == "material_led" and facts.material:
        score += 12
    if angle == "market_language_led" and (facts.mixed_terms or facts.industry == "hats"):
        score += 12
    if angle == "scene_led" and (facts.usage or any(term.category == "scene" for term in terms[:10])):
        score += 10
    if angle == "b2b_led":
        score += 8
    if angle == "style_led" and any(term.category == "style" for term in terms[:12]):
        score += 10
    score -= angle_usage_count(ledger, angle) * 1.2
    score -= angle_usage_count(ledger, angle, facts) * 8.0
    return score


def select_angle(
    facts: ProductFacts,
    terms: list[KeywordTerm],
    ledger: dict[str, Any],
    store_key: str | None,
    rank_offset: int = 0,
) -> str:
    scored = []
    for angle in ANGLE_IDS:
        score = score_angle(angle, facts, terms, ledger)
        score += deterministic_tie_break(store_key, facts.product_id, angle) * 0.5
        scored.append((score, angle))
    scored.sort(reverse=True)
    if rank_offset:
        head = scored[: min(len(scored), 3 + rank_offset)]
        shift = rank_offset % len(head)
        scored[: len(head)] = head[shift:] + head[:shift]
    return scored[0][1]


def build_long_tail_package(
    terms: list[KeywordTerm],
    angle: str,
    facts: ProductFacts | None = None,
    limit: int = 6,
    rank_offset: int = 0,
) -> list[KeywordTerm]:
    categories = angle_category_preferences(angle)
    selected: list[KeywordTerm] = []

    def can_select(term: KeywordTerm) -> bool:
        if facts is not None and phrase_conflicts_single_product_center(term.phrase, facts):
            return False
        if normalize_phrase(term.phrase) in {normalize_phrase(existing.phrase) for existing in selected}:
            return False
        if any(phrases_equivalent(term.phrase, existing.phrase) for existing in selected):
            return False
        if any(token_sequence_present(canonical_tokens(existing.phrase), canonical_tokens(term.phrase)) for existing in selected):
            return False
        return True

    if facts is not None and facts.traffic_center:
        selected.append(
            KeywordTerm(
                phrase=facts.traffic_center,
                category="product",
                heat=90,
                requires=(),
                high_repeat=True,
                source="center",
                tier="core_hot",
            )
        )
    for idx, category in enumerate(categories):
        category_terms = [term for term in terms if term.category == category]
        if category_terms and rank_offset:
            shift = (rank_offset + idx) % len(category_terms)
            category_terms = category_terms[shift:] + category_terms[:shift]
        for term in category_terms:
            if term.category != category:
                continue
            if term.tier == "core_hot" and category not in {"mixed", "product"}:
                continue
            if not can_select(term):
                continue
            selected.append(term)
            break
        if len(selected) >= limit:
            break
    rotated_terms = list(terms)
    if rotated_terms and rank_offset:
        shift = rank_offset % len(rotated_terms)
        rotated_terms = rotated_terms[shift:] + rotated_terms[:shift]
    for term in rotated_terms:
        if len(selected) >= limit:
            break
        if term.tier == "core_hot" and term.category not in {"mixed", "product"}:
            continue
        if not can_select(term):
            continue
        selected.append(term)
    return selected[:limit]


def build_custom_phrase(facts: ProductFacts) -> str:
    terms = facts.custom_terms or ["custom logo"]
    if "custom" in [normalize_phrase(term) for term in terms] and "logo" not in facts.raw_text:
        return " ".join(terms)
    return " ".join(terms[:3])


def primary_center_phrase(facts: ProductFacts) -> str:
    return facts.traffic_center or facts.product_type or "custom product"


def title_center_phrases(facts: ProductFacts, terms: list[KeywordTerm], limit: int = 2, rank_offset: int = 0) -> list[str]:
    phrases: list[str] = []
    if facts.listing_mode == "traffic_hub" and facts.center_terms:
        hub_centers = [term for term in facts.center_terms if term in HAT_TYPES or term in APPAREL_TRAFFIC_CENTERS]
        if not hub_centers:
            hub_centers = list(facts.center_terms)
        primary = facts.traffic_center if facts.traffic_center in hub_centers else hub_centers[0] if hub_centers else ""
        secondary = [center for center in hub_centers if center != primary]
        if secondary and rank_offset:
            shift = rank_offset % len(secondary)
            secondary = secondary[shift:] + secondary[:shift]
        phrases.extend([primary, *secondary[: max(0, limit - 1)]])
        return dedupe_phrases(phrases)[:limit]
    if facts.traffic_center:
        phrases.append(facts.traffic_center)
    if facts.listing_mode == "traffic_hub":
        for term in terms:
            if term.category in {"product", "style", "mixed"} and term.phrase not in phrases:
                phrases.append(term.phrase)
            if len(phrases) >= limit:
                break
    if facts.product_type not in phrases:
        phrases.append(facts.product_type)
    return dedupe_phrases(phrases)[:limit]


def build_candidate_for_template(
    facts: ProductFacts,
    terms: list[KeywordTerm],
    template_id: str,
    ledger: dict[str, Any],
    selected_angle: str = "craft_led",
    rank_offset: int = 0,
) -> dict[str, Any]:
    debug_trace("candidate:start")
    brand = " ".join(facts.brand_terms[:2])
    custom = build_custom_phrase(facts)
    mixed = " ".join(facts.mixed_terms[:1])
    product_type = facts.product_type
    center = primary_center_phrase(facts)
    center_phrases = title_center_phrases(facts, terms, limit=3 if facts.listing_mode == "traffic_hub" else 1, rank_offset=rank_offset)
    title_center = " ".join(center_phrases)
    if facts.industry == "hats":
        if facts.listing_mode == "traffic_hub":
            product_root = "gorras hats caps"
        elif facts.traffic_center in {"baseball cap", "snapback cap", "trucker hat", "bucket hat", "golf cap", "running cap", "dad hat", "beanie hat", "visor cap", "sun hat"}:
            product_root = HAT_TRAFFIC_CENTER_DISPLAY.get(facts.traffic_center, facts.traffic_center)
        else:
            product_root = "gorras hats caps"
    else:
        product_root = product_type
    formula_type = "traffic_center_hub" if facts.listing_mode == "traffic_hub" else "traffic_center_single"
    material = facts.material
    craft_short = "applique patch" if "applique" in facts.craft else facts.craft
    craft_intro = "applique embroidery patch" if "applique" in facts.craft else facts.craft
    closure_short = "metal buckle" if "metal buckle" in facts.closure else facts.closure
    closure_intro = "metal buckle adjustable closure" if "metal buckle" in facts.closure else facts.closure
    b2b_terms = pick_by_category(terms, "b2b", 3)
    scene_terms = pick_by_category(terms, "scene", 3)
    style_terms = pick_by_category(terms, "style", 3)
    audience_terms = pick_by_category(terms, "audience", 2)
    function_terms = pick_by_category(terms, "function", 2)
    debug_trace("candidate:before_long_tail_package")
    long_tail_package_terms = build_long_tail_package(terms, selected_angle, facts=facts, limit=6, rank_offset=rank_offset)
    debug_trace("candidate:after_long_tail_package")
    long_tail_package = [term.phrase for term in long_tail_package_terms]
    package_primary = long_tail_package[0] if long_tail_package else ""
    package_secondary = long_tail_package[1] if len(long_tail_package) > 1 else ""
    package_third = long_tail_package[2] if len(long_tail_package) > 2 else ""
    package_fourth = long_tail_package[3] if len(long_tail_package) > 3 else ""
    scene = facts.usage or (scene_terms[0] if scene_terms else "")
    audience = facts.audience or (audience_terms[0] if audience_terms else "")

    common_fillers = [
        slot("OEM ODM Supplier", 48),
        slot("Private Label", 44),
        slot("Bulk Order", 42),
        slot("Factory Supplier", 36),
    ]

    if selected_angle == "scene_led":
        slots = [
            slot("wholesale", 74),
            slot(brand, 99),
            slot(custom, 98),
            slot(craft_short, 86),
            slot(title_center, 100),
            slot(product_root, 78),
            slot(mixed, 82),
            slot(scene, 82),
            slot(package_primary, 76),
            slot(package_secondary, 68),
            slot(audience, 54),
            slot("manufacturer", 70),
        ]
    elif selected_angle == "b2b_led":
        slots = [
            slot("wholesale", 86),
            slot(custom, 98),
            slot(brand, 99),
            slot(craft_short, 84),
            slot(title_center, 100),
            slot(product_root, 76),
            slot("OEM ODM supplier", 78),
            slot(package_primary, 70),
            slot(package_secondary, 62),
            slot(package_third, 58),
            slot("bulk order", 58),
        ]
    elif selected_angle == "material_led":
        slots = [
            slot("wholesale", 74),
            slot(brand, 99),
            slot(custom, 98),
            slot(material, 86),
            slot(craft_short, 84),
            slot(title_center, 100),
            slot(product_root, 76),
            slot(package_primary, 72),
            slot(package_secondary, 66),
            slot(closure_short, 70),
            slot("manufacturer", 68),
        ]
    elif selected_angle == "market_language_led":
        slots = [
            slot("wholesale", 74),
            slot(brand, 99),
            slot(custom, 98),
            slot(mixed or ("gorras" if facts.industry == "hats" else ""), 88),
            slot(craft_short, 84),
            slot(title_center, 100),
            slot(product_root, 76),
            slot(package_primary, 76),
            slot(package_secondary, 66),
            slot(craft_short, 72),
            slot("OEM ODM supplier", 70),
        ]
    elif selected_angle == "style_led":
        slots = [
            slot("wholesale", 74),
            slot(brand, 99),
            slot(custom, 98),
            slot(craft_short, 84),
            slot(title_center, 100),
            slot(product_root, 76),
            slot(package_primary, 82),
            slot(package_secondary, 72),
            slot(package_third, 64),
            slot(scene, 60),
            slot("private label manufacturer", 68),
        ]
    elif template_id == "brand_market_product_feature":
        slots = [
            slot("wholesale", 72),
            slot(brand, 99),
            slot(custom, 98),
            slot(mixed, 84),
            slot(material, 62),
            slot(craft_short, 82),
            slot(title_center, 100),
            slot(product_root, 76),
            slot(closure_short, 78),
            slot(scene, 50),
            slot("manufacturer", 70),
        ]
    elif template_id == "craft_first_long_tail":
        slots = [
            slot(custom, 98),
            slot(brand, 99),
            slot(craft_short, 84),
            slot(material, 62),
            slot(title_center, 100),
            slot(product_root, 76),
            slot(mixed, 80),
            slot(closure_short, 78),
            slot(scene, 52),
            slot("wholesale supplier", 70),
        ]
    elif template_id == "b2b_private_label_scene":
        slots = [
            slot("wholesale", 74),
            slot(custom, 98),
            slot(brand, 99),
            slot(craft_short, 84),
            slot(title_center, 100),
            slot(product_root, 76),
            slot(scene, 54),
            slot(audience, 46),
            slot(craft_short, 82),
            slot("private label manufacturer", 68),
        ]
    elif template_id == "multilang_market_rotation":
        slots = [
            slot("wholesale", 74),
            slot(brand, 99),
            slot(custom, 98),
            slot(mixed or ("gorras" if facts.industry == "hats" else ""), 82),
            slot(craft_short, 82),
            slot(title_center, 100),
            slot(product_root, 76),
            slot(closure_short, 78),
            slot("OEM ODM supplier", 68),
        ]
    else:
        slots = [
            slot("wholesale", 74),
            slot(brand, 99),
            slot(custom, 98),
            slot(mixed, 82),
            slot(material, 62),
            slot(craft_short, 82),
            slot(title_center, 100),
            slot(product_root, 76),
            slot(closure_short, 78),
            slot(scene, 52),
            slot("manufacturer", 70),
        ]

    debug_trace("candidate:before_fit_title")
    title = fit_title(slots, common_fillers)
    debug_trace("candidate:after_fit_title")
    debug_trace("candidate:before_long_tail_terms")
    long_tail_terms = build_long_tail_terms(
        facts,
        terms,
        [
            product_type,
            center,
            title_center,
            product_root,
            material,
            craft_short,
            craft_intro,
            closure_short,
            closure_intro,
            scene,
            audience,
            *long_tail_package,
            *style_terms,
            *function_terms,
        ],
    )
    debug_trace("candidate:after_long_tail_terms")
    debug_trace("candidate:before_keyword_intro")
    keyword_intro = build_keyword_intro(
        facts=facts,
        selected_terms=terms,
        title=title,
        product_type=product_type,
        traffic_center=center,
        product_root=product_root,
        brand=brand,
        custom=custom,
        mixed=mixed,
        material=material,
        craft_intro=craft_intro,
        closure_intro=closure_intro,
        scene_terms=scene_terms,
        audience=audience,
        style_terms=style_terms,
        function_terms=function_terms,
        selected_angle=selected_angle,
        long_tail_package=long_tail_package,
    )
    debug_trace("candidate:after_keyword_intro")
    product_keywords = keyword_intro
    debug_trace("candidate:before_selling_points")
    selling_points = build_selling_points(
        facts=facts,
        product_type=product_type,
        traffic_center=center,
        product_root=product_root,
        brand=brand,
        custom=custom,
        mixed=mixed,
        material=material,
        craft_intro=craft_intro,
        closure_intro=closure_intro,
        scene_terms=scene_terms,
        audience=audience,
        style_terms=style_terms,
        function_terms=function_terms,
        selected_angle=selected_angle,
        long_tail_package=long_tail_package,
    )
    debug_trace("candidate:after_selling_points")
    debug_trace("candidate:before_subtitle")
    subtitle = build_subtitle(
        facts=facts,
        title=title,
        product_type=product_type,
        traffic_center=center,
        product_root=product_root,
        custom=custom,
        mixed=mixed,
        material=material,
        craft_intro=craft_intro,
        closure_intro=closure_intro,
        scene_terms=scene_terms,
        audience=audience,
        style_terms=style_terms,
        function_terms=function_terms,
        selected_angle=selected_angle,
        long_tail_package=long_tail_package,
        rank_offset=rank_offset,
    )
    debug_trace("candidate:after_subtitle")

    debug_trace("candidate:before_coverage")
    coverage = build_coverage(title, subtitle, product_keywords, selling_points, facts, long_tail_terms)
    debug_trace("candidate:after_coverage")
    debug_trace("candidate:before_core_terms")
    core_terms = build_core_terms(facts, f"{title} {subtitle}", product_keywords, selling_points)
    debug_trace("candidate:after_core_terms")
    warnings = []
    warnings.extend(find_risk_warnings(facts.raw_text))
    debug_trace("candidate:before_validation")
    report = run_validation(title, product_keywords, subtitle=subtitle, selling_points=selling_points)
    debug_trace("candidate:after_validation")
    if report:
        warnings.extend(report.get("warnings", []))
    debug_trace("candidate:before_similarity")
    similarity = title_similarity_report(title, long_tail_terms, template_id, facts, ledger, long_tail_package)
    debug_trace("candidate:after_similarity")
    warnings.extend(similarity.get("warnings", []))
    dedupe_status = similarity.get("dedupe_status", "ok")
    dedupe_reasons = similarity.get("dedupe_reasons", [])
    combined_copy = normalize_phrase(f"{title} {subtitle} {product_keywords} {selling_points} {' '.join(coverage)}")
    debug_trace("candidate:before_coverage_status")
    coverage_status = build_coverage_status(terms, coverage, ledger, combined_copy)
    debug_trace("candidate:after_coverage_status")
    combined_copy_tokens = canonical_tokens(combined_copy)
    profile_used = [
        term.phrase
        for term in terms
        if term.source == "profile" and token_sequence_present(combined_copy_tokens, canonical_tokens(term.phrase))
    ][:20]
    profile_unused = [
        term.phrase
        for term in terms
        if term.source == "profile" and not token_sequence_present(combined_copy_tokens, canonical_tokens(term.phrase)) and audit_term_kind(term) == "phrase"
    ][:20]
    debug_trace("candidate:before_return")
    return {
        "title": title,
        "subtitle": subtitle,
        "product_keywords": product_keywords,
        "keyword_intro": keyword_intro,
        "selling_points": selling_points,
        "title_length": len(title),
        "subtitle_length": len(subtitle),
        "product_keywords_length": len(product_keywords),
        "keyword_intro_length": len(keyword_intro),
        "selling_points_length": len(selling_points),
        "coverage": coverage,
        "warnings": list(dict.fromkeys(warnings)),
        "core_terms": core_terms,
        "long_tail_terms": long_tail_terms,
        "selected_angle": selected_angle,
        "long_tail_package": dedupe_phrases(long_tail_package)[:6],
        "template_type": template_id,
        "formula_type": formula_type,
        "product_fingerprint": facts.product_fingerprint,
        "traffic_center": facts.traffic_center,
        "center_terms": facts.center_terms,
        "listing_mode": facts.listing_mode,
        "hat_type": facts.hat_type,
        "material": facts.material,
        "similarity": similarity,
        "dedupe_status": dedupe_status,
        "dedupe_reasons": dedupe_reasons,
        "coverage_status": coverage_status,
        "profile_terms_used": dedupe_phrases(profile_used),
        "profile_terms_eligible_but_unused": dedupe_phrases(profile_unused),
        "term_tiers": {term.phrase: term.tier for term in long_tail_package_terms},
        "uncovered_recommended_terms": find_uncovered_terms(terms, coverage, limit=12),
        "translations": {},
    }


def build_long_tail_terms(facts: ProductFacts, terms: list[KeywordTerm], base: list[str]) -> list[str]:
    result = []
    for phrase in base:
        if phrase and normalize_phrase(phrase) not in {"custom", "wholesale", "manufacturer"}:
            if facts.listing_mode == "traffic_hub":
                split_centers = clean_center_terms([phrase], facts.industry, facts.listing_mode)
                if len(split_centers) > 1:
                    result.extend(split_centers)
                    continue
            result.append(phrase)
    for term in terms:
        if term.category in {"craft", "closure", "style", "scene", "function", "audience", "material", "mixed"}:
            result.append(term.phrase)
        if len(dedupe_phrases(result)) >= 12:
            break
    return [phrase for phrase in dedupe_phrases(result) if phrase and not is_risky_phrase(phrase)][:12]


def build_core_terms(facts: ProductFacts, title: str, keyword_intro: str, selling_points: str = "") -> list[str]:
    combined = normalize_phrase(f"{title} {keyword_intro} {selling_points}")
    combined_tokens = canonical_tokens(combined)
    candidates = [
        "wholesale",
        "custom",
        "custom logo",
        "logo",
        "personalizada",
        "gorras",
        "gorra",
        facts.product_type,
        facts.traffic_center,
        facts.material,
        facts.craft,
        facts.closure,
        "OEM ODM",
        "manufacturer",
        "supplier",
    ]
    candidates.extend(facts.required_terms)
    return dedupe_phrases([phrase for phrase in candidates if phrase and token_sequence_present(combined_tokens, canonical_tokens(phrase))])


def build_subtitle(
    *,
    facts: ProductFacts,
    title: str,
    product_type: str,
    traffic_center: str,
    product_root: str,
    custom: str,
    mixed: str,
    material: str,
    craft_intro: str,
    closure_intro: str,
    scene_terms: list[str],
    audience: str,
    style_terms: list[str],
    function_terms: list[str],
    selected_angle: str = "craft_led",
    long_tail_package: list[str] | None = None,
    rank_offset: int = 0,
) -> str:
    title_key = normalize_phrase(title)
    center = traffic_center or product_type
    center_variants: list[str] = []
    if facts.industry == "hats":
        aliases = []
        for canonical, values in HAT_TRAFFIC_CENTER_ALIASES:
            if canonical == normalize_phrase(center):
                aliases.extend(values)
                break
        center_variants = [
            alias
            for alias in aliases
            if alias and not phrase_matches_text(alias, title_key)
        ]
    if facts.listing_mode == "traffic_hub":
        center_variants.extend(
            canonical_center_display(term, facts.listing_mode)
            for term in facts.center_terms
            if term and not phrase_matches_text(term, title_key)
        )
    center_variants.extend([center, product_root])
    center_variants = dedupe_phrases(center_variants)
    if rank_offset and len(center_variants) > 1:
        shift = rank_offset % len(center_variants)
        center_variants = center_variants[shift:] + center_variants[:shift]

    scenes = dedupe_phrases(scene_terms + ([facts.usage] if facts.usage else []))
    styles = dedupe_phrases(style_terms + list(long_tail_package or []))
    functions = dedupe_phrases(function_terms + ([facts.function] if facts.function else []))
    audience_phrase = audience or ("for men women" if facts.listing_mode == "traffic_hub" and facts.industry == "hats" else "")

    if selected_angle == "scene_led":
        slots = [
            slot(center_variants[0] if center_variants else center, 100),
            slot(center_variants[1] if len(center_variants) > 1 else "", 86),
            slot(custom, 82),
            slot(" ".join(scenes[:3]), 84),
            slot(audience_phrase, 78),
            slot("promotional brand bulk orders", 64),
            slot("wholesale supplier", 62),
        ]
    elif selected_angle == "b2b_led":
        slots = [
            slot(center_variants[0] if center_variants else center, 100),
            slot("private label", 86),
            slot(custom, 84),
            slot("manufacturer direct bulk orders", 78),
            slot("OEM ODM sourcing", 76),
            slot(" ".join(scenes[:2]), 58),
        ]
    elif selected_angle == "material_led":
        slots = [
            slot(center_variants[0] if center_variants else center, 100),
            slot(material, 86),
            slot(craft_intro, 84),
            slot(closure_intro, 72),
            slot(" ".join(functions[:2]), 70),
            slot("custom brand supplier", 62),
        ]
    elif selected_angle == "market_language_led":
        slots = [
            slot(center_variants[0] if center_variants else center, 100),
            slot(mixed or ("gorras gorra" if facts.industry == "hats" else ""), 86),
            slot(custom, 84),
            slot(craft_intro, 78),
            slot("wholesale OEM ODM", 76),
            slot(" ".join(scenes[:2]), 58),
        ]
    elif selected_angle == "style_led":
        slots = [
            slot(center_variants[0] if center_variants else center, 100),
            slot(" ".join(styles[:3]), 86),
            slot(craft_intro, 82),
            slot(audience_phrase, 76),
            slot("streetwear promotion supplier", 64),
        ]
    else:
        slots = [
            slot(center_variants[0] if center_variants else center, 100),
            slot(center_variants[1] if len(center_variants) > 1 else "", 86),
            slot(custom, 84),
            slot(craft_intro, 82),
            slot(audience_phrase, 76),
            slot(" ".join(scenes[:2]), 66),
            slot("wholesale manufacturer supplier", 64),
        ]

    fillers = [
        slot("brand customization", 58),
        slot("bulk order sourcing", 56),
        slot("team event giveaway", 50),
        slot("fashion sports outdoor use", 48),
    ]
    return fit_compact_copy(slots, fillers, limit=SUBTITLE_LIMIT, target_min=SUBTITLE_TARGET_MIN)


def build_keyword_intro(
    facts: ProductFacts,
    selected_terms: list[KeywordTerm],
    title: str,
    product_type: str,
    traffic_center: str,
    product_root: str,
    brand: str,
    custom: str,
    mixed: str,
    material: str,
    craft_intro: str,
    closure_intro: str,
    scene_terms: list[str],
    audience: str,
    style_terms: list[str],
    function_terms: list[str],
    selected_angle: str = "craft_led",
    long_tail_package: list[str] | None = None,
) -> str:
    center_phrase = intro_phrase(traffic_center or product_type)
    root_phrase = intro_phrase(product_root)
    hub_centers = [
        intro_phrase(canonical_center_display(center, facts.listing_mode))
        for center in facts.center_terms[:6]
        if center and center != traffic_center
    ]
    center_family = dedupe_phrases([center_phrase, *hub_centers, root_phrase])
    center_family_phrase = normalize_space(" ".join(center_family[:6]))
    start_parts = [intro_phrase(brand), intro_phrase(custom), intro_phrase(mixed), center_phrase]
    start = normalize_space(" ".join(part for part in start_parts if part))
    if not start:
        start = center_phrase

    material_phrase = f"{intro_phrase(material)} fabric" if material else ""
    craft_phrase = intro_phrase(craft_intro)
    closure_phrase = intro_phrase(closure_intro)
    scenes = dedupe_phrases(scene_terms + ([facts.usage] if facts.usage else []))
    audience_phrase = intro_phrase(audience)
    style_phrase = " ".join(intro_phrase(term) for term in style_terms[:2] if term)
    function_phrase = " ".join(intro_phrase(term) for term in function_terms[:2] if term)
    package_phrase = " ".join(intro_phrase(term) for term in (long_tail_package or [])[:3] if term)
    center_expansion = normalize_space(center_family_phrase or f"{center_phrase} {root_phrase}" if root_phrase and root_phrase != center_phrase else center_phrase)
    center_cluster = normalize_space(f"{intro_phrase(custom)} {craft_phrase} {center_expansion}".strip())

    if selected_angle == "scene_led":
        clauses = [
            center_cluster or start,
            normalize_space(f"for {' '.join(intro_phrase(term) for term in scenes[:3])} use"),
            normalize_space(f"with {craft_phrase}" if craft_phrase else ""),
            normalize_space(f"and {package_phrase}" if package_phrase else ""),
            normalize_space(f"for {audience_phrase} buyers" if audience_phrase else ""),
            "available for wholesale OEM ODM logo customization supplier programs and bulk order sourcing",
        ]
    elif selected_angle == "b2b_led":
        clauses = [
            center_cluster or start,
            "made for wholesale OEM ODM personalized logo brand customization",
            normalize_space(f"with {craft_phrase}" if craft_phrase else ""),
            normalize_space(f"on {material_phrase}" if material_phrase else ""),
            normalize_space(f"and {closure_phrase}" if closure_phrase else ""),
            "for bulk order distributor importer private label and factory supplier programs",
        ]
    elif selected_angle == "material_led":
        clauses = [
            center_cluster or start,
            normalize_space(f"built with {material_phrase}" if material_phrase else ""),
            normalize_space(f"with {craft_phrase}" if craft_phrase else ""),
            normalize_space(f"and {closure_phrase}" if closure_phrase else ""),
            normalize_space(f"for {audience_phrase} {' '.join(intro_phrase(term) for term in scenes[:2])} use" if audience_phrase or scenes else ""),
            "ready for wholesale custom logo OEM ODM manufacturer and supplier sourcing",
        ]
    elif selected_angle == "market_language_led":
        clauses = [
            center_cluster or start,
            normalize_space(f"with {package_phrase}" if package_phrase else ""),
            normalize_space(f"and {craft_phrase}" if craft_phrase else ""),
            normalize_space(f"for {audience_phrase} {' '.join(intro_phrase(term) for term in scenes[:2])} use" if audience_phrase or scenes else ""),
            normalize_space(f"available as wholesale gorras gorra {root_phrase} for OEM ODM bulk order supplier programs"),
        ]
    elif selected_angle == "style_led":
        clauses = [
            center_cluster or start,
            normalize_space(f"with {package_phrase}" if package_phrase else ""),
            normalize_space(f"and {style_phrase} style" if style_phrase else ""),
            normalize_space(f"made on {material_phrase}" if material_phrase else ""),
            normalize_space(f"for {audience_phrase} {' '.join(intro_phrase(term) for term in scenes[:2])} promotion" if audience_phrase or scenes else ""),
            "from wholesale private label custom logo manufacturer and supplier programs",
        ]
    else:
        clauses = [
            center_cluster or start,
            normalize_space(f"with {craft_phrase}" if craft_phrase else ""),
            normalize_space(f"on {material_phrase}" if material_phrase else ""),
            normalize_space(f"and {closure_phrase}" if closure_phrase else ""),
            normalize_space(f"for {audience_phrase} {' '.join(intro_phrase(term) for term in scenes[:3])} use" if audience_phrase or scenes else ""),
            normalize_space(f"with {function_phrase}" if function_phrase else ""),
            normalize_space(f"and {package_phrase}" if package_phrase else ""),
            normalize_space(f"made for wholesale OEM ODM personalized logo brand customization bulk order supplier programs around {center_expansion}"),
            "private label factory sourcing for custom cap promotion" if facts.industry == "hats" else "private label factory sourcing and custom apparel promotion",
        ]
    intro = normalize_space(" ".join(clause for clause in clauses if clause))
    intro = clean_generated_copy_text(intro)

    fillers = [
        normalize_space(f"covering {center_family_phrase} custom logo embroidery patch print and private label sourcing" if facts.listing_mode == "traffic_hub" and center_family_phrase else ""),
        "available for manufacturer direct supply",
        "suitable for brand merch team uniforms and event giveaways",
        normalize_space(f"built around tight Alibaba keyword phrase order for {center_phrase} traffic" if center_phrase else ""),
        "ready for bulk order distributor and importer purchasing",
    ]
    for filler in fillers:
        if not filler:
            continue
        candidate = normalize_space(f"{intro} {filler}")
        candidate = clean_generated_copy_text(candidate)
        if len(candidate) < KEYWORD_INTRO_LIMIT:
            intro = candidate
        if len(intro) >= KEYWORD_INTRO_TARGET_MIN:
            break

    while len(intro) >= KEYWORD_INTRO_LIMIT:
        removed = False
        for removable in fillers[::-1] + [
            "private label factory sourcing for custom cap promotion",
            "built around tight Alibaba keyword phrase order",
            "suitable for brand merch team uniforms and event giveaways",
        ]:
            if not removable:
                continue
            if removable in intro:
                intro = clean_generated_copy_text(intro.replace(removable, ""))
                removed = True
                break
        if not removed:
            words = intro.split()
            intro = " ".join(words[:-4]).strip()
            break
    return intro


def build_selling_points(
    *,
    facts: ProductFacts,
    product_type: str,
    traffic_center: str,
    product_root: str,
    brand: str,
    custom: str,
    mixed: str,
    material: str,
    craft_intro: str,
    closure_intro: str,
    scene_terms: list[str],
    audience: str,
    style_terms: list[str],
    function_terms: list[str],
    selected_angle: str = "craft_led",
    long_tail_package: list[str] | None = None,
) -> str:
    center = intro_phrase(traffic_center or product_type)
    root = intro_phrase(product_root)
    scenes = dedupe_phrases(scene_terms + ([facts.usage] if facts.usage else []))
    styles = dedupe_phrases(style_terms + list(long_tail_package or []))
    functions = dedupe_phrases(function_terms + ([facts.function] if facts.function else []))
    audience_phrase = intro_phrase(audience)
    scene_phrase = " ".join(intro_phrase(term) for term in scenes[:3] if term)
    style_phrase = " ".join(intro_phrase(term) for term in styles[:3] if term)
    function_phrase = " ".join(intro_phrase(term) for term in functions[:2] if term)
    material_phrase = intro_phrase(material)
    craft_phrase = intro_phrase(craft_intro)
    closure_phrase = intro_phrase(closure_intro)
    mixed_phrase = intro_phrase(mixed)
    package_phrase = " ".join(intro_phrase(term) for term in (long_tail_package or [])[:2] if term)

    def make_point(text: str) -> str:
        return title_case_phrase(clean_generated_copy_text(normalize_space(text)))

    center_family = dedupe_phrases(
        [canonical_center_display(term, facts.listing_mode) for term in facts.center_terms[:6] if term]
    )
    if not center_family and center:
        center_family = [center]

    if facts.listing_mode == "traffic_hub":
        center_point = make_point(f"Coverage Across {', '.join(center_family[:5])}")
    else:
        center_point = make_point(
            normalize_space(
                f"{center} focus with {root}" if root and root != center else f"{center} focus"
            )
        )

    custom_bits = [custom or "custom logo"]
    if brand:
        custom_bits.insert(0, brand)
    custom_bits.append("wholesale OEM ODM private label support")
    custom_point = make_point(" ".join(bit for bit in custom_bits if bit))

    feature_parts = [part for part in [material_phrase, craft_phrase, closure_phrase, function_phrase] if part]
    feature_point = make_point(
        "Built With " + ", ".join(feature_parts[:3]) if feature_parts else "Built For Reliable Bulk Orders"
    )

    scene_bits = []
    if audience_phrase:
        scene_bits.append(f"For {audience_phrase}")
    if scene_phrase:
        scene_bits.append(scene_phrase)
    if mixed_phrase and facts.industry == "hats":
        scene_bits.append(mixed_phrase)
    scene_bits.append("use")
    scene_point = make_point(" ".join(bit for bit in scene_bits if bit))

    b2b_point = make_point("Wholesale Manufacturer Supplier And Bulk Order Ready")
    style_point = make_point(f"Style Coverage With {style_phrase}" if style_phrase else "")
    package_point = make_point(f"Additional Coverage For {package_phrase}" if package_phrase else "")
    market_point = make_point(f"Market Language Coverage With {mixed_phrase}" if mixed_phrase else "")

    points_by_angle = {
        "b2b_led": [custom_point, b2b_point, center_point, feature_point, scene_point, style_point, package_point],
        "scene_led": [scene_point, center_point, feature_point, custom_point, b2b_point, style_point, package_point],
        "material_led": [feature_point, center_point, scene_point, custom_point, b2b_point, style_point, package_point],
        "market_language_led": [market_point, custom_point, center_point, feature_point, b2b_point, package_point],
        "style_led": [style_point, center_point, feature_point, scene_point, custom_point, b2b_point, package_point],
        "craft_led": [custom_point, center_point, feature_point, scene_point, b2b_point, style_point, package_point],
    }
    candidates = points_by_angle.get(selected_angle, points_by_angle["craft_led"])
    active: list[tuple[str, int]] = []
    for priority, point in enumerate(candidates[::-1], start=1):
        if not point:
            continue
        key = normalize_phrase(point)
        if not key:
            continue
        if any(phrases_equivalent(key, normalize_phrase(existing)) for existing, _ in active):
            continue
        if any(token_sequence_present(canonical_tokens(normalize_phrase(existing)), canonical_tokens(key)) for existing, _ in active):
            continue
        active.append((point, 100 - priority * 5))

    fillers = [
        make_point("Promotional Brand Merchandise And Team Giveaway Ready"),
        make_point("Available For OEM ODM Sourcing And Private Label Programs"),
        make_point("Designed For Sports Outdoor Streetwear And Bulk Orders"),
    ]
    for filler in fillers:
        if not filler:
            continue
        candidate = active + [(filler, 20)]
        text = "; ".join(point for point, _ in candidate)
        if len(text) < SELLING_POINTS_LIMIT:
            active = candidate
        if len("; ".join(point for point, _ in active)) >= SELLING_POINTS_TARGET_MIN:
            break

    while active and len("; ".join(point for point, _ in active)) >= SELLING_POINTS_LIMIT:
        removable = [(idx, priority) for idx, (_, priority) in enumerate(active) if priority < 90]
        if not removable:
            break
        idx, _ = min(removable, key=lambda item: (item[1], -item[0]))
        active.pop(idx)
        if len(active) <= 3:
            break

    return clean_generated_copy_text("; ".join(point for point, _ in active))


def build_coverage(
    title: str,
    subtitle: str,
    keyword_intro: str,
    selling_points: str,
    facts: ProductFacts,
    long_tail_terms: list[str],
) -> list[str]:
    combined = normalize_phrase(f"{title} {subtitle} {keyword_intro} {selling_points}")
    combined_tokens = canonical_tokens(combined)
    checks = [
        "wholesale",
        "custom",
        "custom logo",
        "logo",
        "personalized",
        "personalizada",
        "gorras",
        "gorra",
        "OEM ODM",
        "manufacturer",
        "supplier",
        "private label",
        facts.product_type,
        facts.material,
        facts.craft,
        facts.closure,
    ]
    checks.extend(long_tail_terms)
    return dedupe_phrases([phrase for phrase in checks if phrase and token_sequence_present(combined_tokens, canonical_tokens(phrase))])


def find_uncovered_terms(terms: list[KeywordTerm], coverage: list[str], limit: int = 12) -> list[str]:
    coverage_text = normalize_phrase(" ".join(coverage))
    coverage_tokens = canonical_tokens(coverage_text)
    result = []
    for term in terms:
        key = normalize_phrase(term.phrase)
        if (
            not token_sequence_present(coverage_tokens, canonical_tokens(key))
            and term.category in {"craft", "closure", "style", "scene", "function", "mixed", "b2b"}
            and audit_term_kind(term) == "phrase"
            and not is_low_value_recommendation(term)
        ):
            result.append(term.phrase)
        if len(result) >= limit:
            break
    return dedupe_phrases(result)


def build_coverage_status(
    terms: list[KeywordTerm],
    coverage: list[str],
    ledger: dict[str, Any],
    combined_text: str = "",
) -> dict[str, Any]:
    item_count = len(ledger.get("items", []))
    targets = tier_targets(item_count)
    covered_aliases = coverage_alias_set(coverage)
    combined_text = normalize_phrase(combined_text)
    combined_tokens = canonical_tokens(combined_text)
    used: list[dict[str, Any]] = []
    eligible_unused: list[dict[str, Any]] = []
    for term in terms[:50]:
        tier = term.tier or term_tier_for(term)
        usage = term_usage_count(ledger, term.phrase)
        low, high = targets.get(tier, (0.0, float("inf")))
        status = "ok"
        term_is_covered = token_sequence_present(combined_tokens, canonical_tokens(term.phrase)) or phrase_covered_by_aliases(term.phrase, covered_aliases)
        if not term_is_covered and usage < low:
            status = "underused"
        elif math.isfinite(high) and usage > high:
            status = "overused"
        row = {
            "phrase": term.phrase,
            "category": term.category,
            "tier": tier,
            "usage": usage,
            "target_low": round(low, 2),
            "target_high": None if not math.isfinite(high) else round(high, 2),
            "status": status,
            "term_kind": audit_term_kind(term),
        }
        if term_is_covered:
            row["status"] = "selected"
            used.append(row)
        elif term.source == "profile" or status == "underused":
            eligible_unused.append(row)
    return {
        "used": used[:20],
        "eligible_but_unused": eligible_unused[:20],
    }


def run_validation(
    title: str,
    keyword_intro: str,
    *,
    subtitle: str = "",
    product_keywords: str = "",
    selling_points: str = "",
) -> dict[str, Any] | None:
    if not validate_candidate:
        warnings = []
        if len(title) >= TITLE_LIMIT:
            warnings.append(f"title must be less than {TITLE_LIMIT} characters; got {len(title)}.")
        if subtitle and len(subtitle) >= SUBTITLE_LIMIT:
            warnings.append(f"subtitle must be less than {SUBTITLE_LIMIT} characters; got {len(subtitle)}.")
        if len(keyword_intro) >= KEYWORD_INTRO_LIMIT:
            warnings.append(f"keyword_intro must be less than {KEYWORD_INTRO_LIMIT} characters; got {len(keyword_intro)}.")
        if selling_points and len(selling_points) >= SELLING_POINTS_LIMIT:
            warnings.append(
                f"selling_points must be less than {SELLING_POINTS_LIMIT} characters; got {len(selling_points)}."
            )
        return {"warnings": warnings}
    report = validate_candidate({
        "title": title,
        "subtitle": subtitle,
        "product_keywords": product_keywords or keyword_intro,
        "keyword_intro": keyword_intro,
        "selling_points": selling_points,
    })
    return report.__dict__


def title_similarity_report(
    title: str,
    long_tail_terms: list[str],
    template_id: str,
    facts: ProductFacts,
    ledger: dict[str, Any],
    long_tail_package: list[str] | None = None,
) -> dict[str, Any]:
    title_tokens = set(tokenize(title))
    prefix = normalize_phrase(title[:60])
    max_jaccard = 0.0
    max_prefix_similarity = 0.0
    max_long_tail_overlap = 0.0
    same_template_count = 0
    same_fingerprint_count = 0
    warnings: list[str] = []
    dedupe_reasons: list[str] = []
    exact_duplicate = False
    current_long_tail = {normalize_phrase(term) for term in long_tail_terms}
    current_package = {normalize_phrase(term) for term in (long_tail_package or [])}
    max_package_overlap = 0.0
    current_signature = title_signature(title)
    current_centers = {normalize_phrase(facts.traffic_center), *{normalize_phrase(term) for term in facts.center_terms}}
    current_centers = {center for center in current_centers if center}
    same_traffic_center_count = 0

    for item in ledger.get("items", [])[-500:]:
        old_title = str(item.get("title") or "")
        if title_signature(old_title) == current_signature:
            exact_duplicate = True
        old_centers = {
            normalize_phrase(item.get("traffic_center") or ""),
            normalize_phrase(item.get("hat_type") or ""),
            *{normalize_phrase(term) for term in (item.get("center_terms") or [])},
        }
        old_centers = {center for center in old_centers if center}
        same_center = bool(current_centers & old_centers) or item.get("product_fingerprint") == facts.product_fingerprint
        if same_center:
            same_traffic_center_count += 1
        old_tokens = set(tokenize(old_title))
        if same_center and (title_tokens or old_tokens):
            union = title_tokens | old_tokens
            jaccard = len(title_tokens & old_tokens) / len(union) if union else 0.0
            max_jaccard = max(max_jaccard, jaccard)
        old_prefix = normalize_phrase(old_title[:60])
        if same_center:
            max_prefix_similarity = max(max_prefix_similarity, SequenceMatcher(None, prefix, old_prefix).ratio())
        old_long_tail = {normalize_phrase(term) for term in item.get("long_tail_terms", [])}
        if same_center and (current_long_tail or old_long_tail):
            union_tail = current_long_tail | old_long_tail
            overlap = len(current_long_tail & old_long_tail) / len(union_tail) if union_tail else 0.0
            max_long_tail_overlap = max(max_long_tail_overlap, overlap)
        old_package = {normalize_phrase(term) for term in (item.get("long_tail_package") or [])}
        if same_center and (current_package or old_package):
            union_package = current_package | old_package
            package_overlap = len(current_package & old_package) / len(union_package) if union_package else 0.0
            max_package_overlap = max(max_package_overlap, package_overlap)
        if item.get("template_type") == template_id:
            same_template_count += 1
        if item.get("product_fingerprint") == facts.product_fingerprint:
            same_fingerprint_count += 1

    dedupe_status = "ok"
    if exact_duplicate:
        dedupe_status = "rejected"
        dedupe_reasons.append("exact_title_duplicate")
        warnings.append("Exact normalized title duplicate found in same-store ledger.")
    if max_prefix_similarity >= 0.88:
        dedupe_status = "needs_review" if dedupe_status == "ok" else dedupe_status
        dedupe_reasons.append("prefix_similarity_high")
        warnings.append("Title prefix is very similar to a same-store historical title; rotate template or opening phrase.")
    if (max_long_tail_overlap >= 0.62 or max_package_overlap >= 0.62) and same_fingerprint_count:
        dedupe_status = "needs_review" if dedupe_status == "ok" else dedupe_status
        dedupe_reasons.append("long_tail_package_overlap_high")
        warnings.append("Long-tail package is highly repeated for the same product fingerprint.")
    if max_jaccard >= 0.78 and same_fingerprint_count:
        dedupe_status = "needs_review" if dedupe_status == "ok" else dedupe_status
        dedupe_reasons.append("title_jaccard_high")
        warnings.append("Overall same-store title similarity is high for a similar product.")
    return {
        "max_jaccard": round(max_jaccard, 4),
        "max_prefix_similarity": round(max_prefix_similarity, 4),
        "max_long_tail_overlap": round(max_long_tail_overlap, 4),
        "max_package_overlap": round(max_package_overlap, 4),
        "same_template_count": same_template_count,
        "same_fingerprint_count": same_fingerprint_count,
        "same_traffic_center_count": same_traffic_center_count,
        "exact_duplicate": exact_duplicate,
        "dedupe_status": dedupe_status,
        "dedupe_reasons": list(dict.fromkeys(dedupe_reasons)),
        "warnings": warnings,
    }


def candidate_quality_score(candidate: dict[str, Any], ledger: dict[str, Any]) -> float:
    score = 0.0
    title_len = int(candidate.get("title_length") or 0)
    subtitle_len = int(candidate.get("subtitle_length") or 0)
    intro_len = int(candidate.get("keyword_intro_length") or 0)
    selling_points_len = int(candidate.get("selling_points_length") or 0)
    if title_len < TITLE_TARGET_MIN:
        score -= (TITLE_TARGET_MIN - title_len) * 0.8
    else:
        score += min(20, (title_len - TITLE_TARGET_MIN) * 0.25)
    if subtitle_len:
        if subtitle_len < SUBTITLE_TARGET_MIN:
            score -= (SUBTITLE_TARGET_MIN - subtitle_len) * 0.35
        else:
            score += min(10, (subtitle_len - SUBTITLE_TARGET_MIN) * 0.16)
    if intro_len < KEYWORD_INTRO_TARGET_MIN:
        score -= (KEYWORD_INTRO_TARGET_MIN - intro_len) * 0.15
    else:
        score += min(15, (intro_len - KEYWORD_INTRO_TARGET_MIN) * 0.06)
    if selling_points_len < SELLING_POINTS_TARGET_MIN:
        score -= (SELLING_POINTS_TARGET_MIN - selling_points_len) * 0.22
    else:
        score += min(8, (selling_points_len - SELLING_POINTS_TARGET_MIN) * 0.05)
    score += len(candidate.get("coverage") or []) * 2.2
    score += len(candidate.get("long_tail_terms") or []) * 1.4
    warning_count = len(candidate.get("warnings") or [])
    score -= warning_count * 12
    sim = candidate.get("similarity") or {}
    if candidate.get("dedupe_status") == "rejected":
        score -= 10000
    elif candidate.get("dedupe_status") == "needs_review":
        score -= 200
    score -= float(sim.get("max_jaccard") or 0) * 32
    score -= float(sim.get("max_prefix_similarity") or 0) * 24
    score -= float(sim.get("max_long_tail_overlap") or 0) * 36
    score -= float(sim.get("max_package_overlap") or 0) * 52
    template_usage = int((ledger.get("template_usage") or {}).get(candidate.get("template_type"), 0))
    score -= template_usage * 1.4
    score -= angle_usage_count(ledger, str(candidate.get("selected_angle") or "")) * 0.8
    if title_len >= TITLE_LIMIT or subtitle_len >= SUBTITLE_LIMIT or intro_len >= KEYWORD_INTRO_LIMIT:
        score -= 999
    return score


def generate_listing_copy(
    product: dict[str, Any],
    *,
    store_key: str | None = None,
    ledger_root: str | Path | None = DEFAULT_LEDGER_ROOT,
    keyword_profile: str | Path | None = None,
    output_count: int = 10,
    product_id: str | None = None,
) -> dict[str, Any]:
    facts = extract_facts(product, product_id=product_id)
    ledger, ledger_path = load_ledger(ledger_root, store_key)
    terms_pool = keyword_pool_for(
        facts.industry,
        keyword_profile,
        hat_type=facts.hat_type,
        material=facts.material,
    )
    candidates: list[dict[str, Any]] = []
    seen_titles: set[str] = set()

    generation_rounds = max(output_count * 3, len(TEMPLATE_IDS) * 3, len(ANGLE_IDS) * 2)
    if len(ledger.get("items", [])) >= 20:
        generation_rounds += len(ANGLE_IDS)
    generation_rounds = min(generation_rounds, 24)
    for round_index in range(generation_rounds):
        terms = select_terms(
            facts=facts,
            ledger=ledger,
            store_key=store_key,
            keyword_profile=keyword_profile,
            rank_offset=round_index,
            terms_pool=terms_pool,
        )
        selected_angle = select_angle(facts, terms, ledger, store_key, rank_offset=round_index)
        template_id = TEMPLATE_IDS[round_index % len(TEMPLATE_IDS)]
        candidate = build_candidate_for_template(
            facts,
            terms,
            template_id,
            ledger,
            selected_angle=selected_angle,
            rank_offset=round_index,
        )
        key = normalize_phrase(candidate["title"])
        if key in seen_titles:
            continue
        seen_titles.add(key)
        candidate["_score"] = round(candidate_quality_score(candidate, ledger), 4)
        candidates.append(candidate)

    candidates.sort(key=lambda item: item.get("_score", 0), reverse=True)
    non_rejected = [candidate for candidate in candidates if candidate.get("dedupe_status") != "rejected"]
    if non_rejected:
        selected = non_rejected[: max(1, output_count)]
    else:
        selected = candidates[: max(1, output_count)]
        for candidate in selected:
            candidate["dedupe_status"] = "needs_review"
            candidate["dedupe_reasons"] = list(dict.fromkeys((candidate.get("dedupe_reasons") or []) + ["all_candidates_rejected"]))
            candidate["warnings"] = list(dict.fromkeys((candidate.get("warnings") or []) + ["All candidates were too similar; best-effort title needs manual review."]))
    for candidate in selected:
        candidate.pop("_score", None)
    return {
        "store_key": store_key,
        "store_slug": safe_store_slug(store_key) if store_key else None,
        "ledger_path": str(ledger_path) if ledger_path else None,
        "product_id": facts.product_id,
        "product_fingerprint": facts.product_fingerprint,
        "industry": facts.industry,
        "traffic_center": facts.traffic_center,
        "center_terms": facts.center_terms,
        "listing_mode": facts.listing_mode,
        "hat_type": facts.hat_type,
        "material": facts.material,
        "titles": selected,
    }


def commit_candidate_to_ledger(
    *,
    store_key: str,
    ledger_root: str | Path,
    candidate: dict[str, Any],
    product: dict[str, Any] | None = None,
    product_id: str | None = None,
    published_at: str | None = None,
    publication: dict[str, Any] | None = None,
    keyword_profile_source: str | None = None,
) -> dict[str, Any]:
    if not store_key:
        raise ValueError("store_key is required for ledger commit.")
    ledger, ledger_path = load_ledger(ledger_root, store_key)
    assert ledger_path is not None
    facts = extract_facts(product or {}, product_id=product_id)
    product_fingerprint = candidate.get("product_fingerprint") or facts.product_fingerprint
    item = {
        "product_id": product_id or candidate.get("product_id") or facts.product_id or "",
        "published_at": published_at or dt.datetime.now().astimezone().isoformat(),
        "title": candidate.get("title", ""),
        "subtitle": candidate.get("subtitle", ""),
        "product_keywords": candidate.get("product_keywords") or candidate.get("keyword_intro", ""),
        "keyword_intro": candidate.get("keyword_intro", ""),
        "translations": candidate.get("translations", {}),
        "core_terms": candidate.get("core_terms", []),
        "long_tail_terms": candidate.get("long_tail_terms", []),
        "long_tail_package": candidate.get("long_tail_package", []),
        "template_type": candidate.get("template_type", ""),
        "formula_type": candidate.get("formula_type", ""),
        "selected_angle": candidate.get("selected_angle", ""),
        "product_fingerprint": product_fingerprint,
        "traffic_center": candidate.get("traffic_center") or facts.traffic_center,
        "center_terms": candidate.get("center_terms") or facts.center_terms,
        "listing_mode": candidate.get("listing_mode") or facts.listing_mode,
        "hat_type": candidate.get("hat_type") or facts.hat_type,
        "material": candidate.get("material") or facts.material,
        "title_signature": title_signature(str(candidate.get("title", ""))),
        "subtitle_signature": title_signature(str(candidate.get("subtitle", ""))),
        "prefix_signature": prefix_signature(str(candidate.get("title", ""))),
        "keyword_profile_source": keyword_profile_source or candidate.get("keyword_profile_source", ""),
        "term_tiers": candidate.get("term_tiers", {}),
        "dedupe_metrics": candidate.get("similarity", {}),
    }
    if publication:
        item["publication"] = publication
    ledger["store_key"] = store_key
    ledger["store_slug"] = safe_store_slug(store_key)
    ledger.setdefault("items", []).append(item)
    term_usage = ledger.setdefault("term_usage", {})
    for term in dedupe_phrases(list(item["core_terms"]) + list(item["long_tail_terms"])):
        key = normalize_phrase(term)
        if key:
            term_usage[key] = int(term_usage.get(key, 0)) + 1
    template_usage = ledger.setdefault("template_usage", {})
    template = item.get("template_type") or "unknown"
    template_usage[template] = int(template_usage.get(template, 0)) + 1
    angle_usage = ledger.setdefault("angle_usage", {})
    angle = item.get("selected_angle") or "unknown"
    angle_usage[angle] = int(angle_usage.get(angle, 0)) + 1
    save_ledger(ledger_path, ledger)
    return {
        "ok": True,
        "ledger_path": str(ledger_path),
        "item": item,
        "term_usage_count": len(term_usage),
        "item_count": len(ledger.get("items", [])),
    }


def summarize_repeated_prefixes(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    counts: dict[str, int] = {}
    samples: dict[str, list[str]] = {}
    for item in items:
        prefix = item.get("prefix_signature") or prefix_signature(str(item.get("title", "")))
        if not prefix:
            continue
        compact = " ".join(prefix.split()[:8])
        counts[compact] = counts.get(compact, 0) + 1
        samples.setdefault(compact, [])
        if len(samples[compact]) < 3:
            samples[compact].append(str(item.get("title", "")))
    repeated = [
        {"prefix_signature": prefix, "count": count, "samples": samples.get(prefix, [])}
        for prefix, count in counts.items()
        if count >= 2
    ]
    repeated.sort(key=lambda item: item["count"], reverse=True)
    return repeated[:30]


def audit_usage_for_term(ledger: dict[str, Any], term: KeywordTerm) -> int:
    phrase = normalize_phrase(term.phrase)
    alias_usage = max(term_usage_count(ledger, alias) for alias in phrase_aliases(phrase))
    phrase_tokens = canonical_tokens(phrase)
    if not phrase_tokens:
        return alias_usage
    count = 0
    for item in ledger.get("items", []):
        combined = normalize_phrase(
            " ".join(
                str(value or "")
                for value in [
                    item.get("title"),
                    item.get("subtitle"),
                    item.get("product_keywords"),
                    item.get("keyword_intro"),
                    " ".join(item.get("core_terms") or []),
                    " ".join(item.get("long_tail_terms") or []),
                ]
            )
        )
        if phrase_matches_text(phrase, combined):
            count += 1
    return max(alias_usage, count)


def build_hat_type_breakdown(
    ledger: dict[str, Any],
    keyword_profile: str | Path | None = None,
) -> dict[str, Any]:
    items = ledger.get("items", [])
    breakdown: dict[str, Any] = {}
    known_or_seen = list(HAT_TYPES)
    for item in items:
        hat_type = item.get("hat_type") or ""
        if hat_type and hat_type not in known_or_seen:
            known_or_seen.append(hat_type)

    for hat_type in known_or_seen:
        ht_items = [item for item in items if item.get("hat_type") == hat_type]
        material_counts: dict[str, int] = {}
        for item in ht_items:
            material = normalize_phrase(item.get("material") or "")
            if material:
                material_counts[material] = material_counts.get(material, 0) + 1

        terms = keyword_pool_for("hats", keyword_profile, hat_type=hat_type)
        covered_terms: list[dict[str, Any]] = []
        uncovered_hot_terms: list[dict[str, Any]] = []
        underused_terms: list[dict[str, Any]] = []
        targets = tier_targets(len(ht_items))
        for term in terms:
            if is_low_value_recommendation(term) or audit_term_kind(term) == "root":
                continue
            usage = term_usage_for_pool(ledger, term.phrase, hat_type, "")
            tier = term.tier or term_tier_for(term)
            low, high = targets.get(tier, (0.0, float("inf")))
            row = {
                "phrase": term.phrase,
                "category": term.category,
                "tier": tier,
                "usage": usage,
                "heat": round(term.heat, 2),
                "target_low": round(low, 2),
                "target_high": None if not math.isfinite(high) else round(high, 2),
            }
            if term.requires:
                row["requires"] = list(term.requires)
            if usage > 0:
                covered_terms.append(row)
            elif tier in {"core_hot", "high_tail"}:
                uncovered_hot_terms.append(row)
            if tier != "core_hot" and usage < low:
                underused_terms.append(row)

        covered_terms.sort(key=lambda item: (item["usage"], item["heat"]), reverse=True)
        uncovered_hot_terms.sort(key=lambda item: item["heat"], reverse=True)
        underused_terms.sort(key=lambda item: (item["usage"], -item["heat"]))
        breakdown[hat_type] = {
            "item_count": len(ht_items),
            "material_counts": dict(sorted(material_counts.items(), key=lambda item: item[1], reverse=True)),
            "covered_terms": covered_terms[:30],
            "uncovered_hot_terms": uncovered_hot_terms[:30],
            "underused_terms": underused_terms[:30],
        }
    return breakdown


def build_traffic_center_breakdown(
    ledger: dict[str, Any],
    keyword_profile: str | Path | None = None,
    industry: str = "hats",
) -> dict[str, Any]:
    items = ledger.get("items", [])
    breakdown: dict[str, Any] = {}
    centers: list[str] = []
    for item in items:
        item_centers = [item.get("traffic_center") or ""]
        item_centers.extend(item.get("center_terms") or [])
        if industry == "hats" and item.get("hat_type"):
            item_centers.append(item.get("hat_type"))
        for center in clean_center_terms([str(term) for term in item_centers], industry, item.get("listing_mode") or "single_product"):
            if center and center not in centers:
                centers.append(center)
    for center in centers[:50]:
        center_items = []
        for item in items:
            item_centers = [item.get("traffic_center") or "", *(item.get("center_terms") or [])]
            if item.get("hat_type"):
                item_centers.append(item.get("hat_type"))
            cleaned = clean_center_terms([str(term) for term in item_centers], industry, item.get("listing_mode") or "single_product")
            if center in cleaned:
                center_items.append(item)
        material_counts: dict[str, int] = {}
        package_counts: dict[str, int] = {}
        for item in center_items:
            material = normalize_phrase(item.get("material") or "")
            if material:
                material_counts[material] = material_counts.get(material, 0) + 1
            for term in item.get("long_tail_package") or []:
                key = normalize_phrase(term)
                if key:
                    package_counts[key] = package_counts.get(key, 0) + 1
        terms = keyword_pool_for(industry, keyword_profile, hat_type=center if industry == "hats" and center in HAT_TYPES else "")
        covered_terms: list[dict[str, Any]] = []
        uncovered_hot_terms: list[dict[str, Any]] = []
        underused_terms: list[dict[str, Any]] = []
        targets = tier_targets(len(center_items))
        for term in terms:
            if is_low_value_recommendation(term) or audit_term_kind(term) == "root":
                continue
            if industry == "hats" and term_conflicts_traffic_center(term, ProductFacts(industry="hats", product_type=center, product_id="audit", traffic_center=center, hat_type=center if center in HAT_TYPES else "")):
                continue
            usage = 0
            for item in center_items:
                combined = normalize_phrase(
                    f"{item.get('title', '')} {item.get('subtitle', '')} {item.get('product_keywords', '')} {item.get('keyword_intro', '')} "
                    f"{' '.join(item.get('core_terms') or [])} {' '.join(item.get('long_tail_terms') or [])}"
                )
                if phrase_matches_text(term.phrase, combined):
                    usage += 1
            tier = term.tier or term_tier_for(term)
            low, high = targets.get(tier, (0.0, float("inf")))
            row = {
                "phrase": term.phrase,
                "category": term.category,
                "tier": tier,
                "usage": usage,
                "heat": round(term.heat, 2),
                "target_low": round(low, 2),
                "target_high": None if not math.isfinite(high) else round(high, 2),
            }
            if term.requires:
                row["requires"] = list(term.requires)
            if usage > 0:
                covered_terms.append(row)
            elif tier in {"core_hot", "high_tail"}:
                uncovered_hot_terms.append(row)
            if tier != "core_hot" and usage < low:
                underused_terms.append(row)
        covered_terms.sort(key=lambda item: (item["usage"], item["heat"]), reverse=True)
        uncovered_hot_terms.sort(key=lambda item: item["heat"], reverse=True)
        underused_terms.sort(key=lambda item: (item["usage"], -item["heat"]))
        breakdown[center] = {
            "item_count": len(center_items),
            "material_counts": dict(sorted(material_counts.items(), key=lambda item: item[1], reverse=True)),
            "long_tail_package_counts": dict(sorted(package_counts.items(), key=lambda item: item[1], reverse=True)[:30]),
            "formula_type_counts": {
                formula: sum(1 for item in center_items if item.get("formula_type") == formula)
                for formula in sorted({item.get("formula_type") or "" for item in center_items if item.get("formula_type")})
            },
            "covered_terms": covered_terms[:30],
            "uncovered_hot_terms": uncovered_hot_terms[:30],
            "underused_terms": underused_terms[:30],
        }
    return breakdown


def audit_store_coverage(
    *,
    store_key: str,
    ledger_root: str | Path,
    keyword_profile: str | Path | None = None,
    industry: str = "hats",
) -> dict[str, Any]:
    ledger, ledger_path = load_ledger(ledger_root, store_key)
    items = ledger.get("items", [])
    item_count = len(items)
    terms = builtin_terms_for(industry)
    profile_terms: list[KeywordTerm] = []
    risky_or_noise_terms: list[str] = []
    if keyword_profile:
        profile_terms = load_keyword_profile_terms(keyword_profile, industry)
        try:
            raw = json.loads(Path(keyword_profile).read_text(encoding="utf-8-sig"))
            categories = raw.get("categories") or {}
            for bucket in ("risk_terms", "possible_noise"):
                for item in (categories.get(bucket) or [])[:50]:
                    if isinstance(item, dict) and item.get("phrase"):
                        risky_or_noise_terms.append(normalize_phrase(item["phrase"]))
        except Exception:
            pass
    terms.extend(profile_terms)
    by_phrase: dict[str, KeywordTerm] = {}
    for term in terms:
        key = normalize_phrase(term.phrase)
        if not key or is_risky_phrase(key):
            if key:
                risky_or_noise_terms.append(key)
            continue
        if is_low_value_profile_phrase(key, industry):
            risky_or_noise_terms.append(key)
            continue
        if key not in by_phrase or term.heat > by_phrase[key].heat:
            by_phrase[key] = term

    targets = tier_targets(item_count)
    covered_terms: list[dict[str, Any]] = []
    root_coverage: list[dict[str, Any]] = []
    phrase_coverage: list[dict[str, Any]] = []
    underused_terms: list[dict[str, Any]] = []
    overused_terms: list[dict[str, Any]] = []
    uncovered_hot_terms: list[dict[str, Any]] = []
    recommended_next_terms: list[dict[str, Any]] = []
    conditional_next_terms: list[dict[str, Any]] = []

    for term in by_phrase.values():
        tier = term.tier or term_tier_for(term)
        term_kind = audit_term_kind(term)
        usage = audit_usage_for_term(ledger, term)
        low, high = targets.get(tier, (0.0, float("inf")))
        row = {
            "phrase": term.phrase,
            "category": term.category,
            "tier": tier,
            "term_kind": term_kind,
            "usage": usage,
            "heat": round(term.heat, 2),
            "raw_score": round(term.raw_score, 2),
            "source": term.source,
            "target_low": round(low, 2),
            "target_high": None if not math.isfinite(high) else round(high, 2),
        }
        if term.requires:
            row["requires"] = list(term.requires)
        if usage > 0:
            covered_terms.append(row)
            if term_kind == "root":
                root_coverage.append(row)
            else:
                phrase_coverage.append(row)
        if usage == 0 and tier in {"core_hot", "high_tail"}:
            uncovered_hot_terms.append(row)
        if usage < low and tier != "core_hot":
            underused_terms.append(row)
        if math.isfinite(high) and usage > high:
            overused_terms.append(row)
        if (
            term_kind == "phrase"
            and usage < high
            and (usage == 0 or (tier != "core_hot" and usage < low))
            and not is_low_value_profile_phrase(term.phrase, industry)
            and not is_low_value_recommendation(term)
        ):
            if term.requires:
                conditional_next_terms.append(row)
            else:
                recommended_next_terms.append(row)

    covered_terms.sort(key=lambda item: (item["usage"], item["heat"]), reverse=True)
    root_coverage.sort(key=lambda item: (item["usage"], item["heat"]), reverse=True)
    phrase_coverage.sort(key=lambda item: (item["usage"], item["heat"]), reverse=True)
    tier_rank = {"high_tail": 0, "mid_tail": 1, "low_tail": 2, "core_hot": 3}
    underused_terms.sort(key=lambda item: (tier_rank.get(item["tier"], 9), item["term_kind"] == "root", -item["heat"], item["usage"]))
    overused_terms.sort(key=lambda item: (item["term_kind"] == "root", item["usage"], item["heat"]), reverse=True)
    uncovered_hot_terms.sort(key=lambda item: (item["term_kind"] == "root", item["heat"]), reverse=True)
    recommended_next_terms.sort(key=lambda item: (tier_rank.get(item["tier"], 9), item["usage"], -item["heat"]))
    conditional_next_terms.sort(key=lambda item: (tier_rank.get(item["tier"], 9), item["usage"], -item["heat"]))

    return {
        "store_key": store_key,
        "store_slug": safe_store_slug(store_key),
        "ledger_path": str(ledger_path) if ledger_path else None,
        "keyword_profile": str(keyword_profile) if keyword_profile else None,
        "industry": industry,
        "item_count": item_count,
        "covered_terms": covered_terms[:80],
        "root_coverage": root_coverage[:80],
        "phrase_coverage": phrase_coverage[:80],
        "underused_terms": underused_terms[:80],
        "overused_terms": overused_terms[:80],
        "uncovered_hot_terms": uncovered_hot_terms[:80],
        "risky_or_noise_terms": list(dict.fromkeys(risky_or_noise_terms))[:80],
        "repeated_prefixes": summarize_repeated_prefixes(items),
        "recommended_next_terms": recommended_next_terms[:80],
        "conditional_next_terms": conditional_next_terms[:80],
        "angle_usage": ledger.get("angle_usage", {}),
        "template_usage": ledger.get("template_usage", {}),
        "traffic_center_breakdown": build_traffic_center_breakdown(ledger, keyword_profile, industry),
        "hat_type_breakdown": build_hat_type_breakdown(ledger, keyword_profile) if industry == "hats" else {},
    }


def load_json_payload(args: argparse.Namespace) -> Any:
    if getattr(args, "json", None):
        return json.loads(args.json)
    if getattr(args, "file", None):
        return json.loads(Path(args.file).read_text(encoding="utf-8-sig"))
    raw = sys.stdin.read().strip()
    if raw:
        return json.loads(raw)
    raise SystemExit("Provide --json, --file, or JSON through stdin.")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Alibaba title generation engine with store ledger support.")
    subparsers = parser.add_subparsers(dest="command", required=True)

    generate = subparsers.add_parser("generate", help="Generate title candidates.")
    generate.add_argument("--store-key", default=None)
    generate.add_argument("--ledger-root", default=str(DEFAULT_LEDGER_ROOT))
    generate.add_argument("--keyword-profile", default=None)
    generate.add_argument("--count", type=int, default=10)
    generate.add_argument("--product-id", default=None)
    generate.add_argument("--json", default=None)
    generate.add_argument("--file", default=None)

    commit = subparsers.add_parser("commit", help="Commit a published candidate to the store ledger.")
    commit.add_argument("--store-key", required=True)
    commit.add_argument("--ledger-root", default=str(DEFAULT_LEDGER_ROOT))
    commit.add_argument("--product-id", default=None)
    commit.add_argument("--published-at", default=None)
    commit.add_argument("--keyword-profile-source", default=None)
    commit.add_argument("--json", default=None)
    commit.add_argument("--file", default=None)

    audit = subparsers.add_parser("audit", help="Audit same-store keyword coverage from the title ledger.")
    audit.add_argument("--store-key", required=True)
    audit.add_argument("--ledger-root", default=str(DEFAULT_LEDGER_ROOT))
    audit.add_argument("--keyword-profile", default=None)
    audit.add_argument("--industry", default="hats")
    audit.add_argument("--out", default=None)

    validate_translations = subparsers.add_parser("validate-translations", help="Validate multilingual fields in a candidate payload.")
    validate_translations.add_argument("--json", default=None)
    validate_translations.add_argument("--file", default=None)
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    if args.command == "generate":
        product = load_json_payload(args)
        if isinstance(product, dict) and "product" in product and isinstance(product["product"], dict):
            product_id = args.product_id or product.get("product_id")
            product = product["product"]
        else:
            product_id = args.product_id
        result = generate_listing_copy(
            product,
            store_key=args.store_key,
            ledger_root=args.ledger_root,
            keyword_profile=args.keyword_profile,
            output_count=max(1, args.count),
            product_id=product_id,
        )
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    if args.command == "commit":
        payload = load_json_payload(args)
        if not isinstance(payload, dict):
            raise SystemExit("Commit payload must be a JSON object.")
        candidate = payload.get("candidate") or payload.get("title_candidate") or payload
        product = payload.get("product") if isinstance(payload.get("product"), dict) else None
        result = commit_candidate_to_ledger(
            store_key=args.store_key,
            ledger_root=args.ledger_root,
            candidate=candidate,
            product=product,
            product_id=args.product_id or payload.get("product_id"),
            published_at=args.published_at or payload.get("published_at"),
            publication=payload.get("publication") if isinstance(payload.get("publication"), dict) else None,
            keyword_profile_source=args.keyword_profile_source or payload.get("keyword_profile_source"),
        )
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    if args.command == "audit":
        result = audit_store_coverage(
            store_key=args.store_key,
            ledger_root=args.ledger_root,
            keyword_profile=args.keyword_profile,
            industry=args.industry,
        )
        if args.out:
            out_path = Path(args.out)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    if args.command == "validate-translations":
        if not validate_payload:
            raise SystemExit("validate_listing_copy.validate_payload is unavailable.")
        payload = load_json_payload(args)
        result = validate_payload(payload, translations_only=True)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if result.get("ok") else 1
    parser.error("Unknown command")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
