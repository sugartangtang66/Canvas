# Store Ledger And Long-Tail Allocation Rules

Use these rules when Alibaba title generation is called by a publishing tool or a batch product pipeline.

## Store Isolation

- Always resolve a `store_key` before batch title allocation.
- Store ledgers are isolated by account:
  `E:\Works\title_ledgers\alibaba\<store_slug>\title-ledger.json`
- Only compare new titles with the same `store_key`.
- Do not penalize or reuse usage counts from other stores.

## Ledger Write Timing

- Generate candidates before publishing.
- Write the ledger only after publish success is confirmed by a listing id or listing url.
- Do not write the ledger for inspect/preflight runs.
- Do not write the ledger when browser/API publishing fails.
- Do not use temporary reservations in V1. The publisher should generate and publish one product at a time; only confirmed publish success changes the ledger.

## Allocation Priority

Score long-tail terms with this intent:

```text
keyword_heat_score
+ product_match_score
+ uncovered_bonus
+ low_usage_bonus
- same_store_usage_penalty
- same_attribute_similarity_penalty
- conflict_penalty
- risk_term_penalty
```

Product relevance is the hard gate. Do not allocate unsupported words such as `waterproof`, `quick dry`, `kids`, or `golf` unless the product information supports them.

Apply the same hard gate to keyword-profile phrases. High search heat does not override product facts. Specific style, scene, audience, function, material, craft, or closure phrases must be backed by the product record before they can enter a title or long-tail package.

For every product, first infer a canonical `traffic_center`. For hats, this is the canonical `hat_type` such as `baseball cap`, `5 panel camp cap`, `trucker hat`, `running cap`, `golf cap`, `bucket hat`, `snapback cap`, `beanie hat`, `visor cap`, or `dad hat`. Store `traffic_center`, `center_terms`, `listing_mode`, `formula_type`, `hat_type`, and `material` in the ledger.

Use `traffic_center`, `hat_type`, and `material` as allocation pools:

- Same store + same `traffic_center`: compare title prefix, long-tail package, and template usage more strongly.
- Same store + same `hat_type`: compare long-tail term usage more strongly.
- Same store + same `hat_type` + same `material`: use the most specific usage pool when material is known.
- Different `traffic_center`: do not over-penalize title similarity or long-tail usage, because the product direction is different.
- Hat-type expansion terms are only candidates. They still must pass product-fact checks before entering title, subtitle, or `product_keywords`/`keyword_intro`.

Term tiers:

- `core_hot`: core product, customization, B2B, and mixed-language traffic terms. These may repeat often.
- `high_tail`: target about 20-35 uses per 100 published products.
- `mid_tail`: target about 8-18 uses per 100 published products.
- `low_tail`: target about 3-8 uses per 100 published products.

## High-Frequency Terms

- Core traffic terms such as `custom`, `custom logo`, `wholesale`, `gorras`, `OEM ODM`, and `manufacturer` may repeat often.
- High-heat long-tail terms may repeat, but same-store usage should gradually reduce their score.
- Medium and low-heat long-tail terms should rotate more aggressively across similar products.
- Generic B2B terms such as `manufacturer`, `supplier`, `factory`, and `wholesale` can support core coverage, but they should not be treated as the main long-tail differentiation package.

## Title Angles

Each candidate should select one angle:

- `craft_led`
- `scene_led`
- `b2b_led`
- `material_led`
- `market_language_led`
- `style_led`

The angle should affect title order, subtitle wording, and `product_keywords`/`keyword_intro` wording, so similar products do not differ only by one or two swapped words.

## Similarity Control

Compare against same-store history using:

- Whole-title token Jaccard similarity.
- First 60-character prefix similarity.
- Long-tail package overlap.
- Template type usage.
- Same product fingerprint history.
- Same `traffic_center` history.

When similar:

1. Rotate the long-tail package.
2. Change the title template.
3. Move B2B, mixed-language, or scene terms to a different position.
4. If still similar, keep the best readable title but add a warning for review.

Hard rules:

- Reject exact normalized title duplicates.
- Mark high prefix/title/package similarity within the same `traffic_center` as `dedupe_status: needs_review`.
- Do not fail only because core hot terms repeat.

## Publisher Contract

Publishing tools should call `scripts/title_engine.py` or import it directly:

```powershell
python "$env:USERPROFILE\.codex\skills\alibaba-title-generator\scripts\title_engine.py" generate `
  --store-key "seller_login_id" `
  --ledger-root "E:\Works\title_ledgers\alibaba" `
  --keyword-profile "E:\Works\keyword_profiles\keyword-profile-hats.json" `
  --count 10 `
  --file "normalized-product.json"
```

After confirmed publish success:

```powershell
python "$env:USERPROFILE\.codex\skills\alibaba-title-generator\scripts\title_engine.py" commit `
  --store-key "seller_login_id" `
  --ledger-root "E:\Works\title_ledgers\alibaba" `
  --product-id "product_1" `
  --file "published-title-candidate.json"
```

Audit coverage:

```powershell
python "$env:USERPROFILE\.codex\skills\alibaba-title-generator\scripts\title_engine.py" audit `
  --store-key "seller_login_id" `
  --ledger-root "E:\Works\title_ledgers\alibaba" `
  --keyword-profile "E:\Works\keyword_profiles\keyword-profile-hats.json" `
  --industry hats `
  --out "E:\Works\title_ledgers\alibaba\seller_login_id\coverage-report.json"
```

Read audit output in two layers:

- `root_coverage` shows broad roots such as `cap`, `hat`, `logo`, and `patch`.
- `phrase_coverage` shows actionable phrases and long-tail packages.
- `recommended_next_terms` should prioritize phrase-level product directions, not generic roots or generic B2B filler.
- `conditional_next_terms` contains useful terms that require product support, such as `for men`, `quick dry`, `golf`, `waterproof`, or `sun protection`.
- `traffic_center_breakdown` shows item count, material counts, formula usage, long-tail package counts, covered terms, uncovered hot terms, and underused terms per center word.
- `hat_type_breakdown` shows item count, material counts, covered terms, uncovered hot terms, and underused terms per hat type.
- Singular/plural and strict equivalents can count together, but unrelated hat types such as `trucker hat`, `bucket hat`, `fedora`, and `5 panel camp cap` must remain separate.
