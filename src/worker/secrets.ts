// SPDX-License-Identifier: Apache-2.0
// Finds credentials that somebody left in a text by mistake. It knows common forms only.

const SECRETS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]+/,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/,
  /\b(?:gh[oprsu]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,})/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/,
  /\b(?:sfk|flk)_[A-Za-z0-9_-]{16,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./,
  /\bBearer\s+(?=[A-Za-z._~+/-]*\d)[A-Za-z0-9._~+/-]{20,}/i,
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?key|token)["']?\s*[:=]\s*["']?(?=[A-Za-z_+/.-]*\d)[A-Za-z0-9_+/.-]{12,}/i,
  /\bhttps?:\/\/[^\s/:@]+:[^\s/@]+@/i,
];

export const secretProblem = (value: string): string | undefined =>
  SECRETS.some((pattern) => pattern.test(value)) ? "looks like it has a password, key or token in it" : undefined;

/** Whether a variable holds a credential, going by its name, such as "DB_PASSWORD" or "GITHUB_TOKEN". */
export const isSecretName = (name: string): boolean =>
  /(?:^|_)(?:password|passwd|passphrase|secret|token|credentials?|api_?key|access_?key|private_?key|signing_?key|encryption_?key)$/i.test(name);
