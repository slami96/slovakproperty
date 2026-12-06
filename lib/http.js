/**
 * lib/http.js — one polite page fetch with retries, shared by the sources.
 *
 * 404 returns null (a page past the end of a list). 429 waits as long as the
 * site asks (Retry-After) or a minute per attempt, so we never hammer a site
 * that has told us to slow down.
 */

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HEADERS = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'sk-SK,sk;q=0.9,cs;q=0.8,en;q=0.7',
  'accept-encoding': 'gzip, deflate, br',
  'sec-ch-ua': '"Chromium";v="148", "Google Chrome";v="148", "Not/A)Brand";v="99"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"macOS"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
  'user-agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/148.0.0.0 Safari/537.36',
};

export async function fetchHtml(url, { name = 'fetch', retries = 4, delay = 3000 } = {}) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow', headers: HEADERS });
      if (res.status === 404 || res.status === 410) return null;
      if (res.status === 429) {
        const hinted = parseInt(res.headers.get('retry-after') || '', 10);
        const wait = Number.isFinite(hinted) ? hinted * 1000 : 60000 * attempt;
        console.error(`  ! ${name} rate-limited (429), waiting ${Math.round(wait / 1000)}s`);
        await sleep(wait);
        throw new Error('HTTP 429');
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      const cause = err.cause ? ` (${err.cause.code || err.cause.message})` : '';
      if (attempt === retries) throw new Error(err.message + cause);
      console.error(`  ! ${name} ${url} attempt ${attempt}: ${err.message}${cause}`);
      if (!/429/.test(err.message)) await sleep(delay * attempt * 2);
    }
  }
}

// ------------------------------------------------------------ text helpers

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&sup2;': '²' };
export const decode = (s) => String(s || '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&[a-z0-9]+;/gi, (m) => ENTITIES[m] ?? m);
export const text = (s) => decode(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/[\s ]+/g, ' ').trim();
export const toInt = (s) => {
  const n = parseInt(String(s ?? '').replace(/[\s  .]/g, ''), 10);
  return Number.isFinite(n) ? n : null;
};

/**
 * The JSON value (object or array) that starts at s[start], read with a
 * proper scanner so brackets inside strings don't confuse it.
 */
export function jsonAt(s, start) {
  const open = s[start];
  if (open !== '{' && open !== '[') return null;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}
