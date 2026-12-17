const REDACTED = "[REDACTED]";
const MAX_ERROR_SIGNATURE_LENGTH = 240;

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_PRIVATE_KEY_UNCLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*/g;

const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]*):([^/\s@]+)@/gi;
const URL_QUERY_SECRET_RE =
  /([?&](?:key|api[_-]?key|apikey|token|access_token|refresh_token|secret|password)=)[^&\s"'`#]+/gi;
const JWT_RE =
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const OPENAI_ANTHROPIC_KEY_RE = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{4,}/g;
const GITHUB_TOKEN_RE =
  /(?<![A-Za-z0-9_])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{4,}/g;
const GITHUB_FINE_GRAINED_PAT_RE = /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{4,}/g;
const GOOGLE_API_KEY_RE = /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{4,}/g;
const AWS_ACCESS_KEY_RE = /(?<![A-Za-z0-9])AKIA[0-9A-Z]{6,}/g;

const KEY_VALUE_SECRET_RE =
  /(["']?)([A-Za-z0-9_-]*(?:api[_-]?key|apikey|secret|password|passwd|token)[A-Za-z0-9_-]*)(["']?\s*[:=]\s*)(?:(["'])([^"'\r\n]*?)\4|([^\s"'`,;{}[\]()&]+))/gi;

export function redactSecrets(text: string): string {
  if (!text) return text;
  let output = text;

  output = output.replace(PEM_PRIVATE_KEY_RE, REDACTED);
  output = output.replace(PEM_PRIVATE_KEY_UNCLOSED_RE, REDACTED);
  output = output.replace(URL_CREDENTIALS_RE, `$1${REDACTED}@`);
  output = output.replace(URL_QUERY_SECRET_RE, `$1${REDACTED}`);
  output = output.replace(JWT_RE, REDACTED);
  output = output.replace(BEARER_RE, `Bearer ${REDACTED}`);
  output = output.replace(OPENAI_ANTHROPIC_KEY_RE, REDACTED);
  output = output.replace(GITHUB_TOKEN_RE, REDACTED);
  output = output.replace(GITHUB_FINE_GRAINED_PAT_RE, REDACTED);
  output = output.replace(GOOGLE_API_KEY_RE, REDACTED);
  output = output.replace(AWS_ACCESS_KEY_RE, REDACTED);
  output = output.replace(
    KEY_VALUE_SECRET_RE,
    (
      _match: string,
      openQuote: string,
      key: string,
      separator: string,
      quote: string | undefined,
    ) => {
      if (quote !== undefined) return `${openQuote}${key}${separator}${quote}${REDACTED}${quote}`;
      return `${openQuote}${key}${separator}${REDACTED}`;
    },
  );

  return output;
}

export function normalizeErrorSignature(rawError: string): string {
  if (!rawError) return "";
  let text = redactSecrets(rawError);

  text = text.replace(
    /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g,
    "<ts>",
  );
  text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>");

  // UNC paths must be handled before POSIX-looking segments inside them.
  text = text.replace(/\\\\[^\s"'<>|?*:]+\\[^\s"'<>|?*:]+(?:\\[^\s"'<>|?*:]+)*/g, "<path>");
  text = text.replace(
    /\b[A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n]+[\\/])*[^\s\\/:*?"<>|\r\n,;()[\]{}]*/g,
    "<path>",
  );
  text = text.replace(/(?<![\w:/])\/[\w.@+-]+(?:\/[\w.@+-]+)*/g, "<path>");

  text = text.replace(/(?<=<path>):\d+(?::\d+)?/g, "");
  text = text.replace(/(\.[A-Za-z0-9]{1,10}):\d+(?::\d+)?\b/g, "$1");
  text = text.replace(/:\d+:\d+\b/g, "");
  text = text.replace(/\bline\s+\d+(?:\s*[,:]\s*(?:col(?:umn)?\s*)?\d+)?/gi, "");

  text = text.replace(/\b0x[0-9a-f]+\b/gi, "<hex>");
  text = text.replace(/\b[0-9a-f]{8,}\b/gi, "<hex>");

  text = text.replace(/\s+/g, " ").trim();
  if (text.length > MAX_ERROR_SIGNATURE_LENGTH) {
    text = text.slice(0, MAX_ERROR_SIGNATURE_LENGTH).trimEnd();
  }
  return text;
}
