# Bronze Sword

A matched set for a bronze sword: a 1024 render, its five-second clash, and the
TripoSplat reconstruction made from the render.

| ID | Kind | Role | What it is |
| --- | --- | --- | --- |
| `IMG-CONCEPT-000031` | image | concept | Ornate bronze sword on black, 1024x1024 |
| `SND-SFX-000032` | audio | sfx | Two-sword clash exchange, 5 s |
| `MDL-PROP-000033` | model | prop | 65,536-gaussian TripoSplat from the image |

The image carries the `bronze-sword` family; the sound and model stay separate
cards so each modality appears in gallery and agent searches. The model is linked
to its source through `relations.parent` / `relations.variants`.
