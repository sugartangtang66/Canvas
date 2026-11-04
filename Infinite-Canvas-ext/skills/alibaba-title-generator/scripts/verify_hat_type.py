#!/usr/bin/env python3
"""Regression checks for traffic-center-aware hat title generation."""

from __future__ import annotations

import json
import tempfile
from pathlib import Path

from title_engine import generate_listing_copy, commit_candidate_to_ledger, audit_store_coverage, extract_facts


TEST_PRODUCT = Path(r"E:\Works\tmp_product_1_v2.json")
KEYWORD_PROFILE = Path(r"E:\Works\keyword_profiles\keyword-profile-hats-20260610-175309.json")
NEGATIVE_TERMS = [
    "cycling",
    "unstructured baseball cap",
    "waterproof",
    "for men",
    "gorras beisbol",
    "weight loss",
    "lenticular",
    "hd wig",
    "cajas",
    "flat embroidery",
    "screen print",
    "seamless construction",
    "premium embroidery",
]


def load_product() -> dict:
    return json.loads(TEST_PRODUCT.read_text(encoding="utf-8"))


def assert_no_negative_terms(text: str) -> None:
    lowered = text.lower()
    for term in NEGATIVE_TERMS:
        assert term not in lowered, f"unexpected term leaked into copy: {term}"


def main() -> int:
    product = load_product()
    facts = extract_facts(product)
    assert facts.hat_type == "5 panel camp cap", facts.hat_type
    assert facts.traffic_center == "5 panel camp cap", facts.traffic_center
    assert facts.center_terms == ["5 panel camp cap"], facts.center_terms

    with tempfile.TemporaryDirectory() as tmpdir:
        ledger_root = Path(tmpdir)
        result = generate_listing_copy(
            product,
            store_key="verify_store",
            ledger_root=ledger_root,
            keyword_profile=None,
            output_count=5,
        )
        assert result["hat_type"] == "5 panel camp cap"
        assert result["traffic_center"] == "5 panel camp cap"
        assert result["center_terms"] == ["5 panel camp cap"]
        assert result["product_fingerprint"].find("hat_type:5 panel camp cap") >= 0

        for candidate in result["titles"]:
            assert len(candidate["title"]) < 128
            assert len(candidate["subtitle"]) < 128
            assert len(candidate["product_keywords"]) < 384
            assert len(candidate["keyword_intro"]) < 384
            assert candidate["product_keywords"] == candidate["keyword_intro"]
            assert isinstance(candidate.get("translations"), dict)
            assert candidate["long_tail_package"], "missing long_tail_package"
            assert candidate["traffic_center"] == "5 panel camp cap"
            assert candidate["listing_mode"] == "single_product"
            assert "5 Panel Camp Cap" in candidate["title"], candidate["title"]
            assert "Camp Cap" in candidate["subtitle"] or "5 Panel" in candidate["subtitle"], candidate["subtitle"]
            assert "baseball cap" not in candidate["title"].lower(), candidate["title"]
            combined = f"{candidate['title']} {candidate['subtitle']} {candidate['keyword_intro']} {' '.join(candidate.get('long_tail_package', []))}"
            assert_no_negative_terms(combined)

        commit_candidate_to_ledger(
            store_key="verify_store",
            ledger_root=ledger_root,
            candidate=result["titles"][0],
            product=product,
            product_id="tmp_product_1_v2",
        )
        audit = audit_store_coverage(
            store_key="verify_store",
            ledger_root=ledger_root,
            keyword_profile=None,
            industry="hats",
        )
        assert "hat_type_breakdown" in audit
        assert "traffic_center_breakdown" in audit
        assert "5 panel camp cap" in audit["hat_type_breakdown"]
        assert "5 panel camp cap" in audit["traffic_center_breakdown"]

        hub_product = {
            "listing_mode": "traffic_hub",
            "product_name_seed": "4UGEAR Custom Logo Hat Collection",
            "category_hint": "Baseball Caps Snapback Dad Hats 5 Panel Camp Cap Trucker Hats Bucket Hats",
            "core_specs": {"craft": "embroidery patch print"},
            "title_keywords": ["4UGEAR", "custom", "logo", "gorras"],
            "product_id": "traffic_hub_demo",
        }
        hub_result = generate_listing_copy(
            hub_product,
            store_key="verify_store",
            ledger_root=ledger_root,
            keyword_profile=None,
            output_count=3,
        )
        assert hub_result["listing_mode"] == "traffic_hub"
        assert len(hub_result["center_terms"]) >= 4, hub_result["center_terms"]
        for expected in ["5 panel camp cap", "snapback cap", "dad hat", "baseball cap"]:
            assert expected in hub_result["center_terms"], hub_result["center_terms"]
        for candidate in hub_result["titles"]:
            assert len(candidate["title"]) < 128
            assert len(candidate["subtitle"]) < 128
            assert len(candidate["product_keywords"]) < 384
            assert len(candidate["keyword_intro"]) < 384
            assert candidate["formula_type"] == "traffic_center_hub"
            assert "5 Panel Camp Cap" in candidate["title"], candidate["title"]
            assert "Gorras Gorras" not in candidate["title"], candidate["title"]
        print(json.dumps({
            "hat_type": result["hat_type"],
            "traffic_center": result["traffic_center"],
            "title": result["titles"][0]["title"],
            "subtitle": result["titles"][0]["subtitle"],
            "keyword_intro": result["titles"][0]["keyword_intro"],
            "hub_title": hub_result["titles"][0]["title"],
            "hub_subtitle": hub_result["titles"][0]["subtitle"],
            "hub_centers": hub_result["center_terms"],
            "audit_keys": list(audit.keys()),
        }, ensure_ascii=False, indent=2))
    print("PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
