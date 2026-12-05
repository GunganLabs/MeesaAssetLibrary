# ComfyUI workflow templates

These are **API-format** graphs, not ComfyUI UI workflows. The pack console
sends one to `POST /prompt` after patching the fields that mode needs: prompts,
source images, durations and seeds.

They were produced from the following UI workflows in
`D:\ComfyUIPortable\ComfyUI\user\default\workflows` with ComfyUI's own frontend
converter:

| Template | Source UI workflow |
| --- | --- |
| `image-edit.api.json` | `MeesaJarJar_ComfyUI_Examples_2D_Image_Edit.json` |
| `video-reference.api.json` | `MeesaJarJar_ComfyUI_Examples_Video_Generate_With_Reference_Images.json` |
| `image-to-3d.api.json` | `MeesaJarJar_ComfyUI_Examples_3D_Image_To_3D_Splat_Gaussian.json` |
| `image-to-3d-direct.api.json` | derived from `image-to-3d.api.json`; Flux.2 Klein preprocess branch removed |
| `music.api.json` | `MeesaJarJar_ComfyUI_Examples_Music_Composer_Automated.json` |
| `sfx.api.json` | `MeesaJarJar_ComfyUI_Examples_Audio_Sound_FX_Foley_Artist.json` |

## Conversion

1. Open ComfyUI at `http://127.0.0.1:8188/`.
2. Load the UI workflow in the frontend.
3. In the page console run:

   ```js
   const p = await app.graphToPrompt();
   copy(p.output);
   ```

4. Save the copied API object as `<mode>.api.json`.

The frontend expands subgraphs and assigns the `subgraph:node` ids used in the
templates. Do not rebuild those ids by hand.

## Runtime patches

`scripts/lib/generation.mjs` owns the patches:

| Mode | Prompt | Sources | Other |
| --- | --- | --- | --- |
| `image-edit` | `75:74.text` | `76.image` | seed `75:73.noise_seed`, save `9.filename_prefix` |
| `video` | `138.value` | `137.image`, `139.image` | seconds `132.value`, seed `129`, turbo `146=true`, save `92` |
| `3d` | none | `132.image` | seeds `101`/`107`, gaussians `107.num_gaussians`, `SaveGLB` sink for the PLY; the source image goes straight into `TripoSplatPreprocessImage` |
| `music` | `52:31.value` | none | seconds `97.value`, save `57`, LLM branch unselected |
| `sfx` | `91.value` | none | seconds `97.value`, save `57`, LLM branch unselected |

Unreferenced preview nodes are pruned at runtime. Keep required savers (notably
`SaveGLB` in the 3D graph); `SplatToFile3D` only returns a file object.

## Notes

- The video graph needs two reference images and the MiniMax H3 models.
- The 3D graph is the direct TripoSplat path. The original UI workflow runs the
  source through a Flux.2 Klein image-to-image pass first; `image-to-3d-direct`
  removes that branch and rewires `TripoSplatPreprocessImage` and the background
  remover to the loaded source image. The prompt is therefore optional for 3D
  and is used only for the asset title, summary and keywords.
- The music and SFX graphs were designed to expand a short prompt through an
  LLM. The console feeds the user's prompt directly and leaves that branch
  unselected, so no Ollama or template model is required for those modes.
- If a source UI workflow changes, reconvert it and update the node ids above;
  do not hand-edit links in the API JSON.
