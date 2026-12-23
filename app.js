/* Constant Reader — the jewel editorial desk.

   Reads data/feed.json, ranks it against the reading profile, and draws six
   sections over one normalised book record: For you, Review feed, All books,
   Saved, Taste, Profile. Every route into a book ends at the same dossier.

   The scoring is not here. It lives in lib/, shared with the build, so the
   browser and the build can never disagree about what a number means. This file
   decides what is shown and in what order. */

import * as saved from './lib/saved-books.mjs?v=46f09cead6';
import { RETAILERS, linkFor, canFindCopy } from './lib/retailers.mjs?v=46f09cead6';
import { createAnalytics } from './lib/analytics.mjs?v=46f09cead6';
import { buildTasteModel, tunedTotal, explore, MIN_SIGNAL, MIN_JUDGMENTS, MAX_ADJUSTMENT } from './lib/taste.mjs?v=46f09cead6';
import { outOfTen, RECOMMEND_AT } from './lib/recommend.mjs?v=46f09cead6';
import { rescore, isEmpty, bandKey, AVERSION_STRENGTHS, MAX_AVERSIONS, EMPTY as EMPTY_OVERRIDES } from './lib/overrides.mjs?v=46f09cead6';
import { READS, REFUSALS, MIN_PICKS, answersReady, chipsFor, groupedChipsFor, buildProfile } from './lib/onboard.mjs?v=46f09cead6';
import * as sync from './lib/sync.mjs?v=46f09cead6';
import * as push from './lib/push.mjs?v=46f09cead6';
import { jacketFor } from './lib/jacket.mjs?v=46f09cead6';
import { cleanBlurb, bestBlurb, isUsableBlurb } from './lib/blurb.mjs?v=46f09cead6';
import { coverFor, fillsSlot } from './lib/cover.mjs?v=46f09cead6';
import { buildIndex as buildSearchIndex, search as runSearch, EXAMPLES as SEARCH_EXAMPLES } from './lib/search.mjs?v=46f09cead6';
import { webEnabled, wake, askClaude, inArchive } from './lib/ask.mjs?v=46f09cead6';

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const VERDICT_KEY = 'litfeed:verdicts';
  const PREFS_KEY = 'litfeed:prefs';
  const OVERRIDES_KEY = 'litfeed:overrides';
  const EVENTS_KEY = 'litfeed:events';
  const ACCOUNT_KEY = 'litfeed:account';
  // The onboarding answers themselves, kept after they have been turned into
  // weights. buildProfile is one-way — a set of picks becomes a set of numbers
  // and the picks are gone — so without this a reader can never see what they
  // said, let alone change one word of it. Everything they can edit afterwards
  // depends on this being written down.
  const ANSWERS_KEY = 'litfeed:answers';
  // When the reader was last here, and the cutoff the page is currently drawing
  // "new since" against. Two keys rather than one because a reload must not
  // wipe the answer: the cutoff only advances when a visit is an hour or more
  // after the last, so refreshing five minutes later shows the same books.
  const VISIT_KEY = 'litfeed:visit';

  // No affiliate programme has been approved, so every outbound link goes clean.
  const AFFILIATES = {};

  // How many rows or cards a section previews before the reader asks for more.
  const ROW_PAGE = 14;
  const CARD_PAGE = 16;
  const SEARCH_PAGE = 12;

  let FEED = null;
  let verdicts = saved.migrate(read(VERDICT_KEY, {}));
  let overrides = { ...EMPTY_OVERRIDES };
  let taste = null;
  let user = null;
  let syncing = false;
  let syncQueued = false;
  let profileVersion = 0;
  let toastTimer = null;

  const analytics = createAnalytics({
    load: () => read(EVENTS_KEY, []),
    store: (log) => write(EVENTS_KEY, log),
  });

  const SORTS = [
    { id: 'fit', label: 'Best match' },
    { id: 'latest', label: 'Newest' },
    { id: 'short', label: 'Shortest' },
    { id: 'title', label: 'Title A–Z' },
  ];

  const SCOPES = [
    { id: 'any', label: 'All' },
    { id: 'scored', label: 'With a score' },
    { id: 'reviewed-unscored', label: 'Without a score' },
  ];

  const KINDS = [
    { id: 'any', label: 'Both' },
    { id: 'fiction', label: 'Fiction only' },
    { id: 'nonfiction', label: 'Nonfiction only' },
  ];

  const ALL_SCOPES = [
    { id: 'any', label: 'All' },
    { id: 'scored', label: 'With a score' },
    { id: 'reviewed-unscored', label: 'Without a score' },
    { id: 'awaiting-review', label: 'No description yet' },
  ];

  const state = {
    view: 'foryou',
    q: '',
    sort: 'fit',
    scope: 'any',
    allScope: 'any',
    recommendedOnly: false,
    shortOnly: false,
    // The tag being followed, as its label. A tag is the same word wherever it
    // appears, so following one from a row in the feed and following it from a
    // card in the archive land on the same set.
    tag: null,
    // 'any', 'fiction' or 'nonfiction'. Separate from `scope`, which is about
    // how much is known about a book rather than what kind of book it is.
    kind: 'any',
    limit: ROW_PAGE,
    allLimit: CARD_PAGE,
    // The natural-language query, kept apart from `q`. They are different
    // questions: `q` narrows a list you are already looking at, `sq` asks the
    // archive one. Sharing a field would mean typing "funny books about work"
    // into the feed's filter and getting nothing, which is the wrong answer to
    // a good question.
    sq: '',
    searchLimit: SEARCH_PAGE,
    // What has actually been searched for, as against what is in the field. The
    // two differ while a keystroke is settling, and the results on screen belong
    // to the first of them.
    sqRun: '',
    searching: false,
    openMenu: null,
    draftWeights: null,
  };

  // ------------------------------------------------------------ storage

  function read(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  }
  function write(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ }
  }
  // The one write whose failure the reader has to know about. Private mode and a
  // full quota both land here, and both mean the save did not happen.
  function persist(key, value) { localStorage.setItem(key, JSON.stringify(value)); }

  function setStatusCard() {
    $('threshold-line').textContent = `${count(FEED.books.length)} books`;
  }

  function loadPrefs() {
    const p = read(PREFS_KEY, {});
    // Neither `view` nor the two filters are restored, and for one reason: a
    // link to this app has to open the app. Somebody sent the address, or it was
    // tapped on a Home Screen, and what they get has to be the front of it —
    // not the Profile screen because that is where the last session happened to
    // end. The same goes for `tag` and `kind`: opening tomorrow inside a filter
    // set last week is an empty feed with no visible cause.
    //
    // What does persist is how a reader likes a list arranged — the sort and the
    // scope — because those describe a preference rather than a position.
    for (const k of ['sort', 'scope', 'allScope']) if (p[k]) state[k] = p[k];
    if (typeof p.recommendedOnly === 'boolean') state.recommendedOnly = p.recommendedOnly;
    if (typeof p.shortOnly === 'boolean') state.shortOnly = p.shortOnly;
    if (!VIEWS[state.view]) state.view = 'foryou';
  }
  function savePrefs() {
    // `view`, `tag` and `kind` are deliberately absent — see loadPrefs. Writing
    // them here and ignoring them there would be worse than not writing them:
    // the file would claim to remember something the app does not.
    write(PREFS_KEY, {
      sort: state.sort, scope: state.scope, allScope: state.allScope,
      recommendedOnly: state.recommendedOnly, shortOnly: state.shortOnly,
    });
  }

  function loadOverrides() {
    overrides = { ...EMPTY_OVERRIDES, ...read(OVERRIDES_KEY, {}) };
    for (const k of Object.keys(EMPTY_OVERRIDES)) overrides[k] = overrides[k] || {};
  }

  // ------------------------------------------------------------ helpers

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // A link from a feed goes into an href only if it is a web address; esc() alone lets javascript: through.
  const safeUrl = (u) => (/^https?:\/\//i.test(String(u ?? '').trim()) ? String(u).trim() : '#');

  const ico = (name, cls = 'ico') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-${name}"/></svg>`;

  // "The Guardian — Fiction" is how the build tells one paper's feeds apart.
  const paper = (name) => String(name || '').split(' — ')[0];

  const count = (n) => Number(n).toLocaleString('en-US');

  // "a, b, and c", with the comma before the last one.
  const listOf = (xs) => (xs.length < 3 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')}, and ${xs[xs.length - 1]}`);

  const cssId = (s) => String(s).replace(/[^a-z0-9]/gi, '-');

  function fmtDate(iso) {
    const d = new Date(iso || '');
    if (Number.isNaN(d.getTime())) return 'undated';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function relative(iso) {
    const t = Date.parse(iso || '');
    if (!t) return '';
    const days = Math.round((Date.now() - t) / 86400000);
    if (days <= 0) return 'today';
    if (days === 1) return 'yesterday';
    if (days < 30) return `${days} days ago`;
    if (days < 365) return `${Math.round(days / 30)} months ago`;
    return `${Math.round(days / 365)} years ago`;
  }

  // "Rebuilt this morning" is a claim about today; a build from last week has to
  // say so rather than borrow the phrasing.
  function rebuiltPhrase(iso) {
    const t = Date.parse(iso || '');
    if (!t) return 'Update time unknown';
    const d = new Date(t);
    const sameDay = d.toDateString() === new Date().toDateString();
    if (!sameDay) return `Updated ${relative(iso)}`;
    return d.getHours() < 12 ? 'Updated this morning' : 'Updated today';
  }

  function greetingWord() {
    const h = new Date().getHours();
    if (h < 12) return 'Good morning';
    if (h < 18) return 'Good afternoon';
    return 'Good evening';
  }

  // The prototype greeted a signed-in persona by name. A stranger has no name to
  // use, so the greeting stands on its own rather than inventing one.
  function greeting() {
    const account = read(ACCOUNT_KEY, null);
    const name = (user?.displayName || account?.name || '').trim().split(/\s+/)[0];
    const usable = name && !name.includes('@') ? name.replace(/[^\p{L}\p{N}'\-]/gu, '') : '';
    return usable ? `${greetingWord()}, ${usable}.` : `${greetingWord()}.`;
  }

  function dateline() {
    const today = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
    return `${today} · ${rebuiltPhrase(FEED.builtAt)}`;
  }

  // ------------------------------------------------------------ scoring

  // One status test, everywhere. A missing number means one of two very different
  // things — no critic has reviewed the book yet, or a review exists and gave too
  // little dependable evidence — and neither is ever shown as a zero.
  function scoreStatus(e) {
    const noScore = e.listedOnly || e.score?.band === 'unscored' || e.score?.band === 'unresolved';
    if (!noScore) return 'scored';
    if (!e.listedOnly && e.reviewCount > 0) return 'reviewed-unscored';
    return 'awaiting-review';
  }
  const isScored = (e) => scoreStatus(e) === 'scored';

  // Where the number came from. A critic on a book they read, or the author on
  // their own book at length — the second is a real placement and it is not a
  // critical judgement, and the row is owed the difference.
  const readFrom = (e) => e.score?.readFrom
    || (e.reviewCount > 0 ? 'reviews' : e.describedOnly ? 'author-account' : 'none');
  const fromAuthor = (e) => readFrom(e) === 'author-account';

  const profileForOverrides = () => ({
    dimensions: FEED.dimensions,
    evidenceRule: FEED.evidenceRule,
    proseFloor: FEED.proseFloor,
    // The corpus middle a thin score is shrunk toward. Without it the browser
    // would reach a different number from the build the moment a reader touched
    // a weight — see web/lib/total.mjs.
    prior: FEED.prior,
  });

  const retune = () => { taste = buildTasteModel(verdicts, FEED?.books || [], FEED?.dimensions || []); };

  // Two layers, in order: the reader's own weighting decides what the profile's
  // number should have been, then their saves tune it within a bounded range.
  function scoreOf(e) {
    if (!isScored(e)) {
      const base = e.score?.total ?? 0;
      return { base, delta: 0, total: base, reasons: [], nearest: null, tuned: false, overridden: false, profileBase: base };
    }
    const o = rescore(e.score, profileForOverrides(), overrides);
    const overridden = Boolean(o.changed);
    const base = overridden ? o.total : e.score.total;
    if (!taste?.ready) {
      return { base, delta: 0, total: base, reasons: [], nearest: null, tuned: false, overridden, profileBase: e.score.total };
    }
    const ent = overridden ? { ...e, score: { ...e.score, total: base, dimensions: o.dimensions } } : e;
    return { ...tunedTotal(ent, taste), overridden, profileBase: e.score.total };
  }

  const shownScore = (e, s = scoreOf(e)) => outOfTen(s.total);

  // Where a book sits in this corpus rather than against an absolute line.
  //
  // A weighted sum out of a hundred is only legible next to the field it came
  // from: 5.2 means nothing until you know that half the archive is under 2.5.
  // Recomputed whenever the reader's weights change, because that is exactly
  // when the field moves, and cached per render so a shelf of eighty cards does
  // not sort the archive eighty times.
  let percentiles = null;
  function rankAll() {
    const totals = FEED.books.filter(isScored).map((e) => scoreOf(e).total).sort((a, b) => a - b);
    percentiles = totals;
  }
  function percentileOf(e, s = scoreOf(e)) {
    if (!isScored(e) || !percentiles?.length) return null;
    let lo = 0, hi = percentiles.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (percentiles[mid] < s.total) lo = mid + 1; else hi = mid; }
    return Math.round(lo / percentiles.length * 100);
  }

  // Which single requirement is emptying the list.
  //
  // When a reader's profile surfaces almost nothing, the useful answer is not
  // "nothing matched" but "your prose weighting is the reason". So each
  // dimension is zeroed in turn and the top twenty recounted; the dimension
  // whose removal lets the most new books in is the one doing the excluding.
  // Brute force over eight dimensions and eight hundred books, which at this
  // size is a loop rather than an algorithm.
  // The answer only changes when the reader's weights do, and the Taste screen
  // re-renders on every save, filter and tag. Nine rescoring passes over every
  // scored book is 160ms at 823 books and 1.1s at the size the back catalogue is
  // heading for — paid on each of those renders, for a number that had not moved.
  // `profileVersion` already counts every change that could move it.
  let starving = { at: -1, value: null };
  function starvingDimension() {
    if (starving.at === profileVersion) return starving.value;
    const value = computeStarvingDimension();
    starving = { at: profileVersion, value };
    return value;
  }

  function computeStarvingDimension() {
    const books = FEED.books.filter(isScored);
    if (books.length < 20) return null;
    // The weight has to be zeroed in the overrides rather than in the profile:
    // rescore reads the reader's own weights last, so a change to the profile's
    // copy is shadowed by whatever they have set and the experiment measures
    // nothing. This cost an hour and would have shipped as a panel that never
    // appeared.
    const P = profileForOverrides();
    const topOf = (zeroed) => {
      const o = zeroed
        ? { ...overrides, weights: { ...overrides.weights, [zeroed]: 0 } }
        : overrides;
      return new Set(books
        .map((e) => ({ id: e.id, t: rescore(e.score, P, o).total }))
        .sort((a, b) => b.t - a.t).slice(0, 20).map((x) => x.id));
    };
    const base = topOf(null);
    let worst = null;
    for (const d of FEED.dimensions) {
      const without = topOf(d.id);
      const fresh = [...without].filter((id) => !base.has(id)).length;
      if (!worst || fresh > worst.fresh) worst = { name: dimName(d), id: d.id, fresh, weight: weightOf(d) };
    }
    return worst && worst.fresh >= 4 ? worst : null;
  }

  // The build's rule, applied to the live number. Everything the build refused
  // for a reason other than the score stays refused.
  function recommendedNow(e, s) {
    if (!isScored(e)) return false;
    if (!s.overridden && !taste?.ready) return e.recommended;
    if (!e.recommended && e.recommendedWhyNot && !/^scores /.test(e.recommendedWhyNot)) return false;
    return outOfTen(s.total) >= threshold();
  }

  const threshold = () => FEED?.recommendAt ?? RECOMMEND_AT;

  const passed = (e) => saved.verdictOf(verdicts, e.id) === 'passed';
  const isSaved = (e) => saved.isSaved(verdicts, e.id);

  // ------------------------------------------------------------ derived facts

  let stats = null;
  function computeStats() {
    const books = FEED.books;
    const byStatus = { scored: 0, 'reviewed-unscored': 0, 'awaiting-review': 0 };
    let recentReviews = 0;
    let fromReviews = 0;
    let fromAccount = 0;
    const cutoff = Date.now() - 30 * 86400000;
    // How far back the archive actually reaches, counted rather than declared.
    // The profile sets a five-year window and the app used to say the feed held
    // it; the feed held thirteen months. The back-catalogue crawl fills that in
    // over weeks, so this is the one honest way to say it — the sentence gets
    // truer on its own every morning and nobody has to remember to edit it.
    let earliest = Infinity;
    for (const e of books) {
      byStatus[scoreStatus(e)]++;
      if (scoreStatus(e) === 'scored') {
        if (readFrom(e) === 'author-account') fromAccount++; else fromReviews++;
      }
      for (const m of e.mentions) {
        const t = Date.parse(m.reviewDate || '') || 0;
        if (t >= cutoff) recentReviews++;
        if (t && t < earliest) earliest = t;
      }
    }
    stats = {
      total: books.length,
      scored: byStatus.scored,
      unscored: byStatus['reviewed-unscored'],
      awaiting: byStatus['awaiting-review'],
      placed: byStatus.scored + byStatus['reviewed-unscored'],
      fromReviews,
      fromAccount,
      recentReviews,
      reachesBack: Number.isFinite(earliest)
        ? new Date(earliest).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
        : null,
    };
  }

  // The day's edit: everything the profile can score, not already ruled on,
  // ranked by the live number. Ranked once per render rather than per section.
  function edit() {
    return FEED.books
      .filter((e) => isScored(e) && e.inWindow !== false && !passed(e))
      .filter(inFilters)
      .map((e) => ({ e, s: scoreOf(e) }))
      .sort((a, b) => b.s.total - a.s.total || reviewTime(b.e) - reviewTime(a.e));
  }

  // The one filter test the three ranked views share. For you had none of it:
  // a reader who set "fiction only" on the feed, went to the front page and
  // found nonfiction at the top had no way to tell whether the filter had failed
  // or the page simply did not have one.
  //
  // Scope is deliberately absent. It asks how much is known about a book, and
  // For you only ever holds scored books, so the control would be a menu whose
  // options do nothing.
  function inFilters(e) {
    if (state.shortOnly && !(e.book.pages && e.book.pages < 300)) return false;
    if (!isKind(e, state.kind)) return false;
    // The title filter is not applied here. For you has no field for it any
    // more, and a filter typed on another screen that silently thinned this
    // page would be a filter nobody could see or clear.
    return hasTag(e, state.tag);
  }

  const reviewTime = (e) => Date.parse(e.lastReviewed || '') || 0;

  // Tags come from the review and from nothing else.
  //
  // The feed carries thirteen kinds and most of them are facts about our own
  // bookkeeping rather than about the book: `caveat` holds "thin evidence",
  // `rule` and `question` hold which of the profile's rules fired, `attention`
  // holds how many critics turned up, `imprint` and `press` hold the publisher.
  // `scale` is a page count wearing a word and `genre` is a catalogue subject.
  // None of them describes what a reader would find inside the book.
  //
  // These five do. Each is read out of review prose by keyword, so a tag on a
  // row is always something a critic wrote. A book whose review said nothing
  // categorisable shows no tags, which is the honest outcome: 90 of the 312
  // scored books, and most of the archive, where there is no review at all.
  const REVIEW_TAGS = new Set(['period', 'subject', 'form', 'prose', 'tone', 'narration']);

  // What the book is, which every book has and no review is needed for. The
  // classification is on all 811 records — 500 nonfiction, 180 confirmed
  // fiction, 14 likely, 117 nothing establishes either way — so this tag is
  // always there, and it leads. It is a fact about the book rather than about
  // our coverage, which is the line the caveat tags failed.
  const FORM = {
    confirmed: 'Fiction',
    likely: 'Fiction, probably',
    nonfiction: 'Nonfiction',
  };

  // The catalogue's own word, where it is narrower than fiction or nonfiction.
  const SPECIFIC = new Set(['Poetry', 'Comics', 'Mystery & thriller', 'SF, fantasy & horror', 'Religion']);

  // What a card carries: what kind of book it is first, because that is the thing
  // a reader sorts by at a glance, then whatever the reviews actually said about
  // it. A card showing only "Fiction, probably" was showing the one fact the
  // reader could already see from the cover.
  function cardTags(e) {
    const form = formTags(e);
    const seen = new Set(form.map((t) => t.label));
    const read = tagsFor(e).filter((t) => !seen.has(t.label) && REVIEW_TAGS.has(t.kind));
    return [...form, ...read].slice(0, 5);
  }

  function formTags(e) {
    // Nothing where nothing is known: "Unclassified" told a reader about the
    // filing and not the book.
    const out = FORM[e.fiction] ? [{ kind: 'form', label: FORM[e.fiction] }] : [];
    for (const t of e.tags || []) {
      if (t.kind === 'genre' && SPECIFIC.has(t.label)) out.push({ kind: 'form', label: t.label });
    }
    return out;
  }

  // The classification first, then whatever the review actually said.
  const tagsFor = (e) => [...formTags(e), ...(e.tags || []).filter((t) => REVIEW_TAGS.has(t.kind))];

  // Six of the eight dimensions read the review for what the book is like. The
  // other two read the catalogue: D6 is a page count and D7 is a publisher.
  //
  // A book where only those two fired has a score built from nothing a critic
  // wrote — 90 of the 312 scored books — and that is worth saying on the row
  // rather than leaving as a number with nothing behind it. It is a fact about
  // how far to trust the score, so it sits beside the score as a status, not in
  // the tags.
  const READ_DIMS = ['D1', 'D2', 'D3', 'D4', 'D5'];
  const readTheReview = (e) => READ_DIMS.some((id) => e.score?.dimensions?.[id] && !e.score.dimensions[id].defaulted);

  // The dimensions a review actually spoke to, strongest first. Everything that
  // explains a score in plain words is built from this.
  function firedDims(e) {
    const dims = Object.values(e.score?.dimensions || {});
    return dims
      .filter((d) => !d.defaulted && d.score != null)
      .sort((a, b) => (b.score * b.weight) - (a.score * a.weight));
  }

  const lower = (s) => String(s || '').charAt(0).toLowerCase() + String(s || '').slice(1);

  // Why this book, in one sentence, built from the dimensions that fired rather
  // than from a model. Two dimensions is the most a single line can carry.
  // Four books whose reviews fired the same two dimensions would otherwise carry
  // the same sentence four times across one shelf, which reads as boilerplate
  // rather than as a reason. The claim is identical; the phrasing rotates on the
  // book's own id, so it is stable per book and varied across a row.
  // Which tag kind each dimension files its band under. One to one, which is
  // what lets a band the reader picked during onboarding be found again as a tag
  // on a book.
  const KIND_OF_DIM = {
    D1: 'period', D2: 'subject', D3: 'form', D4: 'prose',
    D5: 'tone', D6: 'scale', D7: 'press', D8: 'narration',
  };

  // Why this book is where it is, named as things the reader did.
  //
  // One name per dimension, in the reader's words, used wherever a dimension is
  // shown. The profile's own names (Register, Provenance) stay in the data.
  const DIM_NAMES = {
    D1: 'Structure', D2: 'Subject', D3: 'Kind of book', D4: 'Writing style',
    D5: 'Mood', D6: 'Length', D7: 'Publisher', D8: 'Narrator',
  };
  const dimName = (d) => DIM_NAMES[d.dimension || d.id] || d.name;

  // This line used to be six templated sentences chosen by a hash of the book's
  // id — "Strong on subject, and structure does not let it down", "Subject
  // carries it; structure holds the rest up" — which is generated variety
  // standing in for an explanation. Every one of them named a dimension the
  // reader never chose, in a grammar that sounded like a judgement and carried
  // none.
  //
  // It names tags now, and the verb says where they came from: what the reader
  // saved, what they passed on, or what they picked when they built the profile.
  // All three are things the reader did and can check, and the tags are the same
  // words on the chips directly below the line.
  function whyTags(e, s) {
    const own = e.tags || [];

    // Their own verdicts first, where any of them bear on this book.
    if (taste?.ready) {
      const rows = own.map((t) => ({ t, row: taste.tags.get(t.id) })).filter((x) => x.row);
      const up = rows.filter((x) => x.row.weight > 0.15).sort((a, b) => b.row.weight - a.row.weight);
      const down = rows.filter((x) => x.row.weight < -0.15).sort((a, b) => a.row.weight - b.row.weight);
      if (up.length && ((s?.delta ?? 0) >= 0 || !down.length)) return { lead: 'Like books you saved', labels: up.map((x) => x.t.label) };
      // Only where it held the book back. A recommended book used to be
      // explained by the passes it had survived: "Because you passed on: Fiction".
      if (down.length && (s?.delta ?? 0) < 0 && !recommendedNow(e, s)) return { lead: 'Like books you turned down', labels: down.map((x) => x.t.label) };
    }

    // Otherwise the profile itself, which was built from bands they picked.
    const picked = [];
    for (const [dim, d] of Object.entries(e.score?.dimensions || {})) {
      if (d.defaulted || !d.id) continue;
      if (!(answers.liked || []).includes(`${dim}:${d.id}`)) continue;
      const tag = own.find((t) => t.kind === KIND_OF_DIM[dim]);
      if (tag) picked.push(tag.label);
    }
    if (picked.length) return { lead: 'Matches your taste', labels: picked };
    return null;
  }

  // The tags in the sentence are the tags on the row, so they are the same
  // control: following one filters to it. A line that names the reason a book is
  // here and then makes the reader find that word again in the chips below is
  // asking them to do the app's work.
  function whyTagButton(label) {
    return `<button class="tag-inline" data-action="tag" data-tag="${esc(label)}"
      aria-label="Show other books tagged ${esc(label)}">${esc(label)}</button>`;
  }

  function whyHtml(e, s, max = 3) {
    const why = whyTags(e, s);
    if (!why) return null;
    return `${esc(why.lead)}: ${why.labels.slice(0, max).map(whyTagButton).join(', ')}`;
  }

  function whyLine(e, s) {
    const why = whyTags(e, s);
    if (!why) return null;
    return `${why.lead}: ${why.labels.slice(0, 3).join(', ')}`;
  }

  // What can honestly be said about a book to someone the app knows nothing
  // about: where it came from and when. A fact about the book rather than a
  // claim about the reader.
  function sourceLine(e) {
    const who = e.reviewCount > 0
      ? `Reviewed by ${e.sources[0] || 'the press'}`
      : fromAuthor(e) ? 'Described by the author'
      : `Listed by ${e.book.publisher || 'its publisher'}`;
    // The year is the book's own. Run on after the source it read as the
    // review's: "Reviewed by PW, 2027", in December 2026.
    return `${who}.${e.book.bookYear ? ` Published ${e.book.bookYear}.` : ''}`;
  }

  // The one mention a row should point at: the newest thing that is actually a
  // review, where the book has one. `critical` comes from the build, which marks
  // a publisher's catalogue and an author interview false, and mentions arrive
  // newest first. A feed built before that flag shipped carries no `critical` on
  // its mentions at all, so an absent flag reads as a review — on the current
  // archive that is right for all 410 reviewed books, none of which lead with a
  // podcast.
  function citedMention(e) {
    const ms = (e.mentions || []).filter((m) => m.reviewUrl);
    if (!ms.length) return null;
    return ms.find((m) => m.critical !== false) || ms[0];
  }

  // Who said it, on the row rather than only inside the dossier. The publication
  // was already on the card — first in the meta line, 8.5px grey mono between a
  // date and a page count — and it was not being read there. Someone looking at a
  // list of new reviews should see that the New York Times is the one reviewing,
  // and be able to go and read it, without opening anything first.
  function rowSource(e) {
    const m = citedMention(e);
    if (!m) return '';
    const review = readFrom(e) === 'reviews';
    const lead = review ? 'Reviewed in' : fromAuthor(e) ? 'Described by the author at' : 'Listed by';
    const others = review && e.reviewCount > 1 ? e.reviewCount - 1 : 0;
    return `<a class="row-source" href="${esc(safeUrl(m.reviewUrl))}" target="_blank" rel="noopener noreferrer"
      data-action="review" data-id="${esc(e.id)}" data-source="${esc(m.source.id)}"
      aria-label="${esc(`${lead} ${paper(m.source.name)}. Opens the ${review ? 'review' : 'source'} in a new tab.`)}">
      <span>${lead} <b>${esc(paper(m.source.name))}</b>${others ? `, and ${others} more` : ''}</span>
      <span class="row-source-go" aria-hidden="true">↗</span>
    </a>`;
  }

  // Every row says what the book is, whoever is looking. 27 of the 785 books have
  // no standfirst anywhere in their mentions — a catalogue listing with a title,
  // a press and a page count and nothing written about it yet — and those rows
  // were printing a title and then nothing, which reads as a broken card rather
  // than as a book nobody has described. This is the sentence they get instead:
  // provenance and date, which is what is actually known.
  function describeBook(e, max = 190) {
    const blurb = blurbOf(e, max);
    if (blurb) return blurb;
    const facts = [
      e.book.publisher || null,
      e.book.bookYear ? String(e.book.bookYear) : null,
      e.book.pages ? `${e.book.pages} pages` : null,
    ].filter(Boolean).join(' · ');
    const nobody = e.reviewCount > 0
      ? 'No summary yet. Open it to find the review.'
      : 'No description yet.';
    return facts ? `${facts}. ${nobody}` : nobody;
  }

  function matchLine(e, s) {
    if (!isScored(e)) {
      return scoreStatus(e) === 'reviewed-unscored'
        ? 'Too little has been written about it to give a fair score.'
        : 'No description yet, so no score.';
    }
    if (!readTheReview(e)) return 'Scored on its length and publisher only.';
    const why = whyLine(e, s);
    if (why) return why;
    const fired = firedDims(e);
    if (!fired.length) return 'Scored on very little, so treat it as a rough guess.';
    // Nothing the reader has said bears on this book. Naming what it was scored
    // on is the most that can honestly be claimed.
    return `Scored on ${listOf(fired.slice(0, 2).map((d) => dimName(d).toLowerCase()))}.`;
  }

  // The dossier's fuller version of the same argument.
  function caseFor(e, s) {
    if (!isScored(e)) return matchLine(e, s);
    if (!readTheReview(e)) return matchLine(e, s);
    const why = whyTags(e, s);
    if (why) return `${why.lead}: ${why.labels.slice(0, 4).join(', ')}`;
    const names = firedDims(e).slice(0, 3).map((d) => dimName(d).toLowerCase());
    return names.length ? `Scored on ${listOf(names)}.` : matchLine(e, s);
  }

  // Two texts are the same text for this purpose when they differ only by the
  // trimming one of them has had: blurbOf runs cleanBlurb over it and cuts it at
  // a word boundary with an ellipsis, so a string compare would call them
  // different and print both.
  const normalizeQuote = (t) => String(t || '')
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/[^a-z0-9]+/gi, ' ').trim().toLowerCase().slice(0, 120);

  // The best of the texts on the record, rather than the first one that is not
  // empty. Two things were wrong with taking the first. A few publications
  // syndicate their own page furniture inside the description field, so the row
  // printed a section label, a redacted address and a timestamp. And 588 of the
  // books carry a publisher's description that was never displayed at all, so a
  // book whose only standfirst was a masthead said "the reviews of it are
  // indexed here without a summary" with a good paragraph sitting unused.
  //
  // The critic still wins wherever the critic wrote a sentence. Publisher copy
  // is written to sell and reads like it, so it is the fallback rather than the
  // preference — and it stays out of the scoring entirely, which is the line
  // that matters.
  const blurbOf = (e, max = 320) => bestBlurb(e, { max }).text;

  // ------------------------------------------------------------ covers

  // A cover URL rots between builds — Google rotates volume ids and this feed is
  // republished every morning — so a dead image falls back to the drawn jacket
  // rather than leaving an empty box or a broken-image glyph.
  const TONES = ['paper', 'dark', 'garnet', 'lapis', 'olive'];

  function drawnJacket(e) {
    const j = jacketFor({ id: e.id, title: e.book.title, author: e.book.author });
    const tone = TONES[Math.abs(hashId(e.id)) % TONES.length];
    return `<div class="jacket-drawn" data-tone="${tone}" data-size="${esc(j.size)}">
      <div class="j-rule" aria-hidden="true"></div>
      <div class="j-title">${esc(j.title)}</div>
      <div><div class="j-rule" aria-hidden="true"></div><div class="j-author">${esc(j.author)}</div></div>
    </div>`;
  }

  function hashId(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < String(s).length; i++) { h ^= String(s).charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h >>> 0;
  }

  // Every jacket says how wide it is about to be drawn, because both cover hosts
  // serve a thumbnail unless asked otherwise and neither was being asked. The
  // archive card draws at 222 CSS pixels — 444 on a retina screen — and was
  // being handed Google's 128px default. Nothing errored; it just looked soft.
  function jacket(e, slot = 'card') {
    // A cover the host will not render large enough for this slot is drawn
    // instead of stretched. 209 of the 823 jackets in the archive are under
    // 500px, which is fine in a 60px row and visibly soft across a card.
    if (!e.book.coverUrl || !fillsSlot(e.book.coverWidth, slot)) {
      return `<div class="jacket">${drawnJacket(e)}</div>`;
    }
    const c = coverFor(e.book.coverUrl, slot);
    if (!c) return `<div class="jacket">${drawnJacket(e)}</div>`;
    return `<div class="jacket" data-jacket="${esc(e.id)}">
      <img src="${esc(c.src)}"${c.srcset ? ` srcset="${esc(c.srcset)}" sizes="${esc(c.sizes)}"` : ''}
        alt="" loading="lazy" decoding="async">
    </div>`;
  }

  // One observer for the whole app: it arms a cover's timeout at the moment the
  // browser decides to fetch it, which is the only moment a stopwatch on that
  // fetch means anything. `rootMargin` matches roughly what the lazy loader
  // itself uses, so the timer starts with the request rather than after it.
  const coverWatch = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries, obs) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        en.target.__armCover?.();
        obs.unobserve(en.target);
      }
    }, { rootMargin: '400px' })
    : null;

  function bindJackets(root) {
    const observer = coverWatch;
    const swap = (img) => {
      const box = img.closest('.jacket');
      if (!box) return;
      const e = FEED.books.find((x) => x.id === box.dataset.jacket);
      if (e) box.innerHTML = drawnJacket(e);
    };
    for (const img of $$('.jacket[data-jacket] img', root)) {
      // A 404 already in the browser cache resolves before this handler can be
      // attached, and that error never fires again — which is exactly the case
      // for a cover URL that has been dead since the first visit. So the
      // finished-and-empty state is tested as well as listened for.
      if (img.complete && img.naturalWidth === 0) { swap(img); continue; }
      img.addEventListener('error', () => swap(img), { once: true });

      // A request that never resolves leaves an empty ground where a jacket
      // should be, which reads the same as a broken one. Covers come from hosts
      // this app does not control, so a slow or unreachable one falls back too.
      // Ten seconds, not two: a slow connection should still get the real jacket.
      //
      // The clock starts when the browser starts fetching, and not before. These
      // images are `loading="lazy"`, so one below the fold is not requested at
      // all until it is scrolled near — and a timer armed at render was counting
      // that deliberate wait as a failure. Ten seconds after any page load, seven
      // of the eight covers on the front page were being thrown away and replaced
      // with drawn jackets, for hosts that were answering in 300ms. Nothing
      // errored, and it read as an app that simply had no cover art.
      let timer = null;
      const arm = () => {
        if (timer || img.complete) return;
        timer = setTimeout(() => { if (!img.complete || !img.naturalWidth) swap(img); }, 10000);
      };
      const done = () => { clearTimeout(timer); observer?.unobserve(img); };
      img.addEventListener('load', done, { once: true });
      if (observer) observer.observe(img); else arm();
      img.__armCover = arm;
    }
  }

  // ------------------------------------------------------------ filtering

  // Fiction, nonfiction, or no opinion. `likely` counts as fiction: the label on
  // the card already says "Fiction, probably", and a reader who filters to
  // fiction wants those rather than a shorter list and no explanation.
  function isKind(e, kind) {
    if (kind === 'any') return true;
    if (kind === 'fiction') return e.fiction === 'confirmed' || e.fiction === 'likely';
    return e.fiction === 'nonfiction';
  }

  // Tags are matched by label rather than by kind and label together, because a
  // reader following "land & labour" means the words, not the dimension they
  // happen to hang off.
  const hasTag = (e, tag) => !tag || tagsFor(e).some((t) => t.label === tag);

  function matches(e, q) {
    if (!q) return true;
    const hay = [e.book.title, e.book.author, e.book.publisher,
      ...e.mentions.flatMap((m) => [m.reviewTitle, m.byline, m.source.name])]
      .filter(Boolean).join(' ').toLowerCase();
    return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
  }

  function sortPool(pool, sort) {
    const rows = pool.slice();
    // Without a profile there is no fit to sort by, and falling back to it
    // silently would order a stranger's first screen by a stranger's taste. The
    // neutral answer to "what is here" is what arrived most recently.
    if (!hasProfile() && (!sort || sort === 'fit')) sort = 'latest';
    if (sort === 'latest') return rows.sort((a, b) => reviewTime(b.e) - reviewTime(a.e));
    if (sort === 'title') return rows.sort((a, b) =>
      (a.e.book.title || '').localeCompare(b.e.book.title || ''));
    if (sort === 'short') {
      // A book with no page count cannot be ranked by length, so it goes last
      // rather than being treated as the shortest thing in the archive.
      return rows.sort((a, b) => (a.e.book.pages || Infinity) - (b.e.book.pages || Infinity));
    }
    // Best fit. A missing score is never ordered against a number.
    return rows.sort((a, b) => {
      const as = isScored(a.e), bs = isScored(b.e);
      if (as !== bs) return as ? -1 : 1;
      if (!as) return reviewTime(b.e) - reviewTime(a.e);
      return b.s.total - a.s.total || reviewTime(b.e) - reviewTime(a.e);
    });
  }

  // ------------------------------------------------------------ components

  function saveBtn(e, { block = false, label = 'Save' } = {}) {
    const on = isSaved(e);
    return `<button class="btn js-save${block ? ' btn-block' : ''}" data-action="save" data-id="${esc(e.id)}"
      aria-pressed="${on}" aria-label="${on ? 'Remove from Saved' : 'Save this book'}">
      ${ico('bookmark')}<span>${on ? 'Saved' : label}</span></button>`;
  }

  function bookmarkBtn(e) {
    const on = isSaved(e);
    return `<button class="card-bookmark" data-action="save" data-id="${esc(e.id)}"
      aria-pressed="${on}" aria-label="${on ? 'Remove from Saved' : 'Save this book'}">${ico('bookmark')}</button>`;
  }

  // A pass on the card, because the front page was the one place a book could be
  // recommended and not refused. The feed row and the dossier have had this the
  // whole time; For you is where a reader actually meets the recommendation, so
  // it is where a disagreement with it is worth the most.
  // Pass is a toggle — setVerdict clears a verdict that is set again — and this
  // button shipped without saying so. All books keeps passed books on purpose,
  // being a record rather than an opinion, so a reader who pressed × on one
  // already passed silently un-passed it and the book came back to the feed with
  // nothing on screen having changed. The state has to be visible for the second
  // press to mean what it does.
  function passBtn(e) {
    const on = passed(e);
    return `<button class="card-bookmark card-pass" data-action="pass" data-id="${esc(e.id)}"
      aria-pressed="${on}"
      aria-label="${on ? `Show ${esc(e.book.title)} again` : `Not for me: stop recommending ${esc(e.book.title)}`}"
      >${ico(on ? 'undo' : 'close')}</button>`;
  }

  function scoreBadge(e, s) {
    // A number on a cover is the strongest claim the interface makes. It is a
    // fit score, so before there is anyone to fit it is simply absent — not
    // zero, not a placeholder digit.
    if (!hasProfile()) return '';
    const status = scoreStatus(e);
    if (status === 'scored') return `<span class="card-score">${shownScore(e, s).toFixed(1)}</span>`;
    return `<span class="card-score" data-state="none">${status === 'reviewed-unscored' ? 'No score' : 'No description'}</span>`;
  }

  function card(row, i) {
    const { e, s } = row;
    const status = scoreStatus(e);
    // No role or tabindex on the article itself: card-cover and card-title just
    // below are already real, labelled, focusable buttons doing the same
    // thing, so a role="button" out here only wrapped them in a second,
    // redundant focus stop - the nested-interactive pattern axe-core flags.
    // data-action stays, for the same click-anywhere delegation feed rows use.
    return `<article class="card" data-family="${i % 4}" data-id="${esc(e.id)}" data-action="open">
      <button class="card-cover" data-action="open" data-id="${esc(e.id)}"
        aria-label="See details for ${esc(e.book.title)}">
        ${jacket(e, 'card')}
        ${scoreBadge(e, s)}
        <span class="card-peek" aria-hidden="true">${ico('arrow')}See details</span>
      </button>
      <div class="card-body">
        <p class="card-source">${esc(status === 'awaiting-review' && !e.sources.length ? (e.book.publisher || 'Publisher’s listing') : e.sources.join(' · '))}</p>
        <button class="card-title" data-action="open" data-id="${esc(e.id)}">${esc(e.book.title)}</button>
        ${e.book.author ? `<p class="card-author">${esc(e.book.author)}</p>` : ''}
        <p class="card-blurb">${esc(describeBook(e, 150))}</p>
        <div class="tags card-tags">${cardTags(e).map((t) =>
          `<button class="tag" data-action="tag" data-tag="${esc(t.label)}" data-kind="${esc(t.kind)}"
            aria-label="Show other books tagged ${esc(t.label)}">${esc(t.label)}</button>`).join('')}</div>
        <p class="card-why">${ico('sparkles')}<span>${
          hasProfile() ? (whyHtml(e, s) || esc(matchLine(e, s))) : esc(sourceLine(e))}</span></p>
      </div>
      <div class="card-foot">${passBtn(e)}${bookmarkBtn(e)}</div>
    </article>`;
  }

  function shelf(rows) {
    return `<div class="shelf">${rows.map(card).join('')}</div>`;
  }

  function feedRow(row, i) {
    const { e, s, note, hit, archived } = row;
    const b = e.book;
    const status = scoreStatus(e);
    const scored = status === 'scored';
    const rec = recommendedNow(e, s);

    // The publication moved out of this line and into the credit link below the
    // title, where it can be read and followed. It comes back here only on the
    // handful of rows that have no linkable mention at all.
    const src = rowSource(e);

    const meta = [
      src ? null : e.sources.join(' · '),
      // 841 of the books have no date on their review, and "reviewed undated" is
      // not a fact worth a reader's time.
      !reviewTime(e) ? null
        : e.reviewCount > 0 ? `reviewed ${fmtDate(e.lastReviewed)}`
        : fromAuthor(e) ? `described ${fmtDate(e.lastReviewed)}`
        : `listed ${fmtDate(e.lastReviewed)}`,
      b.editionDate || b.bookYear ? `published ${b.editionDate || b.bookYear}` : null,
      b.pages ? `${b.pages} pages` : null,
      // The one caveat with nowhere else to live: a scored book whose evidence
      // was thin. Everything else that used to sit up in row-score as a second
      // or third badge beside the number was saying something already said
      // elsewhere on the row - "from the author's account" repeats what this
      // same line already says with a date, and "evidence too thin"/"not yet
      // described" repeat row-note's full sentence below - so those were cut
      // rather than moved. This one has no other home.
      scored && hasProfile() && !readTheReview(e) ? 'rough score' : null,
    ].filter(Boolean).join(' · ');

    // Always at least one: tagsFor leads with the fiction/nonfiction label, which
    // every book has whether or not anything else fired.
    //
    // In a search result the tags the query matched come first and are marked.
    // They used to be listed again on a line of their own above a different four
    // tags, and two unlabelled lists side by side read as a contradiction rather
    // than as an explanation.
    const all = tagsFor(e);
    const tags = hit?.size
      ? [...all.filter((t) => hit.has(t.label)), ...all.filter((t) => !hit.has(t.label))].slice(0, 5)
      : all.slice(0, 4);

    // The whole row opens the book. Tapping a card and having nothing happen is
    // the commonest way this app gets reported broken: the title and the cover
    // were buttons and the other eighty per cent of the row was not, which on a
    // phone is most of what a thumb lands on. The controls inside it still win,
    // because the handler takes the nearest [data-action] and theirs is nearer.
    //
    // The article itself used to carry role="button" and a tabindex, which put
    // a screen reader on a focusable landmark wrapping other focusable controls
    // - the row-source link, the tag buttons, Save and Pass - a nesting axe-core
    // flags for good reason: a reader tabs onto the row, hears the whole thing
    // announced as one button, then tabs again into a control already inside
    // it. The click-anywhere convenience is unaffected - data-action delegates
    // to the nearest [data-action] regardless of role or tabindex - so this only
    // removes the redundant stop. The cover becomes the row's own focusable,
    // labelled way in, matching the card's cover-and-title pair below.
    return `<li><article class="feed-row" data-family="${i % 4}" data-id="${esc(e.id)}" data-action="open">
      <button class="row-cover" data-action="open" data-id="${esc(e.id)}"
        aria-label="See details for ${esc(b.title)}">${jacket(e, 'row')}</button>
      <div class="row-score">
        ${!hasProfile()
          ? ''
          : scored
          ? `<span class="row-num">${shownScore(e, s).toFixed(1)}<small>/ 10</small></span>`
          : `<span class="row-num" data-state="none">No score</span>`}
        ${hasProfile() && scored && rec ? `<span class="row-rec">${ico('sparkles')}Recommended</span>` : ''}
      </div>
      <div class="row-main">
        ${archived ? '<p class="row-from">In the archive</p>' : ''}
        <h3 class="row-title">${esc(b.title)}${
          b.author ? `<span class="row-author">${esc(b.author)}</span>` : ''}</h3>
        ${src}
        <p class="row-meta">${esc(meta)}</p>
        <p class="row-blurb">${esc(describeBook(e, 190))}</p>
        ${!scored && hasProfile() ? `<p class="row-note">${esc(status === 'reviewed-unscored'
          ? 'Too little has been written about it to give a fair score.'
          : 'No description yet, so no score.')}</p>` : ''}
        ${note ? `<p class="row-match">${ico('search')}<span>${esc(note)}</span></p>` : ''}
        ${tags.length ? `<div class="tags">${tags.map((t) => `<button class="tag" data-action="tag" data-tag="${esc(t.label)}" data-kind="${esc(t.kind)}"
          ${hit?.has(t.label) ? 'data-hit="true" ' : ''}aria-label="${hit?.has(t.label) ? `${esc(t.label)}, which your search asked for. ` : ''}Show other books tagged ${esc(t.label)}">${esc(t.label)}</button>`).join('')}</div>` : ''}
        <button class="row-why" data-action="open" data-id="${esc(e.id)}">${ico('sparkles')}${
          hasProfile() && scored ? `Why it scored ${shownScore(e, s).toFixed(1)}` : 'See details'}${ico('arrow')}</button>
      </div>
      <div class="row-actions">
        ${saveBtn(e, { block: true })}
        <button class="btn btn-quiet" data-action="pass" data-id="${esc(e.id)}"
          aria-pressed="${passed(e)}">${passed(e) ? 'Show again' : 'Not for me'}</button>
      </div>
    </article></li>`;
  }

  // What a personalised screen says before there is anyone to personalise it
  // for: what it becomes, in the specific rather than the abstract, and the one
  // action that gets there. No borrowed numbers, no sample of somebody else's
  // shelf dressed up as a preview.
  function blankSlate({ eyebrow, title, lede, becomes }) {
    return `
      ${viewHead({ eyebrow, title, lede })}
      <section class="panel blank-slate" aria-labelledby="bs-h">
        <h2 id="bs-h">Tell us what you like, and you’ll see:</h2>
        <ul class="blank-list">${becomes.map((b) => `<li>${b}</li>`).join('')}</ul>
        <div class="blank-acts">
          <button class="btn btn-solid" data-action="go" data-view="start">Set up your taste ${ico('arrow')}</button>
          <button class="btn" data-auth><span>Sign in</span></button>
        </div>
        <p class="privacy blank-note">It takes about two minutes. You don’t need an account.</p>
      </section>`;
  }

  // fullLede is for the one screen where this sentence is doing real work —
  // For you is where a reader decides what the site even is, and a landing
  // pitch that gets cut off mid-thought defeats the point of writing it. Every
  // other screen's lede is context a reader can take or leave, so it clamps
  // with a More toggle instead of always claiming the vertical space.
  function viewHead({ eyebrow, title, lede, aside = '', action = '', fullLede = false } = {}) {
    return `<header class="view-head">
      <div class="view-head-main">
        ${eyebrow ? `<p class="eyebrow">${esc(eyebrow)}</p>` : ''}
        <h1>${esc(title)}</h1>
        ${lede ? (fullLede
          ? `<p class="view-lede view-lede-full">${lede}</p>`
          : `<p class="view-lede">${lede}</p>
        <button class="lede-more" type="button" data-action="toggle-lede" hidden aria-expanded="false">More</button>`) : ''}
      </div>
      ${aside || action ? `<div class="view-head-aside">${aside ? `<span>${esc(aside)}</span>` : ''}${action}</div>` : ''}
    </header>`;
  }

  // A view-head's lede is fixed copy, not a book's own words, so it has no
  // detail page to send a reader to for the rest of it. The two-line clamp on
  // a phone (app.css) is only safe to keep if this checks, on every render and
  // resize, whether it actually cut a sentence off, and offers to undo it when
  // it did — measuring scrollHeight against clientHeight because CSS line-clamp
  // never says on its own whether it clipped anything.
  function bindLedeMore(root) {
    const lede = root.querySelector('.view-lede');
    const btn = root.querySelector('.lede-more');
    if (!lede || !btn) return;
    lede.classList.remove('is-expanded');
    const clipped = lede.scrollHeight > lede.clientHeight + 1;
    btn.hidden = !clipped;
    btn.textContent = 'More';
    btn.setAttribute('aria-expanded', 'false');
  }

  // Shown while a tag is being followed, and it has two jobs: say what is being
  // filtered, since a feed that suddenly holds nine books needs to explain
  // itself, and offer the way out of the reader's own opinion. Following a tag
  // in My feed shows the books this profile likes; a reader chasing a subject
  // usually wants everything written about it, including what the profile scored
  // badly, so the archive is one tap away and says how many more are in it.
  function tagBanner(shownHere) {
    if (!state.tag) return '';
    const inArchive = FEED.books.filter((e) => hasTag(e, state.tag) && isKind(e, state.kind)).length;
    const elsewhere = Math.max(0, inArchive - shownHere);
    return `<div class="tag-banner" role="status">
      <div class="tag-banner-main">
        <p class="eyebrow">Showing books tagged</p>
        <h2>${esc(state.tag)}</h2>
        <p class="tag-banner-count">${shownHere} ${shownHere === 1 ? 'book' : 'books'} here${
          state.view !== 'all' && elsewhere ? ` · ${elsewhere} more in All books` : ''}</p>
      </div>
      <div class="tag-banner-acts">
        ${state.view !== 'all'
          ? `<button class="btn" data-action="tag-all">See all ${ico('arrow')}</button>`
          : ''}
        <button class="btn btn-quiet" data-action="clear-tag">Clear</button>
      </div>
    </div>`;
  }

  // Above the two browsable lists, before there is a profile. It is doing one
  // job: making sure nobody reads this order as a recommendation. The archive is
  // worth browsing on its own — that is why the lists are not gated — but the
  // ordering is chronological and says so rather than letting a reader assume
  // the top of the page means anything.
  function unrankedNote() {
    if (hasProfile()) return '';
    return `<div class="unranked" role="status">
      <div>
        <p class="unranked-text">These are newest first. Tell us what you like, and every book gets a score for how well it matches you.</p>
      </div>
      <button class="btn btn-solid" data-action="go" data-view="start">Set up your taste ${ico('arrow')}</button>
    </div>`;
  }

  // One toolbar, three views, and the parts a view cannot honour are left out
  // rather than shown doing nothing. For you passes no scopes, because scope
  // asks how much is known about a book and that page only ever holds scored
  // ones; it passes showSort false, because its order is the edit it is making.
  function toolbar({ scopes, scope, showRecommended = true, showSort = true, showQuery = true }) {
    const effective = (!hasProfile() && state.sort === 'fit') ? 'latest' : state.sort;
    const sortLabel = SORTS.find((x) => x.id === effective)?.label || 'Newest';
    return `<div class="toolbar" data-toolbar data-nosort="${!showSort}" data-noquery="${!showQuery}">
      ${showQuery ? `<div class="search">
        ${ico('sliders')}
        <label class="sr-only" for="q">Filter this list by title, author, publisher, or critic</label>
        <input type="search" id="q" value="${esc(state.q)}" placeholder="Title, author, or critic" autocomplete="off">
      </div>` : ''}
      <div class="tool-pair">
        ${showSort ? `<button class="tool-btn" data-action="menu" data-menu="sort" aria-haspopup="true" aria-expanded="${state.openMenu === 'sort'}">
          <span>${esc(sortLabel)}</span>${ico('chevron')}
        </button>` : ''}
        <button class="tool-btn" data-action="menu" data-menu="filter" aria-haspopup="true" aria-expanded="${state.openMenu === 'filter'}">
          ${ico('sliders')}<span>Filters</span>${activeFilters() ? `<em class="tool-count">${activeFilters()}</em>` : ''}
        </button>
      </div>
      ${showSort && state.openMenu === 'sort' ? sortMenu() : ''}
      ${state.openMenu === 'filter' ? filterMenu(scopes, scope, showRecommended) : ''}
    </div>`;
  }

  // How many filters are on. Without it a reader who set one on another screen
  // arrives at a short list with the reason folded inside a closed menu.
  function activeFilters() {
    return (state.kind !== 'any' ? 1 : 0) + (state.shortOnly ? 1 : 0)
      + (state.recommendedOnly ? 1 : 0) + (state.tag ? 1 : 0);
  }

  function sortMenu() {
    return `<div class="menu-pop" role="menu" data-pop>
      <span class="label">Sort by</span>
      ${SORTS.filter((o) => o.id !== 'fit' || hasProfile()).map((o) => `<button class="menu-opt" role="menuitemradio"
        aria-checked="${state.sort === o.id || (!hasProfile() && state.sort === 'fit' && o.id === 'latest')}"
        data-action="sort" data-value="${o.id}">${ico('check')}<span>${esc(o.label)}</span></button>`).join('')}
    </div>`;
  }

  function filterMenu(scopes, scope, showRecommended) {
    return `<div class="menu-pop" role="menu" data-pop>
      <div class="menu-pop-group">
        ${showRecommended && hasProfile() ? `<button class="menu-opt" role="menuitemcheckbox" aria-checked="${state.recommendedOnly}"
          data-action="toggle" data-value="recommendedOnly">${ico('check')}<span>Recommended only</span></button>` : ''}
        <button class="menu-opt" role="menuitemcheckbox" aria-checked="${state.shortOnly}"
          data-action="toggle" data-value="shortOnly">${ico('check')}<span>Under 300 pages</span></button>
      </div>
      <div class="menu-pop-group">
        <span class="label">Fiction or nonfiction</span>
        ${KINDS.map((o) => `<button class="menu-opt" role="menuitemradio" aria-checked="${state.kind === o.id}"
          data-action="kind" data-value="${o.id}">${ico('check')}<span>${esc(o.label)}</span></button>`).join('')}
      </div>
      ${scopes ? `<div class="menu-pop-group">
        <span class="label">Scores</span>
        ${scopes.map((o) => `<button class="menu-opt" role="menuitemradio" aria-checked="${scope === o.id}"
          data-action="scope" data-value="${o.id}">${ico('check')}<span>${esc(o.label)}</span></button>`).join('')}
      </div>` : ''}
    </div>`;
  }

  // More rows, without a button to press.
  //
  // The button is still here and still does the work. An observer presses it
  // when it scrolls into view, which is what makes the list infinite; keeping a
  // real control rather than a bare sentinel is what keeps it reachable by
  // keyboard and announceable by a screen reader, both of which an infinite list
  // otherwise strands. It is only hidden once the observer is known to exist.
  function moreBtn(shown, total, action) {
    if (shown >= total) return '';
    const left = total - shown;
    return `<button class="btn btn-block js-more" data-action="${action}" data-auto="${Boolean(moreWatch)}">
      Show ${Math.min(action === 'more-cards' ? CARD_PAGE : action === 'more-search' ? SEARCH_PAGE : ROW_PAGE, left)} more of ${left}</button>`;
  }

  // What presses it: how near the bottom the reader is, checked on scroll.
  //
  // An IntersectionObserver on the button is the tidier version and it was the
  // first one written. It is also the one that can silently never fire — a zero
  // height viewport is enough, and a hidden button that is never pressed leaves
  // a reader at the end of fourteen rows with no way to ask for more, which is
  // worse than the button they started with. A scroll position cannot fail to
  // be a number.
  //
  // 600px of lead, so the next page is there before the reader arrives at it.
  const MORE_LEAD = 600;
  const moreWatch = true;
  let morePending = false;

  function checkMore() {
    morePending = false;
    const btn = document.querySelector('.js-more');
    if (!btn || btn.dataset.spent === 'true') return;
    const el = document.scrollingElement || document.documentElement;
    const left = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (left > MORE_LEAD) return;
    // Spent before the click, because the click re-renders and the button this
    // handler is holding is gone by the time the next scroll event arrives.
    btn.dataset.spent = 'true';
    btn.click();
  }

  // Throttled on a clock rather than on a frame. `requestAnimationFrame` does
  // not run in a backgrounded or zero-height tab, and a reader who switches away
  // mid-scroll and back should not find a list that has stopped growing. Two
  // reads of scrollTop are cheap enough that 80ms is generous.
  let moreCheckedAt = 0;
  const queueMore = () => {
    const now = performance.now();
    if (morePending || now - moreCheckedAt < 80) return;
    morePending = true;
    moreCheckedAt = now;
    setTimeout(checkMore, 0);
  };

  function bindMore() {
    // A list can also start shorter than the viewport, in which case there is no
    // scroll to wait for and the next page is due immediately.
    queueMore();
  }

  // ------------------------------------------------------------ For you

  // The one book the model cannot place, held until the model changes.
  //
  // Redrawing it on every render would be churn — the page re-renders on every
  // save, filter and tag — and the point of the slot is to get a verdict on one
  // book rather than to keep offering different ones. It changes when the model
  // does, which is also exactly when the answer to "what does it not know" moves.
  let reserve = { at: -2, value: null };
  function reserveBook(shown) {
    if (!taste?.ready) return null;
    if (reserve.at === profileVersion) {
      // Still held, unless the reader has since ruled on it or filtered it out.
      const v = reserve.value;
      if (!v) return null;
      if (saved.verdictOf(verdicts, v.entry.id) || !inFilters(v.entry)) { reserve = { at: -2, value: null }; }
      else return v;
    }
    const onScreen = new Set(shown);
    const eligible = FEED.books.filter((e) => isScored(e)
      && !saved.verdictOf(verdicts, e.id)
      && !onScreen.has(e.id)
      && inFilters(e));
    reserve = { at: profileVersion, value: explore(eligible, taste) };
    return reserve.value;
  }

  // The section itself. It says what it is before it says what the book is,
  // because a shelf called "for you" that quietly includes something the model
  // does not believe in would be lying by omission — and because the reason it
  // is here is the reason to rule on it.
  function reserveSection(shownIds) {
    const pick = reserveBook(shownIds);
    if (!pick) return '';
    return `
      <section class="reserve" aria-labelledby="res-h">
        <div class="section-head">
          <div>
            <h2 id="res-h">Something different</h2>
          </div>
        </div>
        <p class="reserve-note">You haven’t rated a book like this before. Save it or choose Not for me, and your recommendations get better.</p>
        <ul class="rows">${feedRow({ e: pick.entry, s: scoreOf(pick.entry) }, 0)}</ul>
      </section>`;
  }

  // The week's pick, and it holds for the week.
  //
  // Not the best book in the archive, which is what the spotlight used to be and
  // why the page looked identical every morning: that only changes when
  // something outscores it. This is the best of what arrived this week, anchored
  // to Monday so it is the same book on Friday as it was on Tuesday.
  let weekPick = { at: -1, value: null };
  function pickOfWeek() {
    const from = weekStart();
    if (weekPick.at === from + profileVersion) return weekPick.value;
    const fresh = FEED.books
      .filter((e) => isScored(e) && !passed(e) && (Date.parse(e.firstReviewed || '') || 0) >= from)
      .map((e) => ({ e, s: scoreOf(e) }));
    const sorted = hasProfile()
      ? fresh.sort((a, b) => b.s.total - a.s.total)
      : fresh.sort((a, b) => reviewTime(b.e) - reviewTime(a.e));
    weekPick = { at: from + profileVersion, value: sorted[0] || null };
    return weekPick.value;
  }

  // What the press has written since the reader was last here.
  //
  // `lastReviewed` rather than `firstReviewed`: a book reviewed a month ago that
  // got a second review last night is news too, and the second review is often
  // the more interesting one.
  function sinceLastVisit() {
    // Not gated on isScored(): this is "what the press wrote," not "what the
    // press wrote that cleared a threshold." A stranger sees no scores at all,
    // so filtering by one here only meant a run of evidence-thin reviews - the
    // ordinary case for a debut poetry chapbook, say - could empty this list
    // on a day the desks were plenty busy, which is exactly the dead end this
    // page exists to avoid.
    const rows = FEED.books
      .filter((e) => !passed(e) && inFilters(e)
        && (Date.parse(e.lastReviewed || '') || 0) >= sinceCutoff)
      .map((e) => ({ e, s: scoreOf(e) }));
    const byFit = (a, b) => (hasProfile() ? b.s.total - a.s.total : reviewTime(b.e) - reviewTime(a.e));

    // Critics first, and the author's own account after them.
    //
    // These are different classes of text and lib/sources.mjs is explicit about
    // it: a critic on a book they have read is the only text allowed to say
    // whether it is any good, while an author describing their own book says
    // what it is about and cannot say that. Ordering the two together by fit
    // buried the New York Times under a podcast interview, because the interview
    // happened to score higher. Measured over two days of arrivals: 9 reviews
    // against 12 author accounts, so this is most of what lands.
    //
    // Nothing is hidden — the author accounts follow, and every row already says
    // which it is.
    const reviewed = rows.filter((r) => readFrom(r.e) === 'reviews').sort(byFit);
    const described = rows.filter((r) => readFrom(r.e) !== 'reviews').sort(byFit);
    return [...reviewed, ...described];
  }

  // How long ago that was, in the words a reader would use.
  // The critic rows were already first and nothing on the page said so. A note
  // under one heading was doing that job and it was the wrong instrument: the two
  // halves of the list are different kinds of evidence, so they get the same
  // treatment as every other break on this page — an eyebrow, a heading of their
  // own, and a line saying what the group is.
  function freshHead(kind, withLink) {
    const review = kind === 'reviews';
    const heading = review
      ? (hasProfile() ? 'New reviews, best matches first' : 'New reviews')
      : 'Not reviewed yet';
    const note = review ? '' : 'What we know so far comes from the author or the publisher.';
    return `<div class="section-head">
      <div>
        <h2 id="fresh-h${review ? '' : '-a'}">${esc(heading)}</h2>
        ${note ? `<p class="section-note">${esc(note)}</p>` : ''}
      </div>
      ${withLink ? `<button class="section-head-link" data-action="go" data-view="feed">See all reviews ${ico('arrow')}</button>` : ''}
    </div>`;
  }

  function sinceLabel() {
    const days = Math.round((Date.now() - sinceCutoff) / 86400000);
    if (days <= 0) return 'today';
    if (days === 1) return 'yesterday';
    if (days < 7) return `in the last ${days} days`;
    if (days < 10) return 'this week';
    return `in the last ${Math.round(days / 7)} weeks`;
  }

  // The week's pick, small and stuck under the header rather than filling the
  // top of every visit. It is the one thing on the page that should not change
  // between Tuesday and Friday, so it is also the one thing that does not need
  // the room.
  function weekStrip() {
    const pick = pickOfWeek();
    if (!pick) return '';
    const { e, s } = pick;
    return `<div class="weekpick" data-action="open" data-id="${esc(e.id)}" role="button" tabindex="0"
      aria-label="Pick of the week: ${esc(e.book.title)}. See details.">
      <span class="weekpick-cover">${jacket(e, 'row')}</span>
      <span class="weekpick-body">
        <span class="weekpick-eyebrow">${hasProfile() ? 'Your pick of the week' : 'Pick of the week'}</span>
        <span class="weekpick-title">${esc(e.book.title)}${e.book.author ? `<em> ${esc(e.book.author)}</em>` : ''}</span>
      </span>
      ${hasProfile() && isScored(e) ? `<span class="weekpick-score">${shownScore(e, s).toFixed(1)}</span>` : ''}
      <span class="weekpick-go" aria-hidden="true">${ico('arrow')}</span>
    </div>`;
  }

  // The front page's way in to Search. It asks in the reader's own words and
  // answers on the Search screen, so it reads as a question rather than a
  // filter: the filter fields on Review feed and All books only narrow the
  // list in front of them by name.
  function homeAsk() {
    return `<form class="asksearch homeask" id="homeask" role="search">
      <label class="sr-only" for="hq">Describe a book you want to read</label>
      <div class="asksearch-field">
        ${ico('search')}
        <input type="search" id="hq" autocomplete="off" spellcheck="false" enterkeyhint="search"
          placeholder="Describe a book you want">
      </div>
      <p class="asksearch-note">Try “a funny novel about work” or “like <em>Trust</em>”.</p>
    </form>`;
  }

  function viewForYou() {
    // Without a profile this page shows the app rather than an argument for it:
    // real books, the real layout, drawn at random. The first-visit prompt
    // already makes the case for signing in, and a second pitch where the shelf
    // should be leaves a stranger with nothing to look at. What it does not do
    // is rank them or score them — a random eight is honestly a random eight,
    // and calling it an edit would be the borrowed-taste problem again.
    // Without a profile this used to be eight books drawn at random, because the
    // page had nothing else to put up. It has the week's reviews now, which are
    // real, current and in an order that means something — so the sample is
    // gone, and with it two lines that had started lying: "reload for a
    // different eight" and "these eight lean", on a page showing twelve reviews.
    const ranked = hasProfile() ? edit() : sinceLastVisit();
    const filtered = Boolean(state.tag || state.kind !== 'any' || state.shortOnly);
    // "Nothing clears the profile" is a fact about a threshold a stranger has
    // never set, so it only belongs here once there is a profile to have
    // cleared it. Without one, an empty sinceLastVisit() falls through instead
    // to the fresh.length check below, which already has the right words for
    // it - "Nothing new since you were here" - and still opens on the week's
    // pick rather than a dead end.
    if (!ranked.length && (filtered || hasProfile())) {
      return `${viewHead({ eyebrow: dateline(), title: greeting(),
        lede: filtered
          ? 'No new books match your filters.'
          : 'You’re all caught up.',
        fullLede: true })}
        <div class="homeask-row">${homeAsk()}${toolbar({ scopes: null, scope: null, showRecommended: false, showSort: false, showQuery: false })}</div>
        <div class="panel panel-empty"><h2>${filtered ? 'No matches here' : 'Nothing left to recommend today'}</h2>
        <p>${filtered
          ? `Clear the filters, or look through all ${esc(count(stats.total))} books in All books.`
          : 'New reviews arrive every day. Until then, there’s plenty in All books.'}</p>
        <button class="btn btn-solid" data-action="${filtered ? 'clear' : 'go'}" data-view="all">${
          filtered ? 'Clear filters' : `Browse all books ${ico('arrow')}`}</button></div>`;
    }

    const week = pickOfWeek();
    const sinceRows = sinceLastVisit();
    const fresh = sinceRows.filter((r) => r.e.id !== week?.e.id);
    // Skipped under an active filter: a filter can empty sinceRows on its own,
    // which says nothing about whether new material actually arrived.
    if (!filtered) commitFreshness(sinceRows.length > 0);
    // Everything else the profile likes, minus what is already on the page.
    const shown = new Set([week?.e.id, ...fresh.slice(0, 12).map((r) => r.e.id)].filter(Boolean));
    const picks = ranked.filter((r) => !shown.has(r.e.id)).slice(0, 4);

    // The same twelve rows in the same order — sinceLastVisit already put the
    // reviews first — split at the seam it already sorted on so each half can be
    // named. Either half is routinely empty: a day of nothing but author accounts
    // and a day of nothing but reviews both happen, and a heading over no rows is
    // worse than no heading.
    const freshTop = fresh.slice(0, 12);
    const freshCritics = freshTop.filter((r) => readFrom(r.e) === 'reviews');
    const freshAuthors = freshTop.filter((r) => readFrom(r.e) !== 'reviews');

    return `
      ${viewHead({
        eyebrow: dateline(),
        title: greeting(),
        lede: hasProfile()
          ? `${fresh.length > 1 ? `Your best matches from ${esc(count(fresh.length))} books written about ${esc(sinceLabel())}.` : 'Picked to match your taste.'}`
          : `The newest book reviews, gathered in one place.`,
        fullLede: true,
      })}

      <div class="homeask-row">${homeAsk()}${toolbar({ scopes: null, scope: null, showRecommended: false, showSort: false, showQuery: false })}</div>
      ${tagBanner(ranked.length)}

      ${fresh.length
        ? `${freshCritics.length ? `<section aria-labelledby="fresh-h">
            ${freshHead('reviews', true)}
            <ul class="rows">${freshCritics.map(feedRow).join('')}</ul>
          </section>` : ''}
          ${freshAuthors.length ? `<section aria-labelledby="fresh-h-a">
            ${freshHead('author', !freshCritics.length)}
            <ul class="rows">${freshAuthors.map((r, i) => feedRow(r, i + freshCritics.length)).join('')}</ul>
          </section>` : ''}`
        : `<section class="panel panel-empty" aria-labelledby="fresh-h">
            <h2 id="fresh-h">Nothing new since your last visit</h2>
            <p>New reviews arrive most days. Until then, there’s plenty in All books.</p>
            <button class="btn btn-solid" data-action="go" data-view="all">Browse all books ${ico('arrow')}</button>
          </section>`}

      ${hasProfile() || remindShown() || remindHidden() ? '' : `<div class="unranked" role="status">
        <div>
          <p class="unranked-text">These are newest first. Tell us what you like, and the best matches move to the top.</p>
        </div>
        <button class="btn btn-solid" data-action="go" data-view="start">Set up your taste ${ico('arrow')}</button>
      </div>`}

      <section aria-labelledby="sel-h">
        <div class="section-head">
          <div>
            <h2 id="sel-h">${hasProfile() ? 'More for you' : 'More new books'}</h2>
          </div>
          <button class="section-head-link" data-action="go" data-view="feed">See all reviews ${ico('arrow')}</button>
        </div>
        ${shelf(picks)}
      </section>

      ${reserveSection([week?.e.id, ...fresh.slice(0, 12).map((r) => r.e.id), ...picks.map((r) => r.e.id)].filter(Boolean))}`;
  }

  // ------------------------------------------------------------ Review feed

  function viewFeed() {
    const pool = FEED.books
      .filter((e) => {
        const st = scoreStatus(e);
        if (st === 'awaiting-review') return false;
        // A pass takes a book out of the views that recommend. All books keeps it,
        // because the archive is a record rather than an opinion.
        if (passed(e)) return false;
        if (state.scope !== 'any' && st !== state.scope) return false;
        if (state.shortOnly && !(e.book.pages && e.book.pages < 300)) return false;
        if (!isKind(e, state.kind)) return false;
        if (!hasTag(e, state.tag)) return false;
        return matches(e, state.q);
      })
      .map((e) => ({ e, s: scoreOf(e) }))
      .filter(({ e, s }) => !state.recommendedOnly || recommendedNow(e, s));

    const rows = sortPool(pool, state.sort);
    const shown = rows.slice(0, state.limit);

    return `
      ${viewHead({
        title: 'Reviews',
        lede: hasProfile()
          ? 'Every reviewed book, scored for how well it matches your taste.'
          : 'Every reviewed book, newest first.',
        aside: `${count(rows.length)} books`,
      })}

      ${toolbar({ scopes: hasProfile() ? SCOPES : null, scope: state.scope })}
      ${unrankedNote()}
      ${tagBanner(rows.length)}

      ${rows.length
        ? `<ul class="rows">${shown.map(feedRow).join('')}</ul>${moreBtn(shown.length, rows.length, 'more-rows')}`
        : `<div class="panel panel-empty"><h2>No matches</h2>
           <p>No reviewed book fits those filters.</p>
           <button class="btn btn-solid" data-action="clear">Clear filters</button></div>`}`;
  }

  // ------------------------------------------------------------ Search

  // Built on first use and kept for the session. The index is derived entirely
  // from the feed already in memory, so it costs a loop and nothing on the wire.
  let searchIndex = null;
  const searchIdx = () => (searchIndex ||= buildSearchIndex(FEED.books));

  // Fit is what the reader's own profile makes of a book, and it is passed in
  // only when there is a reader. Without one the ranking is relevance alone —
  // a stranger's search must not be ordered by somebody else's taste, which is
  // the same rule the feed and the shelf already follow.
  const searchFit = (e) => (hasProfile() && isScored(e) ? shownScore(e) : null);
  const keywordSearch = (q, limit) => runSearch(q, FEED.books.filter((e) => !passed(e)), {
    index: searchIdx(),
    dimensions: FEED.dimensions,
    fitOf: searchFit,
    limit,
  });

  // Claude's half of a search (lib/ask.mjs). Called when a question is submitted
  // and never while one is being typed, because each one costs money. Answers
  // are kept for the session, so going back to one is instant.
  //   { status, books, more: { status, books } }   more is the web pass, which
  //   starts by itself once the first picks are in and adds to the same list
  const claudeAnswers = new Map();
  const askInput = async (q) => {
    const named = (rows) => rows.slice(0, 60).map((e) => ({ title: e.book.title, author: e.book.author || '' }));
    // Firebase can stall while restoring a session. Without a limit the screen
    // would say "choosing" for as long as it stayed open.
    const token = signedInNow()
      ? await Promise.race([sync.idToken(), new Promise((r) => setTimeout(r, 10000, null))]) : null;
    return {
      q, token,
      saved: named(saved.listSaved(verdicts, FEED.books, 'recent').map((row) => row.entry)),
      passed: named(FEED.books.filter(passed)),
    };
  };
  const showAnswer = (q, answer) => {
    claudeAnswers.set(q, answer);
    if (state.view === 'search' && state.sqRun.trim() === q) holdPlace(render);
  };

  // Books join the middle of the list while somebody may be reading further
  // down it. The row at the top of the screen stays where it is. Safari has no
  // scroll anchoring that survives the list being redrawn, so it is done here.
  function holdPlace(draw) {
    const rows = () => [...document.querySelectorAll('.search-feed > li')];
    const name = (li) => li.querySelector('.row-title')?.textContent;
    const at = window.scrollY > 0 ? rows().find((li) => li.getBoundingClientRect().bottom > 80) : null;
    const key = at && name(at), top = at?.getBoundingClientRect().top;
    draw();
    if (!key || top > 80) return;
    const now = rows().find((li) => name(li) === key);
    if (now) window.scrollBy({ top: now.getBoundingClientRect().top - top, behavior: 'instant' });
  }

  // Whatever goes wrong, the screen says so. An error thrown on the way out once
  // left it on "choosing" for good (2026-12-23, for any reader with a saved book).
  async function startAsk(q) {
    try { await ask(q); } catch (err) {
      console.error('search', err);
      showAnswer(q, { status: 'failed', books: claudeAnswers.get(q)?.books || [] });
    }
  }

  async function ask(q) {
    if (!webEnabled() || !q) return;
    const have = claudeAnswers.get(q);
    if (have?.status === 'loading') return;
    if (have?.status !== 'done') {
      showAnswer(q, { status: 'loading', books: [] });
      const input = await askInput(q);
      if (!input.token && signedInNow()) { showAnswer(q, { status: 'no-token', books: [] }); return; }
      showAnswer(q, await askClaude(input, { onBooks: (books) => showAnswer(q, { status: 'loading', books }) }));
    }
    await addFromWeb(q);
  }

  // The slower half: Claude reads the web for books the first picks missed.
  async function addFromWeb(q) {
    const first = claudeAnswers.get(q);
    if (first?.status !== 'done' || ['loading', 'done'].includes(first.more?.status)) return;
    showAnswer(q, { ...first, more: { status: 'loading', books: [] } });
    const input = await askInput(q);
    const more = !input.token && signedInNow() ? { status: 'no-token', books: [] }
      : await askClaude({ ...input, web: true, shown: first.books.map(({ title, author }) => ({ title, author })) });
    showAnswer(q, { ...first, more });
  }

  let wokeAt = 0;
  function wakeAsk() {
    if (!webEnabled() || !signedInNow() || Date.now() - wokeAt < 240000) return;
    wokeAt = Date.now();
    wake();
  }

  const ASK_LINES = {
    'signed-out': 'These come from the archive only. If this is your app, sign in to search beyond it.',
    'no-token': 'We couldn’t confirm your sign-in. Search again, or sign out and back in.',
    'not-owner': 'These come from the archive only.',
    'day-cap': 'These come from the archive only. You’ve used today’s wider searches, and they reset at midnight, Central time.',
  };
  // The one line above the list that says whether more is coming.
  function askStatus(q) {
    const a = claudeAnswers.get(q);
    if (!a) return '';
    const status = a.status === 'done' ? a.more?.status || 'loading' : a.status;
    const line = ASK_LINES[status] || {
      loading: a.books.length ? 'Looking for more books…' : 'Finding books you’d like…',
      failed: 'The search didn’t finish. Search again to retry.',
      done: '',
    }[status];
    return `<div role="status">${line ? `<p class="asksearch-mode" data-state="${status}">${status === 'loading' ? ico('search') : ''}<span>${line}</span></p>` : ''}</div>`;
  }

  const askWaiting = (q) => {
    const a = claudeAnswers.get(q);
    return a?.status === 'loading' || (a?.status === 'done' && (a.more?.status || 'loading') === 'loading');
  };

  // Everything Claude has returned for a question, each book once.
  function claudeBooks(q) {
    const a = claudeAnswers.get(q);
    const out = [];
    for (const book of [...(a?.books || []), ...(a?.more?.books || [])]) {
      if (!inArchive(book, out.map((o) => ({ book: o })))) out.push(book);
    }
    return out;
  }

  function claudeRow({ book, known }, i) {
    if (known) return feedRow({ e: known, s: scoreOf(known), archived: true, note: [book.why, book.caution && `One caution: ${book.caution}`].filter(Boolean).join(' ') }, i);
    const meta = [book.year, book.kind, book.translator && `translated by ${book.translator}`].filter(Boolean).join(' · ');
    const shops = RETAILERS.map((r) => ({ r, link: linkFor(r.id, book) })).filter((x) => x.link);
    return `<li><article class="webpick" data-family="${i % 4}">
      <h3 class="row-title">${esc(book.title)}<span class="row-author">${esc(book.author)}</span></h3>
      <p class="row-meta">${esc(meta)}</p>
      <p class="webpick-why">${esc(book.why)}</p>
      ${book.caution ? `<p class="webpick-caution"><b>One caution:</b> ${esc(book.caution)}</p>` : ''}
      <p class="webpick-links">
        ${/^https?:\/\//.test(book.source?.url || '')
          ? `<a href="${esc(book.source.url)}" target="_blank" rel="noopener noreferrer">Read more at ${esc(book.source.name)}</a>` : ''}
        ${shops.map(({ r, link }) => `<a href="${esc(link.url)}" target="_blank" rel="noopener noreferrer">${esc(r.name)}</a>`).join('')}
      </p>
    </article></li>`;
  }

  function viewSearch() {
    wakeAsk();
    const q = state.sqRun.trim();
    const found = q ? keywordSearch(q, 200) : null;

    // One list: what Claude chose, then the rest of what the archive matched. A
    // book in both appears once, where Claude put it.
    const asked = claudeAnswers.has(q);
    const picks = claudeBooks(q).map((book) => ({ book, known: inArchive(book, FEED.books) }));
    const taken = new Set(picks.map((p) => p.known).filter(Boolean));
    const matches = found ? found.results.filter((r) => !taken.has(r.e)) : [];
    const rows = matches.slice(0, state.searchLimit);
    const total = found ? picks.length + found.total - (found.results.length - matches.length) : 0;
    const waiting = asked && askWaiting(q);

    return `
      ${viewHead({
        title: 'Search',
        lede: 'Describe the book you want in your own words.',
        aside: found ? `${total} match${total === 1 ? '' : 'es'}` : '',
      })}

      <form class="asksearch" id="askform" role="search">
        <label class="sr-only" for="sq">Describe the book you want</label>
        <div class="asksearch-field" data-busy="${state.searching}">
          ${state.searching ? `<span class="asksearch-spin" role="status" aria-label="Searching"></span>` : ico('search')}
          <input type="search" id="sq" value="${esc(state.sq)}" autocomplete="off" spellcheck="false"
            enterkeyhint="search" aria-busy="${state.searching}"
            placeholder="A family saga in translation">
          ${state.sq ? `<button type="button" class="asksearch-clear" data-action="clear-search" aria-label="Clear the search">${ico('close')}</button>` : ''}
        </div>
        <p class="asksearch-note">Name a subject, a mood, a length, or a book you loved.</p>
      </form>

      ${asked ? askStatus(q) : ''}

      ${!q ? `<div class="asksearch-eg">
        <p class="eyebrow">Try one</p>
        <div class="asksearch-chips">${SEARCH_EXAMPLES.map((x) =>
          `<button class="chip" data-action="example" data-q="${esc(x)}">${esc(x)}</button>`).join('')}</div>
      </div>` : picks.length || waiting ? '' : readback(found)}

      ${q ? (picks.length || rows.length
        ? `<ul class="rows search-feed">${picks.map(claudeRow).join('')}${
          rows.map((r, i) => searchRow({ ...r, archived: asked }, i + picks.length)).join('')}</ul>${
          rows.length < matches.length
            ? moreBtn(rows.length, matches.length, 'more-search')
            : ''}`
        : waiting ? ''
        : `<div class="panel panel-empty"><h2>No books found</h2>
           <p>Try fewer words, or name a book you’d like something similar to.</p>
           <button class="btn btn-solid" data-action="clear-search">New search</button></div>`) : ''}`;
  }

  // Running a search without freezing the field being typed into.
  //
  // Two costs, and they are different. The BM25 index is built once over the
  // whole archive and takes 447ms at 823 books — a visible stall, and it will
  // grow with the corpus. Each search after that is 17ms. Neither should happen
  // on the keystroke: the field has to keep up with a thumb.
  //
  // So a keystroke only records what was typed and schedules. The scheduler
  // waits for the typing to settle, puts the spinner up, yields a frame so the
  // browser can actually paint it — a spinner rendered in the same task as the
  // work it describes is never seen — and then searches.
  let searchTimer = null;
  const SETTLE = 180;
  // The toolbar filter field (#q) debounces its render on the same settle
  // time, for the same reason: see the input handler in bindGlobal().
  let qTimer = null;

  function queueSearch({ now = false, web = false } = {}) {
    clearTimeout(searchTimer);
    const run = () => {
      searchTimer = null;
      const q = state.sq.trim();
      if (q === state.sqRun) {
        setSearching(false);
        // The words already settled while being typed; Return still means search.
        if (web) startAsk(q);
        return;
      }
      // An index that already exists costs nothing, so the spinner is only put
      // up for the build. Showing it for 17ms is a flash, which reads as a fault.
      const heavy = !searchIndex && q;
      if (heavy) setSearching(true);
      let ran = false;
      const go = () => {
        if (ran) return;
        ran = true;
        // The field is re-created by render() same as every other view, so a
        // reader still typing when the debounce settles has to be put back in
        // it by hand - otherwise the keystroke that triggered this render is
        // also the keystroke that dismisses the keyboard. Checked fresh here
        // rather than at the keystroke: a submit blurs the field on purpose
        // first, and that has to stick, not be undone by this same render.
        const field = $('sq');
        const had = document.activeElement === field;
        const at = field?.selectionStart, end = field?.selectionEnd;
        state.sqRun = q;
        state.searchLimit = SEARCH_PAGE;
        state.searching = false;
        render();
        if (had) {
          const next = $('sq');
          if (next) { next.focus(); try { next.setSelectionRange(at, end); } catch { /* not selectable */ } }
        }
        if (web) startAsk(q);
      };
      if (!heavy) { go(); return; }
      // Two frames, so the spinner is painted before the work that blocks the
      // paint begins. With a timer behind it, because requestAnimationFrame does
      // not fire in a backgrounded tab — switch away mid-search and the search
      // would never finish, and switching back would show a spinner over an
      // empty page for as long as the tab stayed open.
      requestAnimationFrame(() => requestAnimationFrame(go));
      setTimeout(go, 120);
    };
    if (now) run(); else searchTimer = setTimeout(run, SETTLE);
  }

  // The field is re-created on every render, so the caret and the focus are put
  // back by hand — and only while the reader is still in it.
  function setSearching(on) {
    if (state.searching === on) return;
    state.searching = on;
    const field = $('sq');
    const at = field?.selectionStart, end = field?.selectionEnd, had = document.activeElement === field;
    render();
    const next = $('sq');
    if (next && had) { next.focus(); try { next.setSelectionRange(at, end); } catch { /* not selectable */ } }
  }

  function searchRow(row, i) {
    return feedRow({ e: row.e, s: scoreOf(row.e), archived: row.archived, note: row.why, hit: new Set(row.matchedTags) }, i);
  }

  // What the app understood, in the app's own vocabulary, before any result.
  //
  // A search that silently reinterprets the question is the thing that sends
  // people back to a chatbot: they cannot tell a thin archive from a
  // misunderstanding. This says which bands it went looking for, which words it
  // kept, and what it treated as a requirement — so a wrong answer is a legible
  // wrong answer and the reader knows which word to change.
  function readback(found) {
    if (!found) return '';
    const q = found.query;
    const bits = [];
    if (found.reference) {
      bits.push(`<span class="rb-item" data-kind="ref">similar to <b>${esc(found.reference.book?.title || '')}</b></span>`);
    }
    for (const t of q.tags) bits.push(`<span class="rb-item" data-kind="tag">${esc(t.label)}</span>`);
    for (const f of q.echo) bits.push(`<span class="rb-item" data-kind="facet">${esc(f)}</span>`);
    for (const t of q.typed || []) bits.push(`<span class="rb-item" data-kind="word">“${esc(t)}”</span>`);
    if (!bits.length) {
      return '';
    }
    return `<div class="readback">
      <p class="eyebrow">Searched for</p>
      <div class="rb-items">${bits.join('')}</div>
    </div>`;
  }

  // ------------------------------------------------------------ All books

  function viewAll() {
    const pool = FEED.books
      .filter((e) => {
        const st = scoreStatus(e);
        if (state.allScope !== 'any' && st !== state.allScope) return false;
        if (state.shortOnly && !(e.book.pages && e.book.pages < 300)) return false;
        if (!isKind(e, state.kind)) return false;
        if (!hasTag(e, state.tag)) return false;
        return matches(e, state.q);
      })
      .map((e) => ({ e, s: scoreOf(e) }));

    const rows = sortPool(pool, state.sort);
    const shown = rows.slice(0, state.allLimit);

    // The score-status board is gone. It counted how many books the scorer had
    // placed, how many it had read from a review against an author's account,
    // and how many carried too little evidence — a build report, standing where
    // a reader who came to browse a shelf has to scroll past it. Most mornings
    // two of its four figures were zero.
    //
    // Nothing went with it. Its figures doubled as the scope filter, and that
    // filter is in the Filters menu, where the other three live.
    return `
      ${viewHead({
        title: 'All books',
        lede: hasProfile()
          ? 'The full archive, including books that don’t match your taste.'
          : 'The full archive, newest first.',
        aside: `${count(rows.length)} book${rows.length === 1 ? '' : 's'}`,
      })}

      ${toolbar({ scopes: hasProfile() ? ALL_SCOPES : null, scope: state.allScope, showRecommended: false })}
      ${unrankedNote()}
      ${tagBanner(rows.length)}

      ${rows.length
        ? `${shelf(shown)}${moreBtn(shown.length, rows.length, 'more-cards')}`
        : `<div class="panel panel-empty"><h2>No matches</h2>
           <p>No book fits those filters.</p>
           <button class="btn btn-solid" data-action="clear">Clear filters</button></div>`}`;
  }

  // ------------------------------------------------------------ Saved

  function viewSaved() {
    const rows = saved.listSaved(verdicts, FEED.books, 'recent')
      .map(({ entry }) => ({ e: entry, s: scoreOf(entry) }));
    const missing = saved.savedCount(verdicts) - rows.length;

    return `
      ${viewHead({
        title: 'Saved',
        lede: rows.length ? 'Open a book to find a copy.' : '',
        aside: rows.length ? `${count(rows.length)} book${rows.length === 1 ? '' : 's'}${missing > 0 ? ` · ${missing} no longer listed` : ''}` : '',
      })}
      ${rows.length
        ? shelf(rows)
        : `<div class="panel panel-empty">
            ${ico('bookmark')}
            <h2>Nothing saved yet</h2>
            <p>Tap Save on any book to keep it here.</p>
            <button class="btn btn-solid" data-action="go" data-view="foryou">${
              hasProfile() ? 'See your recommendations' : 'See new books'} ${ico('arrow')}</button>
          </div>`}`;
  }

  // ------------------------------------------------------------ Taste

  // What the reader actually said, and the way back into it. Taste used to show
  // only the consequences — bars, a calibration dial, a dimension doing the most
  // excluding — with no sign that any of it came from a list of words someone
  // once picked, and no way to pick differently. The numbers are downstream of
  // these chips, so the chips are what belong on this screen.
  function answerEditor() {
    const chips = [
      ...answers.liked.map((key) => ({ key, which: 'liked' })),
      ...answers.disliked.map((key) => ({ key, which: 'disliked' })),
    ];
    const label = (key) => CHIP_LABELS.get(key) || key.split(':')[1]?.replace(/_/g, ' ') || key;

    return `<section class="panel answers" aria-labelledby="answers-h">
      <div class="section-head">
        <div>
          <h2 id="answers-h">What you like</h2>
        </div>
        <button class="btn" data-action="go" data-view="start">${chips.length ? 'Edit' : 'Set up your taste'} ${ico('arrow')}</button>
      </div>
      ${chips.length
        ? `<p class="answers-note">Your scores start from these. Tap one to remove it.</p>
           <div class="tags answers-tags">${chips.map(({ key, which }) => `
             <button class="tag" data-state="${which}" data-action="unpick" data-key="${esc(key)}"
               aria-label="Remove ${esc(label(key))} from what you ${which === 'liked' ? 'like' : 'avoid'}">
               ${which === 'disliked' ? '<span>Not </span>' : ''}${esc(label(key))}
               <span class="tag-x" aria-hidden="true">×</span>
             </button>`).join('')}</div>`
        : `<p class="answers-note">Tell us what you like, and your scores get closer to your taste.</p>`}
    </section>`;
  }

  // Chip keys are stored as `D2:land`; the words a reader recognises live in
  // onboard.mjs. This is the one lookup between them.
  const CHIP_LABELS = new Map(chipsFor('both').map((c) => [`${c.dim}:${c.band}`, c.label]));

  function viewTaste() {
    if (!hasProfile()) {
      return blankSlate({
        title: 'Your taste',
        lede: 'Every score in the app comes from here.',
        becomes: [
          'A score on every book for how well it matches you.',
          'What you said you like, and an easy way to change it.',
          'How the books you save shape what you see next.',
        ],
      });
    }
    // Two counters, because the model has two halves and they need different
    // evidence. Saves anchor it: a mean of the books you liked, and the nearest
    // one to say why. Passes only sharpen what it already reads off a tag, so
    // they open that half on their own and never the other.
    const savedN = taste?.savedCount ?? saved.savedCount(verdicts);
    const passedN = taste?.passedCount ?? 0;
    const judgedN = savedN + passedN;
    const need = Math.max(0, MIN_SIGNAL - savedN);
    const needAny = Math.max(0, MIN_JUDGMENTS - judgedN);
    const learning = Boolean(taste?.ready);
    const dims = FEED.dimensions
      .map((d) => ({ name: dimName(d), weight: weightOf(d) }))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 5);
    const max = dims[0]?.weight || 1;

    return `
      ${viewHead({
        title: 'Your taste',
        lede: 'Every score in the app comes from here.',
      })}

      <div class="dash">
        <div class="dash-side">
          <div class="dash-calibrate">
            <span class="calibrate-dial">${learning ? judgedN : Math.min(judgedN, MIN_JUDGMENTS)}<small>${
              learning ? '' : `/ ${MIN_JUDGMENTS}`}</small></span>
            <div>
              <h2>${!learning
                ? `Rate ${needAny} more book${needAny === 1 ? '' : 's'}`
                : 'Learning from your choices'}</h2>
              <p>${!learning
                ? 'Save a book or choose Not for me. Both help us learn your taste.'
                : need
                  ? `Books you turn down now lower the scores of similar ones. Save ${need} more, and your saves will raise scores too.`
                  : `The books you save or turn down can move a score by up to ${(MAX_ADJUSTMENT / 10).toFixed(1)} points.`}</p>
              <button class="btn btn-solid" data-action="go" data-view="foryou">Rate more books ${ico('arrow')}</button>
            </div>
          </div>
        </div>
        <div class="dash-side">
          <div class="dash-signal-head">
            <div>
              <h2>What matters most to you</h2>
            </div>
          </div>
          <div class="bars">
            ${dims.map((d) => `<div class="bar-row">
              <span class="bar-name">${esc(d.name)}</span>
              <span class="bar-track"><span class="bar-fill" style="width:${Math.round(d.weight / max * 100)}%"></span></span>
              <span class="bar-val">${d.weight}</span>
            </div>`).join('')}
          </div>
        </div>
      </div>

      ${answerEditor()}

      ${(() => {
        const w = starvingDimension();
        if (!w) return '';
        return `<section class="panel" aria-labelledby="starve-h">
          <h2 id="starve-h" style="font-family:var(--font-display);font-weight:400;font-size:25px;color:var(--porcelain);margin:0">
            ${esc(w.name)} shapes your list the most</h2>
          <p style="margin:12px 0 0;font-size:14px;line-height:1.55;color:var(--graphite);max-width:56ch">
            If it didn’t count, ${w.fresh} different books would make your top 20.</p>
          <button class="btn" data-action="go" data-view="profile" style="margin-top:16px">Change what counts ${ico('arrow')}</button>
        </section>`;
      })()}

      <section aria-labelledby="how-h">
        <div class="section-head">
          <div>
            <h2 id="how-h">How scores work</h2>
          </div>
        </div>
        <div class="steps">
          <div class="step"><span class="step-n">1</span><h3>We read the reviews</h3>
            <p>Each book is tagged by subject, mood, writing style, and more.</p></div>
          <div class="step"><span class="step-n">2</span><h3>We compare them to your taste</h3>
            <p>The closer the match, the higher the score out of 10.</p></div>
          <div class="step"><span class="step-n">3</span><h3>We learn as you go</h3>
            <p>Saving a book or choosing Not for me adjusts your scores.</p></div>
        </div>
      </section>`;
  }

  // ------------------------------------------------------------ Profile

  const weightOf = (d) => overrides.weights?.[d.id] ?? d.weight;

  // The four guardrails the profile applies, in the reader's words rather than
  // the build's rule ids. Each maps onto a rule or hard filter that already
  // exists in the feed, so switching one off changes a real score.
  const GUARDRAILS = [
    { group: 'rules', key: 'twist_override', copy: 'Stories built around a twist', also: 'twist' },
    { group: 'rules', key: 'trap4_land_scale', copy: 'Small-scale stories about land and labor' },
    { group: 'rules', key: 'd6_sprawl_without_ambition', copy: 'Long books with a single storyline' },
  ];

  // Two parts of the scorer mark a twist down. A reader has one opinion about
  // twists, so one switch (`also`) sets both.
  const guardrailOn = (g) => overrides[g.group]?.[g.key] !== false
    || Boolean(g.also && overrides.adjustments?.[g.also] !== false);

  // The hard filters, minus the one the guardrails above already name. Listing
  // nonfiction twice would give a reader two switches for one fact.
  const penalties = () => (FEED.hardFilters || []).filter((f) => f.id !== 'nonfiction' && !GUARDRAILS.some((g) => g.also === f.id));
  // The profile's own labels are notes to itself. These are the reader's.
  const PENALTY_NAMES = {
    satire: 'Satire',
    pynchon: 'Books in the style of Thomas Pynchon',
    sealed_present: 'Stories set today with no link to the past',
    bookclub: 'Books marketed to book clubs',
  };
  const penaltyOn = (f) => overrides.adjustments?.[f.id] !== false;

  function draft() {
    if (!state.draftWeights) {
      state.draftWeights = Object.fromEntries(FEED.dimensions.map((d) => [d.id, weightOf(d)]));
    }
    return state.draftWeights;
  }

  // What each band a review can land in is worth, out of ten.
  //
  // The weight above says how much a dimension counts; this says what counts as
  // a good answer within it. Both halves are the reader's, and the second half
  // is where a disagreement usually lives: "comic" describes a novel the same
  // way for everyone and is worth 4 to this profile and 10 to somebody who reads
  // for comedy.
  //
  // Closed on arrival, because eight dimensions carry eighty-four bands between
  // them and a screen that opens as eighty-four number fields is a spreadsheet. A
  // band the reader has moved says what it was worth before, and nothing else on
  // the row is coloured.
  // The words a review can earn that the setup questions never offer.
  const BAND_NAMES = {
    'D1:alt_archive': 'Alternate histories and invented documents', 'D1:aftermath': 'The aftermath of an event',
    'D1:texture_only': 'A period setting, lightly used', 'D2:art_under_state': 'Artists under political pressure',
    'D2:finance': 'Money and finance', 'D2:youth': 'Childhood and growing up', 'D2:sport': 'Sports',
    'D3:graphic': 'Comics and graphic novels', 'D3:reference': 'Reference books and handbooks',
    'D4:functional': 'Clean, simple prose', 'D4:flat': 'Prose reviewers call flat',
    'D5:cold': 'Cold and detached', 'D5:surreal': 'Surreal and dreamlike', 'D5:ironic': 'Ironic and wry',
    'D6:long_ambit': '400 to 500 pages, ambitious', 'D6:short_formal': 'Under 300 pages, experimental',
    'D6:mid_conv': '300 to 400 pages', 'D7:literary': 'Literary imprints of big publishers',
    'D7:trade': 'Big general publishers', 'D8:single_voice': 'One narrator throughout',
  };
  const bandName = (dim, b) => CHIP_LABELS.get(`${dim}:${b.id}`) || BAND_NAMES[`${dim}:${b.id}`] || b.label;

  function bandEditor(d) {
    const bands = d.bands || [];
    if (!bands.length) return '';
    const moved = bands.filter((b) => overrides.bands?.[bandKey(d.id, b.id)] != null).length;
    return `<details class="bands">
      <summary>Fine-tune ${esc(dimName(d).toLowerCase())}${moved ? ` · ${moved} changed` : ''}</summary>
      ${bands.map((b) => {
        const cur = overrides.bands?.[bandKey(d.id, b.id)] ?? b.score;
        const id = `b-${cssId(d.id)}-${cssId(b.id)}`;
        return `<div class="band-row">
          <label for="${id}">${esc(bandName(d.id, b))}${b.descriptiveOnly ? '<span class="band-note">For information only</span>' : ''}</label>
          <input type="number" id="${id}" min="0" max="10" step="1" value="${cur}"
            data-band-dim="${esc(d.id)}" data-band-id="${esc(b.id)}"
            aria-label="${esc(bandName(d.id, b))}: how much you like it, out of 10">
          <span class="band-was">${cur !== b.score ? `was ${b.score}` : ''}</span>
        </div>`;
      }).join('')}
    </details>`;
  }

  // The weekly roundup. Most of this is the honest no: on an iPhone this works
  // only for a web app that has been added to the Home Screen, which is Apple's
  // rule and not something a button here can talk its way past. So a reader in a
  // Safari tab is told how to install it rather than shown a control that would
  // fail, and a reader who has turned it down in the browser is told where that
  // decision now lives, because this page cannot ask twice.
  function roundupCard() {
    const stop = push.blocker();
    const on = !stop && push.state() === 'on' && roundupOn;
    const body = {
      'needs-install': 'To get notifications, tap Share, then <b>Add to Home Screen</b>, and open the app from there.',
      unsupported: 'This browser doesn’t support notifications.',
      denied: 'Notifications are blocked. You can allow them in your browser or phone settings.',
    }[stop];
    return `<div class="roundup" data-state="${on ? 'on' : 'off'}">
      <h3>Notifications</h3>
      ${body
        ? `<p class="privacy">${body}</p>`
        : !signedInNow()
          ? '<p class="privacy">Sign in to get a notification when there are new books for you.</p>'
          : `<p class="privacy">${on
              ? `On. New books arrive ${
                  roundupFrequency === 'every' ? 'Monday, Wednesday, and Saturday mornings' : 'Monday mornings'}.`
              : 'Get a notification when there are new books for you.'}</p>
             <div class="roundup-freq" role="radiogroup" aria-label="How often">
               <button class="tag" role="radio" aria-checked="${roundupFrequency !== 'every'}" data-action="roundup-freq" data-value="weekly">Weekly</button>
               <button class="tag" role="radio" aria-checked="${roundupFrequency === 'every'}" data-action="roundup-freq" data-value="every">Three times a week</button>
             </div>
             <button class="btn ${on ? 'btn-ghost' : 'btn-solid'}" data-action="roundup">${on ? 'Turn off' : 'Turn on notifications'}</button>`}
    </div>`;
  }

  // Whether this device is subscribed, and how often it wants to hear from the
  // feed. Read once at start (roundupOn from the browser's own push
  // registration; roundupFrequency from this device's own last choice) so the
  // card renders correctly on the first paint rather than flickering through
  // a default.
  let roundupOn = false;
  const ROUNDUP_FREQ_KEY = 'litfeed:roundup-frequency';
  let roundupFrequency = read(ROUNDUP_FREQ_KEY, 'weekly');

  async function toggleRoundup() {
    if (!user) {
      needAuth('Sign in to get notifications',
        'Your account tells the app which devices to notify.');
      return;
    }
    try {
      if (roundupOn) {
        const gone = await push.disable();
        if (gone) await sync.forgetDevice(user.uid, await push.deviceId(gone.endpoint));
        roundupOn = false;
        render();
        toast('Notifications are off.');
        return;
      }
      const sub = await push.enable();
      await sync.saveDevice(user.uid, await push.deviceId(sub.endpoint), sub, roundupFrequency);
      roundupOn = true;
      render();
      toast(roundupFrequency === 'every' ? 'Notifications are on, three times a week.' : 'Notifications are on. The next one is Monday.');
    } catch (err) {
      roundupOn = false;
      render();
      toast(explainPush(err), { error: true });
    }
  }

  // The frequency choice is this device's own, not the reader's: the phone on
  // the Home Screen and the laptop that set it up can want different things.
  async function setRoundupFrequency(value) {
    if (value === roundupFrequency) return;
    roundupFrequency = value;
    write(ROUNDUP_FREQ_KEY, value);
    render();
    if (!roundupOn || !user) return;
    try {
      const sub = await push.current();
      if (sub) await sync.setDeviceFrequency(user.uid, await push.deviceId(sub.endpoint), value);
    } catch (err) {
      toast('That didn’t save. Try again in a moment.', { error: true });
    }
  }

  // The browser's own words for these are "denied" and "default", which tell a
  // reader nothing about what to do next.
  function explainPush(err) {
    const code = err?.code || '';
    if (code === 'push/denied') return 'Notifications are blocked. You can allow them in your browser or phone settings.';
    if (code === 'push/default') return 'Notifications weren’t allowed, so they’re still off.';
    if (code === 'push/needs-install') return 'Add the app to your Home Screen, then open it from there.';
    if (code === 'push/unsupported') return 'This browser doesn’t support notifications.';
    if (code === 'permission-denied') return 'Notifications couldn’t be turned on for this device.';
    return 'Notifications couldn’t be turned on. Try again in a moment.';
  }

  function viewProfile() {
    if (!hasProfile()) {
      return blankSlate({
        title: 'Settings',
        lede: 'Adjust how books are scored for you.',
        becomes: [
          'Sliders for what matters most to you in a book.',
          'Kinds of books to score lower.',
          'Things you never want to see.',
        ],
      });
    }
    const w = draft();

    return `
      ${viewHead({
        title: 'Settings',
        lede: 'Adjust how books are scored for you.',
      })}

      <div class="profile-grid">
        <div class="weights">
          <div class="weights-head">
            <div>
              <h2>What matters to you</h2>
              <p class="view-lede" style="margin:8px 0 0">Slide right for more, left for less.</p>
            </div>
          </div>
          ${FEED.dimensions.map((d) => `<div class="weight-row">
            <label class="weight-label" for="w-${esc(d.id)}">${esc(dimName(d))}<b>${w[d.id]}</b></label>
            <input type="range" id="w-${esc(d.id)}" min="0" max="40" step="1" value="${w[d.id]}"
              data-weight="${esc(d.id)}" aria-valuetext="${w[d.id]} points">
            ${bandEditor(d)}
          </div>`).join('')}
          <button class="btn btn-solid" data-action="save-profile" style="margin-top:18px">Save changes</button>
        </div>

        <aside class="summary-rail">
          ${roundupCard()}
        </aside>

        <section class="guardrails profile-guardrails" aria-labelledby="guard-h">
          <div class="weights-head">
            <div>
              <h2 id="guard-h">Score these lower</h2>
              <p class="view-lede" style="margin:8px 0 0">You’ll still see these books. Turn off any you don’t mind.</p>
            </div>
          </div>
          ${penalties().map((f) => `<div class="guardrail-row penalty-row">
            <span id="p-${esc(f.id)}">${esc(PENALTY_NAMES[f.id] || f.label)}</span>
            <button class="switch" role="switch" aria-checked="${penaltyOn(f)}"
              aria-labelledby="p-${esc(f.id)}" data-action="penalty" data-penalty="${esc(f.id)}"></button>
          </div>`).join('')}
          ${GUARDRAILS.map((g, i) => `<div class="guardrail-row">
            <span id="g-${i}">${esc(g.copy)}</span>
            <button class="switch" role="switch" aria-checked="${guardrailOn(g)}"
              aria-labelledby="g-${i}" data-action="guardrail" data-guardrail="${i}"></button>
          </div>`).join('')}
        </section>

        <section class="guardrails profile-guardrails" aria-labelledby="averse-h">
          <div class="weights-head">
            <div>
              <h2 id="averse-h">Things you don’t want to read</h2>
              <p class="view-lede" style="margin:8px 0 0">Choose “Never” to keep a book out of your recommendations. Pick up to ${MAX_AVERSIONS}.</p>
            </div>
          </div>
          ${REFUSALS.map((r) => {
            const cur = overrides.aversions?.[r.key] || 'off';
            return `<div class="guardrail-row averse-row">
              <span id="av-${esc(cssId(r.key))}">${esc(r.label)}</span>
              <span class="averse-picks" role="group" aria-labelledby="av-${esc(cssId(r.key))}">
                ${['off', 'mild', 'strong', 'never'].map((k) => `<button class="averse-pick"
                  data-action="aversion" data-key="${esc(r.key)}" data-strength="${k}"
                  aria-pressed="${cur === k}">${{ off: 'Fine', mild: 'Less', strong: 'Much less', never: 'Never' }[k]}</button>`).join('')}
              </span>
            </div>`;
          }).join('')}
        </section>

        <div class="profile-extras">
          <p>Keep a copy of the books you’ve saved and turned down.</p>
          <button class="btn" data-action="export">Download my books</button>
        </div>
      </div>`;
  }

  // ------------------------------------------------------------ the builder

  // Three questions on one screen. A wizard would be more ceremony than three
  // questions deserve, and seeing all of them at once is what makes it feel
  // short. lib/onboard.mjs turns the answers into an override object; this only
  // asks them.
  //
  // It has no slot in the navigation. Nobody arrives here twice: the first-visit
  // prompt and the return band point at it, the Profile screen keeps everything
  // it produces, and a permanent seventh nav item for a screen used once would
  // cost a slot on every other visit.
  // What counts as new for this visit.
  //
  // The front page was the highest-scoring book in the whole archive followed by
  // the next four, which changes when something outscores them and not before —
  // maybe weekly, whatever arrives. Measured, the press files about 17 reviews a
  // day into this feed and 8 of them are books it has never seen. That is the
  // material the page was not showing.
  //
  // A gap of more than a fortnight is capped: coming back after a month should
  // open on a readable page rather than four hundred books.
  const WEEK = 7 * 86400000;
  const HOUR = 3600000;
  const MAX_GAP = 14 * 86400000;

  let sinceCutoff = null;
  // Guards commitFreshness() below: true once this sitting's "since" baseline
  // is settled and needs no further write, false while a new sitting is still
  // waiting to find out whether it has anything to show.
  let sinceCommitted = true;

  function openVisit() {
    const now = Date.now();
    const v = read(VISIT_KEY, null);
    const last = v?.at ? Date.parse(v.at) : null;
    if (!last) {
      // A first visit has nothing to be new against, so it opens on the week.
      sinceCutoff = now - WEEK;
      write(VISIT_KEY, { at: new Date(now).toISOString(), since: new Date(sinceCutoff).toISOString() });
      return;
    }
    if (now - last < HOUR) {
      // Same sitting. Hold the cutoff the page already used.
      sinceCutoff = v.since ? Date.parse(v.since) : last;
      return;
    }
    // A new sitting. The cutoff is the last point that actually had something
    // to show, not simply "when the app was last opened" - a quiet stretch
    // with nothing new must not be recorded as seen, or the reader loses
    // those days without the app ever having shown them anything from them.
    // `at` still advances, so the next visit still knows a new sitting has
    // started; `since` only moves once this sitting turns out to have
    // something fresh, in commitFreshness() below.
    const since = v.since ? Date.parse(v.since) : last;
    sinceCutoff = Math.max(since, now - MAX_GAP);
    write(VISIT_KEY, { at: new Date(now).toISOString(), since: v.since || new Date(sinceCutoff).toISOString() });
    sinceCommitted = false;
  }

  // Called once per sitting, from the one place sinceLastVisit()'s result is
  // actually shown to the reader. Moving "since" forward here rather than in
  // openVisit() is the whole fix: advancing it unconditionally on every visit
  // meant a quiet stretch got marked seen regardless of whether anything was
  // ever shown for it, so the next visit's window started from "now" and
  // that stretch was gone for good. Skipped under an active filter, because a
  // filtered view's empty result says nothing about whether new material
  // actually arrived.
  function commitFreshness(hadFresh) {
    if (sinceCommitted || !hadFresh) return;
    sinceCommitted = true;
    write(VISIT_KEY, { at: new Date().toISOString(), since: new Date(sinceCutoff).toISOString() });
  }

  // Monday, so a pick of the week holds for the week rather than sliding daily.
  function weekStart(now = Date.now()) {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d.getTime();
  }

  let answers = {
    reads: 'both', liked: [], disliked: [], refused: [], satire: false,
    ...read(ANSWERS_KEY, {}),
  };
  // A band cannot be both liked and disliked. The picker has enforced that since
  // it was written, but the disliked list used to be offered whole — every liked
  // chip included — so an answer file written before this could hold a band on
  // both sides, and buildProfile would then write two adjustments to it and let
  // whichever ran last win. Liked is kept, because it is the question asked first.
  answers.disliked = (answers.disliked || []).filter((k) => !(answers.liked || []).includes(k));

  // What the two rules on the chips mean. Shown above each list rather than once
  // at the top, because the second list is a long scroll from the first.
  function chipKey() {
    const item = (reads, label) => `<span class="chip-key-item" data-reads="${reads}">${esc(label)}</span>`;
    return `<p class="chip-key">${item('fiction', 'Fiction')}${item('nonfiction', 'Nonfiction')}${item('both', 'Either')}</p>`;
  }

  function viewStart() {
    // Grouped under headings in the reader's words. Sixty chips in one run is a
    // wall nobody reads to the end of; eight short lists can be skimmed and whole
    // groups skipped by someone who has no opinion about them.
    // A chip already claimed by the other list is not offered here. Asking
    // someone what puts them off and listing back the things they just said they
    // read for is a question that answers itself, and picking both wrote two
    // contradictory adjustments to the same band.
    const other = (which) => (which === 'liked' ? 'disliked' : 'liked');
    const chips = (which) => groupedChipsFor(answers.reads).map((g) => {
      const avail = g.chips.filter((c) => !answers[other(which)].includes(`${c.dim}:${c.band}`));
      if (!avail.length) return '';
      return `
      <div class="chip-group" role="group" aria-labelledby="g-${which}-${esc(cssId(g.dim))}">
        <p class="label chip-group-head" id="g-${which}-${esc(cssId(g.dim))}">${esc(g.label)}</p>
        <div class="start-chips">${avail.map((c) => {
          const key = `${c.dim}:${c.band}`;
          const on = answers[which].includes(key);
          // Fiction and nonfiction chips are told apart by a rule down the left
          // edge and by the word in the accessible name, never by the colour
          // alone: a reader who cannot see the difference is told it.
          const reads = c.reads || 'both';
          const said = reads === 'both' ? '' : `, a ${reads} answer`;
          return `<button class="start-chip" data-action="pick" data-which="${which}" data-key="${esc(key)}"
            data-reads="${esc(reads)}" aria-pressed="${on}"
            aria-label="${esc(c.label)}${said}">${esc(c.label)}</button>`;
        }).join('')}</div>
      </div>`;
    }).join('');

    const ready = answersReady(answers);

    return `
      ${viewHead({
        title: 'What do you like to read?',
        lede: 'Four quick questions. You can change your answers any time.',
      })}

      <div class="start">
        <section class="start-block">
          <p class="eyebrow">1 of 4</p>
          <h2>Fiction, nonfiction, or both?</h2>
          <div class="start-chips">${READS.map((r) => `<button class="start-chip start-reads" data-action="reads" data-value="${esc(r.id)}"
            aria-pressed="${answers.reads === r.id}">${esc(r.label)}<span class="reads-note">${esc(r.note)}</span></button>`).join('')}</div>
        </section>

        <section class="start-block">
          <p class="eyebrow">2 of 4</p>
          <h2>What do you love in a book?</h2>
          <p>Pick at least ${MIN_PICKS - 1}. Skip any section you don’t care about.</p>
          ${chipKey()}
          ${chips('liked')}
        </section>

        <section class="start-block">
          <p class="eyebrow">3 of 4</p>
          <h2>What do you like less?</h2>
          <p>Pick at least one. These books will score lower.</p>
          ${chipKey()}
          ${chips('disliked')}
        </section>

        <section class="start-block">
          <p class="eyebrow">4 of 4</p>
          <h2>Anything you can’t stand?</h2>
          <p>Optional. These books will score much lower.</p>
          <div class="start-chips">${REFUSALS.map((r) => `<button class="start-chip" data-action="refuse"
            data-key="${esc(r.key)}" aria-pressed="${answers.refused.includes(r.key)}">${esc(r.label)}</button>`).join('')}</div>
          <div class="start-foot" data-ready="${ready.ready}">
            <p>${ready.ready
              ? `${ico('check')}You’re all set`
              : ready.needDislikes && ready.needPicks <= 1
                ? 'Pick one thing you like less (question 3)'
                : `Pick ${ready.needPicks} more${ready.needDislikes ? ', including one you like less' : ''}`}</p>
            <div class="remind-actions">
              <button class="btn btn-solid" data-action="build-profile" ${ready.ready ? '' : 'disabled'}>See my books ${ico('arrow')}</button>
            </div>
          </div>
        </section>

        <p class="privacy">Your answers stay on this device unless you sign in.</p>
      </div>`;
  }

  // buildProfile bumps a dimension's weight for each pick beyond the first, and
  // rewrites two of them outright for a nonfiction reader, so its weights do not
  // total 100. The Profile screen refuses to save anything that does not, and a
  // reader who onboards and then opens Profile would land on a total they never
  // chose with Save already disabled. So the weights are scaled back to exactly
  // 100 here rather than in lib/onboard.mjs, which has tests and a calibration
  // suite behind it. Largest remainder, so the rounding does not lose a point.
  function normalizeWeights(weights) {
    const ids = FEED.dimensions.map((d) => d.id);
    const raw = ids.map((id) => weights[id] ?? FEED.dimensions.find((d) => d.id === id).weight);
    const sum = raw.reduce((a, b) => a + b, 0);
    if (!sum) return weights;
    const scaled = raw.map((w) => w / sum * 100);
    const floors = scaled.map(Math.floor);
    let left = 100 - floors.reduce((a, b) => a + b, 0);
    const order = scaled
      .map((w, i) => ({ i, frac: w - Math.floor(w) }))
      .sort((a, b) => b.frac - a.frac);
    for (const { i } of order) { if (left <= 0) break; floors[i]++; left--; }
    return Object.fromEntries(ids.map((id, i) => [id, floors[i]]));
  }

  // Liking comic books lifts the penalty on satire. It used to be a separate
  // button beside the one that finishes, asking the same question twice.
  const tasteAnswers = () => ({ ...answers, satire: answers.satire || answers.liked.includes('D5:comic') });

  function applyBuiltProfile() {
    if (!answersReady(answers).ready) return;
    const built = buildProfile(profileForOverrides(), tasteAnswers());
    overrides = sync.stamp({ ...built, weights: normalizeWeights(built.weights) });
    write(OVERRIDES_KEY, overrides);
    write(ANSWERS_KEY, answers);
    profileVersion++;
    state.draftWeights = null;
    setView('foryou');
    toast('Done. Your best matches are at the top.');
    announce('Done. Your best matches are at the top.');
    syncNow();
    // The first moment there is something worth losing. Before the answers there
    // was nothing to keep and the offer was noise; after them it is a browser
    // cache away from gone.
    if (!signedInNow()) {
      needAuth('Sign in to keep your taste',
        'It’s saved on this device only. Sign in to keep it safe and use it on your other devices.');
    }
  }

  // ------------------------------------------------------------ dossier

  let lastFocus = null;
  let lastFocusKey = null;

  function openDossier(id, { push = true } = {}) {
    const e = FEED.books.find((x) => x.id === id);
    if (!e) return;
    lastFocus = document.activeElement;
    // A save or a pass made inside the dossier redraws the page behind it, so the
    // node that opened it is gone by the time we close. The book and the action
    // it carried are enough to find its replacement.
    const d = lastFocus?.dataset || {};
    const cls = lastFocus?.classList?.[0];
    lastFocusKey = d.id && d.action
      ? `${cls ? `.${CSS.escape(cls)}` : ''}[data-action="${d.action}"][data-id="${CSS.escape(d.id)}"]`
      : null;
    const box = $('dossier');
    box.innerHTML = dossierHtml(e);
    box.hidden = false;
    $('scrim').hidden = false;
    document.body.classList.add('is-locked');
    bindJackets(box);
    box.scrollTop = 0;
    box.querySelector('.dossier-close')?.focus();
    analytics.track('book_opened', { bookId: e.id, view: state.view });
    // Pushed after the dossier is open, so the entry records the state it is
    // leaving the reader in rather than the one before it.
    if (push) pushHistory();
  }

  // Closing is going back. The × , the scrim and Escape all land here, and all
  // three have to leave the history where the swipe would: a dossier closed
  // without popping its entry means the next back gesture reopens it.
  function closeDossier() {
    if ($('dossier').hidden) return;
    if (history.state?.dossier) { history.back(); return; }
    shutDossier();
  }

  function shutDossier() {
    const box = $('dossier');
    if (box.hidden) return;
    box.hidden = true;
    box.innerHTML = '';
    $('scrim').hidden = true;
    document.body.classList.remove('is-locked');
    const back = lastFocus?.isConnected ? lastFocus : (lastFocusKey && document.querySelector(lastFocusKey));
    back?.focus?.();
    lastFocus = null;
    lastFocusKey = null;
  }

  const dossierOpenId = () => $('dossier').querySelector('[data-dossier-id]')?.dataset.dossierId || null;

  function dossierHtml(e) {
    const s = scoreOf(e);
    const b = e.book;
    const status = scoreStatus(e);
    const scored = status === 'scored';
    const rec = recommendedNow(e, s);
    const on = isSaved(e);

    const facts = [b.bookYear || null, b.pages ? `${b.pages} pages` : null, b.publisher || null]
      .filter(Boolean).join(' · ');

    const fired = firedDims(e).slice(0, 5);
    const maxc = Math.max(1, ...fired.map((d) => d.score * d.weight));

    const m = e.mentions.find((x) => (x.standfirst || '').trim()) || e.mentions[0];
    const tags = tagsFor(e).slice(0, 7);

    // The case block and the quote block were printing the same sentence. blurbOf
    // reads the first mention that has a standfirst; the quote below sets that
    // same standfirst in a blockquote with a byline under it. On most books they
    // are one text, so the dossier said it, then said it again in italics.
    //
    // The quote is the one that gives way. It is the weaker of the two — the same
    // words with more furniture — and the block above it is where a reader looks
    // first. Where a book has a second review with something else to say, that
    // one is quoted instead, which is better than either.
    const blurb = blurbOf(e, 420);
    const same = (t) => normalizeQuote(t) === normalizeQuote(blurb);
    // The quote goes through the same cleaner as the description above it.
    const quotable = (x) => {
      const t = cleanBlurb(x.standfirst || '', { title: b.title, author: b.author });
      return isUsableBlurb(t) ? t : '';
    };
    // A second review with something else to say, where there is one — 114 books
    // in the archive have one. `cited` is the review this section is about
    // whether or not it has a quote left to give.
    const fresh = blurb
      ? e.mentions.find((x) => quotable(x) && !same(quotable(x)))
      : m;
    const cited = fresh || m;
    // Where the only standfirst is the sentence already printed above, the block
    // keeps its attribution and its link and drops the repetition. Suppressing
    // the whole section instead took the way out to the actual review with it,
    // on 662 of 823 books.
    const quote = fresh ? quotable(fresh) : '';

    const buys = canFindCopy(buyIds(e)) ? RETAILERS.map((r) => {
      const link = linkFor(r.id, buyIds(e), AFFILIATES);
      if (!link) return '';
      return `<a class="buylink" href="${esc(link.url)}" target="_blank" rel="noopener noreferrer"
        data-action="buy" data-id="${esc(e.id)}" data-retailer="${esc(r.id)}" data-resolution="${esc(link.linkResolution)}">
        <b>${esc(r.name)}</b><span>Search ↗</span></a>`;
    }).join('') : '';

    return `<div data-dossier-id="${esc(e.id)}">
      <button class="dossier-close" data-action="close-dossier" aria-label="Close">${ico('close')}</button>

      <div class="dossier-head">
        ${jacket(e, 'dossier')}
        <div>
          <p class="dossier-score">
            ${!hasProfile()
              ? `<span class="dossier-state" data-state="none">${esc(sourceLine(e))}</span>`
              : `${scored ? `<b>${shownScore(e, s).toFixed(1)}<small>/ 10</small></b>` : ''}
            <span class="dossier-state" data-state="${scored && rec ? 'rec' : 'none'}">${
              scored ? (rec ? 'Recommended for you' : 'Not a strong match') :
              status === 'reviewed-unscored' ? 'No score' : 'No description yet'}</span>`}
            <!-- A third badge here for "Length and press only" or "From the
                 author's account" repeated what the source line a few lines
                 below already says - "The author's own account, at X" - or
                 what "There is no case yet" says further down. Cut rather
                 than moved: this line's job is the one status a scored book
                 doesn't say anywhere else, not a repeat of one it does. -->
          </p>
          <h2 id="dossier-title">${esc(b.title)}</h2>
          ${b.author ? `<p class="dossier-author">${esc(b.author)}</p>` : ''}
          ${facts ? `<p class="dossier-facts">${esc(facts)}</p>` : ''}
        </div>
      </div>

      <div class="dossier-actions">
        <button class="btn ${on ? '' : 'btn-solid'}" data-action="save" data-id="${esc(e.id)}" aria-pressed="${on}">
          ${ico('bookmark')}<span>${on ? 'Saved' : 'Save'}</span></button>
        <button class="btn" data-action="pass" data-id="${esc(e.id)}" aria-pressed="${passed(e)}">${
          passed(e) ? 'Show again' : 'Not for me'}</button>
      </div>

      <section class="dossier-block">
        <p class="eyebrow">About this book</p>
        ${blurb ? `<p>${esc(blurb)}${blurb.endsWith('…')
          ? ` <button class="read-more" data-action="read-more" data-id="${esc(e.id)}">Read more</button>` : ''}</p>` : `<p>${esc(describeBook(e))}</p>`}
      </section>

      ${!hasProfile() ? `<section class="dossier-block">
        ${tags.length ? `<div class="tags">${tags.map((t) => `<button class="tag" data-action="tag" data-tag="${esc(t.label)}" data-kind="${esc(t.kind)}"
          aria-label="Show other books tagged ${esc(t.label)}">${esc(t.label)}</button>`).join('')}</div>` : ''}
        <p style="margin-top:14px">Want to know if it’s for you? Tell us what you like, and every book gets a score.</p>
        <button class="btn btn-solid" style="margin-top:14px" data-action="go" data-view="start">Set up your taste ${ico('arrow')}</button>
      </section>` : `<section class="dossier-block">
        <p class="eyebrow">${scored ? `Why it scored ${shownScore(e, s).toFixed(1)}` : 'Why there’s no score'}</p>
        <h3>${scored && whyHtml(e, s, 4) ? whyHtml(e, s, 4) : esc(caseFor(e, s))}</h3>
        ${scoreNote(e, s) ? `<p>${esc(scoreNote(e, s))}</p>` : ''}
        ${scored && fired.length ? `<div class="bars">${fired.map((d) => `<div class="bar-row">
          <span class="bar-name">${esc(dimName(d))}</span>
          <span class="bar-track"><span class="bar-fill" style="width:${Math.round(d.score * d.weight / maxc * 100)}%"></span></span>
          <span class="bar-val">${d.score}</span></div>`).join('')}</div>` : ''}
        ${tags.length ? `<div class="tags">${tags.map((t) => `<button class="tag" data-action="tag" data-tag="${esc(t.label)}" data-kind="${esc(t.kind)}"
          aria-label="Show other books tagged ${esc(t.label)}">${esc(t.label)}</button>`).join('')}</div>` : ''}
      </section>`}

      ${cited?.reviewUrl ? `<section class="dossier-block">
        <p class="eyebrow">${e.reviewCount > 0 ? 'From the review' : fromAuthor(e) ? 'From the author' : 'From the publisher'}</p>
        ${quote ? `<blockquote class="quote">${esc(quote.length > 300 ? `${quote.slice(0, 300).replace(/\s+\S*$/, '')}…` : quote)}
          <span class="quote-source">${esc(paper(cited.source.name))}${Date.parse(cited.reviewDate || '') ? ` · ${esc(fmtDate(cited.reviewDate))}` : ''}${cited.byline ? ` · ${esc(cited.byline)}` : ''}</span>
        </blockquote>`
        : `<p class="dossier-facts">${esc(paper(cited.source.name))}${Date.parse(cited.reviewDate || '') ? ` · ${esc(fmtDate(cited.reviewDate))}` : ''}${cited.byline ? ` · ${esc(cited.byline)}` : ''}</p>`}
        <p><a href="${esc(safeUrl(cited.reviewUrl))}" target="_blank" rel="noopener">${
          e.reviewCount > 0 ? `Read the ${esc(cited.source.short)} review` : `See it at ${esc(cited.source.short)}`} ↗</a></p>
      </section>` : ''}

      ${buys ? `<section class="dossier-block">
        <p class="eyebrow">Find a copy</p>
        <div class="buylinks">${buys}</div>
      </section>` : ''}
    </div>`;
  }

  const buyIds = (e) => ({
    title: e.book.title, author: e.book.author,
    isbn10: e.book.isbn10, isbn13: e.book.isbn13, asin: e.book.asin,
  });

  // What the reason and the bars leave out: where the score sits, how far to
  // trust it, and what the reader's own saves did to it.
  function scoreNote(e, s) {
    if (!isScored(e)) return '';
    const p = percentileOf(e, s);
    return [
      p != null && p >= 50 ? `Top ${Math.max(1, 100 - p)}% of all scored books.` : '',
      readTheReview(e) && e.score?.scoredOnPartialEvidence ? 'The reviews say little about it, so treat this as a rough score.' : '',
      s.tuned && Math.abs(s.delta) >= 0.5
        ? `Books you’ve saved and turned down moved it ${s.delta > 0 ? 'up' : 'down'} from ${outOfTen(s.base).toFixed(1)}.` : '',
    ].filter(Boolean).join(' ');
  }

  // ------------------------------------------------------------ saving

  function toast(message, { error = false, undo = null } = {}) {
    const el = $('toast');
    el.innerHTML = `<span>${esc(message)}</span>${undo ? '<button class="btn" id="toast-undo">Undo</button>' : ''}`;
    el.style.borderColor = error ? 'var(--destructive)' : 'var(--brass)';
    el.hidden = false;
    if (undo) $('toast-undo').addEventListener('click', () => { el.hidden = true; undo(); });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, undo ? 6000 : 2600);
  }

  const announce = (msg) => { $('announce').textContent = msg; };

  // Optimistic: the list changes and the screen redraws first, and only then is
  // the write attempted. A failed write puts the previous list back exactly.
  function commit(next, { onOk, onFail } = {}) {
    const previous = verdicts;
    verdicts = next;
    retune();
    render();
    try {
      persist(VERDICT_KEY, next);
      profileVersion++;
      onOk?.();
      syncNow();
    } catch {
      verdicts = previous;
      retune();
      render();
      onFail?.();
    }
  }

  function toggleSave(id) {
    const e = FEED.books.find((x) => x.id === id);
    const want = !isSaved(e);
    commit(want ? saved.save(verdicts, id) : saved.unsave(verdicts, id), {
      onOk: () => {
        const msg = want ? `Saved: ${e.book.title}.` : `Removed: ${e.book.title}.`;
        toast(want ? 'Saved.' : 'Removed from Saved.');
        announce(msg);
        analytics.track(want ? 'book_saved' : 'book_unsaved', { bookId: id, view: state.view });
      },
      onFail: () => toast('That didn’t save. Your browser may be out of space or in private mode.', { error: true }),
    });
  }

  // A pass takes a book out of the recommendation views and leaves the archive
  // record alone. It is undoable, because it is the one action with no control
  // left on screen afterwards.
  function passBook(id) {
    const e = FEED.books.find((x) => x.id === id);
    const was = saved.verdictOf(verdicts, id);
    commit(saved.setVerdict(verdicts, id, 'passed'), {
      onOk: () => {
        const msg = was === 'passed' ? `${e.book.title} is back in your recommendations.` : `You won’t be recommended ${e.book.title}.`;
        announce(msg);
        toast(msg, {
          undo: () => commit(saved.setVerdict(verdicts, id, was)),
        });
      },
      onFail: () => toast('That didn’t save. Your browser may be out of space or in private mode.', { error: true }),
    });
  }

  function saveProfile() {
    // The scorer needs a total of 100. The sliders say what matters relative to
    // the rest, so the arithmetic is done here rather than asked of the reader.
    if (!Object.values(draft()).some((v) => v > 0)) { toast('Turn up at least one slider first.', { error: true }); return; }
    const w = normalizeWeights(draft());
    const next = { ...overrides, weights: { ...overrides.weights } };
    for (const d of FEED.dimensions) {
      if (w[d.id] === d.weight) delete next.weights[d.id];
      else next.weights[d.id] = w[d.id];
    }
    overrides = sync.stamp(next);
    write(OVERRIDES_KEY, overrides);
    profileVersion++;
    state.draftWeights = null;
    render();
    toast('Saved. Your scores are updated.');
    announce('Saved. Your scores are updated.');
    syncNow();
  }

  // A switch and a band score take effect the moment they are changed. Only the
  // seven weights wait for Save, because only they have to add up to something.
  function setOverride(group, key, value) {
    const next = { ...overrides, [group]: { ...overrides[group] } };
    if (value === null || value === undefined) delete next[group][key];
    else next[group][key] = value;
    overrides = sync.stamp(next);
    write(OVERRIDES_KEY, overrides);
    profileVersion++;
    render();
    syncNow();
  }

  function toggleGuardrail(i) {
    const g = GUARDRAILS[i];
    const value = guardrailOn(g) ? false : null;
    if (g.also) setOverride('adjustments', g.also, value);
    setOverride(g.group, g.key, value);
  }

  function setAversion(key, strength) {
    const next = { ...overrides, aversions: { ...overrides.aversions } };
    if (strength === 'off') delete next.aversions[key];
    else if (Object.keys(next.aversions).length >= MAX_AVERSIONS && !next.aversions[key]) {
      toast(`You can pick up to ${MAX_AVERSIONS}. Set one back to Fine first.`, { error: true });
      return;
    } else next.aversions[key] = strength;
    overrides = sync.stamp(next);
    write(OVERRIDES_KEY, overrides);
    profileVersion++;
    render();
    syncNow();
  }

  function togglePenalty(id) {
    const f = penalties().find((x) => x.id === id);
    if (f) setOverride('adjustments', f.id, penaltyOn(f) ? false : null);
  }

  function setBand(dimId, bandId, value) {
    const d = FEED.dimensions.find((x) => x.id === dimId);
    const b = (d?.bands || []).find((x) => x.id === bandId);
    if (!b) return;
    const n = Math.max(0, Math.min(10, Math.round(Number(value))));
    if (!Number.isFinite(n)) return;
    setOverride('bands', bandKey(dimId, bandId), n === b.score ? null : n);
  }

  // Every verdict this device holds, resolved against the current build. The
  // profile is revised by hand from this file, so it carries the title and author
  // rather than only the ids that mean nothing outside the app.
  function exportVerdicts() {
    const byId = new Map(FEED.books.map((e) => [e.id, e]));
    const rows = Object.entries(verdicts)
      .filter(([, v]) => v.verdict)
      .map(([id, v]) => ({
        id,
        verdict: v.verdict,
        savedAt: v.savedAt ?? null,
        title: byId.get(id)?.book.title ?? null,
        author: byId.get(id)?.book.author ?? null,
        score: byId.get(id) && isScored(byId.get(id)) ? shownScore(byId.get(id)) : null,
      }));
    const payload = { exportedAt: new Date().toISOString(), profileRevision: FEED.profileRevision, verdicts: rows, overrides };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'constant-reader-books.json';
    a.click();
    URL.revokeObjectURL(url);
    toast(`Downloaded ${rows.length} book${rows.length === 1 ? '' : 's'}.`);
  }

  // ------------------------------------------------------------ sync

  const localProfile = () => ({ verdicts, overrides });

  function adoptProfile(merged) {
    verdicts = merged.verdicts;
    overrides = { ...EMPTY_OVERRIDES, ...merged.overrides };
    write(VERDICT_KEY, verdicts);
    write(OVERRIDES_KEY, overrides);
    state.draftWeights = null;
    // A sync replaces the weights, so it is a profile change like any other.
    // This was the one path that changed them without saying so, which cost
    // nothing while everything recomputed on every render and would have shown
    // a stale answer the moment anything was cached against the version.
    profileVersion++;
    retune();
    render();
  }

  const monogramOf = (u) => {
    const name = u?.displayName || u?.email || '';
    const letter = name.trim().charAt(0).toUpperCase();
    return /[A-Z0-9]/.test(letter) ? letter : '@';
  };

  function rememberAccount(u) {
    if (!u) { write(ACCOUNT_KEY, null); return; }
    write(ACCOUNT_KEY, { name: u.displayName || u.email || 'your account', mono: monogramOf(u) });
  }

  // `user` is the truth once Firebase has answered; before that, the remembered
  // account is, and only for a reader who was signed in when they left. Pulled
  // out because the reminder band and the first-visit prompt both have to ask it
  // without repainting the chrome.
  const signedInNow = () => Boolean(user)
    || (Boolean(read(ACCOUNT_KEY, null)) && read(sync.RETURNING_KEY, false) === true);

  // An ordering of the reader's own, living in one browser and nowhere else. Not
  // a failure — nothing is broken and nothing has been lost — but the one thing
  // about this app a reader would be sorry to learn too late, and the only
  // honest reason to ask a stranger for an account.
  // What to do when a reader reaches for something an account is required for.
  //
  // The two of these were a toast — a line of text at the bottom of the screen
  // saying sign in first, with no way to do it from where it appeared. A reader
  // who wanted the weekly roundup had to read the toast, find the sidebar, and
  // start again. `why` names the specific thing they were reaching for, because
  // "sign in" without it is a demand rather than an answer.
  //
  // The button carries `data-auth`, so it is warmed on pointerdown and signs in
  // on click through the paths that already exist. Google's window has to open
  // inside the gesture; a button that first downloads a script gets eaten.
  function needAuth(heading, why) {
    const dlg = $('needauth');
    if (!dlg?.showModal) { toast(why); return; }
    $('needauth-title').textContent = heading;
    $('needauth-why').textContent = why;
    if (!dlg.open) dlg.showModal();
  }

  const profileAtRisk = () => !signedInNow() && !isEmpty(overrides);

  // Whether this reader has said anything about themselves yet. Everything that
  // claims to be about them is gated on it.
  //
  // The app ships with one real reader's profile — weights, bands, the lot —
  // because a scorer needs numbers to run and those are the numbers it was built
  // and calibrated against. That is defensible for the build and indefensible
  // for a stranger: a first visit was showing somebody else's taste under the
  // heading "For you", their weights on a screen called Profile, and a number
  // out of ten that measured fit to a person the reader has never met. The books
  // are a public archive and stay browsable. The opinions are not, until there
  // is somebody to have them.
  const hasProfile = () => !isEmpty(overrides);

  const AT_RISK_LABEL = 'Sign in with Google. Your taste is saved on this device only.';

  function showAuth({ failing = false } = {}) {
    const account = read(ACCOUNT_KEY, null);
    const signedIn = signedInNow();
    const name = user ? (user.displayName || user.email || 'your account') : account?.name;
    const word = signedIn ? 'Sign out' : 'Sign in';
    // Standing, and deliberately not dismissable: it stops being shown by signing
    // in, which is the only thing that stops it being true.
    const atRisk = profileAtRisk();

    $('auth-word').textContent = word;
    for (const el of $$('[data-auth] > span')) el.textContent = word;
    for (const el of $$('[data-at-risk]')) el.hidden = !atRisk;
    $('auth').setAttribute('aria-label', signedIn ? `Sign out of ${name}` : atRisk ? AT_RISK_LABEL : 'Sign in with Google');

    // The dot is a mark; this is the sentence behind it, beside the control that
    // fixes it. A mark nobody can get an explanation for is worse than no mark.
    const note = !signedIn
      ? (atRisk
        ? 'Your taste and saved books are on this device only. Sign in to keep them.'
        : 'Sign in to use your saved books on any device.')
      : failing
        ? `Signed in as ${name}. Not syncing right now. Your books are safe on this device.`
        : `Signed in as ${name}. Your books sync across your devices.`;
    $('auth-note').textContent = note;
    for (const el of $$('[data-auth-note]')) el.textContent = note;
  }

  async function syncNow() {
    if (!user) return;
    if (syncing) { syncQueued = true; return; }
    syncing = true;
    try {
      do {
        syncQueued = false;
        const version = profileVersion;
        const uid = user?.uid;
        if (!uid) break;
        try {
          const merged = await sync.reconcile(uid, localProfile());
          if (user?.uid !== uid) break;
          if (profileVersion === version) adoptProfile(merged);
          else syncQueued = true;
          showAuth();
        } catch (err) {
          showAuth({ failing: true });
          toast(sync.explain(err), { error: true });
          break;
        }
      } while (syncQueued && user);
    } finally {
      syncing = false;
    }
  }

  async function doAuth() {
    if (user) {
      try { await sync.signOut(); } catch { /* already gone */ }
      write(sync.RETURNING_KEY, false);
      rememberAccount(null);
      user = null;
      showAuth();
      render();
      closeMenuPanel();
      toast('Signed out. Your books stay on this device.');
      return;
    }
    try {
      user = await sync.signIn();
      write(sync.RETURNING_KEY, true);
      rememberAccount(user);
      showAuth();
      render();
      closeMenuPanel();
      await syncNow();
      toast('Signed in. Your books are synced.');
    } catch (err) {
      user = null;
      write(sync.RETURNING_KEY, false);
      rememberAccount(null);
      showAuth();
      toast(sync.explain(err), { error: true });
    }
  }

  // ------------------------------------------------------ asking, once and again

  // A stranger's first minute is the only one where interrupting them is
  // affordable, and it is also the one where it is warranted: nothing is
  // ranked or scored until an answer exists, and nothing says so unless this
  // does. So this says it once, offers the two minutes that fix it, and never
  // asks again.
  //
  // It leads with the profile rather than the account because the profile is
  // what a stranger actually gains, and it needs no account at all. Signing in
  // is offered underneath for what it really buys: not losing the thing they are
  // about to build.
  const FIRSTRUN_KEY = 'litfeed:firstrun';
  const FIRSTRUN_MS = 20000;
  const REMIND_HIDDEN_KEY = 'litfeed:remind-hidden';
  let promptSpentBefore = false;

  const remindHidden = () => {
    try { return sessionStorage.getItem(REMIND_HIDDEN_KEY) === '1'; } catch { return false; }
  };

  // What the prompt leaves behind. A reader asked once who comes back without a
  // profile is reading a feed ranked against somebody else's taste, and the
  // likeliest reason is that they were mid-something and closed the dialog
  // rather than that they weighed it and declined. So it is said again, quietly,
  // in the flow rather than over the top of anything.
  //
  // For you only: every other screen that needs the answers carries its own way
  // in, and two of the same ask on one screen is one too many.
  const remindShown = () => promptSpentBefore && isEmpty(overrides) && !signedInNow()
    && !remindHidden() && state.view === 'foryou';
  function showRemind() {
    const el = $('remind');
    if (el) el.hidden = !remindShown();
  }

  function bindOnboarding() {
    $('remind-build').addEventListener('click', () => setView('start'));
    $('remind-hide').addEventListener('click', () => {
      // The visit, not for ever. A permanent dismissal would be the third time
      // this reader is asked the same question, and a reminder they cannot quiet
      // for an afternoon is the kind that gets the site closed.
      try { sessionStorage.setItem(REMIND_HIDDEN_KEY, '1'); } catch { /* private mode: it stays up */ }
      showRemind();
    });
    showRemind();

    // Bound before any of the first-visit returns below. They used to sit at
    // the end of this function, so for anyone who had already seen the
    // first-visit dialog they were never bound at all: Return on the Search
    // screen fell through to the browser's own form submit, which reloaded the
    // page onto For you, and the sign-in dialog's buttons did nothing.
    //
    // Return runs the search and blurs the field. Blurring is the whole point on
    // a phone: it is what puts the keyboard away, and until it did, the results
    // were behind it. `enterkeyhint="search"` labels the key.
    document.addEventListener('submit', (ev) => {
      if (ev.target.id === 'askform') {
        ev.preventDefault();
        $('sq')?.blur();
        queueSearch({ now: true, web: true });
        return;
      }
      // The ask box on For you hands the question to the Search screen, which
      // is where its answers and the reading of it live.
      if (ev.target.id === 'homeask') {
        ev.preventDefault();
        const q = $('hq')?.value.trim() || '';
        $('hq')?.blur();
        if (!q) return;
        state.sq = q;
        setView('search');
        queueSearch({ now: true, web: true });
      }
    });

    $('needauth-later').addEventListener('click', () => $('needauth').close());
    // Signing in from the dialog closes it. doAuth is already bound to every
    // [data-auth] control and re-renders on its own.
    $('needauth-signin').addEventListener('click', () => $('needauth').close());

    const dlg = $('firstrun');
    // No <dialog> support, no prompt. A modal faked out of a div is one more way
    // for a first visit to go wrong, and the app is complete without this.
    if (!dlg || typeof dlg.showModal !== 'function') return;
    if (read(FIRSTRUN_KEY, false) === true) return;
    // A reader who already has an ordering of their own, or is already signed in,
    // has had this conversation.
    if (!isEmpty(overrides) || signedInNow()) { write(FIRSTRUN_KEY, true); return; }

    // Foreground time, not wall clock. A tab opened and left behind three others
    // has read nothing, and a dialog waiting there is an ambush rather than an
    // offer.
    let ms = 0;
    let last = Date.now();
    let timer = null;
    const stop = () => { clearInterval(timer); timer = null; };
    const spent = () => { write(FIRSTRUN_KEY, true); stop(); };

    // The key records that the question was asked, not that it was answered, and
    // it is written the moment the dialog is shown rather than when it closes.
    // Escape, the backdrop and the three buttons then all cost nothing to get
    // right, and there is no exit that can leave a reader open to being asked a
    // second time. Closing writes it too, which is redundant and free — except
    // where a `close` event never arrives, which is a real browser and the
    // reason this does not depend on one.
    dlg.addEventListener('close', spent);
    document.addEventListener('visibilitychange', () => { last = Date.now(); });

    timer = setInterval(() => {
      const now = Date.now();
      if (document.hidden) { last = now; return; }
      ms += now - last;
      last = now;
      if (ms < FIRSTRUN_MS) return;
      stop();
      // Twenty seconds is long enough for the reader to have got there on their
      // own, or to be reading the builder already. Either way the offer is moot.
      if (state.view === 'start' || !isEmpty(overrides) || signedInNow()) { spent(); return; }
      spent();
      dlg.showModal();
    }, 500);

    $('firstrun-build').addEventListener('click', () => { dlg.close(); setView('start'); });
    // "I have an account": wait for the saved taste to arrive, so a returning
    // reader lands on their own books. Only an account with no taste yet goes on
    // to the questions, and a cancelled sign-in stays where it was.
    $('firstrun-signin').addEventListener('click', () => { dlg.close(); doAuth().then(() => { if (user && !hasProfile()) setView('start'); }); });
    $('firstrun-later').addEventListener('click', () => dlg.close());
  }

  // ------------------------------------------------------------ navigation

  const VIEWS = {
    foryou: viewForYou,
    search: viewSearch,
    feed: viewFeed,
    all: viewAll,
    saved: viewSaved,
    taste: viewTaste,
    profile: viewProfile,
    start: viewStart,
  };

  // ------------------------------------------------------------ history
  //
  // The back gesture is the navigation on a phone, and this app had no history
  // at all: every section swap and every dossier happened inside one entry, so
  // swiping back left the app entirely and swiping forward could not bring you
  // to where you were.
  //
  // The URL is deliberately not touched. Putting the section in a hash would
  // make a copied address open on whatever screen the copier was looking at,
  // and a link to this app has to open the app — the same reason the last
  // session's view is not restored from storage. What is pushed is state, so
  // back and forward work for the length of a visit and a shared address still
  // opens the front.
  //
  // The dossier is an entry of its own, which is the part that pays for itself:
  // a book opened on a phone closes with the gesture the reader already uses
  // rather than by finding a small × in a corner.
  const historyState = () => ({ view: state.view, dossier: dossierOpenId() || null });

  function pushHistory() {
    // A file:// page has no usable history and throws on pushState. The app
    // already refuses to run there, but this must not be what breaks first.
    try { history.pushState(historyState(), ''); } catch { /* not served over http */ }
  }

  function setView(view) {
    if (!VIEWS[view]) return;
    if (view === state.view && !dossierOpenId()) return;
    applyView(view);
    pushHistory();
  }

  function applyView(view) {
    if (!VIEWS[view]) return;
    if (!$('dossier').hidden) shutDossier();
    state.view = view;
    state.openMenu = null;
    state.limit = ROW_PAGE;
    state.allLimit = CARD_PAGE;
    state.searchLimit = SEARCH_PAGE;
    clearTimeout(searchTimer);
    state.searching = false;
    if (view === 'profile') state.draftWeights = null;
    savePrefs();
    closeMenuPanel();
    render();
    window.scrollTo({ top: 0, behavior: 'auto' });
    const heading = $('view-root').querySelector('h1');
    heading?.setAttribute('tabindex', '-1');
    heading?.focus?.({ preventScroll: true });
  }

  function syncChrome() {
    const n = saved.savedCount(verdicts);
    for (const el of $$('[data-saved-count]')) { el.textContent = String(n); el.dataset.zero = String(n === 0); }
    for (const btn of $$('.sidenav-item, .menu-item, .bottom-item')) {
      if (btn.dataset.view === state.view) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    }
    const dot = $$('[data-profile-dot]')[0];
    if (dot) dot.hidden = isEmpty(overrides);
    // The reminder and the at-risk mark both turn on whether this reader has an
    // ordering of their own, so they are set wherever that can have changed
    // rather than left until the next thing that happens to repaint the chrome.
    showRemind();
    showAuth();
  }

  function render() {
    setStatusCard();
    computeStats();
    rankAll();
    const root = $('view-root');
    const html = `<div class="view">${VIEWS[state.view]()}</div>`;
    // A search field being typed into is kept rather than re-created. Replacing
    // it, even with focus put straight back, is what closes the keyboard on a
    // phone: iOS will not reopen it for a focus() that no tap asked for.
    const typing = document.activeElement;
    if (typing?.matches?.('input[type="search"][id]') && root.contains(typing)) patchAround(root, html, typing);
    else root.innerHTML = html;
    // The strip lives outside view-root so it stays put while the page under it
    // scrolls, and it is only drawn on the page it belongs to.
    const strip = $('weekpick-slot');
    const stripHtml = state.view === 'foryou' ? weekStrip() : '';
    strip.innerHTML = stripHtml;
    strip.hidden = !stripHtml;
    bindLedeMore(root);
    bindJackets(strip);
    bindJackets(root);
    bindMore();
    syncChrome();
    // A dossier left open must show the state the action just produced.
    const openId = dossierOpenId();
    if (openId) {
      const box = $('dossier');
      const top = box.scrollTop;
      box.innerHTML = dossierHtml(FEED.books.find((x) => x.id === openId));
      bindJackets(box);
      box.scrollTop = top;
    }
  }

  // Puts html into root while leaving `keep` and its ancestors in the document.
  // Every other node is swapped for the new one, and each kept element takes
  // the new markup's attributes, so the page ends up as innerHTML would leave
  // it. If the new markup has no such field, it falls back to innerHTML.
  function patchAround(root, html, keep) {
    const t = document.createElement('template');
    t.innerHTML = html;
    const fresh = t.content.querySelector(`#${CSS.escape(keep.id)}`);
    if (!fresh) { root.innerHTML = html; return; }
    let was = keep, now = fresh;
    for (;;) {
      for (const a of [...was.attributes]) if (!now.hasAttribute(a.name)) was.removeAttribute(a.name);
      for (const a of [...now.attributes]) {
        // The value the reader is typing is the property, and it is already right.
        if (was === keep && a.name === 'value') continue;
        if (was.getAttribute(a.name) !== a.value) was.setAttribute(a.name, a.value);
      }
      const before = [], after = [];
      for (let n = now.previousSibling; n; n = n.previousSibling) before.unshift(n);
      for (let n = now.nextSibling; n; n = n.nextSibling) after.push(n);
      while (was.previousSibling) was.previousSibling.remove();
      while (was.nextSibling) was.nextSibling.remove();
      was.before(...before);
      was.after(...after);
      const up = was.parentNode;
      if (up === root) { if (now.parentNode === t.content) return; break; }
      if (now.parentNode === t.content) break;
      was = up; now = now.parentNode;
    }
    root.innerHTML = html;
  }

  function closeMenuPanel() {
    $('menu-panel').hidden = true;
    $('menu-toggle').setAttribute('aria-expanded', 'false');
    $('menu-toggle').querySelector('use').setAttribute('href', '#i-menu');
  }

  // ------------------------------------------------------------ events

  function actionsFrom(el) {
    const btn = el.closest('[data-action]');
    return btn ? { btn, action: btn.dataset.action } : null;
  }

  function bindGlobal() {
    document.addEventListener('click', (ev) => {
      const nav = ev.target.closest('[data-view]');
      if (nav && !nav.dataset.action) {
        ev.preventDefault();
        setView(nav.dataset.view);
        return;
      }

      const hit = actionsFrom(ev.target);
      if (!hit) {
        // An outside click closes an open sort or filter menu, which is what a
        // menu is expected to do; nothing else on the page is dismissible.
        if (state.openMenu && !ev.target.closest('[data-pop]')) { state.openMenu = null; render(); }
        return;
      }
      const { btn, action } = hit;

      switch (action) {
        case 'open': ev.preventDefault(); openDossier(btn.dataset.id); break;
        case 'close-dossier': closeDossier(); break;
        case 'read-more': {
          const entry = FEED.books.find((x) => x.id === btn.dataset.id);
          const p = btn.closest('p');
          if (entry && p) p.textContent = bestBlurb(entry, { max: Infinity }).text;
          break;
        }
        case 'toggle-lede': {
          const lede = btn.previousElementSibling;
          const expanded = lede.classList.toggle('is-expanded');
          btn.textContent = expanded ? 'Less' : 'More';
          btn.setAttribute('aria-expanded', String(expanded));
          break;
        }
        case 'save': toggleSave(btn.dataset.id); break;
        case 'pass': passBook(btn.dataset.id); break;
        case 'go': setView(btn.dataset.view); break;
        case 'menu':
          state.openMenu = state.openMenu === btn.dataset.menu ? null : btn.dataset.menu;
          render();
          $$('[data-menu]').find((b) => b.dataset.menu === state.openMenu)?.focus();
          break;
        case 'sort': state.sort = btn.dataset.value; state.openMenu = null; savePrefs(); render(); break;
        case 'kind': state.kind = btn.dataset.value; state.openMenu = null; savePrefs(); render(); break;
        case 'tag': {
          state.tag = btn.dataset.tag;
          closeDossier();
          // For you is an edit rather than a list — a spotlight and four picks —
          // so there is nothing there for a filter to act on. Following a tag
          // from it means going to the list where the answer can be shown.
          if (state.view === 'foryou' || state.view === 'saved' || state.view === 'taste' || state.view === 'profile') {
            setView('feed');
          } else {
            render();
          }
          window.scrollTo({ top: 0, behavior: 'smooth' });
          announce(`Showing books tagged ${state.tag}.`);
          break;
        }
        case 'tag-all':
          // Everything with this tag, not only what scored well: the scope goes
          // back to the whole archive, because a reader asking for every book on
          // a subject is asking past their own profile on purpose.
          state.allScope = 'any';
          setView('all');
          window.scrollTo({ top: 0, behavior: 'smooth' });
          break;
        case 'clear-tag': state.tag = null; render(); announce('Showing all books.'); break;
        case 'unpick': {
          const key = btn.dataset.key;
          answers.liked = answers.liked.filter((k) => k !== key);
          answers.disliked = answers.disliked.filter((k) => k !== key);
          write(ANSWERS_KEY, answers);
          // Rebuilding rather than subtracting: the weights are a function of the
          // whole set of answers, so taking one out by hand would leave numbers
          // that no set of picks would ever have produced.
          if (answersReady(answers).ready) {
            const built = buildProfile(profileForOverrides(), tasteAnswers());
            overrides = sync.stamp({ ...built, weights: normalizeWeights(built.weights) });
            write(OVERRIDES_KEY, overrides);
            profileVersion++;
            state.draftWeights = null;
            syncNow();
            toast('Removed. Your scores are updated.');
          } else {
            toast('Removed. Pick a few more so your scores can update.');
          }
          render();
          break;
        }
        case 'scope':
          if (state.view === 'all') state.allScope = btn.dataset.value;
          else state.scope = btn.dataset.value;
          state.openMenu = null; savePrefs(); render();
          break;
        case 'toggle': state[btn.dataset.value] = !state[btn.dataset.value]; savePrefs(); render(); break;
        case 'clear':
          state.q = ''; state.recommendedOnly = false; state.shortOnly = false;
          state.tag = null; state.kind = 'any';
          state.scope = 'any'; state.allScope = 'any';
          savePrefs(); render();
          break;
        case 'more-rows': state.limit += ROW_PAGE; render(); break;
        case 'more-search': state.searchLimit += SEARCH_PAGE; render(); break;
        case 'clear-search':
          state.sq = ''; state.sqRun = ''; state.searchLimit = SEARCH_PAGE; render();
          $('sq')?.focus();
          announce('Search cleared.');
          break;
        case 'example':
          state.sq = btn.dataset.q;
          queueSearch({ now: true, web: true });
          break;
        case 'more-cards': state.allLimit += CARD_PAGE; render(); break;
        case 'save-profile': saveProfile(); break;
        case 'roundup': toggleRoundup(); break;
        case 'roundup-freq': setRoundupFrequency(btn.dataset.value); break;
        case 'guardrail': toggleGuardrail(Number(btn.dataset.guardrail)); break;
        case 'penalty': togglePenalty(btn.dataset.penalty); break;
        case 'export': exportVerdicts(); break;
        case 'build-profile': applyBuiltProfile(); break;
        case 'reads':
          answers.reads = btn.dataset.value;
          // Switching to fiction drops the subject chips, so any that were picked
          // have to go with them rather than sit in the profile unseen.
          {
            const keep = new Set(chipsFor(answers.reads).map((c) => `${c.dim}:${c.band}`));
            answers.liked = answers.liked.filter((k) => keep.has(k));
            answers.disliked = answers.disliked.filter((k) => keep.has(k));
          }
          render();
          break;
        case 'pick': {
          const { which, key } = btn.dataset;
          const list = answers[which];
          const i = list.indexOf(key);
          if (i >= 0) list.splice(i, 1); else list.push(key);
          // A band cannot be both liked and disliked, so picking one side drops
          // the other rather than letting the two overrides fight.
          const other = which === 'liked' ? 'disliked' : 'liked';
          answers[other] = answers[other].filter((k) => k !== key);
          render();
          break;
        }
        case 'refuse': {
          const k = btn.dataset.key;
          const i = answers.refused.indexOf(k);
          if (i >= 0) answers.refused.splice(i, 1);
          else if (answers.refused.length < MAX_AVERSIONS) answers.refused.push(k);
          render();
          break;
        }
        case 'aversion': setAversion(btn.dataset.key, btn.dataset.strength); break;
        // No preventDefault: the anchor navigates itself. It carries a data-action
        // only so that the row it sits inside — which is a button, and would
        // otherwise catch the click and open the dossier instead — loses the
        // closest() race to it.
        case 'review':
          analytics.track('review_opened', { bookId: btn.dataset.id, source: btn.dataset.source });
          break;
        case 'buy':
          write('litfeed:last-retailer', btn.dataset.retailer);
          analytics.track('retailer_opened', { bookId: btn.dataset.id, retailer: btn.dataset.retailer, resolution: btn.dataset.resolution });
          break;
        default: break;
      }
    });

    document.addEventListener('change', (ev) => {
      const el = ev.target;
      if (el.dataset?.bandDim) setBand(el.dataset.bandDim, el.dataset.bandId, el.value);
    });

    // Search filters as the reader types. The field is re-created on every
    // render, so the caret and the focus are restored by hand.
    document.addEventListener('input', (ev) => {
      if (ev.target.id === 'sq') {
        state.sq = ev.target.value;
        queueSearch();
        return;
      }
      if (ev.target.id === 'q') {
        // Rendering on every keystroke replaced the field being typed into on
        // every keystroke too, and a phone's on-screen keyboard reads that as
        // the field losing focus - it minimised itself after every letter,
        // even though the restored focus below made it look, on a desktop
        // trackpad, like nothing had happened. Debounced the same way sq
        // above already is: render once typing settles rather than on every
        // character, and carry the caret across by hand when it does -
        // otherwise editing the middle of a query throws you to the end of
        // it.
        clearTimeout(qTimer);
        const at = ev.target.selectionStart;
        const end = ev.target.selectionEnd;
        state.q = ev.target.value;
        qTimer = setTimeout(() => {
          qTimer = null;
          state.limit = ROW_PAGE;
          state.allLimit = CARD_PAGE;
          render();
          const field = $('q');
          if (field) { field.focus(); try { field.setSelectionRange(at, end); } catch { /* not selectable */ } }
        }, SETTLE);
        return;
      }
      if (ev.target.dataset.weight) {
        const w = draft();
        w[ev.target.dataset.weight] = Number(ev.target.value);
        // Redrawing on every pixel of a drag would lose the pointer, so only the
        // two numbers that have to keep up are written directly.
        const label = ev.target.previousElementSibling?.querySelector('b');
        if (label) label.textContent = String(w[ev.target.dataset.weight]);
        ev.target.setAttribute('aria-valuetext', `${w[ev.target.dataset.weight]} points`);
      }
    });

    $('menu-toggle').addEventListener('click', () => {
      const panel = $('menu-panel');
      const open = panel.hidden;
      panel.hidden = !open;
      $('menu-toggle').setAttribute('aria-expanded', String(open));
      $('menu-toggle').querySelector('use').setAttribute('href', open ? '#i-close' : '#i-menu');
    });

    // Google's window is opened from inside the click, and a browser only allows
    // that from a gesture — a click that first waits for a script to download is
    // a click the popup blocker eats. `pointerdown` fires before it and is still
    // the reader reaching for the button, so nothing is fetched for anyone who
    // never does. Signed in, the button signs out and needs none of this.
    const warmAuth = () => { if (!signedInNow()) sync.warm().catch(() => {}); };
    for (const el of [$('auth'), $('firstrun-signin'), ...$$('[data-auth]')]) {
      el.addEventListener('pointerdown', warmAuth, { passive: true });
    }
    $('auth').addEventListener('click', doAuth);
    for (const el of $$('[data-auth]')) el.addEventListener('click', doAuth);
    $('scrim').addEventListener('click', closeDossier);
    window.addEventListener('scroll', queueMore, { passive: true });
    window.addEventListener('resize', queueMore, { passive: true });
    window.addEventListener('resize', () => bindLedeMore($('view-root')), { passive: true });

    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        if (!$('dossier').hidden) { closeDossier(); return; }
        if (state.openMenu) { state.openMenu = null; render(); return; }
        if (!$('menu-panel').hidden) { closeMenuPanel(); $('menu-toggle').focus(); }
        return;
      }
      // Focus stays inside the dossier while it is open. Tab wraps at both ends.
      if (ev.key === 'Tab' && !$('dossier').hidden) {
        const box = $('dossier');
        const focusable = $$('a[href], button:not([disabled]), input, [tabindex]:not([tabindex="-1"])', box)
          .filter((el) => el.offsetParent !== null);
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
        else if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
        else if (!box.contains(document.activeElement)) { ev.preventDefault(); first.focus(); }
      }
    });

    // Firebase takes a round trip to answer. A reader who never signed in loads
    // nothing at all: watch() returns immediately.
    // Whether this device already holds a subscription, asked once. It touches
    // no network and loads no SDK — the answer is in the browser's own service
    // worker registration — so it costs a reader who has never turned this on
    // nothing at all.
    push.current().then((sub) => { if (sub) { roundupOn = true; render(); } }).catch(() => {});

    sync.watch((u, { authoritative } = {}) => {
      user = u;
      if (!u && authoritative) { write(sync.RETURNING_KEY, false); rememberAccount(null); }
      else if (u) rememberAccount(u);
      showAuth({ failing: !u && !authoritative });
      if (u) { syncNow(); render(); }
    }, { returning: read(sync.RETURNING_KEY, false) === true });
  }

  // ------------------------------------------------------------ boot

  function skeleton() {
    $('view-root').innerHTML = `<div class="view">${Array.from({ length: 4 }, () => `
      <div class="skeleton"><div class="sk-cover"></div>
      <div><div class="sk line w40"></div><div class="sk line w90"></div><div class="sk line w70"></div></div></div>`).join('')}</div>`;
  }

  function failure(message, detail) {
    $('view-root').innerHTML = `<div class="panel panel-empty"><h2>${esc(message)}</h2><p>${detail}</p></div>`;
  }

  async function boot() {
    skeleton();
    let res;
    try {
      res = await fetch('data/feed.json', { cache: 'no-cache' });
    } catch {
      failure('The books didn’t load', 'Check your connection, then reload the page.');
      return;
    }
    if (!res.ok) { failure('The books didn’t load', 'Reload the page in a moment.'); return; }
    FEED = await res.json();
    if (!FEED.books?.length) { failure('The books didn’t load', 'Reload the page in a moment.'); return; }

    // Is this copy of the app the one that was published?
    //
    // index.html is the entry point, so it cannot carry a version stamp of its
    // own, and GitHub Pages serves it with max-age=600 and gives no way to
    // change that. An installed web app has no reload gesture either — swiping
    // it away closes the window and leaves the cache where it was — so a reader
    // can be left running an old build with no way to escape it. That is exactly
    // what happened, twice in one evening.
    //
    // feed.json is fetched with `cache: 'no-cache'`, so it is the one file that
    // is always current, and the publish stamps the build's version into it.
    // A mismatch means the HTML this page came from is stale, and the fix is one
    // reload at a URL the cache has never seen.
    //
    // Guarded by the session so a version that somehow never matches reloads
    // once and then gives up, rather than spinning.
    const mine = new URL(import.meta.url).searchParams.get('v');
    if (FEED.assetVersion && mine && FEED.assetVersion !== mine) {
      const already = sessionStorage.getItem('litfeed:freshenedTo');
      if (already !== FEED.assetVersion) {
        try { sessionStorage.setItem('litfeed:freshenedTo', FEED.assetVersion); } catch { /* private mode */ }
        location.replace(`${location.pathname}?v=${encodeURIComponent(FEED.assetVersion)}`);
        return;
      }
    }

    loadPrefs();
    loadOverrides();
    openVisit();
    retune();

    // The status card asserts a profile version and a recommend threshold. Both
    // are true of the build and neither is true of a reader who has not answered
    // anything, so before there is a profile it reports the archive instead —
    // which is the thing that does exist.
    setStatusCard();
    $('rebuilt-line').textContent = rebuiltPhrase(FEED.builtAt);

    bindGlobal();
    showAuth();
    render();

    // The entry the visit starts on. Without it the first back gesture reads a
    // null state and there is nothing to restore to.
    try { history.replaceState(historyState(), ''); } catch { /* not served over http */ }
    window.addEventListener('popstate', (ev) => {
      // Both directions land here, and neither may push: the browser has already
      // moved the pointer, and pushing on top of it would make forward
      // unreachable and back a loop.
      const to = ev.state || { view: 'foryou', dossier: null };
      if (to.dossier) {
        if (dossierOpenId() !== to.dossier) {
          if (to.view && to.view !== state.view) applyView(to.view);
          openDossier(to.dossier, { push: false });
        }
        return;
      }
      if (!$('dossier').hidden) shutDossier();
      if (to.view && to.view !== state.view) applyView(to.view);
    });

    // Read before bindOnboarding, which writes this key: the reminder is for the
    // visit after the one that spent the prompt, not for the same one.
    promptSpentBefore = read(FIRSTRUN_KEY, false) === true;
    bindOnboarding();
  }

  boot();
})();
