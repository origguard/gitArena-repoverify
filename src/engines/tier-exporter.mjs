/**
 * I11 · Moteur d'export Freemium / Premium & Contestation Outillée (G0D-PRÆTOR).
 *
 * Garantit :
 * 1) Étanchéité stricte : le flux Freemium public ne divulgue jamais la liste nominative
 *    des CVE/GHSA, les entrées écartées (`dropped`), les `evidenceRefs` ou les blobs bruts.
 * 2) Séparation Social ≠ Preuve : les étoiles, votes ou commentaires du public n'altèrent
 *    jamais le verdict mécanique (`ALLOW`, `WARN`, `INDETERMINATE`, `DENY`).
 * 3) Contestation outillée : une contestation publique n'est recevable que si elle fournit
 *    un artefact vérifiable (chemin de lockfile, URL de registre, ou identifiant OSV).
 */

import { createHash, verify as cryptoVerify } from 'node:crypto';
import { readLockfile, reconcileDenominator, OUT_OF_SCOPE, PUBLISHED_CLAIM } from '../../final-correction.mjs';
import { buildIdentityScope } from './identity-anchor.mjs';

const VALID_LOCKFILE_PATH_RE = /^(?:[A-Za-z0-9._-]+\/)*(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|uv\.lock|pdm\.lock|go\.sum|composer\.lock|Gemfile\.lock|gradle\.lockfile|mix\.lock|requirements\.txt|constraints\.txt)$/;
const VALID_REGISTRY_URL_RE = /^https:\/\/(?:pypi\.org\/pypi\/|registry\.npmjs\.org\/|crates\.io\/(?:api\/v1\/)?crates\/)[A-Za-z0-9._/@-]+$/i;
const VALID_ADVISORY_ID_RE = /^(?:GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|RUSTSEC-\d{4}-\d{4}|CVE-\d{4}-\d{4,7}|PYSEC-\d{4}-\d+)$/i;

/**
 * Construit les liens d'interaction communautaire natifs GitHub (Issues, Discussions, Stars)
 * pour le dépôt public Freemium, sans infrastructure propriétaire de commentaires.
 */
export function buildCommunityLinks(fullName, coverageGate, publicRepoSlug = 'origguard/repoverify-index') {
  const base = `https://github.com/${publicRepoSlug}`;
  const encodedRepo = encodeURIComponent(fullName);
  const encodedGate = encodeURIComponent(coverageGate || 'INDETERMINATE');
  return {
    starIndexUrl: `${base}/stargazers`,
    discussionEvalUrl: `${base}/discussions/categories/evaluations?discussions_q=${encodedRepo}`,
    disputeIssueUrl: `${base}/issues/new?template=dispute-probe.yml&title=${encodeURIComponent(`[DISPUTE] ${fullName}`)}&repo=${encodedRepo}&gate=${encodedGate}`,
  };
}

/**
 * Applique un signal communautaire (étoiles, votes, contestations ouvertes) en le confinant
 * dans un compartiment purement consultatif (`socialAdvisoryOnly`).
 * Invariant I11 : `verdict` mécanique strictement immuable.
 */
export function applyCommunitySignal(mechanicalVerdict, socialMetrics = {}) {
  const verdict = String(mechanicalVerdict || 'INDETERMINATE');
  return {
    verdict,
    socialAdvisoryOnly: {
      stars: Math.max(0, Number(socialMetrics?.stars || 0)),
      upvotes: Math.max(0, Number(socialMetrics?.upvotes || 0)),
      downvotes: Math.max(0, Number(socialMetrics?.downvotes || 0)),
      openDisputes: Math.max(0, Number(socialMetrics?.openDisputes || 0)),
      note: 'Les signaux communautaires n\'altèrent jamais le verdict mécanique I1-I10.',
    },
    separationEnforced: true,
  };
}

/**
 * Valide une soumission de contestation publique (Issue / PR Golden Set).
 * Refuse toute opinion libre dépourvue d'artefact vérifiable.
 */
export function validateDisputeSubmission(dispute = {}) {
  const repo = String(dispute?.repo || '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return { accepted: false, reason: 'invalid_repo_slug' };
  }

  const claimType = String(dispute?.claimType || '').trim();
  const proof = dispute?.proof && typeof dispute.proof === 'object' ? dispute.proof : {};

  if (claimType === 'missing_lockfile_path') {
    const path = String(proof.lockfilePath || '').trim();
    if (!VALID_LOCKFILE_PATH_RE.test(path)) {
      return { accepted: false, reason: 'missing_or_invalid_lockfile_path_proof' };
    }
    return { accepted: true, claimType, repo, verifiedArtifact: path, action: 'queue_targeted_reprobe' };
  }

  if (claimType === 'registry_anchor_url') {
    const url = String(proof.registryUrl || '').trim();
    if (!VALID_REGISTRY_URL_RE.test(url)) {
      return { accepted: false, reason: 'missing_or_invalid_registry_url_proof' };
    }
    return { accepted: true, claimType, repo, verifiedArtifact: url, action: 'queue_identity_reanchor' };
  }

  if (claimType === 'false_positive_advisory') {
    const advId = String(proof.advisoryId || '').trim();
    const justification = String(proof.lockfileVersionProof || '').trim();
    if (!VALID_ADVISORY_ID_RE.test(advId) || justification.length < 3) {
      return { accepted: false, reason: 'missing_advisory_id_or_version_proof' };
    }
    return { accepted: true, claimType, repo, verifiedArtifact: `${advId}@${justification}`, action: 'queue_golden_set_review' };
  }

  return { accepted: false, reason: 'unsupported_claim_type_or_missing_proof' };
}

/**
 * Génère un reçu d'usage cryptographique ("Proof-of-Use Receipt") lorsqu'un développeur
 * exécute le vérificateur public sur un lockfile réel.
 * L'empreinte SHA-256 lie le fichier testé et les compteurs de réconciliation I10.
 */
export function buildUsageReceipt(filename, content, { repo = 'local/workspace' } = {}) {
  const base = String(filename || '').split(/[/\\]/).pop();
  const rawText = String(content || '');
  const lockfileSha256 = createHash('sha256').update(rawText, 'utf8').digest('hex');
  const reading = readLockfile(base, rawText);
  const rec = reconcileDenominator(reading);
  const effectiveCap = rec.cap ?? (rec.gate === 'RECONCILED' ? 'ALLOW' : 'INDETERMINATE');

  const canonicalCore = {
    schema: 'REPOVERIFY_PROOF_OF_USE_V1',
    repo: String(repo || 'local/workspace').trim(),
    lockfile: base,
    ecosystem: reading.ecosystem || null,
    lockfileSha256,
    raw: reading.raw ?? null,
    locals: reading.locals ?? null,
    expected: reading.expected ?? null,
    accepted: reading.accepted ?? 0,
    delta: rec.delta ?? null,
    gate: rec.gate,
    cap: effectiveCap,
  };

  const receiptSha256 = createHash('sha256')
    .update(JSON.stringify(canonicalCore), 'utf8')
    .digest('hex');

  return {
    ...canonicalCore,
    receiptSha256,
  };
}

/**
 * Vérifie l'authenticité d'un reçu d'usage ("Proof-of-Use") posté dans un avis public
 * (GitHub Discussions / Issues). Rejette tout avis dépourvu d'empreinte ou dont les
 * compteurs ont été trafiqués après exécution (Invariant C-34).
 */
export function verifyUsageReceipt(receipt = {}, { lockfileContent = null, expectedRepo = null, publicKeyPem = null, trustedPublicKeyPem = null } = {}) {
  if (!receipt || typeof receipt !== 'object') {
    return { authentic: false, reason: 'missing_receipt_object' };
  }
  const lockSha = String(receipt.lockfileSha256 || '').trim();
  const recSha = String(receipt.receiptSha256 || '').trim();
  if (!/^[a-f0-9]{64}$/i.test(lockSha) || !/^[a-f0-9]{64}$/i.test(recSha)) {
    return { authentic: false, reason: 'missing_or_invalid_sha256' };
  }
  if (!receipt.lockfile || !receipt.gate || !receipt.cap) {
    return { authentic: false, reason: 'incomplete_receipt_fields' };
  }
  if (expectedRepo && String(receipt.repo || '').trim() !== String(expectedRepo).trim()) {
    return { authentic: false, reason: 'cross_repo_replay_rejected' };
  }

  if (publicKeyPem) {
    const norm = s => String(s || '').replace(/\r\n/g, '\n').trim();
    if (!trustedPublicKeyPem || norm(publicKeyPem) !== norm(trustedPublicKeyPem)) {
      return { authentic: false, reason: 'untrusted_public_key' };
    }
  }

  const hasReexec = lockfileContent !== null;
  const activeKey = trustedPublicKeyPem || null;
  const hasPinnedSig = Boolean(activeKey && receipt.signatureEd25519);
  if (!hasReexec && !hasPinnedSig) {
    return { authentic: false, reason: 'no_trusted_verification_path' };
  }

  const canonicalCore = {
    schema: 'REPOVERIFY_PROOF_OF_USE_V1',
    repo: String(receipt.repo || 'local/workspace').trim(),
    lockfile: String(receipt.lockfile),
    ecosystem: receipt.ecosystem || null,
    lockfileSha256: lockSha,
    raw: receipt.raw ?? null,
    locals: receipt.locals ?? null,
    expected: receipt.expected ?? null,
    accepted: receipt.accepted ?? 0,
    delta: receipt.delta ?? null,
    gate: String(receipt.gate),
    cap: String(receipt.cap),
  };

  const expectedHash = createHash('sha256')
    .update(JSON.stringify(canonicalCore), 'utf8')
    .digest('hex');

  if (expectedHash.toLowerCase() !== recSha.toLowerCase()) {
    return { authentic: false, reason: 'tampered_receipt_hash_mismatch' };
  }

  if (typeof canonicalCore.expected === 'number' && canonicalCore.expected - canonicalCore.accepted !== canonicalCore.delta) {
    return { authentic: false, reason: 'inconsistent_denominator_arithmetic' };
  }

  if (hasReexec) {
    const reproduced = buildUsageReceipt(canonicalCore.lockfile, String(lockfileContent), { repo: canonicalCore.repo });
    if (reproduced.lockfileSha256.toLowerCase() !== lockSha.toLowerCase()) {
      return { authentic: false, reason: 'lockfile_substitution_detected' };
    }
    if (reproduced.receiptSha256.toLowerCase() !== expectedHash.toLowerCase()) {
      return { authentic: false, reason: 'reexecution_mismatch_forged_receipt' };
    }
  }

  if (hasPinnedSig) {
    const sigOk = cryptoVerify(
      null,
      Buffer.from(expectedHash, 'utf8'),
      activeKey,
      Buffer.from(String(receipt.signatureEd25519), 'base64')
    );
    if (!sigOk) {
      return { authentic: false, reason: 'invalid_ed25519_signature' };
    }
  }

  return {
    authentic: true,
    reviewTier: 'VERIFIED_USAGE_REVIEW',
    receiptSha256: expectedHash,
    lockfileSha256: lockSha,
    gate: canonicalCore.gate,
  };
}

/**
 * Formate le reçu d'usage en bloc Markdown prêt à coller dans GitHub Discussions ou Issues.
 */
export function formatUsageReceiptMarkdown(receipt) {
  return [
    '### 🛡️ Avis Certifié par Usage (`REPOVERIFY_PROOF_OF_USE_V1`)',
    '',
    `- **Dépôt / Projet testé :** \`${receipt.repo}\``,
    `- **Lockfile analysé :** \`${receipt.lockfile}\` (${receipt.ecosystem || 'inconnu'})`,
    `- **Réconciliation I10 :** \`brut=${receipt.raw ?? '—'} · locaux=${receipt.locals ?? '—'} · attendu=${receipt.expected ?? '—'} · accepté=${receipt.accepted} · Δ=${receipt.delta ?? '—'}\``,
    `- **Porte structurelle :** \`${receipt.gate}\` (plafond verdict : \`${receipt.cap}\`)`,
    `- **SHA-256 Lockfile :** \`${receipt.lockfileSha256}\``,
    `- **SHA-256 Reçu d'exécution :** \`${receipt.receiptSha256}\``,
    '',
    '```json',
    JSON.stringify(receipt),
    '```',
  ].join('\n');
}

/**
 * Construit un enregistrement public FREEMIUM strictement expurgé des détails Premium.
 * Aucune fuite de `vulns`, `dropped`, `evidenceRefs`, `findings` ou `rawLockfile`.
 */
export function buildFreemiumRecord(row = {}, { publicRepoSlug = 'origguard/repoverify-index' } = {}) {
  const fullName = String(row.full_name || row.fullName || 'unknown/unknown');
  const repoId = Number(row.repo_id ?? row.id ?? 0);
  const coverageGate = String(row.coverage_gate || row.coverageGate || 'INDETERMINATE');
  const lockfileUsed = row.lockfile_used || row.lockfileUsed || null;
  const identityStatus = String(row.identity_status || row.identityStatus || 'UNANCHORED');
  const probeOrigin = row.probe_origin || row.probeOrigin || null;
  const probeCause = row.probe_cause || row.probeCause || null;

  const hasVulns = Number(row.vuln_count ?? (Array.isArray(row.vulns) ? row.vulns.length : 0)) > 0;
  const hasFindings = Number(row.finding_count ?? (Array.isArray(row.findings) ? row.findings.length : 0)) > 0;

  let mechanicalVerdict = row.verdict || 'INDETERMINATE';
  if (!row.verdict) {
    if (coverageGate !== 'PASS') mechanicalVerdict = 'INDETERMINATE';
    else if (hasVulns || hasFindings) mechanicalVerdict = 'WARN';
    else mechanicalVerdict = 'ALLOW';
  }

  const withSocial = applyCommunitySignal(mechanicalVerdict, {
    stars: row.stars ?? 0,
    upvotes: row.upvotes ?? 0,
    openDisputes: row.open_disputes ?? 0,
  });

  return {
    tier: 'FREEMIUM_PUBLIC',
    fullName,
    repoId,
    verdict: withSocial.verdict,
    coverageGate,
    lockfileUsed,
    packagesResolved: Number.isFinite(row.deps_resolved) ? Number(row.deps_resolved) : null,
    packagesAnswered: Number.isFinite(row.deps_answered) ? Number(row.deps_answered) : 0,
    advisoryDetected: hasVulns,
    staticFindingDetected: hasFindings,
    identityStatus,
    probeOrigin,
    probeCause,
    socialAdvisoryOnly: withSocial.socialAdvisoryOnly,
    communityLinks: buildCommunityLinks(fullName, coverageGate, publicRepoSlug),
    premiumAvailable: true,
  };
}

/**
 * Construit le dossier complet PREMIUM (Due Diligence B2B & Réconciliation I10).
 */
export function buildPremiumRecord(row = {}) {
  const fullName = String(row.full_name || row.fullName || 'unknown/unknown');
  const repoId = Number(row.repo_id ?? row.id ?? 0);
  const blobs = row.blobs && typeof row.blobs === 'object' ? row.blobs : {};

  const lockReconciliations = [];
  for (const [path, text] of Object.entries(blobs)) {
    const base = path.split('/').pop();
    const reading = readLockfile(base, String(text || ''));
    if (reading.parseable || reading.reason === 'binary_format') {
      const rec = reconcileDenominator(reading);
      lockReconciliations.push({
        path,
        format: base,
        ecosystem: reading.ecosystem,
        raw: reading.raw,
        locals: reading.locals,
        expected: reading.expected,
        accepted: reading.accepted,
        delta: rec.delta,
        gate: rec.gate,
        dropped: reading.dropped || [],
      });
    }
  }

  const vulns = Array.isArray(row.vulns) ? row.vulns : [];
  const findings = Array.isArray(row.findings) ? row.findings : [];
  const identity = row.identity && typeof row.identity === 'object' ? row.identity : { status: 'UNANCHORED' };
  const identityScope = buildIdentityScope(identity, identity.anchor || null);
  const evidenceRefs = [row.behavior_ref, row.osv_ref].filter(Boolean);

  const coverageGate = String(row.coverage_gate || 'INDETERMINATE');
  const mechanicalVerdict = coverageGate !== 'PASS'
    ? 'INDETERMINATE'
    : (vulns.length > 0 || findings.length > 0 ? 'WARN' : 'ALLOW');

  const payload = {
    tier: 'PREMIUM_DOSSIER',
    fullName,
    repoId,
    verdict: mechanicalVerdict,
    licenseSpdx: row.license || null,
    archived: typeof row.archived === 'number' ? Boolean(row.archived) : null,
    coverage: {
      gate: coverageGate,
      lockfileUsed: row.lockfile_used || null,
      depsDeclared: row.deps_declared ?? null,
      depsResolved: row.deps_resolved ?? null,
      depsQueried: row.deps_queried ?? 0,
      depsAnswered: row.deps_answered ?? 0,
    },
    denominatorReconciliation: lockReconciliations,
    probeOutcome: {
      consulted: Boolean(row.probe_consulted),
      truncated: Boolean(row.probe_truncated),
      cause: row.probe_cause || null,
      origin: row.probe_origin || null,
      scopeStatement: row.probe_scope || null,
    },
    identity: {
      ...identity,
      assuranceScope: identityScope,
    },
    advisories: {
      total: vulns.length,
      items: vulns,
    },
    staticFindings: {
      total: findings.length,
      items: findings,
    },
    evidenceRefs,
    publishedClaim: PUBLISHED_CLAIM,
    outOfScope: OUT_OF_SCOPE,
  };

  const dossierSha256 = createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
  return {
    ...payload,
    dossierSha256,
  };
}
