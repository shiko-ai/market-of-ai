const localOrSecret = [
  /\bsk-[A-Za-z\d_-]{20,}\b/, /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}\b/, /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /(?:^|[\s"'=])(?:api[_-]?key|access[_-]?token|secret|password)\s*["']?\s*[:=]\s*["'](?!(?:\$\{|<|YOUR[_-]))[^"'\r\n]{8,}/im,
  /(?:^|[\s"'=\[({])(?:\/(?:Users|home|private|tmp|Volumes|var\/folders)\/|[a-z]:[\\/]Users[\\/])/im,
];

export const unsafeContributionText = (text: string) => localOrSecret.some(rule => rule.test(text));
