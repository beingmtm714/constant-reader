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

import { ASK_URL } from './ask-config.mjs?v=08ab528ec9';

const STATUS = { 401: 'signed-out', 403: 'not-owner', 429: 'day-cap' };

export const webEnabled = (url = ASK_URL) => Boolean(url);

// The server sleeps when idle and takes about four seconds to wake, so it is
// woken when the Search screen opens rather than when the question is asked.
export const wake = (url = ASK_URL) => { if (url) fetch(url.replace(/ask$/, 'health'), { mode: 'no-cors' }).catch(() => {}); };

// Resolves once the page is on screen. A phone cuts the connection of a page
// that is not, so there is no point asking again until it is back.
const onScreen = () => new Promise((resolve) => {
  const doc = globalThis.document;
  if (!doc || doc.visibilityState !== 'hidden') { resolve(); return; }
  const check = () => { if (doc.visibilityState !== 'hidden') { doc.removeEventListener('visibilitychange', check); resolve(); } };
  doc.addEventListener('visibilitychange', check);
});

// A dropped connection is not a failed search. The service finishes the answer
// whether or not anyone is listening and keeps it for a day, so asking again
// collects what was already paid for and costs nothing.
export async function askClaude(input, { url = ASK_URL, fetcher = fetch, onBooks = () => {}, tries = 5, pause = 1500 } = {}) {
  if (!input.token) return { status: 'signed-out', books: [] };
  let best = [];
  const grow = (books) => { if (books.length > best.length) { best = books; onBooks(books); } };
  for (let n = 1; ; n++) {
    const answer = await askOnce(input, { url, fetcher, onBooks: grow });
    if (answer.status !== 'dropped') return answer.status === 'done' ? answer : { ...answer, books: best };
    if (n >= tries) return { status: 'failed', books: best };
    await new Promise((r) => setTimeout(r, pause));
    await onScreen();
  }
}

async function askOnce({ q, saved, passed, token, web = false, shown = [] }, { url, fetcher, onBooks }) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), web ? 130000 : 60000);
  let books = [];
  // Coming back to the page, the old connection may be dead without saying so.
  const doc = globalThis.document;
  const back = () => { if (doc.visibilityState === 'visible') ctl.abort(); };
  doc?.addEventListener('visibilitychange', back);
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
        if (m.error) return { status: 'failed', books };
        if (m.books) return { status: 'done', books: m.books };
        if (m.book) { books = [...books, m.book]; onBooks(books); }
      }
    }
  } catch (err) { console.warn('search connection', err?.name, err?.message); } finally { clearTimeout(timer); doc?.removeEventListener('visibilitychange', back); }
  return { status: 'dropped', books };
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
