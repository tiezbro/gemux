import { createHash } from 'node:crypto';

/** Fingerprint raw bytes, before redaction or newline conversion. */
export function sha256(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function placeholderPattern(): RegExp {
  return /<REDACTED(?::[^<>\r\n]*)?>|\[REDACTED(?::[^\[\]\r\n]*)?\]/gi;
}

export function hasPlaceholder(text: string): boolean {
  return placeholderPattern().test(text);
}

const secretName = /[\w-]{0,100}?(?:api[_-]?key|access[_-]?key|secret|token|password|passwd|passphrase|private[_-]?key|credential|authorization|cookie)/i;
const value = /(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\x60(?:\\.|[^\x60\\\r\n])*\x60|[^\s,;&{}]+)/;
const assignment = new RegExp(
  '(\\b' + secretName.source + /["']?[ \t]*[:=][ \t]*(?:\r?\n[ \t]+)?/.source + ')' + value.source, 'gi',
);
const flag = new RegExp('(--' + secretName.source + '[ \\t]+)' + value.source, 'gi');
const header = /^([ \t]*(?:proxy-authorization|authorization|cookie|set-cookie|x-api-key)[ \t]*:[ \t]*)[^\r\n]+/gim;
const keyBlock = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
const credentials = /\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AIza|AKIA|ASIA|glpat-)[\w-]{12,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g;

function maskLines(block: string) {
  return block.replace(/[^\r\n]+/g, '<REDACTED:KEY>');
}

/** Apply to the complete source before matching, pagination, logging or truncation. */
export function redact(text: string): string {
  return text
    .replace(keyBlock, maskLines)
    .replace(header, '$1<REDACTED:SECRET>')
    .replace(/((?:^|[\s"'(]|https?:\/\/[^/\s"']+)\/mcp\/)[^/?#\s"']+/gim, '$1<REDACTED:ENDPOINT>')
    .replace(/(\/mcp\/)[a-f0-9]{64}/gi, '$1<REDACTED:ENDPOINT>')
    .replace(/(\b[a-z][\w+.-]{0,31}:\/\/)[^\s/@]+@/gi, '$1<REDACTED:USERINFO>@')
    .replace(/\b(Bearer|Basic)[ \t]+[^\s"',;]+/gi, '$1 <REDACTED:AUTH>')
    .replace(assignment, '$1<REDACTED:SECRET>')
    .replace(flag, '$1<REDACTED:SECRET>')
    .replace(/turn_[a-f0-9]{32}/gi, '<REDACTED:TICKET>')
    .replace(credentials, '<REDACTED:TOKEN>');
}
