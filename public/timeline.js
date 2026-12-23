// みんなのタイムライン: 末尾に近づいたら /api/timeline?before= で続きを自動読み込み（JSなしでも「もっと見る」リンクで動く）。
// DOMはtextContentで組み立て、HTML文字列は挿入しない。
(() => {
  'use strict';
  const list = document.getElementById('tl-list');
  const more = document.querySelector('.tl-more');
  const link = more && more.querySelector('.tl-next');
  if (!list || !more || !link) return;
  const status = more.querySelector('.tl-status');
  const KEY = 'atomiru:timeline:v1';
  const KEY_RE = /^(movie|tv):[1-9][0-9]{0,9}$/;
  const POSTER_RE = /^\/[A-Za-z0-9_-]{1,100}\.(?:jpg|jpeg|png|webp)$/;
  let nextBefore = Number(link.dataset.nextBefore);
  let loading = false;
  let failed = false;
  let manualOnly = false;
  const MAX_EMPTY = 4;
  let emptyScans = 0;
  let extra = [];
  const seen = new Set();
  for (const a of list.querySelectorAll('a.tl-card')) seen.add(a.getAttribute('href'));

  const pad = (n) => String(n).padStart(2, '0');
  const jst = (at) => {
    const d = new Date(at + 9 * 3600 * 1000);
    return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  };
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const valid = (i) =>
    i && typeof i === 'object' && typeof i.key === 'string' && KEY_RE.test(i.key) && i.key.startsWith(`${i.mediaType}:`) &&
    typeof i.title === 'string' && i.title.trim() !== '' && Number.isSafeInteger(i.at) && i.at > 0;

  function card(i) {
    const li = el('li', 'tl-item');
    const a = el('a', 'tl-card');
    a.href = `/timeline/${i.at}`;
    if (typeof i.posterPath === 'string' && POSTER_RE.test(i.posterPath)) {
      const img = el('img', 'tl-poster');
      img.src = `https://image.tmdb.org/t/p/w342${i.posterPath}`;
      img.alt = '';
      img.width = 342;
      img.height = 513;
      img.loading = 'lazy';
      a.append(img);
    } else {
      const ph = el('span', 'tl-poster tl-noposter');
      ph.setAttribute('aria-hidden', 'true');
      ph.append(el('span', null, 'NO IMAGE'));
      a.append(ph);
    }
    const body = el('span', 'tl-body');
    const t = el('time', 'tl-time', jst(i.at));
    t.dateTime = new Date(i.at).toISOString();
    body.append(t, el('span', 'tl-title', i.title.slice(0, 200)));
    const year = Number.isSafeInteger(i.year) && i.year > 1800 && i.year < 3000 ? `${i.year}年` : '';
    body.append(el('span', 'tl-meta', [i.mediaType === 'tv' ? 'ドラマ・番組' : '映画', year].filter(Boolean).join(' · ')));
    if (typeof i.overview === 'string' && i.overview) body.append(el('span', 'tl-overview', i.overview.slice(0, 2000)));
    const arrow = el('span', 'tl-arrow', '›');
    arrow.setAttribute('aria-hidden', 'true');
    a.append(body, arrow);
    li.append(a);
    return li;
  }

  function append(items) {
    let added = 0;
    for (const i of items) {
      if (!valid(i)) continue;
      const href = `/timeline/${i.at}`;
      if (seen.has(href)) continue;
      seen.add(href);
      list.append(card(i));
      added++;
    }
    return added;
  }

  function finish() {
    if (observer) observer.disconnect();
    more.replaceChildren(el('p', 'tl-end', 'ここまでがタイムラインのすべてです。'));
    more.querySelector('p').setAttribute('role', 'status');
  }

  function setNext(nb) {
    nextBefore = nb;
    link.href = `/timeline?before=${nb}`;
    link.dataset.nextBefore = String(nb);
    link.textContent = 'もっと見る';
  }

  function save() {
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ first: list.querySelector('a.tl-card')?.getAttribute('href') ?? '', extra, nextBefore, y: window.scrollY }));
    } catch {}
  }

  async function load() {
    if (loading || failed || !Number.isSafeInteger(nextBefore)) return;
    loading = true;
    const requested = nextBefore;
    if (status) status.textContent = '読み込み中…';
    let again = false;
    try {
      const res = await fetch(`/api/timeline?before=${requested}`, { headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      if (!data || !Array.isArray(data.items)) throw new Error('shape');
      const added = append(data.items);
      extra = extra.concat(data.items.filter(valid));
      const nb = data.nextBefore;
      if (status) status.textContent = '';
      // 進まない nextBefore は無限ループになるので打ち切る。
      // 表示できる作品が0件でも前へ進むなら自動で続ける。ただし0件ページが MAX_EMPTY 回続いたら手動の「もっと見る」だけにする。
      if (Number.isSafeInteger(nb) && nb > 0 && nb < requested) {
        setNext(nb);
        if (added > 0) {
          emptyScans = 0;
          document.querySelector('.tl-empty')?.remove();
        } else emptyScans++;
        manualOnly = emptyScans >= MAX_EMPTY;
        if (manualOnly && status) status.textContent = 'この範囲には表示できる作品がありませんでした。';
        // 番兵がまだ見えていれば、再observeで初回コールバックを受けて続きを読む。
        again = !manualOnly;
      } else {
        nextBefore = null;
        finish();
      }
      save();
    } catch {
      failed = true;
      if (status) status.textContent = '続きを読み込めませんでした。';
      link.textContent = '再読み込みする';
    } finally {
      loading = false;
    }
    if (again && observer && nextBefore != null) {
      observer.unobserve(more);
      observer.observe(more);
    }
  }

  link.addEventListener('click', (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    failed = false;
    manualOnly = false;
    emptyScans = 0;
    load();
  });

  // 戻るボタンで追加分とスクロール位置を復元する（初回ページの先頭が同じときだけ）。
  try {
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
    const nav = performance.getEntriesByType?.('navigation')?.[0];
    const saved = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    const first = list.querySelector('a.tl-card')?.getAttribute('href') ?? '';
    if (nav && nav.type === 'back_forward' && saved && saved.first === first && Array.isArray(saved.extra) && !location.search) {
      append(saved.extra);
      extra = saved.extra.filter(valid);
      if (Number.isSafeInteger(saved.nextBefore)) setNext(saved.nextBefore);
      else {
        nextBefore = null;
        finish();
      }
      if (Number.isFinite(saved.y)) requestAnimationFrame(() => window.scrollTo(0, saved.y));
    } else if (!location.search) {
      sessionStorage.removeItem(KEY);
    }
  } catch {}
  let t = 0;
  window.addEventListener('scroll', () => {
    clearTimeout(t);
    t = setTimeout(save, 150);
  }, { passive: true });
  window.addEventListener('pagehide', save);

  var observer = 'IntersectionObserver' in window && nextBefore != null
    ? new IntersectionObserver((entries) => {
        if (!manualOnly && entries.some((e) => e.isIntersecting)) load();
      }, { rootMargin: '600px 0px' })
    : null;
  if (observer) observer.observe(more);
})();
