---
name: l-release-recover
description: Reconcile a release PR, run or version and finish authorized incomplete work.
disable-model-invocation: true
---

Read RELEASE.md. Run `node scripts/release/release.mjs status`. Resolve
the PR, run or version against remote refs, merged SHA, artifacts and original
approval. Reconstruct the round and each target's ledger. Stop on conflict.
Run `node scripts/release/release.mjs resume --version X.Y.Z` for the
original version and follow its publication decision. For any possible
dispatch also run `node scripts/release/release.mjs verify --version X.Y.Z`.
Never treat missing run data as absence. Re-query unknown registry state once,
then park. Stop on access or provenance mismatch. Never move tags, retry
publish or bypass --confirm.

Continue only incomplete authorized steps. Retry a transient validation
once on unchanged inputs. Source repairs need fresh checks and reviewed PR,
a corrective PR after merge. Fix released bytes forward separately. For a
site failure follow doc/AGENTS.md under original permissions. If only sync
failed resume only the existing sync PR. Report each outcome per l-release.
