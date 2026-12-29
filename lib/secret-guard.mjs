/**
 * Secret detection and redaction helpers so credentials never enter prompts or run traces.
 */

const SECRET_FILE_PATTERNS = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)id_rsa$/i,
  /(^|\/)id_ed25519$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /(^|\/)credentials\.json$/i,
  /(^|\/)service-account.*\.json$/i,
];

const SECRET_VALUE_PATTERNS = [
  { name: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "github-token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: "github-fine-grained", regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { name: "openai-key", regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: "anthropic-key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "slack-token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { name: "stripe-live-key", regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g },
  {
    name: "private-key-block",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g,
  },
  {
    name: "mongo-uri-credentials",
    regex: /mongodb(?:\+srv)?:\/\/[^/\s:@]+:[^/\s@]+@[^\s"'`]+/gi,
  },
];

const GENERIC_ASSIGNMENT_REGEX =
  /((?:api[_-]?key|secret|token|password|passwd|private[_-]?key|client[_-]?secret)\s*[:=]\s*["'])([^"'\s]{10,})(["'])/gi;

export function isSensitiveFile(relPath) {
  const normalized = String(relPath).replace(/\\/g, "/");
  if (/\.env\.example$/i.test(normalized)) return false;
  return SECRET_FILE_PATTERNS.some((re) => re.test(normalized));
}

export function redactSecrets(input) {
  if (typeof input !== "string" || !input) return "";
  let text = input;
  for (const { regex, name } of SECRET_VALUE_PATTERNS) {
    text = text.replace(regex, `[REDACTED:${name}]`);
  }
  text = text.replace(GENERIC_ASSIGNMENT_REGEX, (match, prefix, value, suffix) => {
    if (value.startsWith("[REDACTED:") || /example|placeholder|changeme|your[_-]/i.test(value)) {
      return match;
    }
    return `${prefix}[REDACTED:secret]${suffix}`;
  });
  return text;
}

export function detectSecretsInText(input) {
  if (typeof input !== "string" || !input) return [];
  const findings = [];

  // Multi-line patterns (e.g., PEM private key blocks) must run against the full text
  for (const { name, regex } of SECRET_VALUE_PATTERNS) {
    if (name !== "private-key-block") continue;
    const fullRegex = new RegExp(regex.source, regex.flags);
    let m;
    while ((m = fullRegex.exec(input)) !== null) {
      if (/REDACTED/i.test(m[0])) continue;
      const lineNum = input.slice(0, m.index).split(/\r?\n/).length;
      findings.push({ line: lineNum, kind: name });
    }
  }

  const lines = input.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/\.env\.example|placeholder|your[_-]?api[_-]?key|REDACTED/i.test(line)) continue;
    for (const { name, regex } of SECRET_VALUE_PATTERNS) {
      if (name === "private-key-block") continue;
      regex.lastIndex = 0;
      if (regex.test(line)) {
        findings.push({ line: i + 1, kind: name });
      }
    }
  }
  findings.sort((a, b) => a.line - b.line);
  return findings;
}
