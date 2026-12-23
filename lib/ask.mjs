// Web search, through the Ask service (../../ask/server.mjs).
//
// The archive search in lib/search.mjs is instant, free and always runs. This
// is the other half: Claude searches the web for the question and picks by the
// reader's written profile, which the service holds and this page never sees.
// It takes about twenty seconds and costs money, so it runs when a question is
// submitted and never on a keystroke.
//
// Nothing here throws. Every outcome is a status the Search screen can show,
// and the archive results stand whatever it is.

import { ASK_URL } from './ask-config.mjs?v=26e6c753e9';

const TIMEOUT_MS = 130000;
const STATUS = { 401: 'signed-out', 403: 'not-owner', 429: 'day-cap' };

export const webEnabled = (url = ASK_URL) => Boolean(url);

export async function askWeb({ q, saved, passed, token }, { url = ASK_URL, fetcher = fetch } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    if (!token) return { status: 'signed-out', books: [] };
    const res = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // The sign-in token goes in the body: bin/publish.mjs refuses to ship a page
      // that writes an authorization header, and that rule is worth keeping whole.
      body: JSON.stringify({ token, q, saved, passed }),
      signal: ctl.signal,
    });
    if (!res.ok) return { status: STATUS[res.status] || 'failed', books: [] };
    const { books } = await res.json();
    return { status: 'done', books: Array.isArray(books) ? books : [] };
  } catch {
    return { status: 'failed', books: [] };
  } finally {
    clearTimeout(timer);
  }
}

const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
const main = (title) => fold(String(title || '').split(/[:(]/)[0]).replace(/^(the|a|an) /, '');
const surname = (author) => fold(author).split(' ').pop();

// A book the press has already reviewed here should arrive as itself, with its
// score and its Save button. Title and surname both have to agree.
export function inArchive(book, entries) {
  const title = main(book.title), last = surname(book.author);
  if (!title || !last) return null;
  return entries.find((e) => main(e.book?.title) === title && surname(e.book?.author) === last) || null;
}
