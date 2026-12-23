// Claude's half of a search, through the Ask service (../../ask/server.mjs).
//
// The archive search in lib/search.mjs is instant, free and always runs. This
// is the other half: Claude chooses by the reader's written profile, which the
// service holds and this page never sees. Books arrive one at a time, the first
// in about three seconds. With `web` set it reads the web first, which takes
// twenty to thirty. Both cost money, so neither runs on a keystroke.
//
// Nothing here throws. Every outcome is a status the Search screen can show,
// and the archive results stand whatever it is.

import { ASK_URL } from './ask-config.mjs?v=0660443039';

const STATUS = { 401: 'signed-out', 403: 'not-owner', 429: 'day-cap' };

export const webEnabled = (url = ASK_URL) => Boolean(url);

// The server sleeps when idle and takes about four seconds to wake, so it is
// woken when the Search screen opens rather than when the question is asked.
export const wake = (url = ASK_URL) => { if (url) fetch(url.replace(/ask$/, 'health'), { mode: 'no-cors' }).catch(() => {}); };

export async function askClaude({ q, saved, passed, token, web = false, shown = [] }, { url = ASK_URL, fetcher = fetch, onBooks = () => {} } = {}) {
  if (!token) return { status: 'signed-out', books: [] };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), web ? 130000 : 60000);
  let books = [], done = false, failed = false;
  try {
    const res = await fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // The sign-in token goes in the body: bin/publish.mjs refuses to ship a page
      // that writes an authorization header, and that rule is worth keeping whole.
      body: JSON.stringify({ token, q, saved, passed, web, shown }),
      signal: ctl.signal,
    });
    if (!res.ok) return { status: STATUS[res.status] || 'failed', books };
    const reader = res.body.getReader(), decode = new TextDecoder();
    for (let buf = '', end = false; !end;) {
      const { value, done: last } = await reader.read();
      end = last;
      buf += decode.decode(value, { stream: !last });
      const lines = buf.split('\n');
      buf = end ? '' : lines.pop();
      for (const l of lines) {
        if (!l.trim()) continue;
        const m = JSON.parse(l);
        if (m.error) failed = true;
        else if (m.books) { books = m.books; done = true; }
        else if (m.book) { books = [...books, m.book]; onBooks(books); }
      }
    }
  } catch { failed = true; } finally { clearTimeout(timer); }
  return { status: done && !failed ? 'done' : 'failed', books };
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
