#!/usr/bin/env node
/**
 * refresh-sovereigneg-models.mjs
 *
 * Deterministic refresher for two files:
 *
 *   1. opencode.json — syncs `provider.sovereigneg.models` with the live
 *      SovereignEG chat/coding catalog (adds new models, removes dead
 *      ones, keeps name/limit/reasoning/attachment metadata).
 *   2. oh-my-opencode-slim.json — rewrites the `sovereigneg` preset so that
 *      ALL agent roles (orchestrator, oracle, explorer, designer, fixer) use
 *      one model — `SovereignEG/Qwen3.8-27B-FP8` by default, taken from
 *      `global.pinnedModel` in the roles file (override with `--pin-model`,
 *      pass `""` to disable) — each with the reasoning effort that role
 *      needs:
 *
 *        orchestrator: high    oracle: xhigh    explorer: low
 *        designer: medium      fixer: medium
 *
 *      Pinned roles are written as per-model entries
 *      `{ "id": "sovereigneg/<model>", "variant": "<effort>" }`; a
 *      role-level `variant` key is removed. If the pinned model is not in
 *      the live catalog, that role falls back to deterministic scored
 *      selection (top-N per the roles file) so the preset never references
 *      a dead model.
 *
 * Models are fetched live from the SovereignEG OpenAI-compatible catalog
 * via direct HTTP to https://backend.sovereigneg.com/v1/models (using
 * SOVEREIGNEG_API_KEY) and enriched with metadata from opencode.json. Each
 * candidate can optionally be tested with a live chat completion before
 * selection to confirm availability.
 *
 * Usage:
 *   node scripts/refresh-sovereigneg/refresh-sovereigneg-models.mjs [options]
 *
 * Options:
 *   --config <path>           Path to oh-my-opencode-slim.json (default: oh-my-opencode-slim.json)
 *   --roles <path>            Path to sovereigneg-model-roles.json (default: scripts/refresh-sovereigneg/sovereigneg-model-roles.json)
 *   --opencode-config <path>  Path to opencode.json for metadata enrichment + opencode.json sync (default: opencode.json)
 *   --pin-model <id>          Model to pin for all roles (default: global.pinnedModel in the roles file; "" disables pinning)
 *   --report <path>           Write markdown change report to this file
 *   --dry-run                 Do not write configs; print what would change (models AND variants)
 *   --check                   Exit 1 if changes would be made (models OR variants), 0 if no changes (for CI)
 *   --test-live               Test each candidate model with a live chat completion before selecting
 *   --help                    Show this help
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..');

const DEFAULT_CONFIG = 'oh-my-opencode-slim.json';
const DEFAULT_ROLES = 'scripts/refresh-sovereigneg/sovereigneg-model-roles.json';
const DEFAULT_OPENCODE_CONFIG = 'opencode.json';

const SOVEREIGNEG_API_BASE = 'https://backend.sovereigneg.com/v1';

const ROLE_ORDER = [
  'orchestrator',
  'oracle',
  'explorer',
  'designer',
  'fixer'
];

/** Roles that are always dropped from the preset (not part of this repo's agent set). */
const REMOVED_ROLES = ['librarian', 'council', 'observer'];

// ---------------------------------------------------------------------------
// Variant (reasoning-effort) support
// ---------------------------------------------------------------------------

/** Default effort ladder for bare effort-type models. */
const DEFAULT_REASONING_VARIANTS = ['low', 'medium', 'high'];

/**
 * Reasoning effort each agent role needs. These are the variants the script
 * writes into the `sovereigneg` preset for every role.
 */
const ROLE_VARIANT_PRIORITY = {
  orchestrator: 'high',
  oracle: 'xhigh',
  explorer: 'low',
  designer: 'medium',
  fixer: 'medium'
};

/** Nearest-variant chains for hysteresis. */
const VARIANT_NEAREST = {
  max: ['max', 'xhigh', 'high', 'medium', 'low'],
  xhigh: ['xhigh', 'high', 'max', 'medium', 'low'],
  high: ['high', 'xhigh', 'max', 'medium', 'low'],
  medium: ['medium', 'high', 'low', 'xhigh', 'max'],
  low: ['low', 'medium', 'high', 'xhigh', 'max'],
  min: ['low', 'medium', 'high', 'xhigh', 'max'],
  minimal: ['low', 'medium', 'high', 'xhigh', 'max'],
  minimum: ['low', 'medium', 'high', 'xhigh', 'max'],
  off: ['low', 'medium', 'high', 'xhigh', 'max'],
  on: ['high', 'medium', 'low', 'xhigh', 'max'],
  thinking: ['thinking', 'high', 'max', 'xhigh', 'medium', 'low'],
};

/** Strip `sovereigneg/` provider prefix for model-id comparisons.
 * Preserves inner org prefixes like `SovereignEG/` (e.g. `SovereignEG/Qwen3.8-27B-FP8`).
 */
function stripModelPrefix(id) {
  if (id == null) return id;
  const s = String(id);
  if (s.startsWith('sovereigneg/')) return s.slice('sovereigneg/'.length);
  return s;
}

/** Ensure a `sovereigneg/` provider prefix on a model ID. */
function ensureSovereignegPrefix(id) {
  if (id == null) return id;
  const s = String(id);
  if (s.startsWith('sovereigneg/')) return s;
  return `sovereigneg/${s}`;
}

/** Serialize parsed model array back to config format with `sovereigneg/` prefix. */
function serializeModelArray(parsedModels) {
  return parsedModels.map(({ id, variant }) => {
    const prefixed = ensureSovereignegPrefix(stripModelPrefix(id));
    if (variant) return { id: prefixed, variant };
    return prefixed;
  });
}

/** Normalize a variant token for comparison. */
function normalizeVariant(v) {
  if (v == null) return '';
  let s = String(v).trim().toLowerCase().replace(/[\s_]+/g, '-');
  s = s.replace(/-+/g, '');
  const aliases = {
    'extrahigh': 'xhigh',
    'veryhigh': 'xhigh',
    'xh': 'xhigh',
    'extra': 'xhigh',
    'minimum': 'minimal',
    'none': 'off',
    'disabled': 'off',
    'enabled': 'on',
    'maximum': 'max',
  };
  return aliases[s] ?? s;
}

/** Parse a model array (strings or {id, variant} objects) -> [{id, variant}]. */
function parseModelArray(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.map(m => {
    if (typeof m === 'string') return { id: stripModelPrefix(m), variant: null };
    if (m && typeof m === 'object' && typeof m.id === 'string') {
      return { id: stripModelPrefix(m.id), variant: m.variant ? normalizeVariant(m.variant) : null };
    }
    return { id: stripModelPrefix(String(m)), variant: null };
  });
}

/** Pick best variant for a model given supported variants + needed effort. */
function pickBestVariant(supported, role) {
  if (!supported?.length) return null;
  const roleVariant = ROLE_VARIANT_PRIORITY[role];
  const priority = roleVariant
    ? ([roleVariant, ...((roleVariant && VARIANT_NEAREST[roleVariant]) || [])].filter((v, i, a) => a.indexOf(v) === i))
    : ['medium', 'high', 'low', 'xhigh', 'max'];
  const hit = priority.find(v => supported.includes(normalizeVariant(v)));
  return hit ? normalizeVariant(hit) : supported[0];
}

function dedupeLowerList(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const n = normalizeVariant(item);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

/**
 * Build the list of variants a model supports.
 * Checks `model.variants` array first, then falls back to `reasoning_options`,
 * then to `supported_parameters` containing `reasoning_effort`.
 */
function supportedVariants(model) {
  if (Array.isArray(model?.variants) && model.variants.length > 0) {
    return dedupeLowerList(model.variants.filter(v => typeof v === 'string'));
  }

  const ro = model?.reasoning_options ?? model?.reasoningOptions;
  const fromValues = (vals) =>
    dedupeLowerList((Array.isArray(vals) ? vals : []).filter((v) => typeof v === 'string' || typeof v === 'number'));

  const expandDescriptor = (entry) => {
    if (typeof entry === 'string') return fromValues([entry]);
    if (entry && typeof entry === 'object') {
      if (Array.isArray(entry.values) && entry.values.length) return fromValues(entry.values);
      const t = String(entry.type ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
      if (t === 'effort') return [...DEFAULT_REASONING_VARIANTS];
      return [];
    }
    return [];
  };

  if (Array.isArray(ro)) {
    const union = [];
    for (const entry of ro) union.push(...expandDescriptor(entry));
    return dedupeLowerList(union);
  }
  if (ro && typeof ro === 'object') return expandDescriptor(ro);
  if (typeof ro === 'string' && ro.trim()) return fromValues([ro]);

  if (Array.isArray(model?.supported_parameters) && model.supported_parameters.includes('reasoning_effort')) {
    return ['low', 'medium', 'high', 'xhigh', 'max'];
  }
  return [];
}

/** Intersection of picked models' supported variant sets. */
function commonVariants(supportedLists) {
  const nonEmpty = supportedLists.filter((l) => l.length > 0);
  if (nonEmpty.length === 0) return [];
  let common = [...nonEmpty[0]];
  for (const list of nonEmpty.slice(1)) {
    const set = new Set(list);
    common = common.filter((v) => set.has(v));
  }
  return common;
}

/**
 * Resolve which variant (reasoning effort) a role should use for its picked models.
 *
 * Decision order:
 *  1. ANY picked model advertises no variants -> role gets NO variant key
 *     (removeVariant when one was set).
 *  2. The role's current variant is supported by all picked models -> keep it
 *     (hysteresis; only used for unpinned/fallback roles).
 *  3. Otherwise adopt the effort the role NEEDS (`ROLE_VARIANT_PRIORITY[role]`),
 *     or the nearest supported variant when the needed effort is not in the
 *     common set of the picked models.
 */
function resolveVariant({ role, currentVariant, pickedIds, candidatesById }) {
  const current = normalizeVariant(currentVariant);
  const supportedLists = pickedIds.map((id) => {
    const m = candidatesById.get(stripModelPrefix(id));
    return supportedVariants(m ?? {});
  });
  const hasVariant = currentVariant !== undefined && currentVariant !== null;

  // 1. Any picked model takes no variant -> role must have NO key.
  const emptyIds = pickedIds.filter((id, i) => (supportedLists[i] ?? []).length === 0);
  if (emptyIds.length > 0) {
    const offenders = emptyIds.map((id) => stripModelPrefix(id)).join(', ');
    if (!hasVariant) {
      return { variant: undefined, removeVariant: false, changed: false, forced: false, warning: `Model(s) ${offenders} advertise no reasoning variants; no variant key needed.` };
    }
    return { variant: undefined, removeVariant: true, changed: true, forced: true, warning: `Model(s) ${offenders} advertise no reasoning variants; removing variant "${current}".` };
  }

  // 2. Hysteresis: keep a current variant every picked model supports.
  if (hasVariant && supportedLists.every((l) => l.includes(current))) {
    return { variant: currentVariant, removeVariant: false, changed: false, forced: false, warning: null };
  }

  // 3. Adopt the effort the role needs, or the nearest supported variant.
  const needed = normalizeVariant(ROLE_VARIANT_PRIORITY[role] ?? 'medium');
  const nearest = (VARIANT_NEAREST[needed] ?? []).filter((v) => v !== needed);
  const common = commonVariants(supportedLists);
  const pools = common.length > 0 ? [common, supportedLists[0]] : [supportedLists[0]];

  for (const pool of pools) {
    if (!pool?.length) continue;
    const picked = [needed, ...nearest].find((v) => pool.includes(v)) ?? pool[0];
    const warning = common.length > 0
      ? (picked === needed ? null : `Needed effort "${needed}" not supported by all picked models; using "${picked}".`)
      : (picked === needed ? null : `No common variant across picked models; using primary model's "${picked}".`);
    return { variant: picked, removeVariant: false, changed: normalizeVariant(picked) !== current, forced: true, warning };
  }

  throw new Error('unreachable: primary-empty should have returned in step 1');
}

// ---------------------------------------------------------------------------
// SovereignEG model fetching & normalization
// ---------------------------------------------------------------------------

/** Fetch the SovereignEG model catalog via direct HTTP. */
async function fetchSovereignegModels(apiBase = SOVEREIGNEG_API_BASE) {
  const apiKey = process.env.SOVEREIGNEG_API_KEY;
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const res = await fetch(`${apiBase}/models`, { headers, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`SovereignEG API HTTP ${res.status}: ${res.statusText}`);
  const data = await res.json();
  const raw = Array.isArray(data) ? data : (data?.data ?? []);
  const models = {};
  for (const m of raw) {
    if (m && typeof m === 'object' && typeof m.id === 'string') {
      models[m.id] = m;
    }
  }
  return models;
}

/** Load SovereignEG model metadata from opencode.json if present. */
function loadOpencodeProviderModels(opencodeConfigPath = DEFAULT_OPENCODE_CONFIG) {
  const full = resolve(ROOT, opencodeConfigPath);
  if (!existsSync(full)) return {};
  try {
    const obj = JSON.parse(readFileSync(full, 'utf8'));
    return obj?.provider?.sovereigneg?.models ?? {};
  } catch {
    return {};
  }
}

/** Build the sorted `provider.sovereigneg.models` map for opencode.json from eligible chat/coding models. */
function buildOpencodeModelsMap(candidates) {
  const sorted = [...candidates].sort((a, b) => a.id.localeCompare(b.id));
  const out = {};
  for (const m of sorted) {
    const context = m.limit?.context ?? 0;
    const output = (m.limit?.output ?? 0) > 0 ? m.limit.output : 16384;
    const entry = {
      name: m.name || m.id,
      limit: { context, output }
    };
    if (m.reasoning) entry.reasoning = true;
    if (m.attachment) entry.attachment = true;
    out[m.id] = entry;
  }
  return out;
}

/** Compute updated opencode.json content if `provider.sovereigneg.models` needs syncing. */
function prepareOpencodeConfigUpdate(opencodeConfigPath, candidates) {
  const full = resolve(ROOT, opencodeConfigPath);
  if (!existsSync(full)) return { path: full, changed: false, newRaw: null, added: [], removed: [] };
  const raw = readFileSync(full, 'utf8');
  let obj;
  try { obj = JSON.parse(raw); } catch { return { path: full, changed: false, newRaw: null, added: [], removed: [] }; }
  if (!obj?.provider?.sovereigneg) return { path: full, changed: false, newRaw: null, added: [], removed: [] };

  const prevModels = obj.provider.sovereigneg.models || {};
  const nextModels = buildOpencodeModelsMap(candidates);
  const prevKeys = new Set(Object.keys(prevModels));
  const nextKeys = new Set(Object.keys(nextModels));
  const added = [...nextKeys].filter(k => !prevKeys.has(k));
  const removed = [...prevKeys].filter(k => !nextKeys.has(k));

  obj.provider.sovereigneg.models = nextModels;
  const newRaw = JSON.stringify(obj, null, 2) + '\n';
  const oldNormalized = JSON.stringify(JSON.parse(raw), null, 2) + '\n';
  return { path: full, changed: newRaw !== oldNormalized, newRaw, added, removed };
}

const NON_CHAT_MODEL_RE = /(?:^|\/|-)(?:embed|minilm|bge|e5|clip|rerank|flux|bria|fibo|pro-image|whisper|tts|safety|guard)(?:-|$|\/|[a-z]*)/i;

/** Return true if a model ID represents a non-chat or non-live model (embeddings, rerank, image-gen, audio, guard). */
function isNonChatModel(id, model = {}) {
  if (model.modality && String(model.modality).toLowerCase() !== 'chat') return true;
  if (model.status && String(model.status).toLowerCase() !== 'live') return true;
  const stripped = stripModelPrefix(id);
  if (NON_CHAT_MODEL_RE.test(stripped)) return true;
  if (model.type && !['chat', 'text', 'completion'].includes(String(model.type).toLowerCase())) return true;
  return false;
}

/** Enrich SovereignEG catalog models with scoring metadata from native API fields and opencode.json. */
function normalizeModels(rawModels, opencodeModels = {}) {
  const models = [];
  for (const [id, m] of Object.entries(rawModels)) {
    const stripped = stripModelPrefix(id);
    if (isNonChatModel(stripped, m)) continue;

    const meta = opencodeModels[stripped] ?? opencodeModels[id] ?? {};
    const context = m.limit?.context ?? m.context_window ?? m.context_length ?? meta.limit?.context ?? 0;
    const output = m.limit?.output ?? m.max_output_tokens ?? meta.limit?.output ?? 0;
    const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
    const reasoning = Boolean(
      m.reasoning ??
      meta.reasoning ??
      params.some(p => p === 'reasoning' || p === 'reasoning_effort' || p === 'include_reasoning')
    );
    const attachment = Boolean(
      m.attachment ??
      meta.attachment ??
      (/(?:-vl\b|-vl-|vision)/i.test(stripped) || /\b(?:vision|multimodal)\b/i.test(m.description || ''))
    );
    const variants = m.variants ?? meta.variants ?? [];
    const reasoningOptions = m.reasoning_options ?? m.reasoningOptions ?? meta.reasoning_options;

    // Require at least some usable signal so unknown models don't win ties alphabetically.
    if (context <= 0 && !reasoning && !attachment && (!Array.isArray(variants) || variants.length === 0)) continue;

    models.push({
      id: stripped,
      rawId: id,
      ...meta,
      ...m,
      name: m.name ?? m.display_name ?? meta.name ?? stripped,
      family: m.family ?? m.provider_handle ?? m.provider ?? meta.family ?? '',
      description: m.description ?? meta.description ?? '',
      release_date: m.release_date ?? m.published_at ?? meta.release_date,
      limit: { context, output },
      reasoning,
      attachment,
      variants,
      ...(reasoningOptions !== undefined ? { reasoning_options: reasoningOptions } : {}),
      created: m.created ?? 0,
      owned_by: m.owned_by ?? ''
    });
  }
  return models;
}

// ---------------------------------------------------------------------------
// Scoring (fallback roles only — every role is normally pinned to one model)
// ---------------------------------------------------------------------------

function log10(x) { return Math.log10(Math.max(1, x)); }
function normalizeContext(ctx, max) { return Math.min(1, log10(ctx) / max); }
function normalizeOutput(out, max) { return Math.min(1, log10(out) / max); }
function monthsSince(dateStr) {
  if (!dateStr) return 60;
  let d;
  if (typeof dateStr === 'number') {
    d = new Date(dateStr < 1e12 ? dateStr * 1000 : dateStr);
  } else {
    d = new Date(dateStr);
  }
  if (isNaN(d.getTime())) return 60;
  const now = new Date();
  return (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth());
}
function recencyScore(months, halfLife) {
  if (months <= 0) return 1;
  return Math.exp(-Math.log(2) * months / halfLife);
}
function keywordScore(text, keywords) {
  if (!text || !keywords?.length) return 0;
  const hay = text.toLowerCase();
  let hits = 0;
  for (const kw of keywords) {
    try { if (new RegExp(kw, 'i').test(hay)) hits++; }
    catch { if (hay.includes(kw.toLowerCase())) hits++; }
  }
  return hits / keywords.length;
}
function classHintScore(model, classHints) {
  if (!classHints) return 0;
  const name = ((model.name || '') + ' ' + (model.family || '') + ' ' + model.id).toLowerCase();
  let score = 0;
  if (classHints.powerful > 0 && /\b(ultra|max|pro|opus|sonnet|spark|large|big|pickle|super)\b/i.test(name)) score += classHints.powerful;
  if (classHints.fast > 0 && /\b(flash|mini|tiny|nano|lite|lightning|small|swift|speed|xs|haiku)\b/i.test(name)) score += classHints.fast;
  return score;
}

function lowCostScore(model) {
  const input = model.pricing?.input_per_1m_egp ?? model.cost?.input;
  const output = model.pricing?.output_per_1m_egp ?? model.cost?.output;
  if (typeof input !== 'number' && typeof output !== 'number') return 0;
  const inCost = typeof input === 'number' ? input : output;
  const outCost = typeof output === 'number' ? output : input;
  const avg = (inCost + outCost) / 2;
  if (avg <= 0) return 1;
  return 1 / (1 + avg / 10);
}

function scoreModel(model, roleConfig, global) {
  const { reasoningWeight, attachmentWeight, contextWeight, outputWeight,
    recencyWeight, keywordWeight, classHintWeight, lowCostWeight, keywords, classHints,
    requireAttachment } = roleConfig;

  if (requireAttachment && !model.attachment) return -Infinity;

  let score = 0;
  if (reasoningWeight && model.reasoning) score += reasoningWeight;
  if (attachmentWeight && model.attachment) score += attachmentWeight;
  if (contextWeight) score += contextWeight * normalizeContext(model.limit?.context ?? model.context_length ?? 0, global.log10ContextMax);
  if (outputWeight) score += outputWeight * normalizeOutput(model.limit?.output ?? model.max_output_tokens ?? 0, global.log10OutputMax);
  if (recencyWeight) {
    const rel = model.release_date || model.last_updated || model.created;
    score += recencyWeight * recencyScore(monthsSince(rel), global.recencyHalfLifeMonths);
  }
  if (keywordWeight) score += keywordWeight * keywordScore((model.description || '') + ' ' + (model.name || '') + ' ' + (model.family || '') + ' ' + model.id, keywords);
  if (classHintWeight) score += classHintWeight * classHintScore(model, classHints);
  if (lowCostWeight) score += lowCostWeight * lowCostScore(model);

  return score;
}

function pickTopN(models, scored, currentModels, keepMargin, n) {
  const viable = scored.filter(s => s.score !== -Infinity);
  const sorted = [...viable].sort((a, b) => b.score - a.score || a.model.id.localeCompare(b.model.id));
  if (sorted.length === 0) return [];

  const topN = sorted.slice(0, n).map(s => s.model.id);
  if (currentModels.length < n || currentModels.every((m, i) => m === topN[i])) {
    return topN;
  }

  const currentPrimary = currentModels[0];
  const best = topN[0];
  if (currentPrimary && currentPrimary !== best) {
    const primaryScored = scored.find(s => s.model.id === currentPrimary);
    if (primaryScored && (sorted[0].score - primaryScored.score) <= keepMargin) {
      const others = sorted.filter(s => s.model.id !== currentPrimary).slice(0, n - 1);
      return [currentPrimary, ...others.map(o => o.model.id)];
    }
  }
  return topN;
}

// ---------------------------------------------------------------------------
// CLI helpers
// ---------------------------------------------------------------------------

function loadConfig(path) {
  const full = resolve(ROOT, path);
  if (!existsSync(full)) exit(1, `Config not found: ${full}`);
  const raw = readFileSync(full, 'utf8');
  let obj;
  try { obj = JSON.parse(raw); } catch { exit(1, `Invalid JSON in ${full}`); }
  return { obj, raw, path: full };
}

function loadRoles(path) {
  const full = resolve(ROOT, path);
  if (!existsSync(full)) exit(1, `Roles file not found: ${full}`);
  const raw = readFileSync(full, 'utf8');
  let obj;
  try { obj = JSON.parse(raw); } catch { exit(1, `Invalid JSON in ${full}`); }
  return obj;
}

function formatDiff(oldArr, newArr) {
  const asList = (arr) => (Array.isArray(arr) ? arr : (arr == null ? [] : [arr]));
  const normalize = (arr) => asList(arr).map(m => typeof m === 'string' ? m : `${m.id}:${m.variant ?? ''}`);
  const oldStr = JSON.stringify(normalize(oldArr));
  const newStr = JSON.stringify(normalize(newArr));
  if (oldStr === newStr) return '  (unchanged)';
  return `  - ${oldStr}\n  + ${newStr}`;
}

function formatVariantDiff(oldV, newV) {
  const o = oldV ?? '(none)';
  const n = newV ?? '(none)';
  if (normalizeVariant(o) === normalizeVariant(n) && o === n) return '  (unchanged)';
  if (String(o) === String(n)) return '  (unchanged)';
  return `  - variant: ${JSON.stringify(o)}\n  + variant: ${JSON.stringify(n)}`;
}

function buildReport(results, configObj) {
  const lines = [];
  lines.push('# SovereignEG Model Refresh Report');
  lines.push('');
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push('');
  lines.push('## Changes');
  lines.push('');
  let any = false;
  for (const r of results) {
    const role = r.role;
    const old = configObj.presets.sovereigneg?.[role]?.model;
    // Effective new display: pinned roles show the per-model {id, variant} entries;
    // fallback roles show the model list plus any role-level variant.
    const newModels = r.pinned
      ? (Array.isArray(r.modelValue) ? r.modelValue : [r.modelValue])
      : (r.modelValue ?? r.pickedSerialized ?? []);
    const diff = formatDiff(old, newModels);
    const oldVariant = configObj.presets.sovereigneg?.[role]?.variant;
    const newVariant = r.removeVariant ? undefined : r.variant;
    const vdiff = formatVariantDiff(oldVariant, newVariant);
    if (diff !== '  (unchanged)') any = true;
    if (vdiff !== '  (unchanged)') any = true;
    lines.push(`### ${role}`);
    lines.push(`model: ${diff}`);
    lines.push(`variant: ${vdiff}`);
    if (r.pinned) lines.push(`  *Pinned to ${r.variant ?? '(no variant)'}*`);
    if (r.fallback) lines.push(`  **FALLBACK**: pinned model unavailable; scored selection used`);
    if (r.variantWarning) lines.push(`  **VARIANT NOTE**: ${r.variantWarning}`);
    lines.push('');
  }
  if (!any) {
    lines.push('*No changes — all roles already optimal (models and variants)*');
    lines.push('');
  }
  lines.push('## Candidate Pool');
  lines.push('');
  lines.push('| Model | Context | Output | Reasoning | Variants | Release |');
  lines.push('|-------|--------:|-------:|:---------:|:--------:|---------|');
  for (const m of results[0]?.allCandidates ?? []) {
    const vs = supportedVariants(m);
    lines.push(`| ${m.id} | ${m.limit?.context ?? m.context_length ?? 0} | ${m.limit?.output ?? m.max_output_tokens ?? 0} | ${m.reasoning ? '✅' : '❌'} | ${vs.length ? vs.join(', ') : '—'} | ${m.release_date || 'unknown'} |`);
  }
  lines.push('');
  lines.push('> Note: model availability verified live against SovereignEG API.');
  return lines.join('\n');
}

function log(...args) { console.log(...args); }
function warn(...args) { console.error('WARNING:', ...args); }
function error(...args) { console.error('ERROR:', ...args); }
function exit(code, msg) { if (msg) error(msg); process.exit(code); }

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    config: DEFAULT_CONFIG,
    roles: DEFAULT_ROLES,
    opencodeConfig: DEFAULT_OPENCODE_CONFIG,
    pinModel: null,
    report: null,
    dryRun: false,
    check: false,
    testLive: false,
    help: false
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--config') { if (i + 1 >= args.length) exit(1, `Missing value for ${a}`); opts.config = args[++i]; }
    else if (a === '--roles') { if (i + 1 >= args.length) exit(1, `Missing value for ${a}`); opts.roles = args[++i]; }
    else if (a === '--opencode-config') { if (i + 1 >= args.length) exit(1, `Missing value for ${a}`); opts.opencodeConfig = args[++i]; }
    else if (a === '--pin-model') { if (i + 1 >= args.length) exit(1, `Missing value for ${a}`); opts.pinModel = args[++i]; }
    else if (a === '--report') { if (i + 1 >= args.length) exit(1, `Missing value for ${a}`); opts.report = args[++i]; }
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--test-live') opts.testLive = true;
    else exit(1, `Unknown option: ${a}`);
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs();
  if (opts.help) {
    console.log(`
Usage: node scripts/refresh-sovereigneg/refresh-sovereigneg-models.mjs [options]

Syncs \`provider.sovereigneg.models\` in opencode.json with the live
SovereignEG catalog, and pins EVERY agent in the \`sovereigneg\` preset of
oh-my-opencode-slim.json to one model (default: SovereignEG/Qwen3.8-27B-FP8),
each with the reasoning effort it needs:

  orchestrator: high   oracle: xhigh   explorer: low
  designer: medium     fixer: medium

If the pinned model disappears from the live catalog, that role falls back
to deterministic scored selection (top-N per the roles file) so the preset
never references a dead model.

Options:
  --config <path>           Path to oh-my-opencode-slim.json (default: ${DEFAULT_CONFIG})
  --roles <path>            Path to sovereigneg-model-roles.json (default: ${DEFAULT_ROLES})
  --opencode-config <path>  Path to opencode.json for metadata enrichment + sync (default: ${DEFAULT_OPENCODE_CONFIG})
  --pin-model <id>          Model to pin for all roles (default: global.pinnedModel in roles file; "" disables pinning)
  --report <path>           Write markdown report to file
  --dry-run                 Do not write configs; print what would change (models AND variants)
  --check                   Exit 1 if changes would be made (models OR variants), 0 if no changes
  --test-live               Test each candidate model with a live chat completion before selecting
  --help                    Show this help
`);
    process.exit(0);
  }

  const { obj: config, raw: configRaw, path: configPath } = loadConfig(opts.config);
  const rolesConfig = loadRoles(opts.roles);

  if (!config.presets?.sovereigneg) exit(2, 'Missing presets.sovereigneg in config');
  const preset = config.presets.sovereigneg;
  const apiBase = rolesConfig.global?.apiBase || SOVEREIGNEG_API_BASE;
  const pinModel = opts.pinModel !== null
    ? stripModelPrefix(opts.pinModel)
    : stripModelPrefix(rolesConfig.global?.pinnedModel ?? '');

  // Fetch and filter SovereignEG models
  let rawModels;
  try {
    rawModels = await fetchSovereignegModels(apiBase);
  } catch (e) {
    exit(3, `Failed to fetch SovereignEG models: ${e.message}`);
  }
  if (!rawModels) exit(3, 'Failed to fetch SovereignEG models: no data returned');

  const opencodeModels = loadOpencodeProviderModels(opts.opencodeConfig);
  const candidates = normalizeModels(rawModels, opencodeModels);
  const minContext = rolesConfig.global?.minContextTokens ?? 1000;
  const eligibleCandidates = candidates.filter(m =>
    (m.limit.context >= minContext) || m.reasoning || m.attachment || m.variants.length > 0
  );
  if (eligibleCandidates.length === 0) exit(4, 'No eligible SovereignEG models after filtering');

  log(`Fetched ${Object.keys(rawModels).length} SovereignEG models; ${eligibleCandidates.length} eligible`);

  // Optionally test each candidate with a live chat completion
  const workingIds = new Set();
  if (opts.testLive) {
    const apiKey = process.env.SOVEREIGNEG_API_KEY;
    if (!apiKey) {
      warn('SOVEREIGNEG_API_KEY not set; skipping live testing, using all eligible candidates');
      eligibleCandidates.forEach(m => workingIds.add(m.id));
    } else {
      for (const m of eligibleCandidates) {
        const ok = await testSovereignegModel(stripModelPrefix(m.rawId ?? m.id), apiKey, apiBase);
        if (ok) workingIds.add(m.id);
      }
      log(`Live-tested ${eligibleCandidates.length} candidates; ${workingIds.size} working`);
    }
  } else {
    eligibleCandidates.forEach(m => workingIds.add(m.id));
  }

  const workingCandidates = eligibleCandidates.filter(m => workingIds.has(m.id));
  if (workingCandidates.length === 0) exit(5, 'No working SovereignEG models after live testing');

  const candidatesById = new Map(workingCandidates.map((m) => [stripModelPrefix(m.id), m]));

  // Pin resolution: roles file default overridable via --pin-model ("" disables).
  let pinCandidate;
  if (pinModel) {
    pinCandidate = candidatesById.get(pinModel);
    if (!pinCandidate) {
      if (opts.pinModel !== null) {
        exit(7, `Pinned model "${opts.pinModel}" not found in the live SovereignEG catalog`);
      }
      warn(`Pinned model "${pinModel}" not found in the live catalog; roles will use scored selection`);
    }
  }

  // Score each model for each role (used by fallback selection + report pool)
  const scoredByRole = {};
  for (const role of ROLE_ORDER) {
    const roleCfg = rolesConfig.roles[role];
    if (!roleCfg) exit(6, `Role "${role}" not found in roles config`);
    scoredByRole[role] = workingCandidates.map(m => ({
      model: m,
      score: scoreModel(m, roleCfg, rolesConfig.global)
    }));
  }

  const results = [];
  for (const role of ROLE_ORDER) {
    const roleCfg = rolesConfig.roles[role];
    const n = roleCfg.modelCount || 3;
    const currentRaw = preset[role]?.model || [];
    const currentParsed = parseModelArray(currentRaw);
    const currentRoleVariant = preset[role]?.variant;

    let picked;
    let pinned = false;
    let fallback = false;

    if (pinCandidate) {
      picked = [pinCandidate.id];
      pinned = true;
    } else {
      const currentStripped = currentParsed.map(p => p.id);
      const missing = currentStripped.some((m) => m && !candidatesById.has(m));
      if (pinned === false && pinModel) fallback = true;
      if (missing) warn(`Role "${role}": current model no longer in live catalog; replacing`);
      picked = pickTopN(workingCandidates, scoredByRole[role], currentStripped, roleCfg.keepMargin || 0.15, n);
    }

    // Pinned roles ignore any previously stored variant (they get the effort
    // the role NEEDS); fallback roles may keep a still-compatible variant.
    const vr = resolveVariant({
      role,
      currentVariant: pinned ? undefined : currentRoleVariant,
      pickedIds: picked,
      candidatesById,
    });

    let modelValue;
    let roleVariant;
    const pinnedRef = ensureSovereignegPrefix(pinCandidate?.id ?? '');
    if (pinned) {
      // Single model per role; the effort travels with the model entry.
      modelValue = vr.variant
        ? [{ id: pinnedRef, variant: vr.variant }]
        : pinnedRef;
    } else {
      // Fallback: multi-model list, role-level variant when resolvable.
      modelValue = picked.map((modelId) => ensureSovereignegPrefix(modelId));
      roleVariant = vr.variant;
    }

    results.push({
      role,
      modelValue,
      variant: vr.variant,
      removeVariant: vr.removeVariant === true,
      old: currentRaw,
      oldVariant: currentRoleVariant,
      variantChanged: vr.changed,
      variantForced: vr.forced,
      variantWarning: vr.warning,
      pinned,
      fallback,
      allCandidates: workingCandidates
    });
  }

  // Build new config
  const newConfig = JSON.parse(configRaw);
  for (const r of results) {
    if (!newConfig.presets.sovereigneg[r.role]) {
      newConfig.presets.sovereigneg[r.role] = { skills: [] };
    }
    newConfig.presets.sovereigneg[r.role].model = r.modelValue;
    if (r.pinned) {
      // Per-model entries carry the effort; drop any stale role-level key.
      delete newConfig.presets.sovereigneg[r.role].variant;
    } else if (r.variant && !r.removeVariant) {
      newConfig.presets.sovereigneg[r.role].variant = r.variant;
    } else {
      delete newConfig.presets.sovereigneg[r.role].variant;
    }
  }
  for (const role of REMOVED_ROLES) {
    delete newConfig.presets.sovereigneg[role];
  }

  // Compare canonical JSON so trailing-newline/whitespace differences do not
  // count as changes; write canonical form with a trailing newline.
  const newRaw = JSON.stringify(newConfig, null, 2) + '\n';
  const oldNormalized = JSON.stringify(JSON.parse(configRaw), null, 2) + '\n';
  const presetChanged = newRaw !== oldNormalized;
  const opencodeUpdate = prepareOpencodeConfigUpdate(opts.opencodeConfig, workingCandidates);
  const changed = presetChanged || opencodeUpdate.changed;

  const report = buildReport(results, config);
  if (opts.report) {
    writeFileSync(resolve(ROOT, opts.report), report);
    log(`Report written to ${opts.report}`);
  } else {
    console.log(report);
  }

  if (opencodeUpdate.changed) {
    log(`opencode.json sovereigneg models: +${opencodeUpdate.added.length} added, -${opencodeUpdate.removed.length} removed (${workingCandidates.length} coding models)`);
  }

  if (opts.check) {
    process.exit(changed ? 1 : 0);
  }

  if (opts.dryRun) {
    log(changed ? 'DRY RUN — changes would be made' : 'DRY RUN — no changes needed');
    process.exit(changed ? 1 : 0);
  }

  if (presetChanged) {
    writeFileSync(configPath, newRaw);
    log(`Updated ${configPath}`);
  }
  if (opencodeUpdate.changed) {
    writeFileSync(opencodeUpdate.path, opencodeUpdate.newRaw);
    log(`Updated ${opencodeUpdate.path}`);
  }
  if (!changed) {
    log('No changes — configs already optimal');
  }
}

/** Test a single SovereignEG model with a live chat completion. */
async function testSovereignegModel(modelId, apiKey, apiBase = SOVEREIGNEG_API_BASE) {
  try {
    const res = await fetch(`${apiBase}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 5,
        stream: false
      }),
      signal: AbortSignal.timeout(15000)
    });
    return res.ok;
  } catch {
    return false;
  }
}

const invokedAsScript =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) {
  main().catch(e => {
    error(e.message);
    process.exit(1);
  });
}

export {
  stripModelPrefix,
  ensureSovereignegPrefix,
  normalizeVariant,
  supportedVariants,
  commonVariants,
  resolveVariant,
  pickTopN,
  scoreModel,
  formatDiff,
  formatVariantDiff,
  buildReport,
  parseModelArray,
  serializeModelArray,
  pickBestVariant,
  ROLE_VARIANT_PRIORITY,
  VARIANT_NEAREST,
  DEFAULT_REASONING_VARIANTS,
  REMOVED_ROLES,
  isNonChatModel,
  normalizeModels,
  buildOpencodeModelsMap,
  prepareOpencodeConfigUpdate,
  monthsSince,
};
