// Log secret redactor: keys, then emails, then cards, in that order.
// The file is handled as a latin1 string, one char per byte. Every pattern
// character is ASCII and \b/\w are ASCII-only without the u flag, so bytes
// above 127 pass through unchanged and the output is byte-identical to
// running the three brief patterns on the UTF-8 text.
//
// Second version: no pass rebuilds the whole text. Each pass only records
// the spans it would replace, and the output is built once at the end as a
// rope of slices of the original, so the text is copied once, when it is
// written, instead of once per pass. That needs each later pass to see the
// earlier replacements without materialising them:
//
// Keys are collected with exec. An email match on the key-redacted text
// never includes any part of a "[KEY]": the brackets are neither local nor
// domain characters, so the letters between them are unreachable from an
// '@' on either side. A key span therefore acts as a plain barrier for the
// email scan on the original text: the local run stops at the span's end,
// the domain run stops at its start, and no '@' sits inside a key. For
// each '@' the match is then fixed: the local part is the whole run of
// local characters ending at the '@' (a shorter local part faces the same
// domain, so it matches exactly when the whole run does), and the domain
// is the run of domain characters after it, cut at the rightmost dot that
// has a domain character before it and two or more letters after it (the
// greedy domain part backtracks to that dot, and the letter run after it
// is the match end). A failed '@' resumes at the next one, which also
// covers a second '@' whose local part sits inside the first candidate's
// domain, as in a@b@c.io. Scanning resumes after each match, and a local
// run never extends back past the previous match. Jumping from '@' to '@'
// with indexOf avoids the brief's email pattern backtracking at every
// word character hunting for '@', which costs most of a plain run.
//
// A card match on the doubly-redacted text likewise lies wholly in a gap
// between key/email spans, since "[KEY]"/"[EMAIL]" hold no digit, '-' or
// space. Only its word boundaries can differ from the original text: a
// match starting right after a span sees ']' before it, and one ending
// right before a span sees '[', both non-word, where the original has the
// span's own first/last character. So cards are scanned on the original
// with the boundary-free pattern and each candidate is checked against
// the gap it starts in: it must end inside that gap, and a boundary is
// free at a gap edge and read from the neighbouring character elsewhere.
// The parse at any start is forced (a '-'/' ' gap cannot be a digit and
// a digit cannot be a gap), so a rejected candidate resumes one character
// later, exactly where the brief's pattern would try next, and an
// accepted one resumes after itself.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

const LOCAL = new Uint8Array(256);
const DOMAIN = new Uint8Array(256);
const LETTER = new Uint8Array(256);
const WORD = new Uint8Array(256);
for (let c = 48; c <= 57; c++) LOCAL[c] = DOMAIN[c] = WORD[c] = 1;
for (let c = 65; c <= 90; c++) LOCAL[c] = DOMAIN[c] = LETTER[c] = WORD[c] = 1;
for (let c = 97; c <= 122; c++) LOCAL[c] = DOMAIN[c] = LETTER[c] = WORD[c] = 1;
for (const c of [37, 43, 45, 46, 95]) LOCAL[c] = 1; // % + - . _
DOMAIN[45] = DOMAIN[46] = 1; // - .
WORD[95] = 1; // _

function keySpans(s) {
  const re = /(?:mfk|[sp]k)_[\w-]{12,}/g;
  const spans = [];
  let m;
  while ((m = re.exec(s)) !== null) spans.push(m.index, re.lastIndex);
  return spans;
}

function emailSpans(s, keys) {
  const spans = [];
  const n = s.length;
  let last = 0;
  let pos = 0;
  let ki = 0;
  for (;;) {
    const at = s.indexOf('@', pos);
    if (at < 0) break;
    while (ki < keys.length && keys[ki + 1] <= at) ki += 2;
    const floor = ki >= 2 ? Math.max(last, keys[ki - 1]) : last;
    let start = at;
    while (start > floor && LOCAL[s.charCodeAt(start - 1)]) start--;
    if (start === at) {
      pos = at + 1;
      continue;
    }
    const ceil = ki < keys.length ? keys[ki] : n;
    let domEnd = at + 1;
    let lastDot = -1;
    while (domEnd < ceil && DOMAIN[s.charCodeAt(domEnd)]) {
      if (s.charCodeAt(domEnd) === 46) lastDot = domEnd; // '.'
      domEnd++;
    }
    let end = -1;
    for (let k = lastDot; k >= at + 2; k--) {
      if (s.charCodeAt(k) !== 46) continue;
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
    spans.push(start, end);
    last = end;
    pos = end;
  }
  return spans;
}

function cardSpans(s, keys, emails) {
  const re = /\d\d\d\d[- ]?\d\d\d\d[- ]?\d\d\d\d[- ]?\d\d\d\d/g;
  const spans = [];
  const n = s.length;
  let ki = 0;
  let ei = 0;
  let gapStart = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    const start = m.index;
    const end = re.lastIndex;
    while (ki < keys.length && keys[ki + 1] <= start) {
      if (keys[ki + 1] > gapStart) gapStart = keys[ki + 1];
      ki += 2;
    }
    while (ei < emails.length && emails[ei + 1] <= start) {
      if (emails[ei + 1] > gapStart) gapStart = emails[ei + 1];
      ei += 2;
    }
    const nextKey = ki < keys.length ? keys[ki] : n;
    const nextEmail = ei < emails.length ? emails[ei] : n;
    const gapEnd = nextKey < nextEmail ? nextKey : nextEmail;
    if (
      start >= gapStart &&
      end <= gapEnd &&
      (start === gapStart || !WORD[s.charCodeAt(start - 1)]) &&
      (end === gapEnd || !WORD[s.charCodeAt(end)])
    ) {
      spans.push(start, end);
    } else {
      re.lastIndex = start + 1;
    }
  }
  return spans;
}

function build(s, keys, emails, cards) {
  let out = '';
  let last = 0;
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < keys.length || j < emails.length || k < cards.length) {
    let next = Infinity;
    let which = -1;
    if (i < keys.length && keys[i] < next) { next = keys[i]; which = 0; }
    if (j < emails.length && emails[j] < next) { next = emails[j]; which = 1; }
    if (k < cards.length && cards[k] < next) { next = cards[k]; which = 2; }
    if (which === 0) {
      out += s.slice(last, keys[i]) + '[KEY]';
      last = keys[i + 1];
      i += 2;
    } else if (which === 1) {
      out += s.slice(last, emails[j]) + '[EMAIL]';
      last = emails[j + 1];
      j += 2;
    } else {
      out += s.slice(last, cards[k]) + '[CARD]';
      last = cards[k + 1];
      k += 2;
    }
  }
  return out + s.slice(last);
}

const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const name = readdirSync(inputDir).find((f) => f.endsWith('.in'));
const text = readFileSync(`${inputDir}/${name}`, 'latin1');
const keys = keySpans(text);
const emails = emailSpans(text, keys);
const out = build(text, keys, emails, cardSpans(text, keys, emails));
try {
  writeFileSync(`${outputDir}/${name.slice(0, -3)}.out`, out, 'latin1');
} catch (e) {
  if (e.code !== 'ENOENT') throw e;
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(`${outputDir}/${name.slice(0, -3)}.out`, out, 'latin1');
}
