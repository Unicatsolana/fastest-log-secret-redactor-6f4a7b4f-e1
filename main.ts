// Log secret redactor: keys, then emails, then cards, in that order.
// The file is handled as a latin1 string, one char per byte. Every pattern
// character is ASCII and \b/\w are ASCII-only without the u flag, so bytes
// above 127 pass through unchanged and the output is byte-identical to
// running the three brief patterns on the UTF-8 text.
//
// Keys and cards use replace with patterns equivalent to the brief's.
// Emails do not: /[A-Za-z0-9._%+-]+@.../ is tried at every word character
// and backtracks hunting for '@', which costs most of the run. Instead the
// scan jumps from '@' to '@' with indexOf. For each '@', the match the
// regex would take is fixed: the local part is the whole run of local
// characters ending at the '@' (a shorter local part faces the same domain,
// so it matches exactly when the whole run does), and the domain is the run
// of domain characters after it, cut at the rightmost dot that has at
// least one domain character before it and two or more letters after it
// (the greedy domain part backtracks to that dot, and the letter run after
// it is the match end). A failed '@' resumes at the next one, which also
// covers a second '@' whose local part sits inside the first candidate's
// domain, as in a@b@c.io. Scanning resumes after each match, and a local
// run never extends back past the previous match.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

const LOCAL = new Uint8Array(256);
const DOMAIN = new Uint8Array(256);
const LETTER = new Uint8Array(256);
for (let c = 48; c <= 57; c++) LOCAL[c] = DOMAIN[c] = 1;
for (let c = 65; c <= 90; c++) LOCAL[c] = DOMAIN[c] = LETTER[c] = 1;
for (let c = 97; c <= 122; c++) LOCAL[c] = DOMAIN[c] = LETTER[c] = 1;
for (const c of [37, 43, 45, 46, 95]) LOCAL[c] = 1; // % + - . _
DOMAIN[45] = DOMAIN[46] = 1; // - .

function redactEmails(s) {
  const parts = [];
  const n = s.length;
  let last = 0;
  let pos = 0;
  for (;;) {
    const at = s.indexOf('@', pos);
    if (at < 0) break;
    let start = at;
    while (start > last && LOCAL[s.charCodeAt(start - 1)]) start--;
    if (start === at) {
      pos = at + 1;
      continue;
    }
    let domEnd = at + 1;
    while (domEnd < n && DOMAIN[s.charCodeAt(domEnd)]) domEnd++;
    let end = -1;
    for (let k = domEnd - 1; k >= at + 2; k--) {
      if (s.charCodeAt(k) !== 46) continue; // '.'
      if (k + 2 < domEnd && LETTER[s.charCodeAt(k + 1)] && LETTER[s.charCodeAt(k + 2)]) {
        end = k + 3;
        while (end < domEnd && LETTER[s.charCodeAt(end)]) end++;
        break;
      }
    }
    if (end < 0) {
      pos = at + 1;
      continue;
    }
    parts.push(s.slice(last, start), '[EMAIL]');
    last = end;
    pos = end;
  }
  if (last === 0) return s;
  parts.push(s.slice(last));
  return parts.join('');
}

const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const name = readdirSync(inputDir).find((f) => f.endsWith('.in'));
const text = readFileSync(`${inputDir}/${name}`, 'latin1');
const out = redactEmails(
  text.replace(/(?:mfk|[sp]k)_[\w-]{12,}/g, '[KEY]'),
).replace(/\b\d\d\d\d[- ]?\d\d\d\d[- ]?\d\d\d\d[- ]?\d\d\d\d\b/g, '[CARD]');
mkdirSync(outputDir, { recursive: true });
writeFileSync(`${outputDir}/${name.slice(0, -3)}.out`, out, 'latin1');
