# Core Rules

## Character Limits

- `title` must be less than 128 characters. Treat 127 as the hard maximum.
- `subtitle` must be less than 128 characters. Treat 127 as the hard maximum.
- `product_keywords` must be less than 384 characters. Treat 383 as the hard maximum.
- `keyword_intro` is the legacy alias for `product_keywords`.
- `title` should usually be at least 90 characters to avoid wasted Alibaba title space.
- `subtitle` should usually be at least 70 characters when enough truthful product information exists.
- `product_keywords` should usually be at least 260 characters to improve keyword coverage.
- Count normal string characters, not bytes.
- Reduce by dropping low-priority phrases instead of truncating text.
- If product information is too thin to reach the minimum naturally, keep the text readable and add a warning instead of inventing unsupported product facts.

## Three Search Fields

Use the three fields as a coordinated search layout:

- `title`: main search title. It must contain the product center word and the most important high-traffic phrase.
- `subtitle`: second search title. It must keep the same product subject but use variant wording, secondary attributes, scenes, or B2B terms that complement the title.
- `product_keywords`: compact keyword paragraph. It should cover broader phrase clusters, supported long tails, B2B purchasing terms, mixed-language roots, and readable combinations.

Do not make `subtitle` a duplicate of `title`. Do not make `product_keywords` a comma-heavy tag list.

## Title Construction

Always resolve the `traffic_center` first. The center word is the main traffic ceiling of the title.

For hats, the `traffic_center` is the hat type:

- `baseball cap`
- `trucker cap` / `trucker hat`
- `5 panel camp cap`
- `snapback cap`
- `dad hat`
- `bucket hat`
- `golf cap`
- `running cap`
- `beanie hat`
- `visor cap`

For apparel, the `traffic_center` is the garment type, such as `hoodie`, `t-shirt`, `jacket`, `pants`, or `dress`.

Single-product title order:

```text
B2B/Custom + Craft/Logo + Traffic Center + Product Root/Variant + Relevant Long Tail
```

Traffic-hub/comprehensive custom title order:

```text
Brand/B2B + Custom Logo + Multiple Traffic Centers + Product Roots + Craft + OEM ODM/Supplier
```

Strong examples:

- `Wholesale Custom Logo Embroidered Baseball Cap Gorras Hats OEM ODM Manufacturer`
- `Wholesale Custom Logo Trucker Cap Snapback Hats Dad Hats Gorras OEM ODM Supplier`
- `Wholesale Custom Applique Patch 5 Panel Camp Cap Gorras Hats Caps Metal Buckle Supplier`
- `4UGEAR Wholesale Custom Logo Baseball Caps Trucker Cap Snapback Hats Dad Hats Gorras OEM ODM Supplier`
- `Custom Logo Oversized Heavyweight Hoodie Streetwear Pullover for Men Private Label Manufacturer`

Weak examples:

- `Custom Cap Logo Sports Embroidered Men Quick Dry`
- `Baseball Cap Hat Cap Custom Logo Cap Sports Cap`
- `Custom 5 Panel Camp Cap Snapback Trucker Bucket Waterproof Golf Running For Men`
- `Nike Style New Era Richardson Baseball Cap`

## Subtitle Construction

Subtitle is also search-matched. Treat it as a second title, not as ordinary description.

Recommended order:

```text
traffic center variant + secondary attribute/craft + supported scene/audience + B2B/customization phrase
```

Rules:

- Include the same product subject or a clear variant.
- Avoid conflict with title, product attributes, images, and fulfillment capability.
- Use it to expand scope, change wording, and add supported scenes or selling points.
- Avoid repeating the title with only one or two swapped words.

## Product Keyword Construction

`product_keywords` is compact keyword copy, not a full product description.

Recommended order:

```text
traffic center phrase cluster + custom phrase + craft phrase + product roots + supported scene/audience/function phrase + B2B phrase + industry hot roots
```

Keep phrases readable:

- Prefer `custom logo running baseball cap`
- Avoid `custom logo cap hat running baseball sports men hat cap`
- Prefer `custom logo embroidered baseball cap with wholesale gorras OEM ODM supplier sourcing`
- For `traffic_hub`, cover multiple center phrases in one flowing paragraph, such as `baseball caps trucker cap snapback hats dad hats 5 panel camp cap`.
- Prefer one continuous sentence-style keyword paragraph.
- Avoid comma-separated keyword lists such as `custom cap, logo cap, sports cap, men cap`.

Strong `product_keywords` example:

```text
custom logo embroidered running baseball cap with quick dry breathable polyester fabric for men and sports outdoor golf promotion use available as wholesale gorras and gorra from an OEM ODM baseball cap manufacturer for brand customization bulk order and supplier programs
```

## Priority Ladder

When over length, remove phrases in this order:

1. Decorative style terms that are not central to the product.
2. Secondary B2B terms such as `supplier` if `wholesale` or `manufacturer` already appears.
3. Secondary scene terms if one strong scene term remains.
4. Secondary audience terms if one target audience remains.
5. Material words, unless material is the key selling point.
6. Never remove the `traffic_center`, customization intent, or the core product root.

When under the recommended minimum, add phrases in this order:

1. Closely related custom and B2B intent.
2. Center-related phrase clusters and compatible product roots.
3. Function terms that match real product facts.
4. Audience and use-case phrases.
5. Material/craft phrases.
6. Industry hot roots such as `gorras` only when relevant.

## Multilingual Fields

- Generate English fields first.
- Translate `title`, `subtitle`, and `product_keywords` after English SEO layout is complete.
- Translations do not affect ledger dedupe, long-tail allocation, audit coverage, or term usage counts.
- Keep JSON UTF-8 with `ensure_ascii=False`.
- Reject or rewrite any translation with mojibake, raw escaped Unicode, HTML entities, missing expected script characters, or `�`.
- See `references/multilingual-rules.md` for language list and encoding checks.

## Mixed Language Terms

- English should carry the main source SEO fields.
- Add mixed-language traffic terms only when relevant to the product and market.
- For hats, `gorras` and `gorra` may be used as keyword traffic supplements.
- Avoid adding mixed-language words to non-relevant products.

## Output

For each candidate, include:

- `title`
- `subtitle`
- `product_keywords`
- `keyword_intro`
- `title_length`
- `subtitle_length`
- `product_keywords_length`
- `keyword_intro_length`
- `translations`
- `coverage`
- `warnings`
