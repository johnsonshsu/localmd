/* 瀏覽模式 / 書本模式 (owner pages /v/ /b/ and shared pages /s/) */
(function () {
  'use strict';
  const { render, enhance, buildToc, api, h, toggleTheme, BASE, url } = window.LocalMD;
  const cfg = JSON.parse(document.getElementById('cfg').textContent);
  const $ = (id) => document.getElementById(id);
  const content = $('content'), tocSide = $('toc-side'), bookSide = $('book-side'), chapterNav = $('chapter-nav');
  const isBook = cfg.mode === 'book';
  let root = null;        // the note this page was opened with (the book itself in book mode)
  let allowed = null;     // ids loadable as chapters

  const noteUrl = (id) => {
    if (cfg.share) return id && root && id !== root.id ? `/api/share/${cfg.share}/note/${id}` : `/api/share/${cfg.share}`;
    return `/api/notes/${id || cfg.noteId}`;
  };
  const hrefFor = (id) => {
    if (isBook && allowed && allowed.has(id)) return '?p=' + id;
    return url(cfg.owner ? '/v/' + id : '/n/' + id);
  };

  function topbar(title) {
    // 訪客可能是從 /v/代號 或 /s/亂碼 進來的：留在原本的網址
    const viewHref = cfg.share ? location.pathname : url('/v/' + cfg.noteId);
    $('topbar').replaceChildren(...[
      h('button.icon-btn.btn-left', { title: '收合／展開左側選單', 'aria-label': '收合或展開左側選單', onclick: () => toggleSide('left') }, '☰'),
      h('a.brand', { href: cfg.owner ? url('/') : viewHref, title: 'LocalMD' }, h('span.brand-mark', {}, 'M↓')),
      h('div.note-title', {}, title || ''),
      // 閱讀頁是純閱讀介面：不放「編輯」與「列印／另存 PDF」。擁有者要編輯請回管理介面（點左上角圖示）。
      h('button.btn.btn-edit', { title: '編輯目前這篇文章（需要管理密碼）', onclick: editCurrent }, '編輯文章'),
      isBook ? h('button.icon-btn.btn-right', { title: '收合／展開右側本頁目錄', 'aria-label': '收合或展開右側本頁目錄', onclick: () => toggleSide('right') }, '≣') : null,
      h('button.icon-btn', { title: '切換深色／淺色', onclick: toggleTheme }, '◐'),
    ].filter(Boolean));
  }

  // ---- 「編輯文章」：驗證管理密碼後，直接進編輯器編輯「目前正在看的這一篇」，改完按「完成並返回」回到這一頁 ----
  let currentId = null;   // the note shown in the content pane (the chapter in book mode)

  function goEdit() {
    try { sessionStorage.setItem('localmd-return', JSON.stringify({ noteId: currentId, url: location.href })); } catch (e) { /* storage blocked */ }
    location.href = url('/#/n/' + currentId);
  }

  async function editCurrent() {
    if (!currentId) return;
    try {            // already signed in as the owner (in this browser)? then no password is needed
      await api('GET', '/api/notes/' + currentId);
      return goEdit();
    } catch (e) { if (e.status !== 401) { window.alert(e.message); return; } }

    const input = h('input', { type: 'password', autocomplete: 'current-password', placeholder: '管理密碼', required: true });
    const error = h('p.form-error', { hidden: true });
    const close = () => { back.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (ev) => { if (ev.key === 'Escape') close(); };
    const form = h('form.form', {
      onsubmit: async (ev) => {
        ev.preventDefault();
        try {
          await api('POST', '/api/login', { password: input.value });
          goEdit();
        } catch (e) { error.textContent = e.message; error.hidden = false; input.select(); }
      },
    },
      h('p.muted', {}, '輸入管理密碼後即可編輯目前這篇文章。編輯完按「完成並返回」會回到這一頁。'),
      error,
      h('label', {}, '管理密碼', input),
      h('div.form-actions', {},
        h('button.btn', { type: 'button', onclick: close }, '取消'),
        h('button.btn.primary', { type: 'submit' }, '開始編輯')));
    const back = h('div.modal-back', { onmousedown: (ev) => { if (ev.target === back) close(); } },
      h('div.modal', { role: 'dialog', 'aria-modal': 'true' },
        h('div.modal-head', {}, h('h2', {}, '編輯文章'), h('button.icon-btn', { onclick: close, title: '關閉' }, '✕')),
        h('div.modal-body', {}, form)));
    document.body.append(back);
    document.addEventListener('keydown', onKey);
    input.focus();
  }

  // 左右選單的收合狀態（記在這台瀏覽器裡，重新整理後維持）。窄螢幕的左側選單是滑出的抽屜，不走這裡
  const sidePref = (which) => { try { return localStorage.getItem('localmd-' + which + '-collapsed') === '1'; } catch (e) { return false; } };
  ['left', 'right'].forEach((which) => document.body.classList.toggle(which + '-collapsed', sidePref(which)));
  function toggleSide(which) {
    if (which === 'left' && window.matchMedia('(max-width: 900px)').matches) {
      document.body.classList.toggle('side-open');
      return;
    }
    const collapsed = document.body.classList.toggle(which + '-collapsed');
    try { localStorage.setItem('localmd-' + which + '-collapsed', collapsed ? '1' : '0'); } catch (e) { /* storage blocked */ }
  }

  let lastMeta = {};   // YAML front matter of the note rendered most recently
  function showNote(note, target, withTags) {
    const out = render(note.content);
    lastMeta = out.meta;
    target.innerHTML = out.html;
    const toc = enhance(target, { linkmap: note.linkmap, aliasmap: note.aliasmap, previews: note.previews, hrefFor });
    // 閱讀頁不顯示標籤：標籤只在管理介面用來搜尋、整理筆記
    return toc;
  }

  function showToc(toc) {
    tocSide.replaceChildren();
    document.body.classList.toggle('no-toc', toc.length < 2);
    if (toc.length < 2) return;
    tocSide.append(h('div.toc-title', {}, '本頁目錄'), buildToc(toc, 3));
  }

  function spy() {
    const links = Array.from(tocSide.querySelectorAll('a[data-target]'));
    let current = null;
    for (const a of links) {
      const el = document.getElementById(a.dataset.target);
      if (el && el.getBoundingClientRect().top < 120) current = a;
    }
    links.forEach((a) => a.classList.toggle('active', a === current));
  }
  window.addEventListener('scroll', () => requestAnimationFrame(spy), { passive: true });
  tocSide.addEventListener('click', (ev) => { if (ev.target.closest('a')) document.body.classList.remove('side-open'); });

  function fail(message) {
    content.replaceChildren(h('div.empty', {}, h('h2', {}, '無法顯示'), h('p.muted', {}, message)));
  }

  function askPassword(retry) {
    const input = h('input', { type: 'password', placeholder: '分享密碼', autocomplete: 'off', required: true });
    const error = h('p.form-error', { hidden: true });
    const form = h('form.pw-form', {
      onsubmit: async (ev) => {
        ev.preventDefault();
        try {
          await api('POST', `/api/share/${cfg.share}/unlock`, { password: input.value });
          location.reload();
        } catch (e) { error.textContent = e.message; error.hidden = false; input.select(); }
      },
    }, h('h2', {}, '🔒 這篇筆記受密碼保護'), h('p.muted', {}, '請輸入分享者提供的密碼。'), error, input,
      h('button.btn.primary', { type: 'submit' }, '開啟筆記'));
    content.replaceChildren(form);
    topbar('受保護的筆記');
    input.focus();
  }

  // ---------------------------------------------------------------- book mode
  let chapters = [];   // ordered note ids as they appear in the book's table of contents

  async function loadChapter(id, push) {
    try {
      const note = id === root.id ? root : await api('GET', noteUrl(id));
      const toc = showNote(note, content, true);
      currentId = note.id;
      showToc(toc);
      document.title = note.title + ' - ' + root.title;
      if (push) history.pushState({ p: id }, '', '?p=' + id);
      bookSide.querySelectorAll('a[data-note]').forEach((a) => a.classList.toggle('active', a.dataset.note === id));
      const active = bookSide.querySelector('a.active');
      if (active) {
        // 目前章節所在的分類若被收合，自動展開，讓讀者看得到自己在哪裡
        for (let g = active.closest('.bt-group.collapsed'); g; g = g.parentElement.closest('.bt-group.collapsed')) {
          g.classList.remove('collapsed');
          g.querySelector('.bt-head').setAttribute('aria-expanded', 'true');
        }
        active.scrollIntoView({ block: 'nearest' });
      }
      // 文章下方不放「上一篇／下一篇」：換章節一律從左側選單操作
      chapterNav.hidden = true;
      document.body.classList.remove('side-open');
      window.scrollTo(0, 0);
    } catch (e) { fail(e.message); }
  }

  function startBook() {
    bookSide.hidden = false;
    const inner = h('div.markdown-body.book-toc');
    bookSide.replaceChildren(inner);
    allowed = new Set(root.linked);
    showNote(root, inner);
    // 把目錄整理成可收合的樹狀選單：第一個標題是書名，其餘標題是分類（點擊可收合），
    // 標題底下的清單（文章連結）與更深的標題都收進該分類裡
    const storeKey = 'localmd-book-' + root.id;
    let collapsed = [];
    try { collapsed = JSON.parse(localStorage.getItem(storeKey) || '[]'); } catch (e) { /* storage blocked */ }
    const remember = () => {
      const keys = Array.from(inner.querySelectorAll('.bt-group.collapsed > .bt-head')).map((b) => b.dataset.key);
      try { localStorage.setItem(storeKey, JSON.stringify(keys)); } catch (e) { /* storage blocked */ }
    };
    const tree = document.createDocumentFragment();
    const stack = [{ level: 0, box: tree }];
    // 書名已經顯示在頁面最上方，目錄裡不再重複。
    // 有 YAML 前置資料的 title 時，內文的標題全部是分類；沒有時，第一列的標題就是書名（不列入目錄）
    const fmTitle = (lastMeta.title || '').trim();
    const kids = Array.from(inner.children).filter((el) => !el.classList.contains('tags-line') &&
      !(el.tagName === 'P' && el.children.length === 1 && el.firstElementChild.classList.contains('embed-hackmd') &&
        el.textContent.trim() === el.firstElementChild.textContent.trim()));
    kids.forEach((el, i) => {
      const isHead = /^H[1-6]$/.test(el.tagName);
      if (isHead && i === 0 && !fmTitle) return;   // the book's own title line
      if (!isHead) { stack[stack.length - 1].box.appendChild(el); return; }
      const level = +el.tagName[1];
      while (stack.length > 1 && stack[stack.length - 1].level >= level) stack.pop();
      const key = el.textContent.trim();
      const label = h('span.bt-label');
      label.append(...el.childNodes);
      const head = h('button.bt-head', { type: 'button', 'aria-expanded': 'true', dataset: { key } }, h('span.bt-chev'), label);
      const box = h('div.bt-children');
      const group = h('div.bt-group', {}, head, box);
      if (collapsed.includes(key)) { group.classList.add('collapsed'); head.setAttribute('aria-expanded', 'false'); }
      head.addEventListener('click', () => {
        head.setAttribute('aria-expanded', String(!group.classList.toggle('collapsed')));
        remember();
      });
      stack[stack.length - 1].box.appendChild(group);
      stack.push({ level, box });
    });
    inner.replaceChildren(tree);
    chapters = [];
    inner.querySelectorAll('a[data-note]').forEach((a) => {
      if (allowed.has(a.dataset.note) && !chapters.includes(a.dataset.note)) chapters.push(a.dataset.note);
    });
    document.addEventListener('click', (ev) => {
      const a = ev.target.closest && ev.target.closest('a[data-note]');
      if (!a || !allowed.has(a.dataset.note) || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.button) return;
      ev.preventDefault();
      loadChapter(a.dataset.note, true);
    });
    window.addEventListener('popstate', () => {
      const p = new URLSearchParams(location.search).get('p');
      loadChapter(p && allowed.has(p) ? p : chapters[0] || root.id, false);
    });
    const p = new URLSearchParams(location.search).get('p');
    if (!chapters.length) {
      content.replaceChildren(h('div.empty', {}, h('h2', {}, '這篇筆記還不是一本書'),
        h('p.muted', {}, '書本模式會把筆記中「連到其他筆記的連結」當成章節目錄。請在筆記裡加入其他筆記的連結，例如 [第一章](/n/筆記ID)，或在資料夾上使用「產生書本目錄」。')));
      return;
    }
    loadChapter(p && allowed.has(p) ? p : chapters[0], false);
  }

  // ---------------------------------------------------------------- start
  (async function start() {
    try {
      root = await api('GET', noteUrl(null));
    } catch (e) {
      topbar('');
      if (e.status === 401 && e.data && e.data.need_password) return askPassword();
      if (e.status === 401) { location.href = url('/login?next=' + encodeURIComponent(location.pathname.slice(BASE.length))); return; }
      return fail(e.message);
    }
    topbar(root.title);
    document.title = root.title + ' - LocalMD';
    if (isBook) startBook();
    else { currentId = root.id; showToc(showNote(root, content, true)); spy(); }
  })();
})();
