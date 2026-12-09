/**
 * refresh-sovereigneg-models.test.mjs
 * Tests for the SovereignEG model picker script (run with `node --test scripts/refresh-sovereigneg/refresh-sovereigneg-models.test.mjs`)
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..');
const SCRIPT = resolve(ROOT, 'scripts/refresh-sovereigneg/refresh-sovereigneg-models.mjs');
const FIXTURES = resolve(ROOT, 'scripts/test-fixtures-sovereigneg');

import {
  stripModelPrefix,
  ensureSovereignegPrefix,
  normalizeVariant,
  supportedVariants,
  commonVariants,
  resolveVariant,
  pickTopN,
  scoreModel,
  formatVariantDiff,
  buildReport,
  pickBestVariant,
  parseModelArray,
  serializeModelArray,
  isNonChatModel,
  normalizeModels,
  buildOpencodeModelsMap,
  prepareOpencodeConfigUpdate,
  monthsSince,
} from './refresh-sovereigneg-models.mjs';

function runScript(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [SCRIPT, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => stdout += d);
    child.stderr.on('data', d => stderr += d);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.on('error', reject);
  });
}

describe('refresh-sovereigneg-models.mjs CLI', () => {
  before(() => {
    mkdirSync(FIXTURES, { recursive: true });
  });

  after(() => {
    if (existsSync(FIXTURES)) rmSync(FIXTURES, { recursive: true, force: true });
  });

  test('shows help with --help', async () => {
    const { code, stdout } = await runScript(['--help']);
    assert.equal(code, 0);
    assert.ok(stdout.includes('Usage:'));
    assert.ok(stdout.includes('--config'));
    assert.ok(stdout.includes('--roles'));
    assert.ok(stdout.includes('--opencode-config'));
    assert.ok(stdout.includes('--dry-run'));
    assert.ok(stdout.includes('--check'));
    assert.ok(stdout.includes('--test-live'));
  });

  test('fails with missing config', async () => {
    const { code, stderr } = await runScript(['--config', 'nonexistent.json']);
    assert.equal(code, 1);
    assert.ok(stderr.includes('Config not found'));
  });

  test('fails with missing roles file', async () => {
    const { code, stderr } = await runScript(['--roles', 'nonexistent.json']);
    assert.equal(code, 1);
    assert.ok(stderr.includes('Roles file not found'));
  });

  test('fails when presets.sovereigneg missing', async () => {
    const badConfig = resolve(FIXTURES, 'bad-config.json');
    writeFileSync(badConfig, JSON.stringify({ presets: {} }, null, 2));
    const { code, stderr } = await runScript([
      '--config', badConfig,
      '--roles', 'scripts/refresh-sovereigneg/sovereigneg-model-roles.json',
      '--dry-run'
    ]);
    assert.equal(code, 2);
    assert.ok(stderr.includes('Missing presets.sovereigneg'));
  });

  test('fails on --config with missing value', async () => {
    const { code } = await runScript(['--config']);
    assert.equal(code, 1);
  });

  test('fails on --roles with missing value', async () => {
    const { code } = await runScript(['--roles']);
    assert.equal(code, 1);
  });

  test('fails gracefully when API is unreachable or unauthorized', async () => {
    const badRoles = resolve(FIXTURES, 'bad-roles.json');
    const roles = JSON.parse(readFileSync(resolve(ROOT, 'scripts/refresh-sovereigneg/sovereigneg-model-roles.json'), 'utf8'));
    roles.global.apiBase = 'http://127.0.0.1:1';
    writeFileSync(badRoles, JSON.stringify(roles, null, 2));
    const { code, stderr } = await runScript(['--roles', badRoles, '--dry-run']);
    assert.equal(code, 3);
    assert.ok(stderr.includes('Failed to fetch SovereignEG models'));
  });
});

describe('prefix and serialization helpers', () => {
  test('stripModelPrefix strips sovereigneg/ but keeps inner org prefix', () => {
    assert.equal(stripModelPrefix('sovereigneg/claude-opus-4.8'), 'claude-opus-4.8');
    assert.equal(stripModelPrefix('sovereigneg/SovereignEG/Qwen3.8-27B-FP8'), 'SovereignEG/Qwen3.8-27B-FP8');
    assert.equal(stripModelPrefix('SovereignEG/Qwen3.8-27B-FP8'), 'SovereignEG/Qwen3.8-27B-FP8');
    assert.equal(stripModelPrefix('claude-opus-4.8'), 'claude-opus-4.8');
  });

  test('ensureSovereignegPrefix adds sovereigneg/ when missing', () => {
    assert.equal(ensureSovereignegPrefix('claude-opus-4.8'), 'sovereigneg/claude-opus-4.8');
    assert.equal(ensureSovereignegPrefix('SovereignEG/Qwen3.8-27B-FP8'), 'sovereigneg/SovereignEG/Qwen3.8-27B-FP8');
    assert.equal(ensureSovereignegPrefix('sovereigneg/claude-opus-4.8'), 'sovereigneg/claude-opus-4.8');
  });

  test('parseModelArray and serializeModelArray round-trip strings and objects', () => {
    const input = [
      { id: 'sovereigneg/claude-opus-4.8', variant: 'high' },
      'sovereigneg/SovereignEG/Qwen3.8-27B-FP8'
    ];
    const parsed = parseModelArray(input);
    assert.deepEqual(parsed, [
      { id: 'claude-opus-4.8', variant: 'high' },
      { id: 'SovereignEG/Qwen3.8-27B-FP8', variant: null }
    ]);
    assert.deepEqual(serializeModelArray(parsed), input);
  });
});

describe('model filtering and normalization', () => {
  test('isNonChatModel filters embeddings, image-gen, audio, and guard models', () => {
    assert.equal(isNonChatModel('all-minilm-l6-v2'), true);
    assert.equal(isNonChatModel('bge-m3'), true);
    assert.equal(isNonChatModel('e5-large-v2'), true);
    assert.equal(isNonChatModel('SovereignEG/embeddinggemma-300m'), true);
    assert.equal(isNonChatModel('llama-nemotron-embed-vl-1b-v2'), true);
    assert.equal(isNonChatModel('flux-2-pro'), true);
    assert.equal(isNonChatModel('bria-3.2'), true);
    assert.equal(isNonChatModel('gemini-3-pro-image'), true);
    assert.equal(isNonChatModel('claude-opus-4.8'), false);
    assert.equal(isNonChatModel('SovereignEG/Qwen3.8-27B-FP8'), false);
    assert.equal(isNonChatModel('deepseek-v4.1-flash'), false);
  });

  test('normalizeModels enriches API models with opencode.json metadata and native SovereignEG fields', () => {
    const rawApi = {
      'claude-opus-4.8': { id: 'claude-opus-4.8', created: 1700000000 },
      'SovereignEG/Qwen3.8-27B-FP8': {
        id: 'SovereignEG/Qwen3.8-27B-FP8',
        display_name: 'Qwen3.8-27B-FP8',
        modality: 'chat',
        status: 'live',
        context_window: 131072,
        published_at: '2026-08-26T14:15:54.557110+00:00',
        supported_parameters: ['reasoning_effort', 'tools']
      },
      'lingsante-3.1-air-vl': {
        id: 'lingsante-3.1-air-vl',
        modality: 'chat',
        status: 'live',
        context_window: 131072,
        max_output_tokens: 16384,
        supported_parameters: ['reasoning']
      },
      'non-chat-embed': { id: 'custom-model', modality: 'embed', status: 'live', context_window: 8192 },
      'sunset-chat': { id: 'old-chat', modality: 'chat', status: 'deprecated', context_window: 8192 },
      'bge-m3': { id: 'bge-m3', created: 1700000000 },
      'unknown-no-meta': { id: 'unknown-no-meta', created: 1700000000 }
    };
    const opencodeMeta = {
      'claude-opus-4.8': { name: 'claude-opus-4.8', limit: { context: 1000000, output: 16384 } },
      'bge-m3': { name: 'bge-m3', limit: { context: 8192, output: 512 } }
    };
    const normalized = normalizeModels(rawApi, opencodeMeta);
    assert.equal(normalized.length, 3);
    assert.equal(normalized[0].id, 'claude-opus-4.8');
    assert.equal(normalized[0].limit.context, 1000000);
    assert.equal(normalized[1].id, 'SovereignEG/Qwen3.8-27B-FP8');
    assert.equal(normalized[1].reasoning, true);
    // reasoning_effort support (via supported_parameters) maps to the full effort ladder
    assert.deepEqual(supportedVariants(normalized[1]), ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(normalized[2].id, 'lingsante-3.1-air-vl');
    assert.equal(normalized[2].attachment, true);
    assert.equal(normalized[2].reasoning, true);
  });

  test('buildOpencodeModelsMap and prepareOpencodeConfigUpdate sync coding models cleanly', () => {
    const tmpOpencode = resolve(FIXTURES, 'opencode-sync.json');
    mkdirSync(FIXTURES, { recursive: true });
    writeFileSync(tmpOpencode, JSON.stringify({
      provider: {
        sovereigneg: {
          npm: '@ai-sdk/openai-compatible',
          models: {
            'bge-m3': { name: 'bge-m3', limit: { context: 8192, output: 512 } },
            'claude-opus-4.8': { name: 'claude-opus-4.8', limit: { context: 1000000, output: 16384 } }
          }
        }
      }
    }, null, 2));

    const candidates = [
      { id: 'lingsante-3.1-air-vl', name: 'lingsante-3.1-air-vl', limit: { context: 131072, output: 16384 }, reasoning: true, attachment: true },
      { id: 'claude-opus-4.8', name: 'claude-opus-4.8', limit: { context: 1000000, output: 0 }, reasoning: false, attachment: false }
    ];
    const map = buildOpencodeModelsMap(candidates);
    assert.deepEqual(Object.keys(map), ['claude-opus-4.8', 'lingsante-3.1-air-vl']);
    assert.equal(map['claude-opus-4.8'].limit.output, 16384);
    assert.equal(map['lingsante-3.1-air-vl'].reasoning, true);
    assert.equal(map['lingsante-3.1-air-vl'].attachment, true);

    const upd = prepareOpencodeConfigUpdate(tmpOpencode, candidates);
    assert.equal(upd.changed, true);
    assert.deepEqual(upd.added, ['lingsante-3.1-air-vl']);
    assert.deepEqual(upd.removed, ['bge-m3']);
  });
});

describe('scoring logic', () => {
  const global = {
    log10ContextMax: 6.0,
    log10OutputMax: 5.7,
    recencyHalfLifeMonths: 6
  };

  test('scoreModel enforces requireAttachment', () => {
    const roleCfg = {
      reasoningWeight: 1.0,
      attachmentWeight: 2.0,
      contextWeight: 0.5,
      outputWeight: 0.5,
      recencyWeight: 0.0,
      keywordWeight: 0.0,
      classHintWeight: 0.0,
      requireAttachment: true
    };
    const textOnly = { id: 'a', limit: { context: 131072, output: 16384 }, reasoning: true, attachment: false };
    const multimodal = { id: 'b', limit: { context: 131072, output: 16384 }, reasoning: false, attachment: true };
    assert.equal(scoreModel(textOnly, roleCfg, global), -Infinity);
    assert.ok(scoreModel(multimodal, roleCfg, global) > 0);
  });

  test('pickTopN respects keepMargin hysteresis and excludes -Infinity', () => {
    const models = [
      { id: 'current-model' },
      { id: 'slightly-better' },
      { id: 'third-model' },
      { id: 'ineligible' }
    ];
    const scored = [
      { model: models[0], score: 2.0 },
      { model: models[1], score: 2.1 },
      { model: models[2], score: 1.5 },
      { model: models[3], score: -Infinity }
    ];
    const picked = pickTopN(models, scored, ['current-model', 'third-model', 'other'], 0.15, 3);
    assert.equal(picked[0], 'current-model');
    assert.ok(!picked.includes('ineligible'));
  });

  test('monthsSince handles unix seconds and ISO dates', () => {
    assert.equal(monthsSince(null), 60);
    assert.equal(monthsSince('invalid'), 60);
    assert.ok(monthsSince(Math.floor(Date.now() / 1000)) <= 1);
  });

  test('scoreModel rewards lower-cost models when lowCostWeight > 0', () => {
    const roleCfg = {
      reasoningWeight: 0,
      attachmentWeight: 0,
      contextWeight: 0,
      outputWeight: 0,
      recencyWeight: 0,
      keywordWeight: 0,
      classHintWeight: 0,
      lowCostWeight: 1.5,
      requireAttachment: false
    };
    const cheap = { id: 'cheap', pricing: { input_per_1m_egp: 1, output_per_1m_egp: 2 } };
    const expensive = { id: 'expensive', pricing: { input_per_1m_egp: 100, output_per_1m_egp: 500 } };
    const free = { id: 'free', cost: { input: 0, output: 0 } };
    const noPricing = { id: 'noprice' };
    assert.ok(scoreModel(free, roleCfg, global) > scoreModel(cheap, roleCfg, global));
    assert.ok(scoreModel(cheap, roleCfg, global) > scoreModel(expensive, roleCfg, global));
    assert.equal(scoreModel(noPricing, roleCfg, global), 0);
  });
});

describe('variant support', () => {
  test('normalizeVariant maps aliases', () => {
    assert.equal(normalizeVariant('Extra High'), 'xhigh');
    assert.equal(normalizeVariant('maximum'), 'max');
    assert.equal(normalizeVariant('none'), 'off');
  });

  test('supportedVariants reads variants array and reasoning_options', () => {
    assert.deepEqual(supportedVariants({ variants: ['low', 'HIGH'] }), ['low', 'high']);
    assert.deepEqual(supportedVariants({ reasoning_options: { type: 'effort' } }), ['low', 'medium', 'high']);
    assert.deepEqual(supportedVariants({}), []);
  });

  test('commonVariants computes intersection ignoring empty sets', () => {
    assert.deepEqual(commonVariants([['low', 'medium', 'high'], [], ['medium', 'high']]), ['medium', 'high']);
  });

  test('resolveVariant removes variant when any picked model lacks variants', () => {
    const candidatesById = new Map([
      ['a', { id: 'a', variants: ['low', 'high'] }],
      ['b', { id: 'b', variants: [] }]
    ]);
    const res = resolveVariant({
      role: 'orchestrator',
      currentVariant: 'high',
      pickedIds: ['a', 'b'],
      candidatesById
    });
    assert.equal(res.removeVariant, true);
    assert.equal(res.changed, true);
  });

  test('pickBestVariant selects the effort the role needs, or the nearest supported variant', () => {
    assert.equal(pickBestVariant(['low', 'medium', 'high', 'max'], 'oracle'), 'high');
    assert.equal(pickBestVariant(['low', 'medium', 'high'], 'orchestrator'), 'high');
    assert.equal(pickBestVariant(['low', 'medium', 'high', 'xhigh', 'max'], 'oracle'), 'xhigh');
    assert.equal(pickBestVariant(['low', 'medium', 'high', 'xhigh', 'max'], 'explorer'), 'low');
    assert.equal(pickBestVariant(['low', 'medium', 'high', 'xhigh', 'max'], 'designer'), 'medium');
    assert.equal(pickBestVariant(['low', 'medium', 'high', 'xhigh', 'max'], 'fixer'), 'medium');
  });

  test('resolveVariant adopts the role-required effort (pinned roles pass currentVariant undefined)', () => {
    const candidatesById = new Map([
      ['qwen', { id: 'qwen', reasoning_options: { type: 'effort' } }]
    ]);
    const res = resolveVariant({
      role: 'oracle',
      currentVariant: undefined,
      pickedIds: ['qwen'],
      candidatesById
    });
    // Effort type advertises low/medium/high; oracle needs xhigh -> nearest supported is high
    assert.equal(res.variant, 'high');
    assert.equal(res.removeVariant, false);
    assert.equal(res.forced, true);
  });

  test('resolveVariant keeps a still-compatible current variant (fallback hysteresis)', () => {
    const candidatesById = new Map([
      ['a', { id: 'a', variants: ['low', 'high'] }]
    ]);
    const res = resolveVariant({
      role: 'fixer',
      currentVariant: 'high',
      pickedIds: ['a'],
      candidatesById
    });
    assert.equal(res.variant, 'high');
    assert.equal(res.changed, false);
    assert.equal(res.forced, false);
  });

  test('buildReport formats SovereignEG report header and changes', () => {
    const configObj = {
      presets: {
        sovereigneg: {
          orchestrator: { model: ['sovereigneg/old-model'], variant: 'high' }
        }
      }
    };
    const report = buildReport([
      {
        role: 'orchestrator',
        picked: ['new-model'],
        pickedSerialized: ['sovereigneg/new-model'],
        variant: 'high',
        removeVariant: false,
        variantChanged: false,
        allCandidates: [{ id: 'new-model', limit: { context: 128000, output: 16384 }, reasoning: true }]
      }
    ], configObj);
    assert.ok(report.includes('# SovereignEG Model Refresh Report'));
    assert.ok(report.includes('sovereigneg/new-model'));
    assert.equal(formatVariantDiff('high', 'high'), '  (unchanged)');
  });
});
