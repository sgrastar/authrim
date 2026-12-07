#!/usr/bin/env node

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MARKER = '<!-- authrim-ci-coverage-summary -->';
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.svelte']);
const EXCLUDED_PACKAGES = new Set([
  '@authrim/ar-admin-console',
  '@authrim/ar-admin-ui',
  '@authrim/ar-login-ui',
]);
const IGNORED_DIRS = new Set([
  '.svelte-kit',
  '.turbo',
  '.wrangler',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'playwright-report',
]);

function isIgnoredPath(filePath) {
  return filePath.split(path.sep).some((segment) => IGNORED_DIRS.has(segment));
}

function isSourceLikeFile(filePath) {
  const ext = path.extname(filePath);
  return SOURCE_EXTENSIONS.has(ext) && !filePath.endsWith('.d.ts');
}

function isTestFile(filePath) {
  return (
    filePath.includes(`${path.sep}__tests__${path.sep}`) ||
    /\.test\.[cm]?[jt]sx?$/.test(filePath) ||
    /\.spec\.[cm]?[jt]sx?$/.test(filePath)
  );
}

function countNonBlankLines(content) {
  return content.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

function countMatches(content, regex) {
  return Array.from(content.matchAll(regex)).length;
}

function formatPct(value) {
  return typeof value === 'number' ? `${value.toFixed(2)}%` : '-';
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function walk(dir) {
  if (!(await pathExists(dir))) return [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (isIgnoredPath(entryPath)) continue;

    if (entry.isDirectory()) {
      files.push(...(await walk(entryPath)));
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }

  return files;
}

async function readCoverageSummary(packageDir) {
  const summaryPath = path.join(packageDir, 'coverage', 'coverage-summary.json');
  if (await pathExists(summaryPath)) {
    const summary = JSON.parse(await fs.readFile(summaryPath, 'utf8'));
    return summary.total ?? null;
  }

  const finalPath = path.join(packageDir, 'coverage', 'coverage-final.json');
  if (!(await pathExists(finalPath))) return null;

  const coverageFinal = JSON.parse(await fs.readFile(finalPath, 'utf8'));
  return summarizeCoverageFinal(coverageFinal);
}

function createMetric(total, covered) {
  return {
    total,
    covered,
    skipped: 0,
    pct: total > 0 ? (covered / total) * 100 : 100,
  };
}

function summarizeCoverageFinal(coverageFinal) {
  const aggregate = {
    lines: { total: 0, covered: 0 },
    statements: { total: 0, covered: 0 },
    functions: { total: 0, covered: 0 },
    branches: { total: 0, covered: 0 },
  };

  for (const fileCoverage of Object.values(coverageFinal)) {
    const coveredLines = new Set();
    const allLines = new Set();

    for (const [statementId, location] of Object.entries(fileCoverage.statementMap ?? {})) {
      const line = location.start?.line;
      if (typeof line !== 'number') continue;
      allLines.add(line);
      if ((fileCoverage.s?.[statementId] ?? 0) > 0) {
        coveredLines.add(line);
      }
    }

    aggregate.lines.total += allLines.size;
    aggregate.lines.covered += coveredLines.size;

    const statementCounts = Object.values(fileCoverage.s ?? {});
    aggregate.statements.total += statementCounts.length;
    aggregate.statements.covered += statementCounts.filter((count) => count > 0).length;

    const functionCounts = Object.values(fileCoverage.f ?? {});
    aggregate.functions.total += functionCounts.length;
    aggregate.functions.covered += functionCounts.filter((count) => count > 0).length;

    for (const branchCounts of Object.values(fileCoverage.b ?? {})) {
      aggregate.branches.total += branchCounts.length;
      aggregate.branches.covered += branchCounts.filter((count) => count > 0).length;
    }
  }

  return {
    lines: createMetric(aggregate.lines.total, aggregate.lines.covered),
    statements: createMetric(aggregate.statements.total, aggregate.statements.covered),
    functions: createMetric(aggregate.functions.total, aggregate.functions.covered),
    branches: createMetric(aggregate.branches.total, aggregate.branches.covered),
  };
}

async function collectPackageStats(repoRoot) {
  const packagesRoot = path.join(repoRoot, 'packages');
  const entries = await fs.readdir(packagesRoot, { withFileTypes: true });
  const packageDirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(packagesRoot, entry.name))
    .sort();

  const packages = [];
  const totals = {
    codeLines: 0,
    codeFiles: 0,
    testLines: 0,
    testFiles: 0,
    testCases: 0,
    describeBlocks: 0,
  };

  for (const packageDir of packageDirs) {
    const manifestPath = path.join(packageDir, 'package.json');
    if (!(await pathExists(manifestPath))) continue;

    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    const packageName = manifest.name ?? path.basename(packageDir);
    if (EXCLUDED_PACKAGES.has(packageName)) continue;

    const sourceRoot = path.join(packageDir, 'src');
    const allFiles = (await walk((await pathExists(sourceRoot)) ? sourceRoot : packageDir)).filter(
      isSourceLikeFile
    );
    const testFiles = allFiles.filter(isTestFile);
    const codeFiles = allFiles.filter((file) => !isTestFile(file));

    let codeLines = 0;
    for (const file of codeFiles) {
      codeLines += countNonBlankLines(await fs.readFile(file, 'utf8'));
    }

    let testLines = 0;
    let testCases = 0;
    let describeBlocks = 0;
    for (const file of testFiles) {
      const content = await fs.readFile(file, 'utf8');
      testLines += countNonBlankLines(content);
      testCases += countMatches(content, /\b(?:it|test)\s*(?:\.\w+)?\s*\(/g);
      describeBlocks += countMatches(content, /\bdescribe\s*(?:\.\w+)?\s*\(/g);
    }

    const coverage = await readCoverageSummary(packageDir);
    const status = coverage ? 'covered' : testCases > 0 ? 'coverage missing' : 'no tests';

    totals.codeLines += codeLines;
    totals.codeFiles += codeFiles.length;
    totals.testLines += testLines;
    totals.testFiles += testFiles.length;
    totals.testCases += testCases;
    totals.describeBlocks += describeBlocks;

    packages.push({
      name: packageName,
      status,
      testCases,
      coverage,
    });
  }

  return { packages, totals };
}

function normalizeReportPath(filePath) {
  return filePath.split(path.sep).join('/');
}

function summarizeVitestReport(report, pathFragment) {
  const results = Array.isArray(report.testResults)
    ? report.testResults.filter((result) => {
        if (!pathFragment) return true;
        return normalizeReportPath(String(result.name ?? '')).includes(pathFragment);
      })
    : [];
  const assertions = results.flatMap((result) =>
    Array.isArray(result.assertionResults) ? result.assertionResults : []
  );
  const passed = assertions.filter((assertion) => assertion.status === 'passed').length;
  const failed = assertions.filter((assertion) => assertion.status === 'failed').length;
  const skipped = assertions.filter((assertion) =>
    ['pending', 'skipped', 'todo', 'disabled'].includes(assertion.status)
  ).length;
  const fileFailures = results.filter((result) => result.status === 'failed').length;

  return {
    reported: true,
    success: results.length > 0 && failed === 0 && fileFailures === 0,
    files: results.length,
    total: assertions.length,
    passed,
    failed,
    skipped,
  };
}

function summarizeAuthrimReport(report) {
  const cases = report?.cases ?? {};
  const values = [report?.files, cases.total, cases.passed, cases.failed, cases.skipped];
  if (!values.every(Number.isSafeInteger)) {
    throw new Error('OAuth/OIDC regression report contains invalid counts');
  }
  return {
    reported: true,
    success: report.success === true,
    files: report.files,
    total: cases.total,
    passed: cases.passed,
    failed: cases.failed,
    skipped: cases.skipped,
  };
}

async function readJsonReport(envName) {
  const reportPath = process.env[envName]?.trim();
  if (!reportPath) return null;
  if (!(await pathExists(reportPath))) {
    throw new Error(`${envName} does not exist: ${reportPath}`);
  }
  return JSON.parse(await fs.readFile(reportPath, 'utf8'));
}

function assertCoverageStatsReport(report) {
  if (
    !report ||
    typeof report !== 'object' ||
    !Array.isArray(report.packages) ||
    !report.totals ||
    typeof report.totals !== 'object'
  ) {
    throw new Error('Package coverage stats report is invalid');
  }
  return report;
}

function unreportedSuite() {
  return {
    reported: false,
    success: false,
    files: null,
    total: null,
    passed: null,
    failed: null,
    skipped: null,
  };
}

async function collectRepositorySuiteStats() {
  const integrationReport = await readJsonReport('AUTHRIM_INTEGRATION_REPORT');
  const oauthReport = await readJsonReport('AUTHRIM_OAUTH_OIDC_REPORT');
  const matricesReport = await readJsonReport('AUTHRIM_SECURITY_MATRICES_REPORT');
  const scaleOutPhase1Report = await readJsonReport('AUTHRIM_SCALE_OUT_PHASE1_REPORT');
  const controlPlaneReport = await readJsonReport('AUTHRIM_CONTROL_PLANE_REPORT');
  const integration = integrationReport
    ? summarizeVitestReport(integrationReport)
    : unreportedSuite();
  const oauth = oauthReport ? summarizeAuthrimReport(oauthReport) : unreportedSuite();
  const scaleOutPhase1 = scaleOutPhase1Report
    ? summarizeVitestReport(scaleOutPhase1Report)
    : unreportedSuite();
  const controlPlane = controlPlaneReport
    ? summarizeVitestReport(controlPlaneReport)
    : unreportedSuite();

  const definitions = [
    {
      name: 'Canonical integration',
      readmePath: 'test/integration/README.md',
      purpose: 'Cross-package protocol, tenant, and runtime flows',
      evidence: '308-row constrained 3-wise tenant matrix + lifecycle flows',
      result: integration,
    },
    {
      name: 'Tenant D1 control plane',
      readmePath: 'scripts/control-plane/control-plane-traceability.json',
      purpose: 'Runtime routing, capacity, recovery, and release gates',
      evidence: 'Traceability-backed local control-plane contracts',
      result: controlPlane,
    },
    {
      name: 'Scale-out Phase 1 correctness',
      readmePath: 'test/scale-out-correctness-phase1/PLAN.md',
      purpose: 'Predictive provisioning, retry, idempotency, and evidence integrity',
      evidence: 'Deterministic shared-pool and tenant-exclusive harness contracts',
      result: scaleOutPhase1,
    },
    {
      name: 'OAuth/OIDC regressions',
      readmePath: 'test/regression-gates/oauth-oidc/README.md',
      purpose: 'Confirmed security finding regressions',
      evidence: oauth.reported
        ? `${oauth.total} manifest-defined regression checks`
        : 'manifest-driven',
      result: oauth,
    },
    {
      name: 'Authorization matrix',
      readmePath: 'test/security-matrices/authorize-matrix/README.md',
      purpose: 'SSO, session, consent, PAR, JAR, PKCE, redirects, JARM',
      evidence: '100% legal pairs + selected 3-wise (meta-tested)',
      pathFragment: '/test/security-matrices/authorize-matrix/',
    },
    {
      name: 'Token matrix',
      readmePath: 'test/security-matrices/token-matrix/README.md',
      purpose: 'Client auth, code state, PKCE, DPoP, issuance failures',
      evidence: '100% legal pairs + selected 3-wise (meta-tested)',
      pathFragment: '/test/security-matrices/token-matrix/',
    },
    {
      name: 'Runtime-topology matrix',
      readmePath: 'test/security-matrices/runtime-topology-matrix/README.md',
      purpose: 'Host, tenant, registry, issuer, cache, service bindings',
      evidence: '5 matrices; 6 required 3-wise groups + legal pairs',
      pathFragment: '/test/security-matrices/runtime-topology-matrix/',
    },
    {
      name: 'State-transition matrix',
      readmePath: 'test/security-matrices/state-transition-matrix/README.md',
      purpose: 'Refresh, Device, CIBA, Queue transitions and side effects',
      evidence: '8 matrices; legal pairs + selected 3-wise',
      pathFragment: '/test/security-matrices/state-transition-matrix/',
    },
    {
      name: 'End-user authorization matrix',
      readmePath: 'test/security-matrices/end-user-authz-matrix/README.md',
      purpose: 'RBAC, ABAC, ReBAC and their order of evaluation via Check API and id_token claims',
      evidence:
        '4 matrices; 2,772 raw, 1,858 legal; full 3-wise (RBAC) + exhaustive (ABAC, ReBAC, cross-model)',
      pathFragment: '/test/security-matrices/end-user-authz-matrix/',
    },
  ];

  for (const definition of definitions) {
    if (!(await pathExists(path.resolve(process.cwd(), definition.readmePath)))) {
      throw new Error(`Repository suite README does not exist: ${definition.readmePath}`);
    }
  }

  return definitions.map((definition) => ({
    ...definition,
    result:
      definition.result ??
      (matricesReport
        ? summarizeVitestReport(matricesReport, definition.pathFragment)
        : unreportedSuite()),
  }));
}

function formatSuiteName(name, readmePath) {
  const repository = process.env.GITHUB_REPOSITORY?.trim();
  const revision = process.env.GITHUB_SHA?.trim();
  const serverUrl = process.env.GITHUB_SERVER_URL?.trim() || 'https://github.com';

  if (!repository || !revision) {
    return `[${name}](${readmePath})`;
  }

  return `[${name}](${serverUrl}/${repository}/blob/${revision}/${readmePath})`;
}

function formatSize(bytes, divisor, unit) {
  return Number.isFinite(bytes) ? `${(bytes / divisor).toFixed(2)} ${unit}` : '-';
}

export function buildComment({ packages, totals, repositorySuites, packageSizes }) {
  const sha = process.env.GITHUB_SHA ? process.env.GITHUB_SHA.slice(0, 7) : 'local';
  const generatedAt = new Date().toISOString();

  const overviewRows = [
    ['Real code lines', totals.codeLines],
    ['Real code files', totals.codeFiles],
    ['Test code lines', totals.testLines],
    ['Test code files', totals.testFiles],
    ['Test case definitions', totals.testCases],
    ['Describe blocks', totals.describeBlocks],
    ['Real code + test total', totals.codeLines + totals.testLines],
    [
      'All packages uncompressed',
      formatSize(packageSizes?.totals?.uncompressedBytes, 1024 ** 2, 'MiB'),
    ],
    ['All packages gzip', formatSize(packageSizes?.totals?.gzipBytes, 1024 ** 2, 'MiB')],
  ];

  const coverageByName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const rows = packageSizes
    ? packageSizes.packages.map((pkg) => ({ ...coverageByName.get(pkg.name), ...pkg }))
    : packages;
  const packageRows = rows.map((pkg) => {
    const coverage = pkg.coverage;
    return [
      pkg.name,
      pkg.testCases ?? '-',
      formatPct(coverage?.statements?.pct),
      formatPct(coverage?.branches?.pct),
      formatPct(coverage?.functions?.pct),
      formatSize(pkg.uncompressedBytes, 1024, 'KiB'),
      formatSize(pkg.gzipBytes, 1024, 'KiB'),
    ];
  });
  const repositorySuiteRows = repositorySuites.map(
    ({ name, readmePath, purpose, evidence, result }) => [
      formatSuiteName(name, readmePath),
      result.reported ? (result.success ? 'passed' : 'failed') : 'not reported',
      result.total ?? '-',
      purpose,
      evidence,
    ]
  );

  return `${MARKER}
## Coverage Summary

Generated after **Lint, Type Check, Test, and Build** completed for \`${sha}\`.
Admin Console is excluded from coverage and code/test counts while it is under development. Admin UI and Login UI are excluded while their coverage is being refined. Their build sizes are included.

### Overview

| Metric | Value |
| --- | ---: |
${overviewRows.map(([label, value]) => `| ${label} | ${value} |`).join('\n')}

### Packages

| Package | Test cases | stmts | branches | funcs | Uncompressed | Gzip |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
${packageRows.map((row) => `| ${row.join(' | ')} |`).join('\n')}

Sizes sum build output files (API/shared/setup: dist; UI: .svelte-kit/cloudflare), excluding source maps, type declarations, build metadata, and tests. Gzip is measured per file with Node.js defaults. These are build artifact sizes, not bundled Worker upload sizes.

### Repository Test Suites

| Suite | status | Cases | Tests | Combinations |
| --- | --- | ---: | --- | --- |
${repositorySuiteRows.map((row) => `| ${row.join(' | ')} |`).join('\n')}

_Updated at ${generatedAt}._
`;
}

async function githubRequest(method, apiPath, body) {
  const token = process.env.GITHUB_TOKEN;
  const response = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub API ${method} ${apiPath} failed: ${response.status} ${text}`);
  }

  if (response.status === 204) return null;
  return response.json();
}

async function upsertPullRequestComment(body) {
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = process.env.PR_NUMBER;
  const token = process.env.GITHUB_TOKEN;

  if (!repo || !prNumber || !token) {
    console.log(body);
    console.log(
      'Skipping GitHub comment because PR_NUMBER, GITHUB_REPOSITORY, or GITHUB_TOKEN is missing.'
    );
    return;
  }

  const comments = await githubRequest(
    'GET',
    `/repos/${repo}/issues/${prNumber}/comments?per_page=100`
  );
  const existing = comments.find((comment) => comment.body?.includes(MARKER));

  if (existing) {
    await githubRequest('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body });
  } else {
    await githubRequest('POST', `/repos/${repo}/issues/${prNumber}/comments`, { body });
  }
}

async function main() {
  const statsOutputPath = process.env.AUTHRIM_COVERAGE_STATS_OUTPUT?.trim();
  const collectedStats = statsOutputPath ? await collectPackageStats(process.cwd()) : null;
  if (statsOutputPath && collectedStats) {
    await fs.mkdir(path.dirname(statsOutputPath), { recursive: true });
    await fs.writeFile(statsOutputPath, `${JSON.stringify(collectedStats)}\n`);
    console.log(`Package coverage stats written to ${statsOutputPath}`);
    return;
  }

  const statsReport = await readJsonReport('AUTHRIM_COVERAGE_STATS_REPORT');
  const stats = statsReport
    ? assertCoverageStatsReport(statsReport)
    : await collectPackageStats(process.cwd());
  const repositorySuites = await collectRepositorySuiteStats();
  const packageSizes = await readJsonReport('AUTHRIM_PACKAGE_SIZES_REPORT');
  const body = buildComment({ ...stats, repositorySuites, packageSizes });

  try {
    await upsertPullRequestComment(body);
  } catch (error) {
    console.warn(error instanceof Error ? error.message : String(error));
    console.warn('Coverage summary comment could not be published; continuing without failing CI.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
