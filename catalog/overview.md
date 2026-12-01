# Catalog Overview

Snapshot of the library. Counts cover bundles currently on disk. The index is
maintained by hand; rebuild the browsable gallery with
`node scripts/build-gallery.mjs` after adding or moving assets.

## Bundles by kind

| Kind | Directory | Bundles | Notes |
| --- | --- | --- | --- |
| image | `assets/image/` | 0 | empty |
| audio | `assets/audio/` | 0 | empty |
| doc | `assets/doc/` | 0 | reserved roles only |
| model | `assets/model/` | 0 | empty |
| video | `assets/video/` | 0 | empty |
| font | `assets/font/` | 0 | reserved roles only |
| material | `assets/material/` | 0 | reserved roles only |
| project | `assets/project/` | 0 | engine export bundles |
| other | `assets/other/` | 0 | uncategorised, use sparingly |

Total: 0 bundles.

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

The library is empty. Populate it with the pack console, the Contribute page,
or by ingesting a bundle; the catalog, embeddings and gallery rebuild from there.
