#!/usr/bin/env node
// Pack Console - a zero-dependency local admin server for the request queue.
//
// It talks to scripts/lib/pack.mjs through a dynamic import so the console can
// start before the engine exists. All generation and publishing decisions stay
// in the engine; this process only schedules work, tracks progress in memory,
// and serves the local UI.
//
// Run: node admin/server.mjs
// URL: http://127.0.0.1:4310/

import http from 'node:http';
import path from 'node:path';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);

const ADMIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = path.resolve(ADMIN_DIR, '..');
const INDEX_PATH = path.join(ADMIN_DIR, 'index.html');
const GENERATE_PATH = path.join(ADMIN_DIR, 'generate.html');
const ENV_PATH = path.join(ADMIN_DIR, '.env.local');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 4310;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_PROGRESS_LINES = 200;
const GROUPS = ['image', 'audio', 'video', 'model'];
const ENGINE_RELATIVE_PATH = path.join('scripts', 'lib', 'pack.mjs');

const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const DEFAULT_OLLAMA_MODEL = 'qwen3.5:4b';
const DEFAULT_COMFY_URL = 'http://127.0.0.1:8188';

class HttpError extends Error {
  constructor(status, message, code, detail) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code || null;
    this.detail = detail || null;
  }
}

// ---------------------------------------------------------------------------
// Configuration and .env.local parsing
// ---------------------------------------------------------------------------

function parseEnvText(text) {
  const values = {};
  const source = String(text || '').replace(/^\uFEFF/, '');
  for (const rawLine of source.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(' #');
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    values[key] = value;
  }
  return values;
}

async function readEnvFile(filePath) {
  try {
    return parseEnvText(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return {};
    throw new HttpError(500, 'Could not read ' + filePath + ': ' + safeMessage(error));
  }
}

function trimUrl(value) {
  return String(value || '').replace(/\/+$/, '');
}

async function loadConfig(overrides = {}) {
  const envFile =
    overrides.envFile !== undefined
      ? overrides.envFile
      : process.env.ADMIN_ENV_FILE || ENV_PATH;
  const fileEnv = await readEnvFile(envFile);
  const pick = (key) => {
    if (overrides[key] !== undefined) return overrides[key];
    if (process.env[key] !== undefined && process.env[key] !== '') return process.env[key];
    if (fileEnv[key] !== undefined) return fileEnv[key];
    return undefined;
  };

  const root = path.resolve(
    overrides.root !== undefined ? overrides.root : pick('MEESA_ROOT') || DEFAULT_REPO,
  );

  const rawPort = overrides.port !== undefined ? overrides.port : pick('ADMIN_PORT');
  const port =
    rawPort === undefined || rawPort === null || rawPort === ''
      ? DEFAULT_PORT
      : Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new HttpError(500, 'ADMIN_PORT must be an integer from 0 to 65535.');
  }

  const token = String(
    overrides.token !== undefined ? overrides.token : pick('ADMIN_TOKEN') || '',
  ).trim();
  const mock =
    overrides.mock !== undefined
      ? Boolean(overrides.mock)
      : String(pick('MEESA_MOCK') || '') === '1';
  const autoProcessRaw =
    overrides.autoProcess !== undefined ? overrides.autoProcess : pick('AUTO_PROCESS');
  const autoProcess = /^(1|true|yes|on)$/i.test(String(autoProcessRaw || ''));
  const autoProcessIntervalRaw =
    overrides.autoProcessInterval !== undefined
      ? overrides.autoProcessInterval
      : pick('AUTO_PROCESS_INTERVAL');
  const autoProcessInterval = Math.max(
    5,
    Math.min(3600, Number(autoProcessIntervalRaw) > 0 ? Number(autoProcessIntervalRaw) : 30),
  );
  const autoProcess3dRaw =
    overrides.autoProcess3d !== undefined ? overrides.autoProcess3d : pick('AUTO_PROCESS_3D');
  const autoProcess3d =
    autoProcess3dRaw === undefined || autoProcess3dRaw === ''
      ? autoProcess
      : /^(1|true|yes|on)$/i.test(String(autoProcess3dRaw));
  const trustedContributors = String(
    overrides.trustedContributors !== undefined
      ? overrides.trustedContributors
      : pick('TRUSTED_CONTRIBUTORS') || '',
  )
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);

  return {
    root,
    port,
    token,
    mock,
    autoProcess,
    autoProcess3d,
    autoProcessInterval,
    trustedContributors,
    ollamaUrl: trimUrl(
      overrides.ollamaUrl !== undefined ? overrides.ollamaUrl : pick('OLLAMA_URL') || DEFAULT_OLLAMA_URL,
    ),
    model: String(
      overrides.model !== undefined ? overrides.model : pick('OLLAMA_MODEL') || DEFAULT_OLLAMA_MODEL,
    ),
    comfyUrl: trimUrl(
      overrides.comfyUrl !== undefined ? overrides.comfyUrl : pick('COMFYUI_URL') || DEFAULT_COMFY_URL,
    ),
  };
}

function installEngineEnvironment(config) {
  // The engine may read these at module load, before any options reach it.
  const values = {
    MEESA_ROOT: config.root,
    OLLAMA_URL: config.ollamaUrl,
    OLLAMA_MODEL: config.model,
    COMFYUI_URL: config.comfyUrl,
  };
  for (const [key, value] of Object.entries(values)) {
    if (!process.env[key]) process.env[key] = value;
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function safeMessage(error) {
  const message = error && error.message ? error.message : String(error || 'Unknown error');
  return message.replace(/\s+/g, ' ').trim().slice(0, 700);
}

function normalizeQuery(value) {
  const query = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{2,79}$/.test(query)) {
    throw new HttpError(400, 'query must be a word or job key of 3-80 lowercase letters, digits or hyphens.', 'BAD_QUERY');
  }
  return query;
}

function normalizeAssets(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') {
        if (typeof item.id === 'string') return item.id;
        if (typeof item.path === 'string') return item.path;
      }
      return '';
    })
    .filter(Boolean)
    .slice(0, 100);
}

function normalizeRequest(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const query = String(raw.query || '').trim().toLowerCase();
  if (!query) return null;
  const requesters = Array.isArray(raw.requesters)
    ? raw.requesters.map((value) => String(value)).filter(Boolean).slice(0, 100)
    : [];
  const type = raw.type === '3d' ? '3d' : undefined;
  return {
    query,
    ...(type ? { type } : {}),
    ...(raw.topic ? { topic: String(raw.topic) } : {}),
    ...(raw.sourceAsset || raw.source_asset
      ? { sourceAsset: String(raw.sourceAsset || raw.source_asset).toUpperCase() }
      : {}),
    ...(raw.sourceTitle ? { sourceTitle: String(raw.sourceTitle) } : {}),
    ...(raw.title ? { title: String(raw.title) } : {}),
    count: Number.isFinite(Number(raw.count)) ? Math.max(0, Number(raw.count)) : 0,
    requesters,
    first: raw.first ? String(raw.first) : null,
    last: raw.last ? String(raw.last) : null,
    note: raw.note ? String(raw.note) : '',
    status: raw.status ? String(raw.status) : 'open',
    assets: Array.isArray(raw.assets) ? raw.assets.map((value) => String(value)) : [],
  };
}

function validateClientPlan(raw, query, request = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'plan must be a JSON object.', 'BAD_PLAN');
  }
  if (raw.query !== undefined && String(raw.query).toLowerCase() !== query) {
    throw new HttpError(400, 'plan.query does not match the request query.', 'BAD_PLAN');
  }
  let total = 0;
  for (const name of GROUPS) {
    const group = raw[name];
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      throw new HttpError(400, 'plan.' + name + ' is missing.', 'BAD_PLAN');
    }
    const count = Number(group.count);
    if (!Number.isInteger(count) || count < 0 || count > 5) {
      throw new HttpError(400, 'plan.' + name + '.count must be an integer from 0 to 5.', 'BAD_PLAN');
    }
    if (name === 'model') {
      if (group.prompts !== undefined && !Array.isArray(group.prompts)) {
        throw new HttpError(400, 'plan.model.prompts must be an array when present.', 'BAD_PLAN');
      }
    } else if (!Array.isArray(group.prompts) || group.prompts.some((prompt) => typeof prompt !== 'string')) {
      throw new HttpError(400, 'plan.' + name + '.prompts must be an array of strings.', 'BAD_PLAN');
    }
    total += count;
  }
  if (total < 1) {
    throw new HttpError(400, 'The plan must request at least one asset.', 'BAD_PLAN');
  }
  if (request && request.type === '3d') {
    if (raw.type !== '3d') {
      throw new HttpError(400, 'A 3D request needs a 3D plan.', 'BAD_PLAN');
    }
    if (String(raw.sourceAsset || '').toUpperCase() !== request.sourceAsset) {
      throw new HttpError(400, 'plan.sourceAsset must match the requested image.', 'BAD_PLAN');
    }
    if (raw.image.count !== 0 || raw.audio.count !== 0 || raw.video.count !== 0 || raw.model.count !== 1) {
      throw new HttpError(
        400,
        'A 3D job generates exactly one model from the selected image; set image, audio and video counts to 0 and model to 1.',
        'BAD_PLAN',
      );
    }
  }
  return raw;
}

function statusOf(value) {
  const status = String(value || 'open');
  return /^[a-z-]{2,20}$/.test(status) ? status : 'open';
}

function groupCount(value) {
  const count = Number(value);
  if (!Number.isFinite(count)) return 0;
  return Math.max(0, Math.min(5, Math.trunc(count)));
}

// ---------------------------------------------------------------------------
// Mock engine (MEESA_MOCK=1) - deterministic, no network, no writes
// ---------------------------------------------------------------------------

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function titleCase(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function createMockEngine(config) {
  const requests = [
    {
      query: 'treant',
      count: 3,
      requesters: ['MeesaJarJar', 'octocat', 'mossfan'],
      first: '2026-11-19T10:12:00.000Z',
      last: '2026-11-22T00:49:23.323Z',
      note: 'forest boss',
      status: 'open',
      assets: [],
    },
    {
      query: 'mushroom',
      count: 2,
      requesters: ['sporeling', 'MeesaJarJar'],
      first: '2026-11-20T08:30:00.000Z',
      last: '2026-11-21T18:05:00.000Z',
      note: 'small glowing shelf fungus',
      status: 'open',
      assets: [],
    },
    {
      query: 'crystal',
      count: 1,
      requesters: ['shardling'],
      first: '2026-11-18T14:20:00.000Z',
      last: '2026-11-18T14:20:00.000Z',
      note: 'a usable cave crystal cluster',
      status: 'planned',
      assets: [],
    },
    {
      query: 'wisp',
      count: 4,
      requesters: ['glowbug', 'octocat', 'mossfan', 'MeesaJarJar'],
      first: '2026-11-17T09:00:00.000Z',
      last: '2026-11-20T22:10:00.000Z',
      note: 'soft floating light for a swamp',
      status: 'fulfilled',
      assets: ['IMG-CONCEPT-900001', 'SND-SFX-900002'],
    },
    {
      query: 'golem',
      count: 1,
      requesters: ['stonewright'],
      first: '2026-11-16T11:45:00.000Z',
      last: '2026-11-16T11:45:00.000Z',
      note: 'mossy stone guardian',
      status: 'rejected',
      assets: [],
    },
  ];

  const repo = { dirty: false, commit: '9f1c2ab77d1e' };

  function find(query) {
    return requests.find((request) => request.query === query) || null;
  }

  function makePlan(query) {
    const label = titleCase(query);
    const baseTags = ['subject:request/' + query, 'style:stylized', 'engine:any'];
    return {
      query,
      family: query,
      image: {
        count: 1,
        prompts: [
          'game concept art of a ' +
            query +
            ', single subject, full body, centered, neutral dark studio background, clean silhouette, no text',
        ],
        negative: 'text, watermark, blurry, multiple subjects, frame, human',
        title: label + ' Concept',
        summary:
          'A single game-ready ' +
          query +
          ' concept on a neutral studio background. Use it as a first-pass prop, creature, or environment reference.',
        tags: [...baseTags, 'use:concept-art', 'format:png'],
        keywords: [query, 'concept', 'game asset'],
      },
      audio: {
        count: 1,
        prompts: [
          'a natural ' + query + ' sound effect, close perspective, single event, dry, no music, no reverb',
        ],
        negative: 'music, loop, noise, distortion',
        title: label + ' Sound',
        summary:
          'A four-second one-shot sound effect for a ' +
          query +
          '. Use it as a first-pass cue and trim it for the final mix.',
        tags: [...baseTags, 'use:sfx', 'format:mp3'],
        keywords: [query, 'sfx', 'sound'],
      },
      video: {
        count: 0,
        prompts: [],
        negative: 'text, watermark, camera shake',
        title: label + ' Loop',
        summary: 'Reserved for a short looping animation of the ' + query + '.',
        tags: [...baseTags, 'use:animation', 'format:mp4'],
        keywords: [query, 'loop', 'animation'],
      },
      model: {
        count: 0,
        prompts: [],
        negative: '',
        title: label + ' Model',
        summary: 'Reserved for a low-poly game-ready model of the ' + query + '.',
        tags: [...baseTags, 'use:prop', 'format:glb'],
        keywords: [query, 'model', 'prop'],
      },
    };
  }

  return {
    repo() {
      return { dirty: repo.dirty, commit: repo.commit };
    },
    async health() {
      return {
        ollama: { ok: true, model: config.model },
        comfy: { ok: true },
      };
    },
    async readRequests() {
      return {
        requests: requests.map((request) => ({
          ...request,
          requesters: [...request.requesters],
          assets: [...request.assets],
        })),
        status: 'ok',
      };
    },
    async planPack(query) {
      await delay(120);
      return makePlan(query);
    },
    async generatePack(plan, opts = {}) {
      const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
      const query = String((plan && plan.query) || 'pack');
      const produced = [];
      for (const name of GROUPS) {
        const count = groupCount(plan && plan[name] ? plan[name].count : 0);
        for (let index = 1; index <= count; index += 1) {
          onProgress(name, 'Generated ' + name + ' ' + index + ' of ' + count + ' for "' + query + '".', {
            index,
            total: count,
          });
          produced.push('MOCK-' + name.toUpperCase() + '-' + String(900100 + produced.length));
          await delay(420);
        }
      }
      onProgress('ingest', 'Copying the generated files into the library bundles.', {});
      await delay(320);
      onProgress('build', 'Refreshing the catalog, search index, and gallery.', {});
      await delay(360);
      const request = find(query);
      if (request) {
        request.status = 'fulfilled';
        request.assets = produced.map((id) => id);
      }
      repo.dirty = true;
      onProgress('done', 'Generated ' + produced.length + ' asset(s).', { assets: produced.length });
      return { assets: produced, status: 'fulfilled' };
    },
    async publishPack(query) {
      await delay(180);
      const request = find(query);
      if (!request || request.status !== 'fulfilled') {
        throw new Error('Only a fulfilled request can be published.');
      }
      repo.dirty = false;
      repo.commit = 'a1b2c3d4e5f6';
      return { commit: repo.commit };
    },
    async rejectRequest(query, reason) {
      await delay(100);
      const request = find(query);
      if (!request) throw new Error('Request not found: ' + query);
      request.status = 'rejected';
      request.reason = String(reason || '');
      return { ok: true };
    },
  };
}

// ---------------------------------------------------------------------------
// Live engine loader
// ---------------------------------------------------------------------------

function createEngineLoader(config) {
  let loaded = null;
  let lastError = '';
  let lastAttempt = 0;
  let generation = null;
  let generationError = '';

  async function getEngine() {
    if (config.mock) return null;
    if (loaded) return loaded;
    const now = Date.now();
    if (now - lastAttempt < 1500) return null;
    lastAttempt = now;

    const enginePath = path.join(config.root, ENGINE_RELATIVE_PATH);
    try {
      const info = await stat(enginePath);
      if (!info.isFile()) throw new Error('not a file');
    } catch (error) {
      lastError = 'scripts/lib/pack.mjs was not found under ' + config.root;
      return null;
    }

    try {
      const moduleUrl = pathToFileURL(enginePath).href + '?v=' + now;
      const imported = await import(moduleUrl);
      for (const name of ['planPack', 'generatePack', 'publishPack', 'rejectRequest', 'readRequests']) {
        if (typeof imported[name] !== 'function') {
          throw new Error('scripts/lib/pack.mjs does not export ' + name + '()');
        }
      }
      loaded = imported;
      lastError = '';
      return loaded;
    } catch (error) {
      lastError = safeMessage(error);
      return null;
    }
  }

  async function getGeneration() {
    if (config.mock) return null;
    if (generation) return generation;
    const file = path.join(config.root, 'scripts/lib/generation.mjs');
    try {
      const info = await stat(file);
      if (!info.isFile()) throw new Error('not a file');
      const moduleUrl = pathToFileURL(file).href + '?v=' + Date.now();
      const imported = await import(moduleUrl);
      for (const name of ['generateJob', 'readGenerationRequests', 'readGenerationStatus', 'rejectGeneration', 'publishGeneration', 'GENERATION_MODES']) {
        if (imported[name] === undefined) throw new Error('scripts/lib/generation.mjs does not export ' + name);
      }
      generation = imported;
      generationError = '';
      return generation;
    } catch (error) {
      generationError = safeMessage(error);
      return null;
    }
  }

  return {
    getEngine,
    getGeneration,
    getError: () => lastError,
    getGenerationError: () => generationError,
  };
}

// ---------------------------------------------------------------------------
// Server runtime
// ---------------------------------------------------------------------------

function createRuntime(config) {
  const mock = config.mock ? createMockEngine(config) : null;
  const engineLoader = createEngineLoader(config);
  const jobs = new Map();
  const queryJobs = new Map();
  const overrides = new Map();
  const publishing = new Set();
  let autoPublishChain = Promise.resolve();
  let autoWorkerBusy = false;
  const autoState = {
    enabled: Boolean(config.autoProcess && !config.mock),
    interval: config.autoProcessInterval,
    process3d: Boolean(config.autoProcess3d && !config.mock),
    lastTick: null,
    lastSync: null,
    lastJob: null,
    lastError: '',
    lastJobFinishedAt: null,
    embedding: false,
    lastEmbedAt: null,
    embedError: '',
  };
  let gitCache = { at: 0, value: { dirty: false, commit: null } };

  async function getEngine() {
    if (mock) return mock;
    return engineLoader.getEngine();
  }

  async function requireEngine() {
    const engine = await getEngine();
    if (!engine) {
      const reason = config.mock
        ? 'The mock engine failed to load.'
        : engineLoader.getError() || 'scripts/lib/pack.mjs is missing or failed to load.';
      throw new HttpError(
        503,
        'Engine not ready. ' + reason,
        'ENGINE_NOT_READY',
        engineLoader.getError() || null,
      );
    }
    return engine;
  }

  function engineOptions(extra = {}) {
    return {
      repo: config.root,
      root: config.root,
      ollamaUrl: config.ollamaUrl,
      model: config.model,
      comfyUrl: config.comfyUrl,
      ...extra,
    };
  }

  async function checkHealth() {
    if (mock) return mock.health();
    const probe = async (url) => {
      try {
        const response = await fetch(url, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(1200),
        });
        await response.text().catch(() => '');
        return response.ok;
      } catch {
        return false;
      }
    };
    const [ollamaOk, comfyOk] = await Promise.all([
      probe(config.ollamaUrl + '/api/tags'),
      probe(config.comfyUrl + '/system_stats'),
    ]);
    return {
      ollama: { ok: ollamaOk, model: config.model },
      comfy: { ok: comfyOk },
    };
  }

  function invalidateGitCache() {
    gitCache = { at: 0, value: gitCache.value };
  }

  async function getGitInfo() {
    if (mock) return mock.repo();
    const now = Date.now();
    if (now - gitCache.at < 1200) return gitCache.value;
    let value = { dirty: false, commit: null };
    try {
      const options = {
        cwd: config.root,
        timeout: 5000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      };
      const [statusResult, headResult] = await Promise.all([
        execFileAsync('git', ['status', '--porcelain'], options),
        execFileAsync('git', ['rev-parse', '--short', 'HEAD'], options),
      ]);
      value = {
        dirty: String(statusResult.stdout || '').trim().length > 0,
        commit: String(headResult.stdout || '').trim() || null,
      };
    } catch {
      value = { dirty: false, commit: null };
    }
    gitCache = { at: now, value };
    return value;
  }

  async function readStatusDocument() {
    if (mock) return { requests: {} };
    try {
      const text = await readFile(
        path.join(config.root, 'catalog', 'asset-requests-status.json'),
        'utf8',
      );
      const document = JSON.parse(text.replace(/^\uFEFF/, ''));
      return document && typeof document === 'object' ? document : { requests: {} };
    } catch {
      return { requests: {} };
    }
  }

  let catalogCache = { at: 0, entries: new Map() };

  async function catalogEntries() {
    const now = Date.now();
    if (now - catalogCache.at < 2000) return catalogCache.entries;
    const entries = new Map();
    for (const name of ['index.jsonl', 'community.jsonl']) {
      try {
        const text = await readFile(path.join(config.root, 'catalog', name), 'utf8');
        for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const entry = JSON.parse(line);
            if (entry && entry.id) entries.set(String(entry.id).toUpperCase(), entry);
          } catch {
            // A malformed catalog line is check-library's problem.
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    catalogCache = { at: now, entries };
    return entries;
  }

  async function decorateRequests(requests) {
    const entries = await catalogEntries();
    return requests.map((request) => {
      if (request.type !== '3d' || !request.sourceAsset) return request;
      const entry = entries.get(String(request.sourceAsset).toUpperCase());
      const sourceTitle = entry && entry.title ? String(entry.title) : request.sourceAsset;
      return {
        ...request,
        title: request.title || sourceTitle + ' - 3D splat',
        sourceTitle,
        sourcePreview: '/asset-preview?id=' + encodeURIComponent(request.sourceAsset),
        sourceHref: '/gallery/#asset=' + encodeURIComponent(request.sourceAsset),
      };
    });
  }

  function persistedStatus(value) {
    const status = String(value || '').toLowerCase();
    if (
      status === 'fulfilled' ||
      status === 'rejected' ||
      status === 'planned' ||
      status === 'failed'
    ) {
      return status;
    }
    // "generating" left in the status file is from a previous process. Live
    // work is represented by an in-memory override instead.
    return 'open';
  }

  function mergeStatusEntryIntoRequest(request, entry) {
    if (!entry || typeof entry !== 'object') return request;
    const assets = Array.isArray(entry.assets)
      ? entry.assets.map((value) => String(value))
      : request.assets;
    const status = persistedStatus(entry.status);
    const statusAt = Date.parse(entry.at);
    const lastAt = Date.parse(request.last);
    const reRequested =
      (status === 'rejected' || status === 'failed') &&
      Number.isFinite(statusAt) &&
      Number.isFinite(lastAt) &&
      lastAt > statusAt;
    return {
      ...request,
      status: reRequested ? 'open' : status,
      reRequested,
      assets,
    };
  }

  function aggregateRawRequests(records, statusDocument) {
    const statusRequests =
      statusDocument && statusDocument.requests && typeof statusDocument.requests === 'object'
        ? statusDocument.requests
        : {};
    const groups = new Map();
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      const topic = String(record.query || '').trim().toLowerCase();
      if (!topic) continue;
      const is3d = record.type === '3d' && record.source_asset;
      const sourceAsset = is3d ? String(record.source_asset).trim().toUpperCase() : '';
      const key = is3d ? '3d-' + sourceAsset.toLowerCase() : topic;
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          query: key,
          topic: is3d ? topic : null,
          type: is3d ? '3d' : null,
          sourceAsset: is3d ? sourceAsset : null,
          count: 0,
          requesters: [],
          first: null,
          last: null,
          note: '',
          noteAt: '',
          status: 'open',
          assets: [],
        };
        groups.set(key, group);
      }
      group.count += 1;
      const requester = String(record.requested_by || '').trim();
      if (requester && group.requesters.indexOf(requester) < 0) group.requesters.push(requester);
      const at = String(record.requested_at || '').trim();
      if (at) {
        if (!group.first || at < group.first) group.first = at;
        if (!group.last || at > group.last) group.last = at;
      }
      const note = String(record.note || '').trim();
      if (note && (!group.noteAt || at >= group.noteAt)) {
        group.note = note;
        group.noteAt = at;
      }
    }
    return [...groups.values()].map((group) => {
      const entry = statusRequests[group.key];
      const normalized = mergeStatusEntryIntoRequest(
        {
          query: group.key,
          ...(group.type
            ? { type: group.type, topic: group.topic, sourceAsset: group.sourceAsset }
            : {}),
          count: group.count,
          requesters: group.requesters,
          first: group.first,
          last: group.last,
          note: group.note,
          status: 'open',
          assets: [],
        },
        entry,
      );
      return normalized;
    });
  }

  async function readBaseRequests() {
    const engine = await getEngine();
    if (!engine) return [];
    let data;
    try {
      data = await engine.readRequests(config.root);
    } catch (error) {
      throw new HttpError(502, 'Reading the request queue failed: ' + safeMessage(error), 'READ_FAILED');
    }

    if (Array.isArray(data)) {
      const raw = data.filter((record) => record && typeof record === 'object');
      const looksAggregated = raw.some(
        (record) =>
          !record.requested_at &&
          !record.requested_by &&
          (record.count !== undefined || Array.isArray(record.requesters)),
      );
      if (looksAggregated) {
        const statusDocument = await readStatusDocument();
        const statusRequests =
          statusDocument && statusDocument.requests && typeof statusDocument.requests === 'object'
            ? statusDocument.requests
            : {};
        return raw
          .map(normalizeRequest)
          .filter(Boolean)
          .map((request) => mergeStatusEntryIntoRequest(request, statusRequests[request.query]));
      }
      return aggregateRawRequests(raw, await readStatusDocument());
    }

    const list = data && Array.isArray(data.requests) ? data.requests : [];
    if (!list.length) return [];
    const normalized = list.map(normalizeRequest).filter(Boolean);
    const hasStatuses = normalized.some((request) => request.status !== 'open' || request.assets.length > 0);
    if (hasStatuses) return normalized;
    const statusDocument = data && data.status && typeof data.status === 'object' ? data.status : null;
    const source = statusDocument || (await readStatusDocument());
    const statusRequests = source && source.requests && typeof source.requests === 'object' ? source.requests : {};
    return normalized.map((request) => mergeStatusEntryIntoRequest(request, statusRequests[request.query]));
  }

  function applyOverride(request) {
    const override = overrides.get(request.query);
    if (!override) return request;
    return {
      ...request,
      status: statusOf(override.status || request.status),
      assets: Array.isArray(override.assets) ? override.assets : request.assets,
      ...(override.jobId ? { jobId: override.jobId } : {}),
    };
  }

  async function listRequests() {
    const base = await readBaseRequests();
    const decorated = await decorateRequests(base);
    return decorated.map(applyOverride);
  }

  async function findRequest(query) {
    const requests = await listRequests();
    return requests.find((request) => request.query === query) || null;
  }

  async function requireGeneration() {
    const generation = await engineLoader.getGeneration();
    if (!generation) {
      throw new HttpError(
        503,
        'Generation engine not ready. ' + (engineLoader.getGenerationError() || 'scripts/lib/generation.mjs is missing or failed to load.'),
        'GENERATION_NOT_READY',
      );
    }
    return generation;
  }

  async function generationState() {
    const generation = await requireGeneration();
    const requests = generation.readGenerationRequests(config.root);
    const document = generation.readGenerationStatus(config.root);
    const statuses = document && document.requests && typeof document.requests === 'object' ? document.requests : {};
    const entries = await catalogEntries();
    const sources = [...entries.values()]
      .filter((entry) => !String(entry.id).startsWith("COM-"))
      .map((entry) => ({
        id: entry.id,
        title: entry.title,
        kind: entry.kind,
        role: entry.role,
        tags: Array.isArray(entry.tags) ? entry.tags : [],
        preview: "/asset-preview?id=" + encodeURIComponent(entry.id),
      }))
      .sort((a, b) => String(a.title || "").localeCompare(String(b.title || "")));
    const images = sources
      .filter((entry) => entry.kind === "image")
      .map((entry) => ({ id: entry.id, title: entry.title, preview: entry.preview }));
    return {
      modes: generation.GENERATION_MODES,
      images,
      sources,
      updated: document.updated || null,
      auto: { ...autoState, trusted: [...config.trustedContributors] },
      requests: requests
        .map((job) => {
          const status = statuses[job.id] || { status: 'open' };
          const assetIds = Array.isArray(status.assets) ? status.assets : [];
          return {
            ...job,
            runtimeJobId: queryJobs.get(job.id) || null,
            status: {
              ...status,
              assetDetails: assetIds.map((id) => {
                const entry = entries.get(String(id).toUpperCase());
                return {
                  id,
                  title: entry && entry.title ? String(entry.title) : id,
                  kind: entry && entry.kind ? String(entry.kind) : '',
                  preview: '/asset-preview?id=' + encodeURIComponent(id),
                };
              }),
            },
            sources: (Array.isArray(job.sources) ? job.sources : []).map((id) => {
              const entry = entries.get(String(id).toUpperCase());
              return {
                id,
                title: entry?.title || id,
                preview: '/asset-preview?id=' + encodeURIComponent(id),
              };
            }),
          };
        })
        .sort((a, b) => String(b.requested_at || '').localeCompare(String(a.requested_at || ''))),
    };
  }

  async function autoPublishGenerated(runtimeJob, job, generation) {
    if (
      job.source !== 'create-page' &&
      job.source !== 'anonymous-local' &&
      job.source !== 'asset-request'
    ) {
      return;
    }
    pushProgress(runtimeJob, 'publish', 'Auto-publishing generation...');
    const run = async () => {
      const result = await generation.publishGeneration(config.root, job.id, {
        message: 'Add generation ' + job.id,
      });
      const commit = result && typeof result.commit === 'string' ? result.commit.trim() : '';
      runtimeJob.publish = { ok: true, commit };
      pushProgress(
        runtimeJob,
        'publish',
        commit ? 'Published ' + commit.slice(0, 12) + '.' : 'Published.',
      );
      invalidateGitCache();
    };
    autoPublishChain = autoPublishChain.then(run, run);
    await autoPublishChain.catch((error) => {
      runtimeJob.publish = { ok: false, error: safeMessage(error) };
      pushProgress(runtimeJob, 'publish', 'Auto-publish failed: ' + safeMessage(error));
    });
  }

  async function runGenerationJob(runtimeJob, job, generation) {
    try {
      const result = await generation.generateJob(job, {
        ...engineOptions(),
        deferEmbed: Boolean(runtimeJob.auto),
        onProgress(...args) {
          let stage = 'progress';
          let message = '';
          if (args.length === 1 && args[0] && typeof args[0] === 'object') {
            stage = args[0].stage;
            message = args[0].message;
          } else {
            stage = args[0];
            message = args[1];
          }
          pushProgress(runtimeJob, stage, message);
        },
      });
      const assets = normalizeAssets(result && result.assets);
      runtimeJob.assets = assets;
      runtimeJob.state = 'fulfilled';
      runtimeJob.finishedAt = new Date().toISOString();
      pushProgress(runtimeJob, 'done', 'Generation finished with ' + assets.length + ' asset(s).');
      if (job.assetRequestKey) {
        try {
          await markAssetRequestStatus(job.assetRequestKey, {
            status: 'fulfilled',
            query: job.assetRequestKey,
            assets,
          });
          pushProgress(runtimeJob, 'status', 'Marked the 3D request fulfilled.');
        } catch (statusError) {
          pushProgress(runtimeJob, 'status', 'Could not mark the 3D request fulfilled: ' + safeMessage(statusError));
        }
      }
      await autoPublishGenerated(runtimeJob, job, generation);
    } catch (error) {
      runtimeJob.state = 'failed';
      runtimeJob.error = safeMessage(error) + (error && error.stage ? ' (stage: ' + error.stage + ')' : '');
      runtimeJob.finishedAt = new Date().toISOString();
      pushProgress(runtimeJob, (error && error.stage) || 'error', runtimeJob.error);
      if (job.assetRequestKey) {
        try {
          await markAssetRequestStatus(job.assetRequestKey, {
            status: 'failed',
            query: job.assetRequestKey,
            error: runtimeJob.error,
            stage: (error && error.stage) || 'generation',
          });
        } catch (statusError) {
          pushProgress(runtimeJob, 'status', 'Could not mark the 3D request failed: ' + safeMessage(statusError));
        }
      }
      if (runtimeJob.auto && config.autoProcess && !config.mock) {
        try {
          await commitFailedStatus(job.id);
        } catch (commitError) {
          pushProgress(runtimeJob, 'status', 'Could not record the failure: ' + safeMessage(commitError));
        }
      }
    } finally {
      if (queryJobs.get(job.id) === runtimeJob.id) queryJobs.delete(job.id);
      // Auto jobs normally wait for the next 30 s interval, which leaves
      // ComfyUI idle while fast jobs finish. Chain the next queued job as soon
      // as this one has finished generating and publishing.
      if (runtimeJob.auto && config.autoProcess && !config.mock) {
        autoState.lastJobFinishedAt = new Date().toISOString();
        setTimeout(() => {
          autoWorkerTick();
        }, 250);
      }
    }
  }

  async function startGenerationJob(job, options = {}) {
    const activeId = queryJobs.get(job.id);
    if (isRunning(activeId ? jobs.get(activeId) : null)) {
      throw new HttpError(409, 'A generation job is already running for ' + job.id + '.', 'GENERATION_ACTIVE');
    }
    const generation = await requireGeneration();
    const id = 'job-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 8);
    const runtimeJob = {
      id,
      query: job.id,
      state: 'generating',
      auto: Boolean(options.auto),
      progress: [],
      error: null,
      assets: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    jobs.set(id, runtimeJob);
    queryJobs.set(job.id, id);
    pushProgress(runtimeJob, 'queued', 'Generation job queued for ' + job.id + '.');
    setTimeout(() => {
      runGenerationJob(runtimeJob, job, generation);
    }, 20);
    return runtimeJob;
  }

  function trustedContributor(job) {
    const login = String(job.requested_by || '').trim().toLowerCase();
    if (!login) return false;
    if (!config.trustedContributors.length) return true;
    return config.trustedContributors.includes(login);
  }

  function autoProcessJob(job) {
    if (!job) return false;
    if (job.source === 'anonymous-local') return true;
    if (job.source !== 'create-page') return false;
    return trustedContributor(job);
  }

  function isOpenJob(job, statuses) {
    const current = statuses[job.id] && statuses[job.id].status;
    return !current || current === 'open';
  }

  function assetRequestStatusPath() {
    return path.join(config.root, 'catalog', 'asset-requests-status.json');
  }

  async function readAssetRequestStatusDocument() {
    try {
      const text = await readFile(assetRequestStatusPath(), 'utf8');
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
      return {
        version: parsed.version || 1,
        updated: parsed.updated,
        requests:
          parsed.requests && typeof parsed.requests === 'object' ? parsed.requests : {},
      };
    } catch (error) {
      return { version: 1, requests: {} };
    }
  }

  async function writeAssetRequestStatusDocument(document) {
    document.version = document.version || 1;
    document.updated = new Date().toISOString();
    await writeFile(
      assetRequestStatusPath(),
      JSON.stringify(document, null, 2) + '\n',
      'utf8',
    );
    invalidateGitCache();
  }

  async function markAssetRequestStatus(key, entry) {
    const document = await readAssetRequestStatusDocument();
    const previous = document.requests[key];
    const next = {
      ...(previous && typeof previous === 'object' ? previous : {}),
      ...entry,
      at: new Date().toISOString(),
      prototype: true,
    };
    if (next.status === 'fulfilled') {
      delete next.stage;
      delete next.error;
      delete next.reason;
    }
    document.requests[key] = next;
    await writeAssetRequestStatusDocument(document);
    return next;
  }

  async function readAssetRequestRecords() {
    const file = path.join(config.root, 'catalog', 'asset-requests.jsonl');
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      return [];
    }
    const records = [];
    for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (!record || record.type !== '3d' || !record.source_asset) continue;
        records.push({
          sourceAsset: String(record.source_asset).trim().toUpperCase(),
          requested_at: String(record.requested_at || ''),
          requested_by: String(record.requested_by || '').trim(),
          note: String(record.note || '').trim(),
        });
      } catch (error) {
        // A malformed queue line cannot become a 3D job.
      }
    }
    return records;
  }

  async function nextAssetRequestCandidate() {
    if (!config.autoProcess3d) return null;
    const records = await readAssetRequestRecords();
    if (!records.length) return null;
    const document = await readAssetRequestStatusDocument();
    const groups = new Map();
    for (const record of records) {
      const group = groups.get(record.sourceAsset) || {
        sourceAsset: record.sourceAsset,
        first: null,
        latest: null,
      };
      if (!group.first || record.requested_at < group.first.requested_at) {
        group.first = record;
      }
      if (!group.latest || record.requested_at >= group.latest.requested_at) {
        group.latest = record;
      }
      groups.set(record.sourceAsset, group);
    }
    const candidates = [];
    for (const group of groups.values()) {
      const key = '3d-' + group.sourceAsset.toLowerCase();
      const status = document.requests[key];
      const statusName =
        status && typeof status.status === 'string'
          ? status.status.trim().toLowerCase()
          : '';
      const statusAt = status ? Date.parse(status.at) : Number.NaN;
      const latestAt = Date.parse(group.latest.requested_at);
      const reRequested =
        (statusName === 'rejected' || statusName === 'failed') &&
        Number.isFinite(statusAt) &&
        Number.isFinite(latestAt) &&
        latestAt > statusAt;
      const open = !statusName || statusName === 'open' || reRequested;
      if (!open) continue;
      if (!trustedContributor({ requested_by: group.latest.requested_by })) continue;
      candidates.push({ ...group, key });
    }
    candidates.sort((a, b) => {
      const aFirst = Date.parse(a.first.requested_at) || 0;
      const bFirst = Date.parse(b.first.requested_at) || 0;
      return aFirst - bFirst;
    });
    return candidates[0] || null;
  }

  async function startAssetRequestGeneration(candidate, generation) {
    const safeAsset = candidate.sourceAsset.replace(/[^A-Za-z0-9-]/g, '-');
    const id = '3D-' + safeAsset + '-' + Date.now().toString(36).toUpperCase();
    const job = {
      id,
      mode: '3d',
      prompt: '',
      sources: [candidate.sourceAsset],
      settings: {},
      note: candidate.latest.note || '',
      requested_at: new Date().toISOString(),
      requested_by: candidate.latest.requested_by || 'anonymous',
      source: 'asset-request',
      assetRequestKey: candidate.key,
    };
    await markAssetRequestStatus(candidate.key, {
      status: 'generating',
      query: candidate.key,
      stage: 'queued',
    });
    autoState.lastJob = {
      id,
      requested_by: job.requested_by,
      source: 'asset-request',
      at: new Date().toISOString(),
    };
    console.log(
      '[auto] queued 3D splat ' + candidate.sourceAsset + ' by @' + job.requested_by,
    );
    try {
      await startGenerationJob(job, { auto: true });
    } catch (error) {
      await markAssetRequestStatus(candidate.key, {
        status: 'failed',
        query: candidate.key,
        error: safeMessage(error),
        stage: 'queued',
      });
      throw error;
    }
  }

  async function syncForWorker(allowDirtyRequests) {
    const gitOptions = {
      cwd: config.root,
      timeout: 30000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    };
    const status = await execFileAsync('git', ['status', '--porcelain'], gitOptions);
    const dirty = String(status.stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean);
    if (dirty.length) {
      const onlyRequestFile = dirty.every((line) => {
        const raw = line.slice(3).trim();
        const target = raw.includes(' -> ') ? raw.split(' -> ').pop() : raw;
        return target.replace(/\\/g, '/') === 'catalog/generation-requests.jsonl';
      });
      if (!allowDirtyRequests || !onlyRequestFile) {
        throw new Error('working tree has uncommitted changes');
      }
      autoState.lastSync = new Date().toISOString();
      return;
    }
    await execFileAsync('git', ['pull', '--ff-only', 'origin', 'main'], gitOptions);
    autoState.lastSync = new Date().toISOString();
    invalidateGitCache();
  }

  async function embeddingsStale() {
    let manifest;
    try {
      manifest = JSON.parse(await readFile(path.join(config.root, 'catalog', 'embeddings.json'), 'utf8'));
    } catch (error) {
      return true;
    }
    const known = new Set(Object.keys((manifest && manifest.assets) || {}));
    for (const name of ['index.jsonl', 'community.jsonl']) {
      let text = '';
      try {
        text = await readFile(path.join(config.root, 'catalog', name), 'utf8');
      } catch (error) {
        continue;
      }
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (entry && entry.id && !known.has(String(entry.id))) return true;
        } catch (error) {
          // A malformed catalog line is check-library's problem.
        }
      }
    }
    return false;
  }

  async function finalizeEmbeddings() {
    autoState.embedding = true;
    autoState.embedError = '';
    const python = process.env.PYTHON || 'D:\\ComfyUIPortable\\python_embeded\\python.exe';
    const runOptions = {
      cwd: config.root,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    };
    const paths = [
      'catalog/embeddings-clip.bin',
      'catalog/embeddings-clap.bin',
      'catalog/embeddings.json',
      'catalog/concepts.json',
      'catalog/search-index.json',
      'gallery/index.html',
      'scripts/concepts.json',
    ];
    try {
      await execFileAsync(python, [path.join(config.root, 'scripts', 'embed.py'), '--root', config.root], {
        ...runOptions,
        timeout: 600000,
      });
      await execFileAsync(process.execPath, [path.join(config.root, 'scripts', 'build-search-index.mjs'), '--root', config.root], {
        ...runOptions,
        timeout: 180000,
      });
      await execFileAsync(process.execPath, [path.join(config.root, 'scripts', 'build-gallery.mjs'), '--root', config.root], {
        ...runOptions,
        timeout: 180000,
      });
      await execFileAsync(process.execPath, [path.join(config.root, 'scripts', 'check-library.mjs')], {
        ...runOptions,
        timeout: 180000,
      });
      await execFileAsync('git', ['add', ...paths], { ...runOptions, timeout: 120000 });
      const staged = await execFileAsync('git', ['diff', '--cached', '--name-only'], { ...runOptions, timeout: 120000 });
      if (String(staged.stdout || '').trim()) {
        await execFileAsync('git', ['commit', '-m', 'Refresh search embeddings'], { ...runOptions, timeout: 120000 });
        await execFileAsync('git', ['push', 'origin', 'main'], { ...runOptions, timeout: 300000 });
        invalidateGitCache();
      }
      autoState.lastEmbedAt = new Date().toISOString();
      console.log('[auto] search embeddings refreshed');
    } catch (error) {
      autoState.embedError = safeMessage(error);
      console.error('[auto] embedding refresh failed: ' + autoState.embedError);
      try {
        await execFileAsync('git', ['checkout', '--', ...paths], { ...runOptions, timeout: 120000 });
      } catch (restoreError) {
        // Keep the original failure; the next tick will report a dirty tree.
      }
    } finally {
      autoState.embedding = false;
    }
  }

  async function commitFailedStatus(id) {
    const options = {
      cwd: config.root,
      timeout: 120000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    };
    await execFileAsync(
      'git',
      ['add', 'catalog/generation-status.json', 'catalog/asset-requests-status.json'],
      options,
    );
    const staged = await execFileAsync('git', ['diff', '--cached', '--name-only'], options);
    if (!String(staged.stdout || '').trim()) return;
    await execFileAsync('git', ['commit', '-m', 'Record failed generation ' + id], options);
    try {
      await execFileAsync('git', ['push', 'origin', 'main'], options);
    } catch (error) {
      await execFileAsync('git', ['pull', '--rebase', 'origin', 'main'], options);
      await execFileAsync('git', ['push', 'origin', 'main'], options);
    }
    invalidateGitCache();
  }

  async function autoWorkerTick() {
    if (!config.autoProcess || config.mock || autoWorkerBusy) return;
    if ([...jobs.values()].some(isRunning)) return;
    autoWorkerBusy = true;
    autoState.lastTick = new Date().toISOString();
    try {
      const generation = await requireGeneration();
      let requests = generation.readGenerationRequests(config.root);
      let statuses = generation.readGenerationStatus(config.root).requests || {};
      const hasOpenAnonymous = requests.some(
        (job) => job.source === 'anonymous-local' && isOpenJob(job, statuses),
      );
      await syncForWorker(hasOpenAnonymous);
      requests = generation.readGenerationRequests(config.root);
      statuses = generation.readGenerationStatus(config.root).requests || {};
      const open = requests.filter((job) => autoProcessJob(job) && isOpenJob(job, statuses));
      const candidate = open.find((job) => job.source === 'anonymous-local') || open[0];
      if (!candidate) {
        if (config.autoProcess3d) {
          const splat = await nextAssetRequestCandidate();
          if (splat) {
            const health = await checkHealth();
            if (!health.comfy.ok) {
              autoState.lastError = 'ComfyUI is offline; leaving the 3D queue open.';
              return;
            }
            await startAssetRequestGeneration(splat, generation);
            autoState.lastError = '';
            return;
          }
        }
        // Assets published by auto jobs defer embed.py. Refresh once the queue
        // has been idle briefly, so a burst of generations is not interrupted.
        const idleSince = autoState.lastJobFinishedAt ? Date.parse(autoState.lastJobFinishedAt) : 0;
        if (idleSince && Date.now() - idleSince < 4000) {
          setTimeout(() => {
            autoWorkerTick();
          }, 1000);
          autoState.lastError = '';
          return;
        }
        if (!autoState.embedding && (await embeddingsStale())) {
          await finalizeEmbeddings();
          setTimeout(() => {
            autoWorkerTick();
          }, 250);
          autoState.lastError = autoState.embedError;
          return;
        }
        autoState.lastError = '';
        return;
      }
      const health = await checkHealth();
      if (!health.comfy.ok) {
        autoState.lastError = 'ComfyUI is offline; leaving jobs queued.';
        return;
      }
      autoState.lastJob = {
        id: candidate.id,
        requested_by: candidate.requested_by,
        source: candidate.source,
        at: new Date().toISOString(),
      };
      console.log(
        '[auto] queued ' + candidate.id + ' by @' + candidate.requested_by + ' (' + candidate.mode + ')',
      );
      await startGenerationJob(candidate, { auto: true });
      autoState.lastError = '';
    } catch (error) {
      autoState.lastError = safeMessage(error);
      console.error('[auto] ' + autoState.lastError);
    } finally {
      autoWorkerBusy = false;
    }
  }

  async function buildState() {
    const engine = await getEngine();
    let requests = [];
    let readError = null;
    if (engine) {
      try {
        requests = await listRequests();
      } catch (error) {
        readError = safeMessage(error);
      }
    } else {
      readError = engineLoader.getError() || null;
    }
    const [health, repo] = await Promise.all([checkHealth(), getGitInfo()]);
    const state = {
      requests,
      health,
      engineReady: Boolean(engine),
      tokenRequired: Boolean(config.token),
      repo,
    };
    if (readError) state.engineError = readError;
    return state;
  }

  function jobView(job) {
    return {
      id: job.id,
      query: job.query,
      state: job.state,
      progress: job.progress.map((line) => ({ ...line })),
      error: job.error,
      assets: [...job.assets],
      publish: job.publish || null,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    };
  }

  function pushProgress(job, stage, message) {
    job.progress.push({
      at: new Date().toISOString(),
      stage: String(stage || 'progress').slice(0, 60),
      message: String(message || '').slice(0, 2000),
    });
    while (job.progress.length > MAX_PROGRESS_LINES) job.progress.shift();
  }

  function isRunning(job) {
    return job && (job.state === 'generating' || job.state === 'queued');
  }

  async function runGeneration(job, plan, engine) {
    try {
      const result = await engine.generatePack(plan, {
        ...engineOptions(),
        onProgress(...args) {
          // The shipped engine emits one event object. The published contract
          // allows (stage, message, data). Accept both shapes.
          let stage = 'progress';
          let message = '';
          if (args.length === 1 && args[0] && typeof args[0] === 'object') {
            stage = args[0].stage;
            message = args[0].message;
          } else {
            stage = args[0];
            message = args[1];
          }
          pushProgress(job, stage, message);
        },
      });
      const assets = normalizeAssets(result && result.assets);
      const rawStatus = result && result.status;
      const failed =
        rawStatus === 'failed' ||
        (rawStatus && typeof rawStatus === 'object' && rawStatus.status === 'failed');
      job.assets = assets;
      job.state = failed ? 'failed' : 'fulfilled';
      job.finishedAt = new Date().toISOString();
      if (job.state === 'fulfilled') {
        pushProgress(job, 'done', 'Generation finished with ' + assets.length + ' asset(s).');
        overrides.set(job.query, {
          status: 'fulfilled',
          assets,
          jobId: job.id,
        });
      } else {
        job.error = 'The engine reported a failed generation.';
        pushProgress(job, 'error', job.error);
        overrides.set(job.query, { status: 'failed', jobId: job.id });
      }
    } catch (error) {
      job.state = 'failed';
      const partial = normalizeAssets(error && error.assets);
      if (partial.length) job.assets = partial;
      job.error = safeMessage(error) + (error && error.stage ? ' (stage: ' + error.stage + ')' : '');
      job.finishedAt = new Date().toISOString();
      pushProgress(job, (error && error.stage) || 'error', job.error);
      overrides.set(job.query, { status: 'failed', jobId: job.id });
    } finally {
      if (queryJobs.get(job.query) === job.id) queryJobs.delete(job.query);
    }
  }

  function startGeneration(query, plan, engine) {
    const id = 'job-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 8);
    const job = {
      id,
      query,
      state: 'generating',
      progress: [],
      error: null,
      assets: [],
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    jobs.set(id, job);
    queryJobs.set(query, id);
    overrides.set(query, { status: 'generating', jobId: id });
    pushProgress(job, 'queued', 'Generation job queued for "' + query + '".');
    setTimeout(() => {
      runGeneration(job, plan, engine);
    }, 20);
    return job;
  }

  // -------------------------------------------------------------------------
  // HTTP plumbing
  // -------------------------------------------------------------------------

  function sendJson(response, status, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...extraHeaders,
    });
    response.end(body);
  }

  function sendText(response, status, text, contentType = 'text/plain; charset=utf-8') {
    response.writeHead(status, {
      'content-type': contentType,
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    response.end(text);
  }

  function isAuthorized(request) {
    if (!config.token) return true;
    const header = String(request.headers.authorization || '');
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return false;
    const provided = Buffer.from(match[1], 'utf8');
    const expected = Buffer.from(config.token, 'utf8');
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  function readJsonBody(request) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      request.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          tooLarge = true;
          return;
        }
        chunks.push(chunk);
      });
      request.on('end', () => {
        if (tooLarge) {
          reject(new HttpError(413, 'Request body is too large.', 'BODY_TOO_LARGE'));
          return;
        }
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new HttpError(400, 'Request body must be valid JSON.', 'BAD_JSON'));
        }
      });
      request.on('error', (error) => {
        reject(new HttpError(400, 'Could not read the request body: ' + safeMessage(error), 'BAD_BODY'));
      });
    });
  }

  async function serveIndex(request, response) {
    let html;
    try {
      html = await readFile(INDEX_PATH, 'utf8');
    } catch (error) {
      throw new HttpError(500, 'admin/index.html could not be read: ' + safeMessage(error), 'NO_INDEX');
    }
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(html),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy':
        "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
    });
    response.end(request.method === 'HEAD' ? undefined : html);
  }

  async function serveGenerate(request, response) {
    let html;
    try {
      html = await readFile(GENERATE_PATH, 'utf8');
    } catch (error) {
      throw new HttpError(500, 'admin/generate.html could not be read: ' + safeMessage(error), 'NO_GENERATE');
    }
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(html),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy':
        "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
    });
    response.end(request.method === 'HEAD' ? undefined : html);
  }

  async function handleRequest(request, response) {
    try {
      await route(request, response);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) {
        console.error('Request failed: ' + safeMessage(error));
      }
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const payload = {
        error: error instanceof HttpError ? error.message : 'Internal server error.',
        code: error instanceof HttpError && error.code ? error.code : 'INTERNAL',
      };
      if (error instanceof HttpError && error.detail) payload.detail = error.detail;
      sendJson(response, status, payload);
    }
  }

  async function route(request, response) {
    if (!request.url) throw new HttpError(400, 'Bad request.', 'BAD_REQUEST');
    let url;
    try {
      url = new URL(request.url, 'http://127.0.0.1');
    } catch {
      throw new HttpError(400, 'Bad request.', 'BAD_REQUEST');
    }
    const pathname = url.pathname;
    const method = String(request.method || 'GET').toUpperCase();

    if (pathname === '/' || pathname === '/index.html') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'GET, HEAD' });
        return;
      }
      await serveIndex(request, response);
      return;
    }

    if (pathname === '/generate' || pathname === '/generate.html') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'GET, HEAD' });
        return;
      }
      await serveGenerate(request, response);
      return;
    }

    if (pathname === '/favicon.ico') {
      response.writeHead(204, { 'cache-control': 'no-store' });
      response.end();
      return;
    }

    if (pathname === '/session-info') {
      if (method !== 'GET') {
        sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'GET' });
        return;
      }
      sendJson(response, 200, {
        tokenRequired: Boolean(config.token),
        mock: Boolean(config.mock),
      });
      return;
    }

    if (pathname === '/asset-preview') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'GET, HEAD' });
        return;
      }
      const id = String(url.searchParams.get('id') || '').trim().toUpperCase();
      if (!/^[A-Z0-9-]{3,60}$/.test(id)) {
        throw new HttpError(400, 'A valid catalog asset id is required.', 'BAD_ASSET_ID');
      }
      const entries = await catalogEntries();
      const entry = entries.get(id);
      if (!entry || !entry.preview || !entry.dir) {
        throw new HttpError(404, 'Preview not found.', 'PREVIEW_NOT_FOUND');
      }
      const root = path.resolve(config.root);
      const file = path.resolve(root, entry.dir, entry.preview);
      const allowed =
        file.startsWith(path.join(root, 'assets') + path.sep) ||
        file.startsWith(path.join(root, 'community') + path.sep);
      if (!allowed) {
        throw new HttpError(403, 'Preview path is outside the asset trees.', 'PREVIEW_FORBIDDEN');
      }
      let data;
      try {
        data = await readFile(file);
      } catch {
        throw new HttpError(404, 'Preview file not found.', 'PREVIEW_NOT_FOUND');
      }
      const types = {
        '.webp': 'image/webp',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.avif': 'image/avif',
      };
      response.writeHead(200, {
        'content-type': types[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'content-length': data.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      response.end(method === 'HEAD' ? undefined : data);
      return;
    }

    if (pathname === '/api/anonymous-generation') {
      const origin = String(request.headers.origin || '');
      const allowedOrigin = /^http:\/\/(127\.0\.0\.1|localhost):4173$/.test(origin) ? origin : '';
      const allowAnyLocal = !origin;
      const cors = {
        ...(allowedOrigin ? { 'access-control-allow-origin': allowedOrigin } : {}),
        'access-control-allow-headers': 'content-type',
        'access-control-allow-methods': 'POST, OPTIONS',
        vary: 'Origin',
      };
      if (method === 'OPTIONS') {
        response.writeHead(204, cors);
        response.end();
        return;
      }
      if (!allowedOrigin && !allowAnyLocal) {
        sendJson(response, 403, { error: 'Anonymous local submissions are only accepted from the local site.', code: 'ANON_LOCAL_ONLY' }, cors);
        return;
      }
      if (method !== 'POST') {
        sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { ...cors, allow: 'POST, OPTIONS' });
        return;
      }
      const body = await readJsonBody(request);
      const generation = await requireGeneration();
      const id = 'ANON-' + Date.now().toString(36).toUpperCase() + '-' + randomUUID().slice(0, 4).toUpperCase();
      let job;
      try {
        job = generation.normalizeGenerationJob({
          ...body,
          id,
          requested_at: new Date().toISOString(),
          requested_by: 'anonymous',
          source: 'anonymous-local',
        });
      } catch (error) {
        sendJson(response, 400, { error: safeMessage(error), code: 'BAD_ANONYMOUS_JOB' }, cors);
        return;
      }
      generation.appendGenerationRequest(config.root, job);
      sendJson(response, 200, { ok: true, id: job.id }, cors);
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (!isAuthorized(request)) {
        sendJson(
          response,
          401,
          {
            error: 'Unauthorized. Send Authorization: Bearer <ADMIN_TOKEN>.',
            code: 'UNAUTHORIZED',
            tokenRequired: true,
          },
          { 'www-authenticate': 'Bearer' },
        );
        return;
      }

      if (pathname === '/api/state') {
        if (method !== 'GET') {
          sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'GET' });
          return;
        }
        sendJson(response, 200, await buildState());
        return;
      }

      if (pathname === '/api/generation/jobs') {
        if (method !== 'GET') {
          sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'GET' });
          return;
        }
        sendJson(response, 200, await generationState());
        return;
      }

      if (pathname === '/api/generation/run') {
        if (method !== 'POST') {
          sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
          return;
        }
        const body = await readJsonBody(request);
        const generation = await requireGeneration();
        let job = null;
        if (body.id) {
          const requests = generation.readGenerationRequests(config.root);
          job = requests.find((item) => item.id === String(body.id)) || null;
          if (!job) throw new HttpError(404, 'Generation request not found.', 'GENERATION_NOT_FOUND');
          const current = generation.readGenerationStatus(config.root).requests?.[job.id];
          if (current && (current.status === 'generating' || current.status === 'fulfilled')) {
            throw new HttpError(409, 'This generation is already running or fulfilled.', 'GENERATION_NOT_READY');
          }
        } else if (body.draft && typeof body.draft === 'object') {
          const id = 'ADM-' + Date.now().toString(36).toUpperCase() + '-' + randomUUID().slice(0, 4).toUpperCase();
          try {
            job = generation.normalizeGenerationJob({
              ...body.draft,
              id,
              requested_at: new Date().toISOString(),
              requested_by: 'admin',
              source: 'admin',
            });
          } catch (error) {
            throw new HttpError(400, safeMessage(error), 'BAD_GENERATION');
          }
          generation.appendGenerationRequest(config.root, job);
        } else {
          throw new HttpError(400, 'Provide a generation id or a draft.', 'BAD_GENERATION');
        }
        const runtime = await startGenerationJob(job);
        sendJson(response, 200, { jobId: runtime.id, id: job.id });
        return;
      }

      if (pathname === '/api/generation/reject') {
        if (method !== 'POST') {
          sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
          return;
        }
        const body = await readJsonBody(request);
        const id = String(body.id || '').trim();
        if (!id) throw new HttpError(400, 'A generation id is required.', 'BAD_GENERATION');
        const activeId = queryJobs.get(id);
        if (isRunning(activeId ? jobs.get(activeId) : null)) {
          throw new HttpError(409, 'Wait for the generation to finish before rejecting it.', 'GENERATION_ACTIVE');
        }
        const generation = await requireGeneration();
        const result = await generation.rejectGeneration(config.root, id, String(body.reason || '').slice(0, 500));
        sendJson(response, 200, { ok: true, status: result });
        return;
      }

      if (pathname === '/api/generation/publish') {
        if (method !== 'POST') {
          sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
          return;
        }
        const body = await readJsonBody(request);
        const id = String(body.id || '').trim();
        if (!id) throw new HttpError(400, 'A generation id is required.', 'BAD_GENERATION');
        const generation = await requireGeneration();
        const current = generation.readGenerationStatus(config.root).requests?.[id];
        if (!current || current.status !== 'fulfilled') {
          throw new HttpError(409, 'Only a fulfilled generation can be published.', 'NOT_FULFILLED');
        }
        const repo = await getGitInfo();
        if (!repo.dirty) {
          throw new HttpError(409, 'There are no uncommitted changes to publish.', 'NOTHING_TO_PUBLISH');
        }
        const result = await generation.publishGeneration(config.root, id, {
          message: 'Add generation ' + id,
        });
        let commit = result && typeof result.commit === 'string' ? result.commit.trim() : '';
        if (!commit) throw new HttpError(409, 'There are no uncommitted changes to publish.', 'NOTHING_TO_PUBLISH');
        invalidateGitCache();
        sendJson(response, 200, { ok: true, commit });
        return;
      }

      if (pathname === '/api/health') {
        if (method !== 'GET') {
          sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'GET' });
          return;
        }
        const [health, engine] = await Promise.all([checkHealth(), getEngine()]);
        sendJson(response, 200, { ...health, engineReady: Boolean(engine) });
        return;
      }

      if (pathname === '/api/plan') {
        if (method !== 'POST') {
          sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
          return;
        }
        const body = await readJsonBody(request);
        const query = normalizeQuery(body.query);
        const engine = await requireEngine();
        const queued = await findRequest(query);
        let plan;
        try {
          plan = await engine.planPack(query, engineOptions(queued ? { request: queued } : {}));
        } catch (error) {
          throw new HttpError(502, 'Planning failed: ' + safeMessage(error), 'PLAN_FAILED');
        }
        if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
          throw new HttpError(502, 'The engine returned an invalid plan.', 'PLAN_FAILED');
        }
        const existing = overrides.get(query);
        if (!existing || (existing.status !== 'fulfilled' && existing.status !== 'rejected')) {
          overrides.set(query, { ...(existing || {}), status: 'planned' });
        }
        sendJson(response, 200, plan);
        return;
      }

      if (pathname === '/api/generate') {
        if (method !== 'POST') {
          sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
          return;
        }
        const body = await readJsonBody(request);
        const query = normalizeQuery(body.query);
        const queued = await findRequest(query);
        const plan = validateClientPlan(body.plan, query, queued);
        const activeId = queryJobs.get(query);
        const activeJob = activeId ? jobs.get(activeId) : null;
        if (isRunning(activeJob)) {
          sendJson(response, 409, {
            error: 'A generation job is already running for this request.',
            code: 'JOB_ACTIVE',
            jobId: activeJob.id,
          });
          return;
        }
        const engine = await requireEngine();
        const job = startGeneration(query, plan, engine);
        sendJson(response, 200, { jobId: job.id });
        return;
      }

      const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(pathname);
      if (jobMatch) {
        if (method !== 'GET') {
          sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'GET' });
          return;
        }
        let id;
        try {
          id = decodeURIComponent(jobMatch[1]);
        } catch {
          throw new HttpError(400, 'Bad job id.', 'BAD_JOB_ID');
        }
        const job = jobs.get(id);
        if (!job) throw new HttpError(404, 'Job not found.', 'JOB_NOT_FOUND');
        sendJson(response, 200, jobView(job));
        return;
      }

      if (pathname === '/api/publish') {
        if (method !== 'POST') {
          sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
          return;
        }
        const body = await readJsonBody(request);
        const query = normalizeQuery(body.query);
        const activeId = queryJobs.get(query);
        if (isRunning(activeId ? jobs.get(activeId) : null)) {
          throw new HttpError(409, 'Wait for the generation job to finish before publishing.', 'JOB_ACTIVE');
        }
        if (publishing.has(query)) {
          throw new HttpError(409, 'A publish operation is already running for this request.', 'PUBLISH_ACTIVE');
        }
        const engine = await requireEngine();
        const current = await findRequest(query);
        if (!current || current.status !== 'fulfilled') {
          throw new HttpError(409, 'Only a fulfilled request can be published.', 'NOT_FULFILLED');
        }
        const repo = await getGitInfo();
        if (!repo.dirty) {
          throw new HttpError(409, 'There are no uncommitted changes to publish.', 'NOTHING_TO_PUBLISH');
        }
        publishing.add(query);
        try {
          let result;
          try {
            result = await engine.publishPack(query, {
              ...engineOptions(),
              message: 'Add pack for "' + query + '"',
            });
          } catch (error) {
            throw new HttpError(502, 'Publishing failed: ' + safeMessage(error), 'PUBLISH_FAILED');
          }
          let commit = result && typeof result.commit === 'string' ? result.commit.trim() : '';
          if (!commit && result && result.reason === 'no changes') {
            throw new HttpError(409, 'There are no uncommitted changes to publish.', 'NOTHING_TO_PUBLISH');
          }
          if (!commit) {
            const after = await getGitInfo();
            commit = after.commit || '';
          }
          if (!commit) {
            throw new HttpError(502, 'The engine did not return a commit hash.', 'NO_COMMIT');
          }
          const existing = overrides.get(query) || {};
          overrides.set(query, { ...existing, status: 'fulfilled' });
          invalidateGitCache();
          sendJson(response, 200, { ok: true, commit });
          return;
        } finally {
          publishing.delete(query);
        }
      }

      if (pathname === '/api/reject') {
        if (method !== 'POST') {
          sendJson(response, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
          return;
        }
        const body = await readJsonBody(request);
        const query = normalizeQuery(body.query);
        const reason = String(body.reason || '').replace(/\s+/g, ' ').trim().slice(0, 500);
        if (!reason) {
          throw new HttpError(400, 'A rejection reason is required.', 'BAD_REASON');
        }
        const activeId = queryJobs.get(query);
        if (isRunning(activeId ? jobs.get(activeId) : null)) {
          throw new HttpError(409, 'Wait for the generation job to finish before rejecting.', 'JOB_ACTIVE');
        }
        const engine = await requireEngine();
        try {
          await engine.rejectRequest(query, reason, config.root);
        } catch (error) {
          throw new HttpError(502, 'Rejecting the request failed: ' + safeMessage(error), 'REJECT_FAILED');
        }
        const existing = overrides.get(query) || {};
        overrides.set(query, { ...existing, status: 'rejected' });
        sendJson(response, 200, { ok: true });
        return;
      }

      throw new HttpError(404, 'API route not found.', 'NOT_FOUND');
    }

    throw new HttpError(404, 'Not found.', 'NOT_FOUND');
  }

  if (config.autoProcess && !config.mock) {
    const intervalMs = config.autoProcessInterval * 1000;
    const trusted = config.trustedContributors.length
      ? config.trustedContributors.join(', ')
      : 'all repo collaborators';
    console.log(
      'Auto-process: on; checking every ' + config.autoProcessInterval + 's for ' + trusted +
        ', local anonymous jobs' + (config.autoProcess3d ? ' and 3D splat requests' : '') + '.',
    );
    setTimeout(() => {
      autoWorkerTick();
    }, 4000);
    setInterval(() => {
      autoWorkerTick();
    }, intervalMs);
  }

  return { handleRequest };
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function startServer(overrides = {}) {
  const config = await loadConfig(overrides);
  installEngineEnvironment(config);
  const runtime = createRuntime(config);
  const server = http.createServer((request, response) => {
    runtime.handleRequest(request, response).catch((error) => {
      console.error('Request failed: ' + safeMessage(error));
      if (!response.headersSent) {
        response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      }
      response.end('Internal server error\n');
    });
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;

  try {
    await listen(server, config.port, HOST);
  } catch (error) {
    if (error && error.code === 'EADDRINUSE') {
      throw new Error('Port ' + config.port + ' is already in use. Stop the other process or set ADMIN_PORT.');
    }
    throw error;
  }

  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : config.port;
  const url = 'http://' + HOST + ':' + port + '/';

  if (!overrides.quiet) {
    console.log('Pack Console running at ' + url);
    console.log(
      'Engine: ' +
        (config.mock ? 'mock (MEESA_MOCK=1)' : 'scripts/lib/pack.mjs (loaded on first use)') +
        '. Auth: ' +
        (config.token ? 'Bearer token required' : 'no token, local only') +
        '.',
    );
  }

  return {
    server,
    port,
    url,
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--port') {
      const value = argv[index + 1];
      if (value === undefined) throw new Error('--port requires a value.');
      options.port = Number(value);
      index += 1;
    } else if (arg.startsWith('--port=')) {
      options.port = Number(arg.slice('--port='.length));
    } else {
      throw new Error('Unknown argument: ' + arg);
    }
  }
  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)) {
    throw new Error('--port must be an integer from 0 to 65535.');
  }
  return options;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node admin/server.mjs [--port <number>]');
    console.log('Default: http://127.0.0.1:4310/');
    console.log('Configure with admin/.env.local (see admin/.env.local.example).');
    return;
  }
  const app = await startServer({ port: args.port });
  const shutdown = () => {
    app.close().then(
      () => process.exit(0),
      () => process.exit(0),
    );
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath && invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    console.error('Pack Console failed: ' + safeMessage(error));
    process.exitCode = 1;
  });
}
