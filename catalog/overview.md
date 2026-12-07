# Catalog Overview

Snapshot of the library. Counts cover bundles currently on disk. The index is
maintained by hand; rebuild the browsable gallery with
`node scripts/build-gallery.mjs` after adding or moving assets.

## Bundles by kind

| Kind | Directory | Bundles | Notes |
| --- | --- | --- | --- |
| image | `assets/image/` | 111 | ornate bronze sword render on black |
| audio | `assets/audio/` | 12 | two-sword clash effect |
| doc | `assets/doc/` | 0 | reserved roles only |
| model | `assets/model/` | 20 | bronze sword TripoSplat |
| video | `assets/video/` | 2 | empty |
| font | `assets/font/` | 0 | reserved roles only |
| material | `assets/material/` | 0 | reserved roles only |
| project | `assets/project/` | 0 | engine export bundles |
| other | `assets/other/` | 0 | uncategorised, use sparingly |

Total: 145 bundles.

## Entry points

| File | Use it for |
| --- | --- |
| `AGENTS.md` | navigation contract, read order, add-asset checklist |
| `docs/SCHEMA.md` | every key, ID rule, variant and extension rule |
| `catalog/index.jsonl` | flat search index, one bundle per line |
| `catalog/facets/` | tag vocabulary and counts |
| `catalog/collections/` | curated sets that share a purpose |
| `catalog/moves.jsonl` | append-only history of bundle moves |
| `catalog/retired.jsonl` | append-only log of deleted IDs; IDs are never reused |

## How to search

Start broad with the index, narrow with tags, then confirm with the digest.

```sh
rg '"kind":"image"' catalog/index.jsonl
rg '"role":"texture"' catalog/index.jsonl
rg '"subject:environment/stone"' catalog/index.jsonl
rg '"use:tileset"' catalog/index.jsonl | rg '"palette:mossy-green"'
rg -i 'sword' catalog/index.jsonl
```

Or list bundles directly:

```sh
rg --files assets/image/texture
```

To read one asset, open `assets/<kind>/<role>/<id-suffix>/asset.md` first. The
JSON in the bundle is the authoritative record; the index line is a projection
of it. If they disagree, trust `asset.json` and regenerate the index.

## Current themes

The library is seeded with a matched `bronze-sword` set: a 1024x1024 ornate
bronze sword on black (`IMG-CONCEPT-000031`), a five-second two-sword clash
(`SND-SFX-000032`), and the 65,536-gaussian TripoSplat reconstruction
(`MDL-PROP-000033`) generated from the image through the 3D queue flow. All
three live in the `bronze-sword` collection. Add the next pack with the console,
the Contribute page, or `scripts/ingest.mjs`; the catalog, embeddings and gallery
rebuild from there.
