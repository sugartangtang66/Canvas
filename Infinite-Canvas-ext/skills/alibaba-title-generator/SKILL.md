---
name: alibaba-title-generator
description: Generate, allocate, translate, and validate Alibaba.com product title, subtitle, product keyword copy, and multilingual localized listing fields. Use when the user asks for Alibaba international station titles, subtitles, product keywords, B2B listing SEO, title keyword coverage, title root words, multilingual title translation, listing keyword introductions under strict character limits, long-tail keyword allocation, same-store title deduplication, or publisher-integrated title generation. Supports hats by default and apparel as an expandable category.
---

# Alibaba Title Generator

Use this skill to create Alibaba.com listing title, subtitle, product keyword copy, and optional multilingual localized fields for product publishing.

Prefer the deterministic engine when a publishing tool or batch workflow is involved:

```powershell
python "$env:USERPROFILE\.codex\skills\alibaba-title-generator\scripts\title_engine.py" generate --store-key "seller_login_id" --ledger-root "E:\Works\title_ledgers\alibaba" --count 10 --file "normalized-product.json"
```

## Core Output

Return structured candidates with:

- `title`: less than 128 characters. Target 127 or fewer.
- `subtitle`: less than 128 characters. Target 127 or fewer.
- `product_keywords`: less than 384 characters. Target 383 or fewer.
- `keyword_intro`: internal legacy alias with the same content as `product_keywords`; do not show it in ordinary user-facing results unless a publisher or old workflow explicitly needs it.
- Recommended density: `title` should usually be 90-127 characters; `subtitle` should usually be 70-127 characters; `product_keywords` should usually be 260-383 characters.
- `title_length`, `subtitle_length`, and `product_keywords_length` for user-facing results. `keyword_intro_length` may be emitted by the engine for legacy compatibility.
- `translations`: optional localized fields keyed by language code. Each language contains `title`, `subtitle`, `product_keywords`, length fields, `encoding_ok`, and `warnings`.
- `coverage`: important included roots and phrases.
- `warnings`: length, risk terms, repetition, missing product facts, weak keyword order, or multilingual encoding problems.
- Engine metadata: `core_terms`, `long_tail_terms`, `long_tail_package`, `selected_angle`, `dedupe_status`, `coverage_status`, `template_type`, and `product_fingerprint`.
- Traffic-center metadata: `traffic_center`, `center_terms`, `listing_mode`, `formula_type`, and, for hats, `hat_type` and `material`.

Default output count is 10 unless the user asks for a different number.

## Workflow

1. Extract product facts from free text or structured JSON: product type, category, material, craft, audience, usage scene, function, customization, MOQ/B2B intent, and required keywords.
2. Resolve `traffic_center` before writing copy. For hats, this is the hat type such as `baseball cap`, `trucker cap`, `5 panel camp cap`, `snapback cap`, `dad hat`, or `bucket hat`. For apparel, this is the garment type such as `hoodie`, `t-shirt`, or `jacket`.
3. Pick references:
   - General rules: read `references/core-rules.md` for every generation task.
   - Hats: read `references/industry-hats.md`.
   - Apparel: read `references/industry-apparel.md`.
   - Large keyword CSV: read `references/keyword-ingestion.md` and run `scripts/analyze_keyword_csv.py` first.
   - Store ledger and long-tail allocation: read `references/title-ledger-rules.md` when batch publishing, same-store dedupe, or `store_key` is involved.
   - Multilingual translation: read `references/multilingual-rules.md` when localized fields are requested.
   - Risk terms: read `references/risk-terms.md` when brand names, model names, or unclear trademark terms appear.
4. Build `title` around the `traffic_center` with tight phrase order. Preserve high-value phrases such as `custom logo embroidered baseball cap`.
5. Build `subtitle` as a second search title: same product subject, different phrase angle, and complementary variants/scenes/B2B terms.
6. Build `product_keywords` as one compact readable sentence-style keyword paragraph, not comma-separated keyword fragments. Use the 384-character space to cover center-related phrases, roots, B2B terms, and supported long tails. Mirror it into `keyword_intro` internally for legacy publisher compatibility.
7. When multilingual fields are explicitly requested, translate the completed English `title`, `subtitle`, and `product_keywords`. Do not use translations for long-tail allocation, same-store dedupe, keyword audit, or usage counts.
8. Validate outputs with the script whenever producing final reusable candidates:

```powershell
@'
{"titles":[{"title":"...","subtitle":"...","product_keywords":"...","translations":{}}]}
'@ | python "$env:USERPROFILE\.codex\skills\alibaba-title-generator\scripts\validate_listing_copy.py"
```

Validate only translations with:

```powershell
python "$env:USERPROFILE\.codex\skills\alibaba-title-generator\scripts\title_engine.py" validate-translations --file "candidate-with-translations.json"
```

## Generation Defaults

Title pattern:

```text
Single product: B2B/Custom + Craft/Logo + Traffic Center + Product Root/Variant + Relevant Long Tail
Traffic hub: Brand/B2B + Custom Logo + Multiple Traffic Centers + Product Roots + Craft + OEM ODM/Supplier
```

Subtitle pattern:

```text
Traffic Center Variant + Secondary Attribute/Craft + Supported Scene/Audience + B2B/Customization Phrase
```

Product keyword pattern:

```text
traffic center phrase cluster + customization phrase + craft phrase + product roots + supported scene/function/audience phrase + B2B phrase + industry hot roots
```

Write `product_keywords` as a single flowing paragraph. Avoid comma-heavy keyword lists. Use connectors such as `with`, `for`, `and`, `designed for`, `suitable for`, `made for`, and `available for` to keep keywords tightly ordered and readable.

Use English as the source SEO language. Add high-traffic mixed-language terms only when relevant and readable, such as `gorras` or `gorra` for hat products. Localized `translations` are produced after the English fields are complete.

## Multilingual Translation Layer

Supported language codes are `de`, `es`, `fr`, `it`, `pt`, `ru`, `ja`, `ar`, `ko`, `tr`, `th`, `vi`, `nl`, `id`, `he`, `hi`, and `zh`.

Multilingual output is translation-only:

- Translate the finished English `title`, `subtitle`, and `product_keywords`.
- Keep product subject, traffic center, customization intent, and B2B intent aligned with the English source.
- Keep brand names, `OEM ODM`, SKUs, numbers, size units, and technical abbreviations unchanged.
- Do not count translated terms in same-store dedupe, long-tail allocation, ledger term usage, or audit coverage.
- Treat encoding failure as a red line. If a translation contains mojibake, raw `\u` escapes, HTML entities, missing expected script characters, or Unicode replacement characters (`U+FFFD`), rewrite it or mark `encoding_ok: false`.

## Quality Rules

- Do not directly cut strings at the limit. Remove lower-priority phrases first.
- Do not under-fill the fields. Use the available space to cover more relevant search roots while staying readable.
- Do not use trademarked brand terms unless the user explicitly confirms authorization.
- Do not split tight phrase clusters just to add more words.
- Do not stuff the same root repeatedly. One strong phrase is better than scattered repeats.
- Do not output `product_keywords` as scattered roots or comma-separated tag lists.
- Do not use a high-heat long-tail phrase when the product does not support it. For example, do not use `waterproof`, `running`, `for men`, `trucker`, `bucket`, `fedora`, or `snapback` unless the product facts support that direction.
- Do not use unrelated hat-type or material expansions in single-product mode. A `5 panel camp cap` title should not add `baseball cap` or `snapback` unless the product record supports that center.
- In `traffic_hub` mode, multiple traffic centers may coexist for comprehensive custom links, but strong function claims still require product support.
- If product facts are thin, state the assumption in `warnings` and generate conservative candidates.
- If multilingual `encoding_ok` is false for any language, do not auto-write that language to the platform.
- For ordinary user-facing answers, return only `title`, `subtitle`, and `product_keywords` unless the user asks for diagnostics, translations, or publisher-compatible JSON.

## Store Ledger Usage

Use `store_key` for account-isolated dedupe:

- Same `store_key`: compare historical English titles, rotate long-tail packages, count term/template usage.
- Different `store_key`: do not share penalties or usage counts.
- Ledger path: `E:\Works\title_ledgers\alibaba\<store_slug>\title-ledger.json`.
- Commit only after publish success is confirmed; inspect or failed publish runs must not consume long-tail allocation.
- Translations may be saved in the ledger for traceability, but must not affect term usage, long-tail allocation, or dedupe scoring.

## Keyword CSV Updates

When the user provides a large CSV keyword table, do not feed the raw table directly into title generation. Analyze it into a keyword profile first:

```powershell
python "$env:USERPROFILE\.codex\skills\alibaba-title-generator\scripts\analyze_keyword_csv.py" "C:\path\to\keywords.csv" --industry hats --out-dir "C:\path\to\keyword_profiles"
```

For batch publishing, pass the generated `.json` profile to the engine with `--keyword-profile`. The engine treats profile terms as heat-scored suggestions while still enforcing product relevance, same-store usage penalties, and hat-type/material pool rotation.

## Long-Tail And Audit

The engine uses balanced same-store allocation:

- Core hot terms such as `custom`, `wholesale`, product type, `gorras`, and `OEM ODM` may repeat frequently.
- Long-tail terms are tiered as `high_tail`, `mid_tail`, and `low_tail`; overused terms receive stronger penalties.
- Each candidate includes a `selected_angle`, a 3-6 term `long_tail_package`, `traffic_center`, `center_terms`, `listing_mode`, and `formula_type`.
- Exact normalized same-store title duplicates are rejected. High prefix/title/package similarity within the same traffic center returns `dedupe_status: needs_review`.
- Audit uses English source fields only; translations are not counted as keyword coverage.

Run store coverage audit:

```powershell
python "$env:USERPROFILE\.codex\skills\alibaba-title-generator\scripts\title_engine.py" audit --store-key "seller_login_id" --ledger-root "E:\Works\title_ledgers\alibaba" --keyword-profile "E:\Works\keyword_profiles\keyword-profile-hats.json" --industry hats
```

## Standard Response Shape

```json
{
  "titles": [
    {
      "title": "Wholesale Custom Logo Embroidered Running Baseball Cap Quick Dry Sports Hat for Men Manufacturer",
      "subtitle": "Custom Baseball Caps for Men Sports Outdoor Promotion Private Label Bulk Orders",
      "product_keywords": "custom logo embroidered running baseball cap with quick dry breathable polyester fabric for men and sports outdoor golf promotion use available as wholesale gorras and gorra from an OEM ODM baseball cap manufacturer for brand customization bulk order and supplier programs",
      "title_length": 94,
      "subtitle_length": 78,
      "product_keywords_length": 246,
      "coverage": ["wholesale", "custom", "logo", "embroidered", "running", "baseball cap", "quick dry", "for men", "manufacturer", "gorras"],
      "translations": {},
      "warnings": []
    }
  ]
}
```

