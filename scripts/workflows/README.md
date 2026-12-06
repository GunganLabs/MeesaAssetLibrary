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
| `texture-pbr.api.json` | `MeesaJarJar_ComfyUI_Examples_2D_Tileable_Texture_With_PBR.json` |
| `image-pbr.api.json` | derived from `texture-pbr.api.json`; text-to-image branch replaced by one LoadImage and Deep Bump |
| `voice-design.api.json` | `MeesaJarJar_ComfyUI_Examples_Voice_Design_Speech.json` |
| `voice-clone.api.json` | `MeesaJarJar_ComfyUI_Examples_Voice_Clone_From_Sample.json` |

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
| `texture` | `6.text` | none | seed `3`, size `74`, seamless `91`, save prefixes `46`/`63`/`67`/`69`; PBR maps are bundled after ingest |
| `pbr` | none (used for the title) | `1.image` | save prefixes `5`/`6`/`7`; the source image is copied as the albedo and PBR maps are bundled after ingest |
| `voice-design` | `9.instruct` | none | sample text `9.text`, language `9.language`, seed `9.seed`, `SaveAudioAdvanced` as `57` |
| `tts` | `9.text` | `4.audio` | language `9.language`, seed `9.seed`, `max_new_tokens` 2048, `ref_audio_max_seconds` 30, `SaveAudioAdvanced` as `57` |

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
- The texture graph uses DreamShaper 8 with the MTB seamless model patch and
  VAE decode, then Deep Bump derives normal, curvature and height maps. The
  generated bundle keeps albedo as the primary file and adds the three maps to
  `src/`; the asset is marked `tileable` and `use:tileset`.
- The image PBR graph is the Deep Bump tail of the texture graph, fed by one
  loaded source image. It keeps the source image as the albedo, adds normal,
  curvature and height maps, and marks the bundle `tileable: false` with
  `use:texture`.
- Voice design uses Qwen3-TTS VoiceDesign: the prompt is the voice description,
  and `settings.text` is the sample line. Voice clone/TTS uses a curated
  `audio/voice` sample as `ref_audio`, transcribes it with Qwen3-ASR for
  `ref_text`, and reads the prompt as the text to speak.
- If a source UI workflow changes, reconvert it and update the node ids above;
  do not hand-edit links in the API JSON.
