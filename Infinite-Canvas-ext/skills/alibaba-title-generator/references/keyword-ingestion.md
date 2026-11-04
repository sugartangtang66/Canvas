# Keyword CSV Ingestion

Use this workflow when the user provides a large keyword CSV for Alibaba title generation.

## Purpose

Large keyword tables should update an industry keyword profile first. Do not paste the full CSV into every title-generation prompt.

Workflow:

```text
keyword CSV -> analyze_keyword_csv.py -> keyword profile report -> manually merge selected terms into industry reference -> generate titles
```

## Command

```powershell
python "$env:USERPROFILE\.codex\skills\alibaba-title-generator\scripts\analyze_keyword_csv.py" `
  "E:\Works\运动帽2026_06_09_问鼎_keywords.csv" `
  --industry hats `
  --out-dir "E:\Works\keyword_profiles"
```

Outputs:

- `keyword-profile-<industry>-<date>.md`
- `keyword-profile-<industry>-<date>.json`

## Expected CSV Columns

The script is tolerant of Chinese and English headers. It looks for:

- keyword: `关键词`, `keyword`, `keywords`
- annual PV: `年PV指数`, `pv`, `search_volume`
- clicks: `全站点击`, `clicks`
- conversion: `商机转化率`, `conversion_rate`
- CTR: `年全站点击率`, `ctr`
- base keyword: `基词`, `base_keyword`

If some metric columns are missing, the script still works with available columns.

## Merge Policy

After reading the generated profile:

- Add high-value generic terms to `industry-<name>.md`.
- Add risky brand terms to `risk-terms.md`, not to the industry reference.
- Keep mixed-language terms such as `gorras` when they are relevant and high-traffic.
- Do not merge unrelated categories such as patch-only, hoodie-only, bottle-cap, machine, perfume, or wheel terms into hat references.
- Prefer phrase clusters over isolated roots when they are readable.

## Profile Categories

The report groups terms into:

- Core product phrases
- Custom and logo intent
- Craft and decoration
- Audience
- Scene and usage
- Function
- B2B purchase intent
- Mixed-language traffic
- Style
- Risk terms
- Possible noise

