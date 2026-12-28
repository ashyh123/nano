/**
 * Removes credentials and identifiers from private text before a cloud model reads it.
 * Pattern matching cannot catch everything, so it only backs up the user's own `/ask` consent.
 */
const HIDDEN = "[已隐藏]";

function stripUrl(raw: string): string {
  try {
    const url = new URL(raw);
    // Queries and fragments often carry sessions, tokens or search terms.
    const path = url.pathname.replace(/[A-Za-z0-9_]{20,}/g, (part) =>
      /\d/.test(part) ? HIDDEN : part,
    );
    return `${url.protocol}//${url.host}${path}`;
  } catch {
    return HIDDEN;
  }
}

const RULES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDDEN],
  [/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){1,2}/g, HIDDEN],
  [
    /\b(?:sk-|sk_|pk_|rk_|gh[opsu]_|github_pat_|xox[abprs]-|glpat-|AKIA|AIza|AQ\.)[A-Za-z0-9_.-]{8,}/g,
    HIDDEN,
  ],
  [/\bBearer\s+\S+/gi, `Bearer ${HIDDEN}`],
  [
    /((?:密码|口令|验证码|校验码|动态码|提取码|密钥)\s*(?:是|为|[:：=])?\s*)[\x21-\x7e]{4,}/g,
    `$1${HIDDEN}`,
  ],
  [
    /\b((?:password|passwd|pwd|passcode|token|secret|api[_ -]?key|access[_ -]?key|cookie|authorization)["']?\s*[:：=]\s*)[^\s,;]+/gi,
    `$1${HIDDEN}`,
  ],
  [/(?<!\d)\d{4,8}(?=[^\n\d]{0,12}(?:验证码|校验码|动态码))/g, HIDDEN],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, HIDDEN],
  // National ID, then bank cards and other long numbers, then mainland mobile numbers.
  [/(?<!\d)\d{17}[\dXx](?!\d)/g, HIDDEN],
  [/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, HIDDEN],
  [/(?<!\d)(?:\+?86[ -]?)?1[3-9]\d(?:[ -]?\d{4}){2}(?!\d)/g, HIDDEN],
  [/\b[EGP]\d{8}\b/g, HIDDEN],
  [/\b(?=\w*\d)(?=\w*[A-Za-z])\w{32,}\b/g, HIDDEN],
];

export function redactForCloud(text: string): { text: string; hidden: number } {
  let result = text.replace(/https?:\/\/[^\s"'<>（）()，。；]+/gi, stripUrl);
  for (const [pattern, replacement] of RULES) {
    result = result.replace(pattern, replacement);
  }
  return { text: result, hidden: result.split(HIDDEN).length - text.split(HIDDEN).length };
}
