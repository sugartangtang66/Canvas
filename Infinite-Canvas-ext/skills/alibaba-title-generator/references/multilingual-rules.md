# Multilingual Rules

Use this reference when a listing needs localized Alibaba fields.

## Supported Languages

Use these language codes:

- `de`: German
- `es`: Spanish
- `fr`: French
- `it`: Italian
- `pt`: Portuguese
- `ru`: Russian
- `ja`: Japanese
- `ar`: Arabic
- `ko`: Korean
- `tr`: Turkish
- `th`: Thai
- `vi`: Vietnamese
- `nl`: Dutch
- `id`: Indonesian
- `he`: Hebrew
- `hi`: Hindi
- `zh`: Simplified Chinese

## Translation Scope

- Generate English `title`, `subtitle`, and `product_keywords` first.
- Translate those three fields after the English SEO layout is complete.
- Do not use translations for long-tail allocation, same-store dedupe, keyword audit, or term usage counts.
- Keep the same product subject, traffic center, customization intent, and B2B intent in every language.
- Keep brand names, `OEM ODM`, SKUs, numbers, size units, and technical abbreviations unchanged.
- For Arabic and Hebrew, do not insert manual direction-control characters; keep normal UTF-8 text in JSON.

## Field Limits

- Translated `title` must be less than 128 characters.
- Translated `subtitle` must be less than 128 characters.
- Translated `product_keywords` must be less than 384 characters.
- If a translation is too long, rewrite by removing lower-priority phrases. Do not truncate blindly.

## Encoding Red Lines

All generated files must use UTF-8 and JSON must be written with `ensure_ascii=False`.

Reject or rewrite a translation if it contains:

- Unicode replacement character: `�`
- Common mojibake fragments: `锛`, `銆`, `鈥`, `Ã`, `Â`, `â€`
- Raw escaped Unicode such as `\u4e2d`
- HTML entities such as `&amp;`, `&quot;`, `&#...;`

Expected script checks:

- `zh` should contain CJK characters.
- `ja` should contain Japanese kana or CJK text.
- `ko` should contain Hangul.
- `ru` should contain Cyrillic.
- `ar` should contain Arabic characters.
- `he` should contain Hebrew characters.
- `th` should contain Thai characters.
- `hi` should contain Devanagari characters.
- Latin-script languages may contain normal accents such as `é`, `ñ`, `ü`, `ç`, `ğ`, `ş`, `ă`, and `đ`.

## Validation

Validate multilingual payloads with:

```powershell
python "$env:USERPROFILE\.codex\skills\alibaba-title-generator\scripts\title_engine.py" validate-translations --file "candidate-with-translations.json"
```

Or validate the full listing copy:

```powershell
python "$env:USERPROFILE\.codex\skills\alibaba-title-generator\scripts\validate_listing_copy.py" --file "candidate-with-translations.json"
```

If any translation returns `encoding_ok: false`, do not write that language to the platform. Rewrite it or send it for manual review.
