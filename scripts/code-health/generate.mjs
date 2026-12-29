#!/usr/bin/env node
/* global process, fetch, console */

/**
 * Generates an objective v1 Code Health artifact bundle for Magnus-Gille/mimir
 * using zero extra dependencies (Node 22 + existing TypeScript compiler API).
 *
 * Usage:
 *   node scripts/code-health/generate.mjs --out dist/code-health [--coverage dist/coverage/coverage-summary.json]
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const SLOTS_PATH = path.join(__dirname, 'slots.json');
const CI_WORKFLOW_REL = '.github/workflows/ci.yml';
const COMPLEXITY_THRESHOLD = 15;
const METRIC_VERSION = 'objective-metrics-v1';
const WINDOW_DAYS = 28;
const DAY_MS = 24 * 60 * 60 * 1000;
const CI_PRIORITY = ['failure', 'infra_failure', 'unknown', 'pending', 'cancelled', 'skipped', 'success'];
const EXPECTED_JOBS = [
  {
    "ref": "ref:job-test",
    "name": "test",
    "line": 11
  }
];

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function isoSeconds(date = new Date()) {
  return new Date(date).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function parseArgs(argv) {
  let outDir = path.join(REPO_ROOT, 'dist', 'code-health');
  let coveragePath = null;
  let skipCi = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) {
      outDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--coverage' && argv[i + 1]) {
      coveragePath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--skip-ci') {
      skipCi = true;
    }
  }
  return { outDir, coveragePath, skipCi };
}

function listSourceFiles(rootDir) {
  const srcRoot = path.join(rootDir, 'src');
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        entry.isFile()
        && /\.tsx?$/.test(entry.name)
        && !entry.name.endsWith('.d.ts')
        && !/\.(test|spec)\.tsx?$/.test(entry.name)
      ) {
        files.push(rel);
      }
    }
  }
  walk(srcRoot);
  return files.sort();
}

function resolveCommitSha() {
  const fromEnv = (process.env.GITHUB_SHA || '').trim();
  if (/^[a-f0-9]{40}$/.test(fromEnv)) return fromEnv;
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
}

function isFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
    || ts.isConstructorDeclaration(node)
  );
}

const LOGICAL_OPS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

function computeFunctionComplexity(fnNode) {
  let score = 1;
  function visit(node) {
    if (node !== fnNode && isFunctionLike(node)) return;
    if (
      ts.isIfStatement(node)
      || ts.isForStatement(node)
      || ts.isForInStatement(node)
      || ts.isForOfStatement(node)
      || ts.isWhileStatement(node)
      || ts.isDoStatement(node)
      || ts.isCaseClause(node)
      || ts.isCatchClause(node)
      || ts.isConditionalExpression(node)
    ) {
      score += 1;
    } else if (ts.isBinaryExpression(node) && LOGICAL_OPS.has(node.operatorToken.kind)) {
      score += 1;
    }
    ts.forEachChild(node, visit);
  }
  if (fnNode.body) ts.forEachChild(fnNode.body, visit);
  return score;
}

function measureComplexity(sourceFiles) {
  let eligibleFunctions = 0;
  let aboveThreshold = 0;
  const highFunctions = [];

  for (const rel of sourceFiles) {
    const full = path.join(REPO_ROOT, rel);
    const content = fs.readFileSync(full, 'utf8');
    const kind = rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true, kind);

    function walk(node) {
      if (isFunctionLike(node) && node.body) {
        const score = computeFunctionComplexity(node);
        eligibleFunctions += 1;
        if (score > COMPLEXITY_THRESHOLD) {
          aboveThreshold += 1;
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          highFunctions.push({ file: rel, line: pos.line + 1, complexity: score });
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(sf);
  }

  highFunctions.sort((a, b) => b.complexity - a.complexity || a.file.localeCompare(b.file) || a.line - b.line);
  return {
    tool: { name: 'typescript-ast-complexity', version: ts.version },
    configDigest: sha256(JSON.stringify({
      algorithm: 'cyclomatic-complexity-v1',
      threshold: COMPLEXITY_THRESHOLD,
      typescript: ts.version,
    })),
    payload: {
      algorithm: 'cyclomatic-complexity-v1',
      threshold: COMPLEXITY_THRESHOLD,
      eligible_functions: eligibleFunctions,
      above_threshold_functions: aboveThreshold,
    },
    evidence: {
      threshold: COMPLEXITY_THRESHOLD,
      eligible_functions: eligibleFunctions,
      above_threshold_functions: aboveThreshold,
      top: highFunctions.slice(0, 30),
    },
  };
}

function readCoverageSummary(coveragePath, sourceFiles) {
  if (!coveragePath || !fs.existsSync(coveragePath)) return null;
  const summary = JSON.parse(fs.readFileSync(coveragePath, 'utf8'));
  const inventorySet = new Set(sourceFiles);
  let covered = 0;
  let eligible = 0;
  let emittedFiles = 0;

  for (const [rawKey, entry] of Object.entries(summary)) {
    if (rawKey === 'total' || !entry || typeof entry !== 'object') continue;
    const rel = path.relative(REPO_ROOT, path.resolve(REPO_ROOT, rawKey)).split(path.sep).join('/');
    if (!inventorySet.has(rel)) continue;
    const lines = entry.lines;
    if (!lines || typeof lines.total !== 'number' || typeof lines.covered !== 'number') continue;
    emittedFiles += 1;
    eligible += lines.total;
    covered += lines.covered;
  }

  if (eligible < 1 || emittedFiles < 1) return null;

  const vitestPkgPath = path.join(REPO_ROOT, 'node_modules', 'vitest', 'package.json');
  const vitestVersion = fs.existsSync(vitestPkgPath)
    ? JSON.parse(fs.readFileSync(vitestPkgPath, 'utf8')).version
    : 'unknown';

  return {
    tool: { name: 'vitest-v8-coverage', version: vitestVersion },
    configDigest: sha256(JSON.stringify({ measure: 'lines', provider: 'v8', vitest: vitestVersion })),
    payload: {
      profile_refs: ['ref:coverage-profile-clean'],
      measure: 'lines',
      covered,
      eligible,
      emitted_source_files: emittedFiles,
      eligible_source_files: sourceFiles.length,
      includes_inline_tests: false,
      clean_profiles: true,
      source_inventory: 'complete-declared-inventory',
    },
    evidence: {
      covered,
      eligible,
      emitted_source_files: emittedFiles,
      eligible_source_files: sourceFiles.length,
    },
  };
}

function mapConclusion(conclusion, status) {
  if (status && status !== 'completed') return 'pending';
  if (conclusion === 'success') return 'success';
  if (conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'action_required') return 'failure';
  if (conclusion === 'cancelled') return 'cancelled';
  if (conclusion === 'skipped' || conclusion === 'neutral') return 'skipped';
  if (conclusion === 'startup_failure' || conclusion === 'stale') return 'infra_failure';
  return 'unknown';
}

async function ghGet(url, token) {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'mimir-code-health-producer/1.0',
    },
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${url}`);
  return res.json();
}

async function measureCiFirstAttempt(owner, repo, observedAtDate) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
  if (!token) return null;

  const workflowBytes = fs.readFileSync(path.join(REPO_ROOT, CI_WORKFLOW_REL));
  const workflowConfigDigest = sha256(workflowBytes);
  const windowEndMs = Date.UTC(
    observedAtDate.getUTCFullYear(),
    observedAtDate.getUTCMonth(),
    observedAtDate.getUTCDate()
  );
  const windowStartMs = windowEndMs - WINDOW_DAYS * DAY_MS;
  const windowStart = isoSeconds(windowStartMs);
  const windowEnd = isoSeconds(windowEndMs);

  const rawRuns = [];
  for (let page = 1; page <= 5; page += 1) {
    const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=100&page=${page}`;
    const body = await ghGet(url, token);
    const items = Array.isArray(body.workflow_runs) ? body.workflow_runs : [];
    for (const run of items) {
      const createdMs = Date.parse(run.created_at);
      if (!Number.isFinite(createdMs)) continue;
      if (createdMs >= windowStartMs && createdMs < windowEndMs) rawRuns.push(run);
    }
    if (items.length < 100) break;
    const oldest = Date.parse(items[items.length - 1].created_at);
    if (Number.isFinite(oldest) && oldest < windowStartMs) break;
  }

  rawRuns.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
  const runs = [];
  const runEvidenceRefs = {};
  for (const run of rawRuns) {
    const jobsBody = await ghGet(`https://api.github.com/repos/${owner}/${repo}/actions/runs/${run.id}/attempts/1/jobs?per_page=50`, token);
    const ghJobs = Array.isArray(jobsBody.jobs) ? jobsBody.jobs : [];
    const jobs = EXPECTED_JOBS.map((expected) => {
      const found = ghJobs.find((j) => String(j.name || '').toLowerCase() === expected.name.toLowerCase()) || null;
      return {
        job_ref: expected.ref,
        conclusion: found ? mapConclusion(found.conclusion, found.status) : 'unknown',
      };
    });
    const overallConclusion = CI_PRIORITY.find((c) => jobs.some((j) => j.conclusion === c)) || 'unknown';
    const runRef = `ref:ci-run-${run.id}`;
    runEvidenceRefs[runRef] = { kind: 'github-run', run_id: run.id, attempt: 1 };
    runs.push({
      run_ref: runRef,
      commit: run.head_sha,
      created_at: isoSeconds(run.created_at),
      attempt: 1,
      latest_attempt: Math.max(1, Number(run.run_attempt) || 1),
      jobs,
      overall_conclusion: overallConclusion,
    });
  }

  return {
    tool: { name: 'github-actions-api', version: '2022-11-28' },
    configDigest: workflowConfigDigest,
    scopeDigest: sha256(JSON.stringify({
      branch: 'main',
      event: 'push',
      workflow: CI_WORKFLOW_REL,
      expected_jobs: EXPECTED_JOBS.map((j) => j.name),
    })),
    runEvidenceRefs,
    payload: {
      branch: 'main',
      event: 'push',
      workflow_ref: 'ref:workflow-ci-main',
      workflow_config_digest: { algorithm: 'sha256', value: workflowConfigDigest },
      expected_job_refs: EXPECTED_JOBS.map((j) => j.ref),
      window_start: windowStart,
      window_end: windowEnd,
      runs,
      expected_run_count: runs.length,
      run_inventory_ref: 'ref:ci-run-inventory',
    },
    evidence: {
      window_start: windowStart,
      window_end: windowEnd,
      run_count: runs.length,
      run_ids: rawRuns.map((r) => r.id),
    },
  };
}

function unknownMetric(slotRef, unit, observedAt) {
  return {
    slot_ref: slotRef,
    status: 'unknown',
    reason: 'not-collected',
    observed_at: observedAt,
    unit,
    source: null,
    population: null,
    payload: null,
  };
}

function collectRefs(value, out, isRoot = true) {
  if (typeof value === 'string') {
    if (value.startsWith('ref:')) out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, out, false);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (isRoot && k === 'snapshot_id') continue;
      collectRefs(v, out, false);
    }
  }
}

async function main() {
  const { outDir, coveragePath, skipCi } = parseArgs(process.argv.slice(2));
  const registry = JSON.parse(fs.readFileSync(SLOTS_PATH, 'utf8'));
  const owner = registry.repository.owner;
  const repo = registry.repository.name;
  const commit = resolveCommitSha();
  const observedDate = new Date();
  const observedAt = isoSeconds(observedDate);
  const runId = Math.max(1, Number.parseInt(process.env.GITHUB_RUN_ID || '1', 10) || 1);
  const attempt = Math.max(1, Number.parseInt(process.env.GITHUB_RUN_ATTEMPT || '1', 10) || 1);
  const runRef = `ref:github-run-${runId}-attempt-${attempt}`;

  const slotsByMetric = new Map(registry.slots.map((s) => [s.metric, s]));
  const sourceFiles = listSourceFiles(REPO_ROOT);
  const srcScopeDigest = sha256(JSON.stringify(sourceFiles));

  fs.mkdirSync(path.join(outDir, 'snapshots'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'evidence'), { recursive: true });

  const writeJson = (relPath, data) => {
    const full = path.join(outDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  };

  writeJson('evidence/slots.json', registry);
  writeJson('evidence/inventory.json', { files: sourceFiles, sha256: srcScopeDigest });

  const refs = {
    [runRef]: { kind: 'github-run', run_id: runId, attempt },
    'ref:inventory-src': { kind: 'artifact-file', path: 'evidence/inventory.json' },
  };
  for (const slot of registry.slots) {
    refs[slot.slot_ref] = { kind: 'artifact-file', path: 'evidence/slots.json' };
  }

  const complexity = measureComplexity(sourceFiles);
  writeJson('evidence/complexity.json', complexity.evidence);
  refs['ref:complexity-summary'] = { kind: 'artifact-file', path: 'evidence/complexity.json' };
  const complexSlot = slotsByMetric.get('complex_functions');

  let coverageMetric = unknownMetric(slotsByMetric.get('coverage').slot_ref, 'lines', observedAt);
  const cov = readCoverageSummary(coveragePath, sourceFiles);
  if (cov) {
    writeJson('evidence/coverage.json', cov.evidence);
    refs['ref:coverage-profile-clean'] = { kind: 'artifact-file', path: 'evidence/coverage.json' };
    const covSlot = slotsByMetric.get('coverage');
    coverageMetric = {
      slot_ref: covSlot.slot_ref,
      status: 'measured',
      reason: null,
      observed_at: observedAt,
      unit: 'lines',
      source: {
        run_ref: runRef,
        attempt,
        tool: cov.tool,
        language: covSlot.language,
        platform: covSlot.platform,
        feature_refs: [],
        metric_version: METRIC_VERSION,
        scope_version: covSlot.scope_version,
        config_digest: { algorithm: 'sha256', value: cov.configDigest },
        scope_digest: { algorithm: 'sha256', value: srcScopeDigest },
      },
      population: { included_refs: ['ref:inventory-src'], excluded_refs: [] },
      payload: cov.payload,
    };
  }

  let ciMetric = unknownMetric(slotsByMetric.get('ci_first_attempt').slot_ref, 'runs', observedAt);
  if (!skipCi) {
    const ci = await measureCiFirstAttempt(owner, repo, observedDate);
    if (ci) {
      writeJson('evidence/ci.json', ci.evidence);
      refs['ref:workflow-ci-main'] = { kind: 'source', path: CI_WORKFLOW_REL, line: 1 };
      for (const job of EXPECTED_JOBS) {
        refs[job.ref] = { kind: 'source', path: CI_WORKFLOW_REL, line: job.line };
      }
      refs['ref:ci-run-inventory'] = { kind: 'artifact-file', path: 'evidence/ci.json' };
      Object.assign(refs, ci.runEvidenceRefs);
      const ciSlot = slotsByMetric.get('ci_first_attempt');
      ciMetric = {
        slot_ref: ciSlot.slot_ref,
        status: 'measured',
        reason: null,
        observed_at: observedAt,
        unit: 'runs',
        source: {
          run_ref: runRef,
          attempt,
          tool: ci.tool,
          language: ciSlot.language,
          platform: ciSlot.platform,
          feature_refs: [],
          metric_version: METRIC_VERSION,
          scope_version: ciSlot.scope_version,
          config_digest: { algorithm: 'sha256', value: ci.configDigest },
          scope_digest: { algorithm: 'sha256', value: ci.scopeDigest },
        },
        population: { included_refs: ['ref:ci-run-inventory'], excluded_refs: [] },
        payload: ci.payload,
      };
    }
  }

  const snapshot = {
    contract_version: '1.0',
    snapshot_id: `ref:${repo}-objective-${commit.slice(0, 12)}-${runId}-${attempt}`,
    supersedes_ref: null,
    correction_ref: null,
    repository: { owner, name: repo },
    commit,
    observed_at: observedAt,
    metrics: {
      complex_functions: {
        slot_ref: complexSlot.slot_ref,
        status: 'measured',
        reason: null,
        observed_at: observedAt,
        unit: 'functions',
        source: {
          run_ref: runRef,
          attempt,
          tool: complexity.tool,
          language: complexSlot.language,
          platform: complexSlot.platform,
          feature_refs: [],
          metric_version: METRIC_VERSION,
          scope_version: complexSlot.scope_version,
          config_digest: { algorithm: 'sha256', value: complexity.configDigest },
          scope_digest: { algorithm: 'sha256', value: srcScopeDigest },
        },
        population: { included_refs: ['ref:inventory-src', 'ref:complexity-summary'], excluded_refs: [] },
        payload: complexity.payload,
      },
      unused_candidates: unknownMetric(slotsByMetric.get('unused_candidates').slot_ref, 'candidates', observedAt),
      coverage: coverageMetric,
      ci_first_attempt: ciMetric,
      confirmed_regressions: unknownMetric(slotsByMetric.get('confirmed_regressions').slot_ref, 'regressions', observedAt),
    },
  };

  const usedRefs = new Set();
  collectRefs(snapshot, usedRefs, true);
  const unresolvedRefs = [...usedRefs].filter((r) => !(r in refs));
  if (unresolvedRefs.length > 0) {
    console.error('Unresolved evidence-index refs in snapshot:', unresolvedRefs);
    process.exit(1);
  }

  writeJson(`snapshots/${repo}.json`, snapshot);
  writeJson('evidence-index.json', { version: '1.0', refs });
  writeJson('manifest.json', {
    contract_version: '1.0',
    repo_owner: owner,
    repo_name: repo,
    commit_sha: commit,
    snapshots: [`snapshots/${repo}.json`],
    evidence_index: 'evidence-index.json',
  });

  console.log(`Generated valid objective bundle in ${outDir}:`);
  console.log(`  complex_functions: ${complexity.payload.above_threshold_functions}/${complexity.payload.eligible_functions} above ${COMPLEXITY_THRESHOLD}`);
  console.log(`  coverage: ${coverageMetric.status === 'measured' ? `${coverageMetric.payload.covered}/${coverageMetric.payload.eligible} lines (${Math.round((coverageMetric.payload.covered / Math.max(1, coverageMetric.payload.eligible)) * 100)}%)` : coverageMetric.status}`);
  console.log(`  ci_first_attempt: ${ciMetric.status === 'measured' ? `${ciMetric.payload.runs.length} runs` : ciMetric.status}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
