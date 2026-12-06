// Prompt-driven generation jobs for the asset library.
//
// A generation job is not a demand request. It carries a mode, a full prompt,
// optional source image IDs, and settings. The admin approves it in the
// console; this module patches the corresponding ComfyUI API graph, runs it,
// ingests the result, and writes catalog/generation-status.json.

import fs from "node:fs";
import fsp from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_REPO,
  addQueryConcept,
  buildImageGraph,
  enqueueComfy,
  linkDerivedToSource,
  listPlyFiles,
  publishPack,
  readCatalogEntry,
  resolveComfyOutput,
  run,
  slugify,
  uploadInputImage,
  waitForComfy,
  waitForNewPly,
} from "./pack.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_DIR = path.join(MODULE_DIR, "..", "workflows");
const REQUESTS_REL = "catalog/generation-requests.jsonl";
const STATUS_REL = "catalog/generation-status.json";

const PREVIEW_TYPES = new Set(["PreviewAny", "PreviewImage", "PreviewAudio", "MaskPreview", "PreviewGaussianSplat"]);
const MESH_EXPORT_TYPES = new Set(["SplatToMesh", "JarJarSplatToMesh", "JarJarMeshRenderImage"]);

export const GENERATION_MODES = Object.freeze({
  image: {
    label: "Image (text-to-image)",
    sources: 0,
    kind: "image",
    role: "concept",
    use: "concept-art",
    format: "png",
    template: null,
    outputNode: "7",
    tool: "ComfyUI SDXL txt2img",
    summary: "Use as concept art, key art or a first-pass illustration. Avoid when a specific style, exact composition or clean cutout is required.",
  },
  "image-edit": {
    label: "Image edit (reference image)",
    sources: 1,
    kind: "image",
    role: "concept",
    use: "concept-art",
    format: "png",
    template: "image-edit",
    outputNode: "9",
    tool: "ComfyUI Flux.2 Klein image edit",
    summary: "Use as an edited variant of the source image; the source is linked as the parent. Avoid when the edit must preserve exact pixels outside the requested change.",
  },
  texture: {
    label: "Seamless texture (PBR)",
    sources: 0,
    kind: "image",
    role: "texture",
    use: "tileset",
    format: "png",
    template: "texture-pbr",
    outputNode: "46",
    outputNodes: {
      albedo: "46",
      normal: "63",
      curvature: "67",
      height: "69",
    },
    promptLabel: "Texture prompt",
    promptHint: "Describe the material, surface and scale. The workflow tiles it and derives normal, curvature and height maps.",
    tool: "ComfyUI DreamShaper 8 + MTB seamless + Deep Bump",
    summary: "Use as a seamless tiling material with albedo, normal, curvature and height maps. Avoid when you need a one-off illustration or a texture that must not repeat.",
  },
  pbr: {
    label: "PBR maps from image",
    sources: 1,
    sourceLabel: "Source image",
    kind: "image",
    role: "texture",
    use: "texture",
    format: "png",
    template: "image-pbr",
    outputNode: "5",
    outputNodes: {
      normal: "5",
      curvature: "6",
      height: "7",
    },
    promptOptional: true,
    promptLabel: "Label (optional)",
    promptHint: "Optional. The selected image stays the albedo.",
    optionalPromptPlaceholder: "Optional: labels the new PBR bundle.",
    optionalPromptHint: "Optional. If blank, the source image title is used.",
    tool: "ComfyUI Deep Bump image to PBR",
    summary: "Use as a PBR material for the selected image: the albedo is the original image, with normal, curvature and height maps derived from it. Avoid when you need a seamless tiling version or a different albedo.",
  },
  video: {
    label: "Video (two reference images)",
    sources: 2,
    kind: "video",
    role: "capture",
    use: "reference",
    format: "mp4",
    template: "video-reference",
    outputNode: "92",
    tool: "ComfyUI MiniMax H3 reference-to-video",
    defaultSeconds: 5,
    summary: "Use as a motion reference, camera plate or trailer shot. Avoid when you need a loop, precise timing or a clean plate without generated audio.",
  },
  "3d": {
    label: "3D splat (one reference image)",
    sources: 1,
    kind: "model",
    role: "prop",
    use: "reference",
    format: "ply",
    template: "image-to-3d-direct",
    outputNode: null,
    promptOptional: true,
    tool: "ComfyUI TripoSplat",
    summary: "Use in the gallery splat viewer or as a 3D reference; it is a Gaussian splat, not a textured, rigged mesh. Avoid when you need clean topology, UVs or animation-ready geometry.",
  },
  music: {
    label: "Music",
    sources: 0,
    kind: "audio",
    role: "music",
    use: "music",
    format: "mp3",
    template: "music",
    outputNode: "57",
    tool: "ComfyUI Stable Audio 3",
    defaultSeconds: 30,
    summary: "Use as a music bed, menu theme or reference track. Check the full cue, loop points and licence before shipping; it is an unreviewed generation.",
  },
  sfx: {
    label: "Sound effect",
    sources: 0,
    kind: "audio",
    role: "sfx",
    use: "sfx",
    format: "mp3",
    template: "sfx",
    outputNode: "57",
    tool: "ComfyUI Stable Audio 3",
    defaultSeconds: 3,
    summary: "Use as a one-shot sound effect; trim, layer and normalise it for the final mix. Avoid using the raw file as a finished, mastered cue.",
  },
  "voice-design": {
    label: "Voice design (sample)",
    sources: 0,
    kind: "audio",
    role: "voice",
    use: "voice",
    format: "mp3",
    template: "voice-design",
    outputNode: "57",
    promptLabel: "Voice description",
    promptHint: "Describe the voice: age, gender, accent, timbre, pace and character.",
    voiceText: true,
    defaultVoiceText: "Hello! This is a sample of the voice you designed.",
    tool: "ComfyUI Qwen3-TTS VoiceDesign",
    summary: "Use as a reusable voice sample for casting or TTS reference. Avoid when you need a specific script read with exact timing or pronunciation.",
  },
  tts: {
    label: "Voice clone / TTS (sample)",
    sources: 1,
    sourceKind: "audio",
    sourceRole: "voice",
    sourceLabel: "Voice sample",
    kind: "audio",
    role: "voice",
    use: "voice",
    format: "mp3",
    template: "voice-clone",
    outputNode: "57",
    promptLabel: "Text to speak",
    promptHint: "The selected voice sample will speak this text.",
    tool: "ComfyUI Qwen3-TTS VoiceClone",
    summary: "Speech generated from a library voice sample. Use as a scratch line or voice test; avoid shipping it as final dialogue without review and mastering.",
  },
});

export function generationRequestsPath(repo = DEFAULT_REPO) {
  return path.join(path.resolve(repo), REQUESTS_REL);
}

export function generationStatusPath(repo = DEFAULT_REPO) {
  return path.join(path.resolve(repo), STATUS_REL);
}

export function readGenerationRequests(repo = DEFAULT_REPO) {  const file = generationRequestsPath(repo);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const requests = [];
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value.id === "string" && GENERATION_MODES[value.mode]) {
        requests.push(value);
      }
    } catch {
      // A malformed line is the queue page's problem, not the engine's.
    }
  }
  return requests;
}

export function appendGenerationRequest(repo = DEFAULT_REPO, raw) {
  const job = normalizeGenerationJob(raw);
  const file = generationRequestsPath(repo);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(job) + "\n", "utf8");
  return job;
}

export function readGenerationStatus(repo = DEFAULT_REPO) {
  try {
    const document = JSON.parse(fs.readFileSync(generationStatusPath(repo), "utf8").replace(/^\uFEFF/, ""));
    return document && typeof document === "object" ? document : { version: 1, requests: {} };
  } catch {
    return { version: 1, requests: {} };
  }
}

export function writeGenerationStatus(repo, id, entry) {
  const file = generationStatusPath(repo);
  const document = readGenerationStatus(repo);
  if (!document.requests || typeof document.requests !== "object") document.requests = {};
  const at = entry.at || new Date().toISOString();
  document.version = document.version || 1;
  document.requests[id] = { ...(document.requests[id] || {}), ...entry, at };
  document.updated = at;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(document, null, 2) + "\n", "utf8");
  return document.requests[id];
}

export function normalizeGenerationJob(raw) {
  if (!raw || typeof raw !== "object") throw new Error("generation job must be an object");
  const id = oneLine(raw.id);
  if (!/^[A-Za-z0-9-]{3,80}$/.test(id)) throw new Error("generation job id is missing or invalid");
  const mode = oneLine(raw.mode).toLowerCase();
  const config = GENERATION_MODES[mode];
  if (!config) throw new Error(`unknown generation mode: ${mode}`);
  const prompt = oneLine(raw.prompt).slice(0, 2000);
  if (!prompt && !config.promptOptional) throw new Error("prompt is empty");
  const sources = unique(
    (Array.isArray(raw.sources) ? raw.sources : [])
      .map((value) => String(value || "").trim().toUpperCase())
      .filter(Boolean),
  );
  if (sources.length !== config.sources) {
    throw new Error(`${config.label} needs ${config.sources} source image${config.sources === 1 ? "" : "s"}`);
  }
  const settings = raw.settings && typeof raw.settings === "object" && !Array.isArray(raw.settings)
    ? raw.settings
    : {};
  const variations = Math.max(
    1,
    Math.min(10, Number.isFinite(Number(settings.variations)) ? Math.round(Number(settings.variations)) : 1),
  );
  const seconds = clampSeconds(mode, settings.seconds, config.defaultSeconds);
  return {
    ...raw,
    id,
    mode,
    prompt,
    sources,
    settings: { ...settings, ...(seconds ? { seconds } : {}), variations },
  };
}

function clampSeconds(mode, value, fallback) {
  if (!fallback) return null;
  const number = Number(value);
  const base = Number.isFinite(number) && number > 0 ? number : fallback;
  if (mode === "sfx") return Math.max(1, Math.min(10, Math.round(base)));
  if (mode === "music") return Math.max(5, Math.min(300, Math.round(base)));
  if (mode === "video") return Math.max(3, Math.min(10, Math.round(base)));
  return Math.round(base);
}

function oneLine(value) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
}

function unique(values) {
  return [...new Set(values)];
}

function titleFromPrompt(prompt, mode) {
  const text = oneLine(prompt).replace(/^["']|["']$/g, "");
  const words = text.split(" ").filter(Boolean);
  const chosen = [];
  for (const word of words) {
    if ((chosen.join(" ") + " " + word).trim().length > 68) break;
    chosen.push(word);
    if (chosen.length >= 9) break;
  }
  let title = chosen.join(" ");
  if (!title) title = GENERATION_MODES[mode].label + " generation";
  if (chosen.length < words.length && title.length < 74) title += "...";
  title = title.charAt(0).toUpperCase() + title.slice(1);
  return title.slice(0, 80);
}

function keywordsFromPrompt(prompt, extra = []) {
  const stop = new Set(["the", "and", "with", "that", "this", "from", "into", "for", "a", "an", "of", "on", "in", "to", "is", "are", "as", "at", "by", "or", "its", "it", "be", "use", "using"]);
  const words = oneLine(prompt)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 2 && !stop.has(word));
  return unique([...extra.map((value) => oneLine(value).toLowerCase()).filter(Boolean), ...words]).slice(0, 12);
}

function subjectTagFromPrompt(prompt) {
  const text = oneLine(prompt).toLowerCase();
  if (/\b(longsword|sword|katana|sabre|saber)\b/.test(text)) return "subject:item/sword";
  if (/\b(battle axe|axe|hatchet)\b/.test(text)) return "subject:item/axe";
  if (/\b(war hammer|hammer|maul)\b/.test(text)) return "subject:item/hammer";
  if (/\b(halberd|polearm|spear|pike)\b/.test(text)) return "subject:item/polearm";
  if (/\b(mace|flail)\b/.test(text)) return "subject:item/mace";
  return "";
}

function loadTemplate(slug) {
  const file = path.join(TEMPLATE_DIR, `${slug}.api.json`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function pruneTemplate(api, mode) {
  const referenced = new Set();
  for (const node of Object.values(api)) {
    for (const value of Object.values(node.inputs || {})) {
      if (Array.isArray(value) && value.length === 2) referenced.add(String(value[0]));
    }
  }
  for (const [id, node] of Object.entries(api)) {
    if (PREVIEW_TYPES.has(node.class_type) && !referenced.has(id)) {
      delete api[id];
      continue;
    }
    if (mode === "3d" && MESH_EXPORT_TYPES.has(node.class_type)) delete api[id];
  }
  const ids = new Set(Object.keys(api));
  for (const node of Object.values(api)) {
    for (const [name, value] of Object.entries(node.inputs || {})) {
      if (Array.isArray(value) && value.length === 2 && !ids.has(String(value[0]))) {
        delete node.inputs[name];
      }
    }
  }
  return api;
}

function setInput(api, id, name, value) {
  const node = api[id];
  if (!node) throw new Error(`workflow node ${id} is missing`);
  node.inputs = node.inputs && typeof node.inputs === "object" ? node.inputs : {};
  node.inputs[name] = value;
}

async function uploadInputAudio(file, name, comfyRoot) {
  const inputDir = path.join(comfyRoot, "input");
  await fsp.mkdir(inputDir, { recursive: true });
  const target = path.join(inputDir, path.basename(name));
  await fsp.copyFile(file, target);
  return path.basename(name);
}

async function uploadSources(job, config, opts) {
  const repo = path.resolve(opts.repo || DEFAULT_REPO);
  const sourceKind = config.sourceKind || "image";
  const names = [];
  for (let index = 0; index < job.sources.length; index += 1) {
    const entry = readCatalogEntry(repo, job.sources[index]);
    if (!entry || entry.kind !== sourceKind) {
      throw new Error(`${sourceKind} source not found or not a ${sourceKind}: ${job.sources[index]}`);
    }
    if (String(entry.id).startsWith("COM-")) {
      throw new Error("generation sources must be curated library assets");
    }
    const file = path.resolve(repo, entry.file);
    if (!fs.existsSync(file)) throw new Error(`source file is missing: ${file}`);
    const extension = path.extname(file) || (sourceKind === "audio" ? ".mp3" : ".png");
    const name = `${job.id}-${index + 1}${extension}`;
    if (sourceKind === "audio") {
      names.push(await uploadInputAudio(file, name, opts.comfyRoot));
    } else {
      names.push(await uploadInputImage(opts.comfyUrl, opts.comfyRoot, file, name));
    }
  }
  return names;
}

function sourceTags(repo, sources) {
  const tags = [];
  for (const id of sources) {
    const entry = readCatalogEntry(repo, id);
    for (const tag of entry?.tags || []) {
      if (String(tag).startsWith("subject:")) tags.push(String(tag));
    }
  }
  return unique(tags);
}

function sourcePreview(repo, sources) {
  for (const id of sources) {
    const entry = readCatalogEntry(repo, id);
    if (entry?.preview) {
      const file = path.resolve(repo, entry.dir, entry.preview);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

async function ffprobe(file) {
  const result = await run("ffprobe", [
    "-v", "error", "-print_format", "json",
    "-show_format", "-show_streams", String(file),
  ]);
  return JSON.parse(result.stdout);
}

async function audioTechnical(file) {
  try {
    const data = await ffprobe(file);
    const stream = (data.streams || []).find((item) => item.codec_type === "audio") || {};
    const duration = Number(data.format?.duration);
    return {
      duration_s: Number.isFinite(duration) ? Math.round(duration * 1000) / 1000 : 0,
      sample_rate: Number(stream.sample_rate) || 44100,
      channels: Number(stream.channels) || 2,
      loopable: false,
    };
  } catch {
    return { duration_s: 0, sample_rate: 44100, channels: 2, loopable: false };
  }
}

async function videoTechnical(file) {
  try {
    const data = await ffprobe(file);
    const stream = (data.streams || []).find((item) => item.codec_type === "video") || {};
    const duration = Number(data.format?.duration);
    const [num, den] = String(stream.avg_frame_rate || "0/1").split("/").map(Number);
    const fps = den ? Math.round((num / den) * 100) / 100 : 0;
    return {
      duration_s: Number.isFinite(duration) ? Math.round(duration * 1000) / 1000 : 0,
      resolution: stream.width && stream.height ? `${stream.width}x${stream.height}` : "",
      fps,
      codec: stream.codec_name || "",
    };
  } catch {
    return { duration_s: 0, resolution: "", fps: 0, codec: "" };
  }
}

async function makeImagePreview(source, target) {
  await run("ffmpeg", [
    "-y", "-loglevel", "error", "-i", source,
    "-vf", "scale=640:-2:flags=lanczos",
    "-c:v", "libwebp", "-quality", "84", target,
  ]);
}

async function makeAudioPreview(source, target) {
  await run("ffmpeg", [
    "-y", "-loglevel", "error", "-i", source,
    "-filter_complex", "showwavespic=s=640x200:colors=#7fc7a4",
    "-frames:v", "1", target,
  ]);
}

async function makeVideoPreview(source, target) {
  await run("ffmpeg", [
    "-y", "-loglevel", "error", "-ss", "0.5", "-i", source,
    "-frames:v", "1", "-vf", "scale=640:-2",
    "-c:v", "libwebp", "-quality", "84", target,
  ]);
}

async function ingestGenerated(repo, kind, role, fields, onProgress) {
  const args = [
    path.join(repo, "scripts", "ingest.mjs"),
    "--root", repo,
    "--file", fields.file,
    "--preview", fields.preview,
    "--kind", kind,
    "--role", role,
    "--title", fields.title,
    "--summary", fields.summary,
    "--tags", fields.tags.join(","),
    "--keywords", fields.keywords.join(","),
    "--prompt", fields.prompt,
    "--source-origin", "generated",
    "--source-tool", fields.sourceTool,
    "--notes", fields.notes,
  ];
  if (fields.family) args.push("--family", fields.family);
  if (fields.allowDuplicate) args.push("--allow-duplicate");
  if (fields.technical) args.push("--technical", JSON.stringify(fields.technical));
  const result = await run(process.execPath, args, {
    cwd: repo,
    onLine(line) {
      if (onProgress && line.trim()) onProgress({ stage: "ingest", message: line.trim() });
    },
  });
  const id = /Ingested\s+(\S+)/.exec(result.stdout || "");
  const dir = /^\s*bundle:\s+(.+)$/m.exec(result.stdout || "");
  if (!id) throw new Error("ingest did not report an asset id");
  return { id: id[1], path: dir ? dir[1].trim() : "" };
}

function collectNodeOutput(comfyRoot, outputs, nodeId) {
  for (const field of ["images", "gifs", "videos", "audio"]) {
    const list = outputs?.[nodeId]?.[field];
    if (Array.isArray(list) && list.length) {
      return { file: resolveComfyOutput(comfyRoot, outputs, nodeId, field), field };
    }
  }
  throw new Error(`ComfyUI node ${nodeId} produced no image, video or audio output`);
}

function patchTemplate(api, job, config, sourceNames, seed, prefix) {
  const seconds = job.settings.seconds;
  if (job.mode === "image-edit") {
    setInput(api, "75:74", "text", job.prompt);
    setInput(api, "76", "image", sourceNames[0]);
    setInput(api, "75:73", "noise_seed", seed);
    setInput(api, "9", "filename_prefix", prefix);
    return;
  }
  if (job.mode === "video") {
    const prompt = /<Picture 1>/i.test(job.prompt)
      ? job.prompt
      : `${job.prompt}\n\nUse <Picture 1> and <Picture 2> as the two reference frames.`;
    setInput(api, "138", "value", prompt);
    setInput(api, "137", "image", sourceNames[0]);
    setInput(api, "139", "image", sourceNames[1]);
    setInput(api, "132", "value", seconds);
    setInput(api, "129", "noise_seed", seed);
    setInput(api, "146", "value", true);
    setInput(api, "92", "filename_prefix", prefix);
    return;
  }
  if (job.mode === "3d") {
    setInput(api, "132", "image", sourceNames[0]);
    setInput(api, "101", "seed", seed);
    setInput(api, "107", "seed", seed + 1);
    setInput(api, "107", "num_gaussians", 65536);
    api["save-ply"] = {
      class_type: "SaveGLB",
      inputs: { filename_prefix: `3d/${prefix.split("/").pop()}`, mesh: ["92", 0] },
    };
    return;
  }
  if (job.mode === "music") {
    setInput(api, "52:31", "value", job.prompt);
    setInput(api, "97", "value", seconds);
    setInput(api, "57", "filename_prefix", prefix);
    return;
  }
  if (job.mode === "sfx") {
    setInput(api, "91", "value", job.prompt);
    setInput(api, "96", "value", false);
    setInput(api, "97", "value", seconds);
    setInput(api, "57", "filename_prefix", prefix);
    return;
  }
  if (job.mode === "pbr") {
    setInput(api, "1", "image", sourceNames[0]);
    setInput(api, "5", "filename_prefix", `${prefix}-normal`);
    setInput(api, "6", "filename_prefix", `${prefix}-curvature`);
    setInput(api, "7", "filename_prefix", `${prefix}-height`);
    return;
  }
  if (job.mode === "texture") {
    const size = Number(job.settings.size) > 0 ? Math.round(Number(job.settings.size)) : 768;
    setInput(api, "6", "text", job.prompt);
    setInput(api, "3", "seed", seed);
    setInput(api, "74", "width", size);
    setInput(api, "74", "height", size);
    setInput(api, "91", "startStep", true);
    setInput(api, "91", "stopStep", 999);
    setInput(api, "91", "tilingX", true);
    setInput(api, "91", "tilingY", true);
    setInput(api, "96", "seamless_model", true);
    setInput(api, "96", "use_tiling_decoder", false);
    setInput(api, "96", "tile_size", Math.min(512, size));
    setInput(api, "46", "filename_prefix", `${prefix}-albedo`);
    setInput(api, "63", "filename_prefix", `${prefix}-normal`);
    setInput(api, "67", "filename_prefix", `${prefix}-curvature`);
    setInput(api, "69", "filename_prefix", `${prefix}-height`);
    return;
  }
  if (job.mode === "voice-design") {
    delete api["17"];
    delete api["18"];
    setInput(api, "9", "text", job.settings.text || config.defaultVoiceText);
    setInput(api, "9", "instruct", job.prompt);
    setInput(api, "9", "language", job.settings.language || "English");
    setInput(api, "9", "seed", seed);
    api["57"] = {
      class_type: "SaveAudioAdvanced",
      inputs: {
        filename_prefix: prefix,
        format: "mp3",
        "format.quality": "V0",
        audio: ["9", 0],
      },
    };
    return;
  }
  if (job.mode === "tts") {
    delete api["5"];
    delete api["7"];
    setInput(api, "4", "audio", sourceNames[0]);
    setInput(api, "9", "text", job.prompt);
    setInput(api, "9", "language", job.settings.language || "Auto");
    setInput(api, "9", "seed", seed);
    setInput(api, "9", "max_new_tokens", 2048);
    setInput(api, "9", "ref_audio_max_seconds", 30);
    api["57"] = {
      class_type: "SaveAudioAdvanced",
      inputs: {
        filename_prefix: prefix,
        format: "mp3",
        "format.quality": "V0",
        audio: ["9", 0],
      },
    };
    return;
  }
  throw new Error(`no workflow patch for mode ${job.mode}`);
}

async function addTextureMaps(repo, bundlePath, extras, technical = {}) {
  if (!bundlePath) throw new Error("texture bundle path is missing");
  const bundleDir = path.resolve(repo, bundlePath);
  const assetPath = path.join(bundleDir, "asset.json");
  const asset = JSON.parse(await fsp.readFile(assetPath, "utf8"));
  asset.files = Array.isArray(asset.files) ? asset.files : [];
  const pbr = {};
  for (const extra of extras) {
    const relative = `src/${extra.name}`;
    const target = path.join(bundleDir, relative);
    await fsp.copyFile(extra.source, target);
    const stat = await fsp.stat(target);
    const buffer = await fsp.readFile(target);
    const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
    const existing = asset.files.findIndex((file) => file.path === relative);
    const record = { path: relative, bytes: stat.size, mime: "image/png", sha256 };
    if (existing >= 0) asset.files[existing] = record;
    else asset.files.push(record);
    pbr[extra.role] = relative;
  }
  asset.technical = {
    ...(asset.technical && typeof asset.technical === "object" ? asset.technical : {}),
    ...technical,
    pbr,
  };
  await fsp.writeFile(assetPath, JSON.stringify(asset, null, 2) + "\n", "utf8");

  const mdPath = path.join(bundleDir, "asset.md");
  try {
    let digest = (await fsp.readFile(mdPath, "utf8")).replace(/\s+$/, "");
    const line = `- PBR maps: normal \`${pbr.normal}\`, curvature \`${pbr.curvature}\`, height \`${pbr.height}\`.`;
    if (!digest.includes("PBR maps:")) digest += `\n${line}\n`;
    await fsp.writeFile(mdPath, digest, "utf8");
  } catch {
    // asset.md is optional.
  }
  return asset;
}

/**
 * Run one approved generation job end to end. The caller supplies the job that
 * was written to catalog/generation-requests.jsonl (or an admin draft).
 */
export async function generateJob(rawJob, opts = {}) {
  const repo = path.resolve(opts.repo || DEFAULT_REPO);
  const job = normalizeGenerationJob(rawJob);
  const config = GENERATION_MODES[job.mode];
  if (job.mode === "3d" && !job.prompt) {
    const entry = readCatalogEntry(repo, job.sources[0]);
    const label = entry && entry.title ? oneLine(entry.title) : job.sources[0];
    job.prompt = `${label} - 3D splat`;
  }
  if (job.mode === "pbr" && !job.prompt) {
    const entry = readCatalogEntry(repo, job.sources[0]);
    const label = entry && entry.title ? oneLine(entry.title) : job.sources[0];
    job.prompt = `${label} - PBR maps`;
  }
  const comfyUrl = opts.comfyUrl || process.env.COMFYUI_URL || "http://127.0.0.1:8188";
  const comfyRoot = path.resolve(opts.comfyRoot || process.env.COMFYUI_ROOT || "D:\\ComfyUIPortable\\ComfyUI");
  const python = opts.python || process.env.PYTHON || "D:\\ComfyUIPortable\\python_embeded\\python.exe";
  const workDir = path.resolve(opts.workDir || path.join(os.tmpdir(), "opencode", `mesa-generation-${job.id}-${Date.now()}`));
  const seed = Number.isFinite(Number(opts.seed)) ? Math.trunc(Number(opts.seed)) : 100000 + Math.floor(Math.random() * 900000);
  let pbrSourcePath = "";
  if (job.mode === "pbr") {
    const sourceEntry = readCatalogEntry(repo, job.sources[0]);
    if (!sourceEntry || !sourceEntry.file) throw new Error(`PBR source image is missing: ${job.sources[0]}`);
    pbrSourcePath = path.resolve(repo, sourceEntry.file);
    if (!fs.existsSync(pbrSourcePath)) throw new Error(`PBR source file is missing: ${pbrSourcePath}`);
  }
  const emit = (stage, message) => {
    if (typeof opts.onProgress === "function") {
      try {
        opts.onProgress({ stage, message });
      } catch { /* progress callbacks must not break generation */ }
    }
  };
  const runStage = async (name, command, args) => {
    emit(name, `running ${path.basename(command)}`);
    await run(command, args, {
      cwd: repo,
      onLine(line) {
        if (line.trim()) emit(name, line.trim());
      },
    });
  };
  const slug = slugify(job.id.toLowerCase());
  const promptSlug = slugify(job.prompt.split(/\s+/).slice(0, 8).join(" "));

  writeGenerationStatus(repo, job.id, {
    status: "generating",
    mode: job.mode,
    workflow: config.template || "sdxl",
    sources: job.sources,
    at: new Date().toISOString(),
    stage: undefined,
    error: undefined,
    reason: undefined,
  });
  emit("start", `generating ${config.label.toLowerCase()} for ${job.id}`);
  await fsp.mkdir(workDir, { recursive: true });

  let stage = "start";
  const assets = [];
  try {
    stage = "source";
    const sourceNames = await uploadSources(job, config, { repo, comfyUrl, comfyRoot });
    if (sourceNames.length) emit("source", `staged ${sourceNames.length} source image(s) in ComfyUI`);

    const variations = job.mode === "pbr"
      ? 1
      : Math.max(
        1,
        Math.min(10, Number.isFinite(Number(job.settings.variations)) ? Math.round(Number(job.settings.variations)) : 1),
      );
    const textureSize = Number(job.settings.size) > 0 ? Math.round(Number(job.settings.size)) : 768;
    const sourceTitle = job.sources.length
      ? oneLine((readCatalogEntry(repo, job.sources[0]) || {}).title || job.sources[0]).replace(/(\.{3}|…)$/, "").trim()
      : "";
    const baseTitle = job.mode === "pbr"
      ? `${sourceTitle.slice(0, 64)} - PBR maps`
      : titleFromPrompt(job.prompt, job.mode);
    const summary = job.mode === "3d"
      ? `Generated from ${job.sources[0]} with TripoSplat. ${config.summary}`
      : job.mode === "pbr"
        ? `PBR maps derived from ${job.sources[0]}. ${config.summary}`
        : job.mode === "texture"
          ? `Seamless PBR texture generated from: "${job.prompt.slice(0, 500)}". ${config.summary}`
          : job.mode === "voice-design"
            ? `Designed voice sample from: "${job.prompt.slice(0, 500)}". ${config.summary}`
            : job.mode === "tts"
              ? `Speech generated from ${job.sources[0]} reading: "${job.prompt.slice(0, 500)}". ${config.summary}`
              : `Generated from the prompt: "${job.prompt.slice(0, 500)}". ${config.summary}`;
    const inferredSubject = subjectTagFromPrompt(job.prompt);
    const tags = unique([
      ...(job.sources.length
        ? sourceTags(repo, job.sources)
        : [`subject:${job.mode === "voice-design" ? "voice" : "request"}/${promptSlug}`]),
      ...(inferredSubject ? [inferredSubject] : []),
      ...(job.mode === "tts" ? [`subject:voice/${promptSlug}`] : []),
      `use:${config.use}`,
      `format:${config.format}`,
      "engine:any",
    ]);
    const keywords = keywordsFromPrompt(job.prompt);
    const voiceNote = job.mode === "voice-design"
      ? ` Sample line: "${job.settings.text || config.defaultVoiceText}".`
      : "";

    for (let variation = 0; variation < variations; variation += 1) {
      const variationNumber = variation + 1;
      const variationSlug = variations > 1 ? `${slug}-v${variationNumber}` : slug;
      const variationPrefix = `library/generated/${variationSlug}`;
      const variationSeed = seed + variation;
      const title = variations > 1 ? `${baseTitle} (v${variationNumber})` : baseTitle;
      const family = variations > 1 ? promptSlug : null;

      stage = "workflow";
      let graph;
      let promptId;
      if (job.mode === "image") {
        graph = buildImageGraph({
          prompt: job.prompt,
          negative: typeof job.settings.negative === "string" ? job.settings.negative : undefined,
          width: Number(job.settings.width) || 1024,
          height: Number(job.settings.height) || 1024,
          steps: 30,
          cfg: 7,
          seed: variationSeed,
          prefix: `${variationPrefix}-image`,
        });
        emit("image", "queued SDXL text-to-image");
      } else {
        graph = pruneTemplate(loadTemplate(config.template), job.mode);
        patchTemplate(graph, job, config, sourceNames, variationSeed, variationPrefix);
        emit(config.template, `queued ${config.template} workflow`);
      }
      promptId = await enqueueComfy(comfyUrl, graph, `generation-${job.mode}-v${variationNumber}`);
      const before = job.mode === "3d" ? await listPlyFiles(comfyRoot) : [];
      const startedAt = Date.now();
      if (job.mode === "3d") emit("3d", "waiting for the TripoSplat PLY");

      stage = "render";
      let sourceFile;
      let textureOutputs = null;
      if (job.mode === "3d") {
        await waitForComfy(comfyUrl, promptId, config.label, { timeoutMs: 1800000 });
        emit("3d", "workflow finished; collecting the generated PLY");
        sourceFile = await waitForNewPly(comfyRoot, before, startedAt, { timeoutMs: 180000 });
      } else {
        const outputs = await waitForComfy(comfyUrl, promptId, config.label, {
          timeoutMs: job.mode === "video" ? 1800000 : 900000,
        });
        if (job.mode === "texture" || job.mode === "pbr") {
          textureOutputs = {
            normal: collectNodeOutput(comfyRoot, outputs, config.outputNodes.normal).file,
            curvature: collectNodeOutput(comfyRoot, outputs, config.outputNodes.curvature).file,
            height: collectNodeOutput(comfyRoot, outputs, config.outputNodes.height).file,
          };
          if (job.mode === "texture") {
            textureOutputs.albedo = collectNodeOutput(comfyRoot, outputs, config.outputNodes.albedo).file;
            sourceFile = textureOutputs.albedo;
          } else {
            sourceFile = pbrSourcePath;
          }
        } else {
          sourceFile = collectNodeOutput(comfyRoot, outputs, config.outputNode).file;
        }
      }

      stage = "copy";
      const extension = path.extname(sourceFile) || `.${config.format}`;
      const file = path.join(workDir, `${variationSlug}${extension}`);
      await fsp.copyFile(sourceFile, file);
      emit("copy", `copied output to ${path.basename(file)}`);

      stage = "preview";
      let preview;
      if (job.mode === "3d") {
        preview = sourcePreview(repo, job.sources);
        if (!preview) throw new Error("no source preview is available for the splat");
      } else if (config.kind === "image") {
        preview = path.join(workDir, `${variationSlug}-preview.webp`);
        await makeImagePreview(file, preview);
      } else if (config.kind === "video") {
        preview = path.join(workDir, `${variationSlug}-preview.webp`);
        await makeVideoPreview(file, preview);
      } else {
        preview = path.join(workDir, `${variationSlug}-wave.png`);
        await makeAudioPreview(file, preview);
      }

      stage = "metadata";
      let technical = null;
      if (config.kind === "audio") technical = await audioTechnical(file);
      if (config.kind === "video") technical = await videoTechnical(file);
      if (job.mode === "3d") technical = { format: "ply", splats: 65536, flipY: true };
      if (job.mode === "texture") {
        technical = {
          format: "png",
          tileable: true,
          resolution: `${textureSize}x${textureSize}`,
        };
      }

      stage = "ingest";
      const asset = await ingestGenerated(repo, config.kind, config.role, {
        file,
        preview,
        title,
        summary,
        tags,
        keywords,
        prompt: job.prompt,
        sourceTool: config.tool,
        technical,
        allowDuplicate: job.mode === "pbr",
        family,
        notes: `Generation job ${job.id}; variation ${variationNumber}/${variations}; mode ${job.mode}; workflow ${config.template || "sdxl"}; sources ${job.sources.join(", ") || "none"}.${voiceNote}`,
      }, (event) => emit(event.stage, event.message));
      assets.push(asset);
      if ((job.mode === "texture" || job.mode === "pbr") && textureOutputs) {
        await addTextureMaps(repo, asset.path, [
          { role: "normal", name: "normal.png", source: textureOutputs.normal },
          { role: "curvature", name: "curvature.png", source: textureOutputs.curvature },
          { role: "height", name: "height.png", source: textureOutputs.height },
        ], job.mode === "texture"
          ? { format: "png", tileable: true, resolution: `${textureSize}x${textureSize}` }
          : { tileable: false });
        emit("texture", "added normal, curvature and height maps to the bundle");
      }
      if (job.sources.length && (job.mode === "image-edit" || job.mode === "3d" || job.mode === "tts" || job.mode === "pbr")) {
        linkDerivedToSource(repo, job.sources[0], asset.path, asset.id,
          job.mode === "3d" ? "3D splat" : job.mode === "tts" ? "Voice clone" : job.mode === "pbr" ? "PBR maps" : "Edited image");
      }
    }
    try {
      addQueryConcept(repo, promptSlug);
    } catch {
      // A concept is a search aid, not a generation requirement.
    }

    if (!opts.deferEmbed) {
      stage = "embed";
      await runStage("embed", python, [path.join(repo, "scripts", "embed.py"), "--root", repo]);
    } else {
      emit("embed", "deferred until the auto queue is idle");
    }
    stage = "index";
    await runStage("index", process.execPath, [path.join(repo, "scripts", "build-search-index.mjs"), "--root", repo]);
    stage = "gallery";
    await runStage("gallery", process.execPath, [path.join(repo, "scripts", "build-gallery.mjs"), "--root", repo]);
    stage = "check";
    await runStage("check", process.execPath, [path.join(repo, "scripts", "check-library.mjs"), "--root", repo]);

    const status = writeGenerationStatus(repo, job.id, {
      status: "fulfilled",
      assets: assets.map((item) => item.id),
      at: new Date().toISOString(),
      mode: job.mode,
      workflow: config.template || "sdxl",
      stage: undefined,
      error: undefined,
      reason: undefined,
    });
    emit("done", `fulfilled with ${assets.length} asset(s)`);
    return { assets, status };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeGenerationStatus(repo, job.id, {
      status: "failed",
      assets: assets.map((item) => item.id),
      at: new Date().toISOString(),
      mode: job.mode,
      workflow: config.template || "sdxl",
      stage,
      error: message.slice(0, 700),
    });
    const wrapped = error instanceof Error ? error : new Error(message);
    wrapped.stage = wrapped.stage || stage;
    throw wrapped;
  }
}

export async function rejectGeneration(repo, id, reason) {
  const status = readGenerationStatus(repo).requests?.[id];
  const request = readGenerationRequests(repo).find((job) => job.id === id);
  if (!status && !request) throw new Error(`generation job not found: ${id}`);
  writeGenerationStatus(repo, id, {
    ...(status || {}),
    ...(!status && request ? { mode: request.mode, sources: request.sources || [], workflow: request.mode } : {}),
    status: "rejected",
    reason: oneLine(reason).slice(0, 500),
    at: new Date().toISOString(),
    stage: undefined,
    error: undefined,
  });
  return readGenerationStatus(repo).requests[id];
}

export async function publishGeneration(repo, id, opts = {}) {
  const status = readGenerationStatus(repo).requests?.[id];
  if (!status || status.status !== "fulfilled") {
    throw new Error("only a fulfilled generation can be published");
  }
  const result = await publishPack(id, {
    ...opts,
    repo,
    message: opts.message || `Add generation ${id}`,
    paths: ["assets", "catalog", "gallery", "scripts/concepts.json"],
  });
  return result;
}
