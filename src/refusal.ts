import type { RefusalClass } from "./transport.js";

/**
 * Text patterns that identify a refusal. Cloudflare does not document the
 * push-time wording of capacity refusals (checked 2026-12-19), so the
 * capacity defaults are deliberately narrow guesses: they must name the
 * scope (repository or account) and a limit being exceeded. Anything that
 * matches nothing is `other`, which `pushPrepared` reports as transient; the
 * application decides how often it tries again.
 */
export interface RefusalPatterns {
  repositoryCapacity: readonly RegExp[];
  accountCapacity: readonly RegExp[];
  credential: readonly RegExp[];
}

export const DEFAULT_REFUSAL_PATTERNS: RefusalPatterns = Object.freeze({
  repositoryCapacity: Object.freeze([
    /\b(?:repository|repo)\b[^\n]{0,40}\b(?:storage|size|capacity|quota)\b[^\n]{0,40}\b(?:exceed(?:ed|s)?|limit reached|full)\b/i,
  ]),
  accountCapacity: Object.freeze([
    /\baccount\b[^\n]{0,40}\b(?:storage|capacity|quota)\b[^\n]{0,40}\b(?:exceed(?:ed|s)?|limit reached|full)\b/i,
  ]),
  credential: Object.freeze([
    /\b(?:token|credential)s?\b[^\n]{0,20}\b(?:expired|revoked|invalid)\b/i,
    /\bauthentication (?:failed|required)\b/i,
  ]),
});

export interface RefusalEvidence {
  /** HTTP status of the response that carried the refusal, if any. */
  status?: number;
  /** Every message the remote sent: HTTP body, side-band text, `ng` reasons, unpack errors. */
  text: string;
}

/**
 * Classifies a refusal from what the remote said. Callers must separately
 * prove that the remote head did not move before reporting a refusal.
 * Account capacity wins over repository capacity when both match, because
 * it stops every repository and needs an operator.
 */
export function classifyRefusal(evidence: RefusalEvidence, patterns: RefusalPatterns = DEFAULT_REFUSAL_PATTERNS): RefusalClass {
  if (evidence.status === 401 || evidence.status === 403) return "credential";
  const text = evidence.text;
  if (patterns.accountCapacity.some((pattern) => pattern.test(text))) return "account-capacity";
  if (patterns.repositoryCapacity.some((pattern) => pattern.test(text))) return "repository-capacity";
  if (patterns.credential.some((pattern) => pattern.test(text))) return "credential";
  return "other";
}
