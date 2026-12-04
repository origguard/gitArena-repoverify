# Spécification `REPOVERIFY_PROOF_OF_USE_V1` — Canonicalisation & Vérification

**Statut :** normatif · **Version :** 1 (figée) · **Invariants :** I11 (proof-of-use), I12 (reproductibilité)

## 1. Modèle de confiance

Un reçu est un **résumé déterministe d'une exécution réelle**. L'authenticité ne vient JAMAIS de l'auto-cohérence du hash seul. Un reçu est `authentic: true` si et seulement si **au moins un chemin fort** est vérifié :

- **Re-exécution** : le lockfile réel est fourni, son SHA-256 matche l'empreinte scellée, et les compteurs reproduisent l'analyse ; OU
- **Signature émetteur** : Ed25519 valide contre la **clé publique épinglée** (`trustedPublicKeyPem`).

Sans chemin fort $\rightarrow$ `authentic: false, reason: no_trusted_verification_path` (fail-closed, `C-38`).
Une clé fournie par l'appelant qui diffère de la clé épinglée $\rightarrow$ `untrusted_public_key` (`C-39`).

## 2. Canonicalisation (normatif)

- **R1** : UTF-8 sans BOM.
- **R2** : objet JSON, clés triées par point de code Unicode, **récursivement** ; l'ordre des tableaux est préservé.
- **R3** : séparateurs `,` et `:` **sans aucun espace**.
- **R4** : chaînes — échappement JSON minimal (`"`, `\`, contrôles `< 0x20`) ; non-ASCII émis en littéral UTF-8.
- **R5** : compteurs — entiers non négatifs, sérialisés sans point décimal ni exposant.
- **R6** : **aucun newline final** dans la chaîne canonique ; LF uniquement.
- **R7** : payload = reçu privé des champs exclus (`receiptSha256` / `receipt_sha256`, `signatureEd25519`).

## 3. Vecteurs de test scellés mécaniquement

- **Vecteur 1 (Reçu honnête `The-PR-Agent/pr-agent`)** :
  ```json
  {"accepted":181,"expected":181,"gate":"RECONCILED","lockfile_sha256":"034323accce7870029eaf59e3350474906332d423554f02e3aaf6d66a2d59bab","repo":"The-PR-Agent/pr-agent","v":"REPOVERIFY_PROOF_OF_USE_V1"}
  ```
  `SHA-256` : `5a0dca0bfa1296dfed74985d0e617f0c2c7d1a55b286dc41734e78eb49c344ca`

- **Vecteur 2 (Contrefaçon auto-cohérente `C-38` — rejetée sans chemin fort)** :
  ```json
  {"accepted":999,"expected":999,"gate":"RECONCILED","lockfile_sha256":"034323accce7870029eaf59e3350474906332d423554f02e3aaf6d66a2d59bab","repo":"The-PR-Agent/pr-agent","v":"REPOVERIFY_PROOF_OF_USE_V1"}
  ```
  `SHA-256` : `4e5fced9b009b4a68b4e8bbbd4f665bae986c6531c117220993c7e8b087621d5`

## 4. Évolution

V1 est **figée**. Tout changement de sémantique = nouveau tag (`…_V2`), scellé et signé.
Ne jamais muter V1 : les ancres git publiées et les reçus émis en dépendent.
