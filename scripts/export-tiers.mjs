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

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initDatabase, closeDatabase } from '../src/db/database.mjs';
import { computeCensus } from './scan-corpus.mjs';
import { buildFreemiumRecord, buildPremiumRecord } from '../src/engines/tier-exporter.mjs';
import { OUT_OF_SCOPE, PUBLISHED_CLAIM } from '../final-correction.mjs';

export function exportTierRepositories(db, {
  outDir = join(process.cwd(), 'dist'),
  publicRepoSlug = 'origguard/repoverify-index',
} = {}) {
  const freemiumDir = join(outDir, 'freemium-repo');
  const issueTplDir = join(freemiumDir, '.github', 'ISSUE_TEMPLATE');
  const premiumDir = join(outDir, 'premium-repo');
  const dossiersDir = join(premiumDir, 'dossiers');

  mkdirSync(issueTplDir, { recursive: true });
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

  // 1. Dépôt Public FREEMIUM
  const freemiumReadme = [
    '# RepoVerify — Index Public & Contestation Outillée (Freemium)',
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
    '- 💬 **Commenter / Évaluer** : via *GitHub Discussions* (lien sur chaque ligne).',
    '- ⚖️ **Contester une sonde (`NO_LOCKFILE`, `UNANCHORED`)** : via *GitHub Issues* avec formulaire structuré exigeant une preuve vérifiable (`C-33`).',
    '',
    '## 3 · Résultats publics par dépôt examiné',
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
    '',
  ].join('\n');

  writeFileSync(join(freemiumDir, 'README.md'), freemiumReadme, 'utf8');
  writeFileSync(join(freemiumDir, 'index.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    tier: 'FREEMIUM_PUBLIC',
    census,
    publishedClaim: PUBLISHED_CLAIM,
    items: freemiumRecords,
  }, null, 2), 'utf8');
  writeFileSync(join(issueTplDir, 'dispute-probe.yml'), disputeTemplateYml, 'utf8');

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
    generatedAt: new Date().toISOString(),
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
