#!/usr/bin/env node
/**
 * scripts/export-tiers.mjs — Générateur des deux dépôts GitHub :
 *   1) dist/freemium-repo/ : Index public, chaîne de recensement, liens GitHub Discussions / Issues
 *      de contestation outillée, formulaire YAML natif `.github/ISSUE_TEMPLATE/dispute-probe.yml`.
 *   2) dist/premium-repo/  : Dossiers techniques complets B2B (réconciliation I10 des lockfiles,
 *      arbre complet des avis OSV transitifs, origine de sonde, ancre registre, empreinte SHA-256).
 *
 * 100 % Natif Node.js ESM, zéro dépendance NPM.
 */

import { mkdirSync, writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { initDatabase, closeDatabase } from '../src/db/database.mjs';
import { computeCensus } from './scan-corpus.mjs';
import { buildFreemiumRecord, buildPremiumRecord } from '../src/engines/tier-exporter.mjs';
import { OUT_OF_SCOPE, PUBLISHED_CLAIM } from '../final-correction.mjs';

export function resolveSourceDateEpoch({ cwd = process.cwd(), env = process.env } = {}) {
  if (env.SOURCE_DATE_EPOCH != null && env.SOURCE_DATE_EPOCH !== '') {
    const n = Number(env.SOURCE_DATE_EPOCH);
    if (!Number.isInteger(n) || n < 0) throw new Error('invalid_source_date_epoch');
    return new Date(n * 1000).toISOString();
  }
  const iso = execFileSync(
    'git',
    ['log', '-1', '--format=%cI', '--', 'src/', 'scripts/'],
    { cwd, encoding: 'utf8' }
  ).trim();
  if (!iso) throw new Error('no_source_anchor');
  return iso;
}

export function verifyDistFreshness({
  db = null,
  outDir = join(process.cwd(), 'dist'),
  driftProbe = null,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  const ownDb = !db;
  const activeDb = db || initDatabase();
  const tmpOut = mkdtempSync(join(tmpdir(), 'repoverify-fresh-'));
  try {
    exportTierRepositories(activeDb, { outDir: tmpOut, cwd, env });
    const filesToCheck = [
      'freemium-repo/index.json',
      'freemium-repo/README.md',
      'freemium-repo/README.fr.md',
      'freemium-repo/verify-local.mjs',
      'freemium-repo/.github/ISSUE_TEMPLATE/dispute-probe.yml',
      'premium-repo/README.md',
      'premium-repo/dossiers.json',
    ];
    const drifted = [];
    for (const rel of filesToCheck) {
      const expectedBytes = readFileSync(join(tmpOut, rel));
      let actualBytes;
      try {
        actualBytes = readFileSync(join(outDir, rel));
      } catch {
        drifted.push(rel);
        continue;
      }
      if (driftProbe?.file === rel) {
        actualBytes = Buffer.concat([actualBytes, Buffer.from(String(driftProbe.append || ''), 'utf8')]);
      }
      if (!actualBytes.equals(expectedBytes)) {
        drifted.push(rel);
      }
    }
    return { fresh: drifted.length === 0, drifted };
  } finally {
    rmSync(tmpOut, { recursive: true, force: true });
    if (ownDb) closeDatabase();
  }
}

export function exportTierRepositories(db, {
  outDir = join(process.cwd(), 'dist'),
  publicRepoSlug = 'origguard/repoverify-freemium',
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  const freemiumDir = join(outDir, 'freemium-repo');
  const issueTplDir = join(freemiumDir, '.github', 'ISSUE_TEMPLATE');
  const workflowsDir = join(freemiumDir, '.github', 'workflows');
  const fixturesDir = join(freemiumDir, 'fixtures', 'pr-agent');
  const premiumDir = join(outDir, 'premium-repo');
  const dossiersDir = join(premiumDir, 'dossiers');

  mkdirSync(issueTplDir, { recursive: true });
  mkdirSync(workflowsDir, { recursive: true });
  mkdirSync(fixturesDir, { recursive: true });
  mkdirSync(dossiersDir, { recursive: true });

  const census = computeCensus(db);

  const rows = db.prepare(`
    WITH latest_b AS (
      SELECT id, owner, name, full_name, scan_scope, ref, findings_json,
             ROW_NUMBER() OVER (PARTITION BY full_name ORDER BY scanned_at DESC, id DESC) AS rn
      FROM behavioral_facts WHERE scan_mode = 'STATIC'
    ),
    latest_o AS (
      SELECT id, owner, name, full_name, ecosystem, packages, vulns_json, ref, status,
             deps_declared, deps_resolved, deps_queried, COALESCE(deps_answered, 0) AS deps_answered,
             lockfile_used, coverage_gate,
             ROW_NUMBER() OVER (PARTITION BY full_name ORDER BY queried_at DESC, id DESC) AS rn
      FROM osv_queries
    ),
    latest_p AS (
      SELECT full_name, consulted, truncated, cause, origin, gate, cap, scope_statement,
             ROW_NUMBER() OVER (PARTITION BY full_name ORDER BY probed_at DESC, id DESC) AS rn
      FROM probe_outcomes
    )
    SELECT r.id AS repo_id, r.full_name, r.stars, r.license, r.archived, r.identity_json,
           b.ref AS behavior_ref, b.findings_json,
           o.ref AS osv_ref, o.vulns_json, o.status AS osv_status,
           o.deps_declared, o.deps_resolved, o.deps_queried, o.deps_answered,
           o.lockfile_used, o.coverage_gate,
           p.consulted AS probe_consulted, p.truncated AS probe_truncated,
           p.cause AS probe_cause, p.origin AS probe_origin, p.scope_statement AS probe_scope,
           m.blobs_json
    FROM repos r
    LEFT JOIN latest_b b ON b.full_name = r.full_name AND b.rn = 1
    LEFT JOIN latest_o o ON o.full_name = r.full_name AND o.rn = 1
    LEFT JOIN latest_p p ON p.full_name = r.full_name AND p.rn = 1
    LEFT JOIN manifest_cache m ON m.full_name = r.full_name
    ORDER BY r.full_name ASC
  `).all();

  const freemiumRecords = [];
  const premiumRecords = [];

  for (const r of rows) {
    let vulns = [];
    let findings = [];
    let identity = {};
    let blobs = {};
    try { vulns = JSON.parse(r.vulns_json || '[]'); } catch { vulns = []; }
    try { findings = JSON.parse(r.findings_json || '[]'); } catch { findings = []; }
    try { identity = JSON.parse(r.identity_json || '{}'); } catch { identity = {}; }
    try { blobs = JSON.parse(r.blobs_json || '{}'); } catch { blobs = {}; }

    const enriched = {
      ...r,
      vulns,
      findings,
      vuln_count: vulns.length,
      finding_count: findings.length,
      identity,
      identity_status: identity?.status || 'UNANCHORED',
      blobs,
    };

    const freeRec = buildFreemiumRecord(enriched, { publicRepoSlug });
    const premRec = buildPremiumRecord(enriched);
    freemiumRecords.push(freeRec);
    premiumRecords.push(premRec);

    const slugSafe = r.full_name.replace('/', '__');
    const dossierMd = [
      `# DOSSIER PREMIUM — \`${premRec.fullName}\` (ID GitHub \`${premRec.repoId}\`)`,
      '',
      `**Verdict mécanique plafonné (I1–I10) :** \`${premRec.verdict}\`  `,
      `**Porte de couverture :** \`${premRec.coverage.gate}\` · **Lockfile primaire :** \`${premRec.coverage.lockfileUsed || 'aucun'}\`  `,
      `**Dépendances (déclarées / résolues / interrogées / répondues) :** \`${premRec.coverage.depsDeclared ?? '—'} / ${premRec.coverage.depsResolved ?? '—'} / ${premRec.coverage.depsQueried} / ${premRec.coverage.depsAnswered}\`  `,
      `**Ancre registre indépendant :** \`${premRec.identity.status || 'UNANCHORED'}\` (\`${premRec.identity.anchor?.source || 'aucune'}\` → \`${premRec.identity.anchor?.url || '—'}\`)  `,
      `**Références de preuve :** \`${premRec.evidenceRefs.join(', ') || 'aucune'}\`  `,
      `**Empreinte SHA-256 du dossier :** \`${premRec.dossierSha256}\``,
      '',
      '---',
      '',
      '## 1 · Réconciliation structurelle des dénominateurs (I10)',
      '',
      premRec.denominatorReconciliation.length === 0
        ? '_Aucun lockfile éligible détecté par la sonde._'
        : [
            '| Fichier | Écosystème | Brut | Locaux | Attendu | Accepté | Δ | Porte I10 |',
            '|---|---|---|---|---|---|---|---|',
            ...premRec.denominatorReconciliation.map(d =>
              `| \`${d.path}\` | ${d.ecosystem || '—'} | ${d.raw ?? '—'} | ${d.locals ?? '—'} | ${d.expected ?? '—'} | ${d.accepted} | ${d.delta ?? '—'} | \`${d.gate}\` |`
            ),
          ].join('\n'),
      '',
      '## 2 · Avis OSV transitifs visibles dans le périmètre interrogé (I6)',
      '',
      premRec.advisories.total === 0
        ? '_Aucun avis OSV remonté sur les dépendances résolues répondues._'
        : [
            `**Total : ${premRec.advisories.total} avis OSV**`,
            '',
            '| Identifiant | Paquet | Version épinglée | Écosystème |',
            '|---|---|---|---|',
            ...premRec.advisories.items.slice(0, 100).map(v =>
              `| \`${v.id}\` | \`${v.package}\` | \`${v.version}\` | ${v.ecosystem} |`
            ),
            ...(premRec.advisories.total > 100 ? [`| … | _+${premRec.advisories.total - 100} autres avis dans dossiers.json_ | | |`] : []),
          ].join('\n'),
      '',
      '## 3 · Profondeur de sonde & origine (`probe` vs `repo`)',
      '',
      `- **Arbre consulté :** \`${premRec.probeOutcome.consulted}\` · **Tronqué :** \`${premRec.probeOutcome.truncated}\``,
      `- **Cause de blocage :** \`${premRec.probeOutcome.cause || 'aucune'}\` · **Origine :** \`${premRec.probeOutcome.origin || '—'}\``,
      `- **Énoncé de portée :** ${premRec.probeOutcome.scopeStatement || 'Fermeture transitive lue.'}`,
      '',
      '## 4 · Limites d\'attestation (`OUT_OF_SCOPE`)',
      '',
      ...OUT_OF_SCOPE.map(x => `- ${x}`),
      '',
    ].join('\n');

    writeFileSync(join(dossiersDir, `${slugSafe}.md`), dossierMd, 'utf8');
  }

  // 1. Dépôt Public FREEMIUM (Bilingue : README.md EN + README.fr.md FR)
  const langSwitcher = '🌐 **Language / Langue :** [English](README.md) · [Français](README.fr.md)';

  const freemiumReadmeEn = [
    '# RepoVerify — Public Index & Evidence-Backed Disputes (Freemium)',
    '',
    langSwitcher,
    '',
    '> Mechanical lockfile reconciliation & proof-of-use receipts. Out of 485 claimed inputs: 33 attempted, 2 confirmed 404 ghosts, 31 resolved by canonical ID, 31 statically scanned on manifests/lockfiles, 25 queried against OSV, 21 pass full transitive coverage with reconciled denominator, 1 satisfies the entire chain (`181/181` external deps, `Δ=0`, 0 advisories, canonical registry anchor). 452 inputs remain unattempted.',
    '',
    '## 1 · Honest Census Chain (I1–I10)',
    '',
    '```',
    census.chainSummary,
    `I7 breakdown: findingsOnly=${census.passBreakdown.blockedFindingsOnly} advisoriesOnly=${census.passBreakdown.blockedAdvisoriesOnly} both=${census.passBreakdown.blockedBoth} verified=${census.passBreakdown.verifiedAsResolved} (exactSum=${census.passBreakdown.exactSum})`,
    '```',
    '',
    '## 2 · Native GitHub Stars (`★`), Reviews & Verdict Separation (I11)',
    '',
    '- ⭐ **Native GitHub Stars (`★`)** : Every public repository natively allows starring. Users are free to star this index or any audited repository.',
    '- 🔍 **Popularity (`★`) vs Evidence (`I1–I10`)** : The **`★` GitHub** column below displays native stars side-by-side with the mechanical verdict. Invariant `C-32` mathematically guarantees that no amount of stars (even `> 100,000 ★`) or votes can alter the mechanical verdict (`ALLOW`, `WARN`, `INDETERMINATE`, `DENY`).',
    '- 🛡️ **Verified Usage Review (`Proof-of-Use` · `C-34..C-39`)** : Run the standalone zero-dependency, zero-network CLI included in this repository on any lockfile to generate a `SHA-256` receipt (`REPOVERIFY_PROOF_OF_USE_V1`) before posting in Discussions or Issues:',
    '  ```bash',
    '  node verify-local.mjs <path/to/lockfile> --repo=<owner/name>',
    '  ```',
    '- 💬 **Evaluate / Comment** : via *GitHub Discussions* (link on each row).',
    '- ⚖️ **Dispute a probe (`NO_LOCKFILE`, `UNANCHORED`)** : via *GitHub Issues* using the structured form requiring a verifiable artifact (`C-33`).',
    '',
    '## 3 · Public Results by Examined Repository',
    '',
    `> **Reconciliation note (${census.attempted} attempted → ${freemiumRecords.length} rows):** Out of ${census.attempted} attempted inputs, **${census.ghosts} 404 ghosts** were dropped at \`resolve\` (${census.attempted} − ${census.ghosts} = ${census.resolved} resolved repositories listed below).`,
    '',
    '| Repository | `★` GitHub | Coverage Gate | Lockfile | Resolved / Answered | Registry Anchor | Mechanical Verdict | Dispute & Review |',
    '|---|---|---|---|---|---|---|---|',
    ...freemiumRecords.map(r =>
      `| \`${r.fullName}\` | ⭐ ${(r.socialAdvisoryOnly.stars || 0).toLocaleString('en-US')} | \`${r.coverageGate}\` | \`${r.lockfileUsed || '—'}\` | ${r.packagesResolved ?? '—'} / ${r.packagesAnswered} | \`${r.identityStatus}\` | **\`${r.verdict}\`** | [💬 Evaluate](${r.communityLinks.discussionEvalUrl}) · [⚖️ Dispute](${r.communityLinks.disputeIssueUrl}) |`
    ),
    '',
    '## 4 · Out of Scope (`OUT_OF_SCOPE`)',
    '',
    '- Isolated code execution: no Docker, eBPF, strace, or cold-start.',
    '- Source code reading: only manifests and lockfiles were parsed.',
    '- Polyglot repositories: coverage aggregates without per-ecosystem separation when a secondary ecosystem lacks a lockfile.',
    '- Upstream identity: registry anchor is declarative (`CANONICAL_MATCH` ≠ guaranteed upstream project).',
    '- RFC 3161 timestamping and public append-only log: absent.',
    '',
  ].join('\n');

  const freemiumReadmeFr = [
    '# RepoVerify — Index Public & Contestation Outillée (Freemium)',
    '',
    langSwitcher,
    '',
    '> ' + PUBLISHED_CLAIM,
    '',
    '## 1 · Chaîne de recensement honnête (I1–I10)',
    '',
    '```',
    census.chainSummary,
    `I7 breakdown: findingsOnly=${census.passBreakdown.blockedFindingsOnly} advisoriesOnly=${census.passBreakdown.blockedAdvisoriesOnly} both=${census.passBreakdown.blockedBoth} verified=${census.passBreakdown.verifiedAsResolved} (exactSum=${census.passBreakdown.exactSum})`,
    '```',
    '',
    '## 2 · Étoiles GitHub Natives (`★`), Commentaires & Séparation du Verdict (I11)',
    '',
    '- ⭐ **Droit natif aux étoiles GitHub (`★`)** : Tout dépôt GitHub public possède nativement le bouton **Star (`★`)**. Les utilisateurs sont entièrement libres d\'étoiler ce dépôt d\'index public (pour suivre les cohortes) ainsi que les dépôts audités.',
    '- 🔍 **Contraste Popularité (`★`) vs Preuve (`I1–I10`)** : La colonne **`★` GitHub** ci-dessous affiche les étoiles natives de chaque dépôt audité face à son verdict mécanique. L\'invariant `C-32` garantit mathématiquement qu\'aucun volume d\'étoiles (même `> 100 000 ★`) ou de votes ne peut modifier le verdict mécanique (`ALLOW`, `WARN`, `INDETERMINATE`, `DENY`).',
    '- 🛡️ **Avis Certifié par Usage (`Proof-of-Use` · `C-34`)** : Pour que vos avis dans *GitHub Discussions* ou *GitHub Issues* soient certifiés authentiques (et non de simples opinions de passage), exécutez le vérificateur autonome inclus dans ce dépôt public sur votre propre lockfile ou celui du projet évalué :',
    '  ```bash',
    '  node verify-local.mjs <chemin/vers/lockfile> --repo=<owner/name>',
    '  ```',
    '  Cette commande vérifie la réconciliation structurelle I10 en local (zéro requête réseau) et génère un bloc Markdown signé par empreinte `SHA-256` (`REPOVERIFY_PROOF_OF_USE_V1`) à coller dans votre commentaire.',
    '- 💬 **Commenter / Évaluer** : via *GitHub Discussions* (lien sur chaque ligne).',
    '- ⚖️ **Contester une sonde (`NO_LOCKFILE`, `UNANCHORED`)** : via *GitHub Issues* avec formulaire structuré exigeant une preuve vérifiable (`C-33`).',
    '',
    '## 3 · Résultats publics par dépôt examiné',
    '',
    `> **Note de réconciliation (${census.attempted} tentés → ${freemiumRecords.length} lignes) :** Sur ${census.attempted} entrées tentées, **${census.ghosts} fantômes 404** ont été écartés à l'étape \`resolve\` (${census.attempted} − ${census.ghosts} = ${census.resolved} dépôts résolus dans la table ci-dessous).`,
    '',
    '| Dépôt | `★` GitHub | Porte Couverture | Lockfile | Résolus / Répondus | Ancre Registre | Verdict Mécanique | Contestation & Revue |',
    '|---|---|---|---|---|---|---|---|',
    ...freemiumRecords.map(r =>
      `| \`${r.fullName}\` | ⭐ ${(r.socialAdvisoryOnly.stars || 0).toLocaleString('fr-FR')} | \`${r.coverageGate}\` | \`${r.lockfileUsed || '—'}\` | ${r.packagesResolved ?? '—'} / ${r.packagesAnswered} | \`${r.identityStatus}\` | **\`${r.verdict}\`** | [💬 Évaluer](${r.communityLinks.discussionEvalUrl}) · [⚖️ Contester](${r.communityLinks.disputeIssueUrl}) |`
    ),
    '',
    '## 4 · Ce qui n\'est pas attesté (`OUT_OF_SCOPE`)',
    '',
    ...OUT_OF_SCOPE.map(x => `- ${x}`),
    '',
  ].join('\n');

  const disputeTemplateYml = [
    'name: "⚖️ Contester une sonde ou soumettre une ancre (Preuve exigée)"',
    'description: "Soumettre un chemin de lockfile imbriqué ou une URL de registre PyPI/npm/crates.io vérifiable (Invariant I11)."',
    'title: "[DISPUTE] "',
    'labels: ["dispute-proof", "golden-set-candidate"]',
    'body:',
    '  - type: input',
    '    id: repo',
    '    attributes:',
    '      label: "Dépôt GitHub (owner/name)"',
    '      placeholder: "ex: FoundationAgents/MetaGPT"',
    '    validations:',
    '      required: true',
    '  - type: dropdown',
    '    id: claim_type',
    '    attributes:',
    '      label: "Type de preuve soumise"',
    '      options:',
    '        - missing_lockfile_path',
    '        - registry_anchor_url',
    '        - false_positive_advisory',
    '    validations:',
    '      required: true',
    '  - type: input',
    '    id: artifact_proof',
    '    attributes:',
    '      label: "Artefact vérifiable (chemin exact du lockfile, URL registre ou ID GHSA/RUSTSEC)"',
    '      description: "Attention : toute soumission sans artefact vérifiable par script est rejetée automatiquement par C-33."',
    '      placeholder: "ex: backend/uv.lock ou https://pypi.org/pypi/pr-agent"',
    '    validations:',
    '      required: true',
    '  - type: textarea',
    '    id: usage_receipt',
    '    attributes:',
    '      label: "Reçu d\'exécution locale Proof-of-Use (node verify-local.mjs <lockfile>)"',
    '      description: "Optionnel mais recommandé (C-34) : collez ici la sortie de `node verify-local.mjs <votre-lockfile> --repo=<owner/name>` pour certifier votre avis par empreinte SHA-256."',
    '      placeholder: \'{"schema":"REPOVERIFY_PROOF_OF_USE_V1", ...}\'',
    '',
  ].join('\n');

  const verifyLocalCliSource = [
    '#!/usr/bin/env node',
    '/**',
    ' * verify-local.mjs — Vérificateur public autonome RepoVerify (I10 + I11 Proof-of-Use · C-34)',
    ' * 100 % Natif Node.js ESM (node:fs, node:path, node:crypto), zéro dépendance NPM, zéro requête réseau.',
    ' *',
    ' * Usage :',
    ' *   node verify-local.mjs <chemin-lockfile> [--repo=owner/name] [--json]',
    ' *   node verify-local.mjs --verify-receipt=\'<json>\'',
    ' */',
    "import { readFileSync } from 'node:fs';",
    "import { basename } from 'node:path';",
    "import { createHash } from 'node:crypto';",
    '',
    'const PEP440 = /^v?(?:(\\d+)!)?(\\d+(?:\\.\\d+)*)(?:[-_.]?(a|b|c|rc|alpha|beta|pre|preview)[-_.]?(\\d*))?(?:[-_.]?(post|rev|r)[-_.]?(\\d*))?(?:[-_.]?dev[-_.]?(\\d*))?(?:\\+([a-z0-9]+(?:[-_.][a-z0-9]+)*))?$/i;',
    'const SEMVER = /^v?\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$/;',
    'const GOVERSION = /^v\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+incompatible)?$|^v\\d+\\.\\d+\\.\\d+-\\d{14}-[0-9a-f]{12}(?:\\+incompatible)?$/;',
    'const LOOSE = /^[0-9][0-9A-Za-z._+-]*$/;',
    '',
    'const VERSION_FAMILY = {',
    "  'uv.lock': PEP440, 'poetry.lock': PEP440, 'pdm.lock': PEP440,",
    "  'requirements.txt': PEP440, 'constraints.txt': PEP440,",
    "  'package-lock.json': SEMVER, 'npm-shrinkwrap.json': SEMVER,",
    "  'pnpm-lock.yaml': SEMVER, 'yarn.lock': SEMVER,",
    "  'Cargo.lock': SEMVER, 'go.sum': GOVERSION,",
    "  'Gemfile.lock': LOOSE, 'composer.lock': LOOSE, 'gradle.lockfile': LOOSE, 'mix.lock': LOOSE",
    '};',
    'const ECOSYSTEM = {',
    "  'uv.lock': 'PyPI', 'poetry.lock': 'PyPI', 'pdm.lock': 'PyPI',",
    "  'requirements.txt': 'PyPI', 'constraints.txt': 'PyPI',",
    "  'package-lock.json': 'npm', 'npm-shrinkwrap.json': 'npm',",
    "  'pnpm-lock.yaml': 'npm', 'yarn.lock': 'npm',",
    "  'Cargo.lock': 'crates.io', 'go.sum': 'Go',",
    "  'Gemfile.lock': 'RubyGems', 'composer.lock': 'Packagist',",
    "  'gradle.lockfile': 'Maven', 'mix.lock': 'Hex'",
    '};',
    "const UNPARSEABLE = new Set(['bun.lockb', 'bun.lock.binary']);",
    '',
    'function splitTomlPackages(text) {',
    '  const out = []; let cur = null;',
    '  for (const line of text.split(/\\r?\\n/)) {',
    '    if (/^[ \\t]*\\[\\[package\\]\\][ \\t]*$/.test(line)) { if (cur) out.push(cur.join("\\n")); cur = [line]; }',
    '    else if (cur) cur.push(line);',
    '  }',
    '  if (cur) out.push(cur.join("\\n"));',
    '  return out;',
    '}',
    '',
    'function readTomlLock(text, format) {',
    '  const blocks = splitTomlPackages(text);',
    '  const raw = (text.match(/^[ \\t]*\\[\\[package\\]\\][ \\t]*$/gm) || []).length;',
    '  const entries = blocks.map(b => {',
    '    const name = (/^\\s*name\\s*=\\s*"([^"]+)"/m.exec(b) || [])[1] ?? null;',
    '    const version = (/^\\s*version\\s*=\\s*"([^"]+)"/m.exec(b) || [])[1] ?? null;',
    '    let local = /source\\s*=\\s*\\{[^}]*\\b(editable|virtual|path|directory)\\b/.test(b);',
    "    if (format === 'Cargo.lock' && !/^\\s*source\\s*=/m.test(b)) local = true;",
    '    return { name, version, local };',
    '  });',
    '  return { raw, entries, structureRecognized: raw > 0 || text.trim().length === 0 };',
    '}',
    '',
    'function readNpmLock(text) {',
    '  let j; try { j = JSON.parse(text); } catch { return { raw: 0, entries: [], structureRecognized: false }; }',
    "  if (j.packages && typeof j.packages === 'object') {",
    '    const keys = Object.keys(j.packages);',
    '    const entries = keys.map(k => {',
    '      const p = j.packages[k] ?? {};',
    "      const name = p.name || k.replace(/^.*node_modules\\//, '') || '(root)';",
    "      const local = k === '' || p.link === true || (typeof p.resolved === 'string' && p.resolved.startsWith('file:')) || (typeof p.version === 'string' && p.version.startsWith('file:'));",
    '      return { name, version: p.version ?? null, local };',
    '    });',
    '    return { raw: keys.length, entries, structureRecognized: true };',
    '  }',
    "  if (j.dependencies && typeof j.dependencies === 'object') {",
    '    const entries = [];',
    '    const walk = node => {',
    '      for (const [name, p] of Object.entries(node)) {',
    "        const local = typeof p.version === 'string' && (p.version.startsWith('file:') || p.version.startsWith('link:'));",
    '        entries.push({ name, version: p.version ?? null, local });',
    '        if (p.dependencies) walk(p.dependencies);',
    '      }',
    '    };',
    '    walk(j.dependencies);',
    '    return { raw: entries.length, entries, structureRecognized: true };',
    '  }',
    '  return { raw: 0, entries: [], structureRecognized: false };',
    '}',
    '',
    'function readPnpmLock(text) {',
    '  const lines = text.split(/\\r?\\n/);',
    '  let section = null, sectionIndent = -1, keyIndent = -1;',
    '  const hasHeader = /^lockfileVersion:/m.test(text) && /^importers:/m.test(text);',
    '  const pkgEntries = [], snapEntries = [];',
    '  for (const line of lines) {',
    '    if (!line.trim() || /^\\s*#/.test(line)) continue;',
    '    const indent = line.length - line.trimStart().length;',
    '    const top = /^(snapshots|packages|importers):\\s*(\\{\\})?\\s*$/.exec(line);',
    '    if (top && indent === 0) { section = top[1]; sectionIndent = 0; keyIndent = -1; continue; }',
    '    if (indent === 0 && /^\\S/.test(line)) { section = null; keyIndent = -1; continue; }',
    "    if (!section || section === 'importers') continue;",
    '    if (keyIndent === -1 && indent > sectionIndent) keyIndent = indent;',
    '    if (indent !== keyIndent) continue;',
    '    const qm = /^\\s+([\'"])(.+?)\\1:\\s*(.*)$/.exec(line);',
    '    const um = !qm ? /^\\s+(.+?):\\s*(?:\\{\\s*\\}|\\s*)$/.exec(line) : null;',
    '    const rawKey = qm ? qm[2] : (um ? um[1] : null);',
    '    if (!rawKey) continue;',
    "    const key = rawKey.trim().replace(/^\\//, '');",
    "    const paren = key.indexOf('(');",
    '    const core = paren > 0 ? key.slice(0, paren) : key;',
    "    const at = core.lastIndexOf('@');",
    '    const name = at > 0 ? core.slice(0, at) : core;',
    '    let version = at > 0 ? core.slice(at + 1) : null;',
    "    if (version) version = version.replace(/_.*$/, '');",
    '    const isLocal = /(?:^|@)(?:file|link|workspace|portal):/i.test(core);',
    "    (section === 'packages' ? pkgEntries : snapEntries).push({ name, version, local: isLocal, key: rawKey.trim() });",
    '  }',
    '  const entries = pkgEntries.length > 0 ? pkgEntries : snapEntries;',
    '  for (let i = 0; i < lines.length; i++) {',
    '    if (/resolution:\\s*\\{[^}]*type:\\s*directory/.test(lines[i]) || /^\\s+resolution:\\s*\\{\\s*tarball:\\s*file:/.test(lines[i])) {',
    '      for (let k = i - 1; k >= 0 && k > i - 40; k--) {',
    '        const qm = /^\\s+([\'"])(.+?)\\1:\\s*$/.exec(lines[k]);',
    '        const um = !qm ? /^\\s+(.+?):\\s*$/.exec(lines[k]) : null;',
    '        const kHit = qm ? qm[2] : (um ? um[1] : null);',
    '        if (kHit) { const e = entries.find(x => x.key === kHit.trim()); if (e) e.local = true; break; }',
    '      }',
    '    }',
    '  }',
    '  return { raw: entries.length, entries, structureRecognized: entries.length > 0 || hasHeader };',
    '}',
    '',
    'function readGoSum(text) {',
    '  const seen = new Map();',
    '  for (const line of text.split(/\\r?\\n/)) {',
    '    const parts = line.trim().split(/\\s+/);',
    '    if (parts.length < 2) continue;',
    "    const mod = parts[0], ver = parts[1].replace(/\\/go\\.mod$/, ''), key = mod + '@' + ver;",
    '    if (!seen.has(key)) seen.set(key, { name: mod, version: ver, local: false });',
    '  }',
    '  const entries = [...seen.values()];',
    '  return { raw: entries.length, entries, structureRecognized: entries.length > 0 };',
    '}',
    '',
    'const READERS = {',
    "  'uv.lock': t => readTomlLock(t, 'uv.lock'),",
    "  'poetry.lock': t => readTomlLock(t, 'poetry.lock'),",
    "  'pdm.lock': t => readTomlLock(t, 'pdm.lock'),",
    "  'Cargo.lock': t => readTomlLock(t, 'Cargo.lock'),",
    "  'package-lock.json': readNpmLock, 'npm-shrinkwrap.json': readNpmLock,",
    "  'pnpm-lock.yaml': readPnpmLock, 'go.sum': readGoSum,",
    '};',
    '',
    'export function readLockfile(format, text) {',
    '  if (UNPARSEABLE.has(format)) return { format, ecosystem: null, parseable: false, reason: "binary_format", raw: null, locals: null, expected: null, accepted: 0 };',
    '  const reader = READERS[format];',
    '  if (!reader) return { format, ecosystem: null, parseable: false, reason: "unsupported_format", raw: null, locals: null, expected: null, accepted: 0 };',
    '  const { raw, entries, structureRecognized } = reader(text);',
    '  if (!structureRecognized) return { format, ecosystem: ECOSYSTEM[format] ?? null, parseable: false, reason: "structure_not_recognized", raw: null, locals: null, expected: null, accepted: 0 };',
    '  const pattern = VERSION_FAMILY[format] ?? LOOSE;',
    '  const externals = entries.filter(e => !e.local);',
    '  const accepted = externals.filter(e => e.version && pattern.test(String(e.version)));',
    '  return { format, ecosystem: ECOSYSTEM[format] ?? null, parseable: true, raw, locals: entries.length - externals.length, expected: externals.length, accepted: accepted.length };',
    '}',
    '',
    'export function buildUsageReceipt(filename, content, { repo = "local/workspace" } = {}) {',
    '  const base = basename(String(filename || ""));',
    '  const rawText = String(content || "");',
    '  const lockfileSha256 = createHash("sha256").update(rawText, "utf8").digest("hex");',
    '  const reading = readLockfile(base, rawText);',
    '  const gate = !reading.parseable ? "FORMAT_UNPARSEABLE" : (reading.accepted !== reading.expected ? "DENOMINATOR_UNRECONCILED" : "RECONCILED");',
    '  const cap = gate === "RECONCILED" ? "ALLOW" : "INDETERMINATE";',
    '  const delta = reading.parseable ? (reading.expected - reading.accepted) : null;',
    '  const core = {',
    '    schema: "REPOVERIFY_PROOF_OF_USE_V1",',
    '    repo: String(repo || "local/workspace").trim(),',
    '    lockfile: base,',
    '    ecosystem: reading.ecosystem || null,',
    '    lockfileSha256,',
    '    raw: reading.raw ?? null,',
    '    locals: reading.locals ?? null,',
    '    expected: reading.expected ?? null,',
    '    accepted: reading.accepted ?? 0,',
    '    delta,',
    '    gate,',
    '    cap,',
    '  };',
    '  const receiptSha256 = createHash("sha256").update(JSON.stringify(core), "utf8").digest("hex");',
    '  return { ...core, receiptSha256 };',
    '}',
    '',
    'if (process.argv[1] && process.argv[1].endsWith("verify-local.mjs")) {',
    '  const args = process.argv.slice(2);',
    '  const repoArg = args.find(a => a.startsWith("--repo="));',
    '  const repo = repoArg ? repoArg.slice(7) : "local/workspace";',
    '  const fileArg = args.find(a => !a.startsWith("--"));',
    '  if (!fileArg) {',
    '    console.error("Usage: node verify-local.mjs <chemin-lockfile> [--repo=owner/name]");',
    '    process.exit(1);',
    '  }',
    '  const content = readFileSync(fileArg, "utf8");',
    '  const receipt = buildUsageReceipt(fileArg, content, { repo });',
    '  console.log("### 🛡️ Avis Certifié par Usage (`REPOVERIFY_PROOF_OF_USE_V1`)\\n");',
    '  console.log(`- **Dépôt / Projet testé :** \\`${receipt.repo}\\``);',
    '  console.log(`- **Lockfile analysé :** \\`${receipt.lockfile}\\` (${receipt.ecosystem || "inconnu"})`);',
    '  console.log(`- **Réconciliation I10 :** \\`brut=${receipt.raw ?? "—"} · locaux=${receipt.locals ?? "—"} · attendu=${receipt.expected ?? "—"} · accepté=${receipt.accepted} · Δ=${receipt.delta ?? "—"}\\``);',
    '  console.log(`- **Porte structurelle :** \\`${receipt.gate}\\` (plafond verdict : \\`${receipt.cap}\\`)`);',
    '  console.log(`- **SHA-256 Lockfile :** \\`${receipt.lockfileSha256}\\``);',
    '  console.log(`- **SHA-256 Reçu d\'exécution :** \\`${receipt.receiptSha256}\\`\\n`);',
    '  console.log("```json");',
    '  console.log(JSON.stringify(receipt));',
    '  console.log("```");',
    '}',
    '',
  ].join('\n');

  const deterministicExport = resolveSourceDateEpoch({ cwd, env });
  writeFileSync(join(freemiumDir, 'README.md'), freemiumReadmeEn, 'utf8');
  writeFileSync(join(freemiumDir, 'README.fr.md'), freemiumReadmeFr, 'utf8');
  writeFileSync(join(freemiumDir, 'index.json'), JSON.stringify({
    generatedAt: deterministicExport,
    tier: 'FREEMIUM_PUBLIC',
    census,
    publishedClaim: PUBLISHED_CLAIM,
    items: freemiumRecords,
  }, null, 2), 'utf8');
  writeFileSync(join(issueTplDir, 'dispute-probe.yml'), disputeTemplateYml, 'utf8');
  writeFileSync(join(freemiumDir, 'verify-local.mjs'), verifyLocalCliSource, 'utf8');

  const publicVerifyYml = [
    'name: Preuve publique · verify-local',
    '',
    'on:',
    '  push:',
    '    branches: [main]',
    '  pull_request:',
    '  workflow_dispatch:',
    '  schedule:',
    "    - cron: '17 6 * * 1'",
    '',
    'permissions:',
    '  contents: read',
    '',
    'jobs:',
    '  proof:',
    '    name: Le paquet se vérifie lui-même',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - uses: actions/setup-node@v4',
    '        with: { node-version: 22 }',
    '      - name: Zéro dépendance — aucun package.json requis',
    '        run: test ! -f package.json',
    '      - name: Zéro réseau — gate statique best-effort',
    '        run: |',
    "          if grep -nE 'require\\(|node:(http|https|net|dns|tls)|fetch\\(' verify-local.mjs; then",
    '            echo "::error::verify-local.mjs ne doit contenir aucun accès réseau"',
    '            exit 1',
    '          fi',
    '      - name: Re-exécution sur le vrai uv.lock de The-PR-Agent/pr-agent',
    '        run: |',
    '          node verify-local.mjs fixtures/pr-agent/uv.lock --repo=The-PR-Agent/pr-agent > receipt.md',
    '          grep -q "REPOVERIFY_PROOF_OF_USE_V1" receipt.md',
    '          grep -q "034323accce7870029eaf59e3350474906332d423554f02e3aaf6d66a2d59bab" receipt.md',
    '          grep -q "attendu=181" receipt.md',
    '          grep -q "accepté=181" receipt.md',
    '      - uses: actions/upload-artifact@v4',
    '        with: { name: receipt-preuve, path: receipt.md }',
    '',
  ].join('\n');
  writeFileSync(join(workflowsDir, 'public-verify.yml'), publicVerifyYml, 'utf8');

  const prAgentRow = rows.find(x => x.full_name === 'The-PR-Agent/pr-agent');
  if (prAgentRow?.blobs_json) {
    try {
      const prBlobs = JSON.parse(prAgentRow.blobs_json);
      if (prBlobs['uv.lock']) {
        writeFileSync(join(fixturesDir, 'uv.lock'), prBlobs['uv.lock'], 'utf8');
      }
    } catch { /* ignore */ }
  }

  // 2. Dépôt Privé PREMIUM
  const premiumReadme = [
    '# RepoVerify — Entrepôt Privé des Dossiers de Due Diligence (Premium)',
    '',
    'Contient les dossiers complets réconciliés (I1–I10), la liste nominative des avis OSV transitifs, la décomposition structurelle des lockfiles et les empreintes SHA-256.',
    '',
    '| Dépôt | Verdict | Couverture | Résolus / Répondus | Avis OSV | Findings | Dossier Complet |',
    '|---|---|---|---|---|---|---|',
    ...premiumRecords.map(r => {
      const slugSafe = r.fullName.replace('/', '__');
      return `| \`${r.fullName}\` | **\`${r.verdict}\`** | \`${r.coverage.gate}\` | ${r.coverage.depsResolved ?? '—'} / ${r.coverage.depsAnswered} | ${r.advisories.total} | ${r.staticFindings.total} | [📄 ${slugSafe}.md](./dossiers/${slugSafe}.md) |`;
    }),
    '',
  ].join('\n');

  writeFileSync(join(premiumDir, 'README.md'), premiumReadme, 'utf8');
  writeFileSync(join(premiumDir, 'dossiers.json'), JSON.stringify({
    generatedAt: deterministicExport,
    tier: 'PREMIUM_DOSSIER',
    census,
    items: premiumRecords,
  }, null, 2), 'utf8');

  return {
    freemiumDir,
    premiumDir,
    freemiumCount: freemiumRecords.length,
    premiumCount: premiumRecords.length,
  };
}

if (process.argv[1] && process.argv[1].endsWith('export-tiers.mjs')) {
  const db = initDatabase();
  const res = exportTierRepositories(db);
  console.log(JSON.stringify(res, null, 2));
  closeDatabase();
}
