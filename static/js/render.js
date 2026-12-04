/* LocalMD shared library: HackMD-flavoured markdown rendering + small DOM/API helpers. */
(function () {
  'use strict';
  const L = window.MDLib;
  // 站台可能掛在虛擬目錄下（例如 /localmd）。筆記內容一律儲存不含前綴的 /uploads/…、/n/… ，
  // 顯示時才補上前綴，所以資料在「根目錄站台」與「虛擬目錄站台」之間可以直接搬移。
  const baseMeta = document.querySelector('meta[name="base-path"]');
  const BASE = ((baseMeta && baseMeta.content) || '').replace(/\/+$/, '');
  const url = (path) => BASE + path;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ------------------------------------------------------------ markdown-it setup
  const md = L.markdownit({ html: true, breaks: true, linkify: true, typographer: false });
  md.use(L.sub).use(L.sup).use(L.ins).use(L.mark).use(L.footnote).use(L.deflist).use(L.abbr)
    .use(L.emoji).use(L.taskLists, { enabled: false })
    .use(L.texmath, { engine: L.katex, delimiters: 'dollars', katexOptions: { throwOnError: false, output: 'html' } });

  // :::info / :::success / :::warning / :::danger
  ['success', 'info', 'warning', 'danger'].forEach((name) => {
    md.use(L.container, name, {
      render: (tokens, idx) => (tokens[idx].nesting === 1 ? `<div class="alert alert-${name}">\n` : '</div>\n'),
    });
  });
  // :::spoiler 標題  -> <details>
  md.use(L.container, 'spoiler', {
    validate: (params) => /^spoiler(\s|$)/.test(params.trim()),
    render: (tokens, idx) => {
      if (tokens[idx].nesting !== 1) return '</details>\n';
      let title = tokens[idx].info.trim().replace(/^spoiler\s*/, '');
      const open = /\{\s*state\s*=\s*"?open"?\s*\}/.test(title);
      title = title.replace(/\{[^}]*\}/g, '').trim();
      return `<details class="spoiler"${open ? ' open' : ''}><summary>${md.renderInline(title || '點擊展開')}</summary>\n`;
    },
  });

  // ```lang=101!  -> highlighted code with optional line numbers / wrapping; diagrams become placeholders
  const DIAGRAMS = { mermaid: 'mermaid', graphviz: 'graphviz', dot: 'graphviz' };
  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    const m = /^([^\s=!]*)(=(\d*)\+?)?(!)?/.exec((token.info || '').trim()) || [];
    const lang = (m[1] || '').toLowerCase();
    const lineno = m[2] !== undefined;
    const start = m[3] ? parseInt(m[3], 10) : 1;
    const wrap = !!m[4] && !lineno;
    const code = token.content.replace(/\n$/, '');
    if (DIAGRAMS[lang]) return `<div class="diagram" data-kind="${DIAGRAMS[lang]}">${esc(code)}</div>\n`;
    if (lang === 'csvpreview') {  // ```csvpreview {header="true"}
      const header = /header\s*=\s*"?true/i.test(token.info);
      const rows = code.split('\n').filter((l) => l.trim()).map((l) =>
        (l.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).slice(0, -1).map((c) => c.replace(/,$/, '').trim().replace(/^"(.*)"$/, '$1').replace(/""/g, '"')));
      const cells = (r, tag) => '<tr>' + r.map((c) => `<${tag}>${esc(c)}</${tag}>`).join('') + '</tr>';
      return '<table>' + (header && rows.length ? `<thead>${cells(rows[0], 'th')}</thead>` : '') +
        `<tbody>${rows.slice(header ? 1 : 0).map((r) => cells(r, 'td')).join('')}</tbody></table>\n`;
    }
    let html;
    try {
      html = lang && L.hljs.getLanguage(lang) ? L.hljs.highlight(code, { language: lang, ignoreIllegals: true }).value : esc(code);
    } catch (e) { html = esc(code); }
    let gutter = '';
    if (lineno) {
      const n = code.split('\n').length;
      const nums = [];
      for (let i = 0; i < n; i++) nums.push(start + i);
      gutter = `<span class="gutter" aria-hidden="true">${nums.join('\n')}</span>`;
    }
    const label = lang ? `<span class="code-lang">${esc(lang)}</span>` : '';
    return `<pre class="code${wrap ? ' wrap' : ''}${lineno ? ' numbered' : ''}">${label}${gutter}<code class="hljs">${html}</code></pre>\n`;
  };

  // ![alt](url =300x200)  HackMD image size syntax
  md.inline.ruler.before('image', 'image_sized', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x21 || state.src.charCodeAt(state.pos + 1) !== 0x5B) return false;
    const m = /^!\[([^\]]*)\]\(\s*<?([^\s>)]+)>?(?:\s+"([^"]*)")?\s+=(\d*%?)x(\d*%?)\s*\)/.exec(state.src.slice(state.pos));
    if (!m || !md.validateLink(m[2])) return false;
    if (!silent) {
      const t = state.push('image_sized', 'img', 0);
      t.meta = { alt: m[1], src: m[2], title: m[3], w: m[4], h: m[5] };
    }
    state.pos += m[0].length;
    return true;
  });
  md.renderer.rules.image_sized = (tokens, idx) => {
    const a = tokens[idx].meta;
    return `<img src="${esc(md.normalizeLink(a.src))}" alt="${esc(a.alt)}"${a.title ? ` title="${esc(a.title)}"` : ''}` +
      `${a.w ? ` width="${esc(a.w)}"` : ''}${a.h ? ` height="${esc(a.h)}"` : ''}>`;
  };

  // {%youtube id %} and friends
  const frame = (src, cls) => `<span class="embed ${cls || 'ratio'}"><iframe src="${esc(src)}" allowfullscreen></iframe></span>`;
  const link = (url, text) => `<a href="${esc(url)}" class="embed-link">${esc(text)}</a>`;
  const EMBEDS = {
    youtube: (a) => frame('https://www.youtube.com/embed/' + encodeURIComponent(a.replace(/^.*(?:v=|youtu\.be\/|embed\/)/, '').split(/[&?]/)[0])),
    vimeo: (a) => frame('https://player.vimeo.com/video/' + encodeURIComponent(a.replace(/^.*\//, ''))),
    pdf: (a) => (/^(https:\/\/|\/uploads\/)/.test(a) ? frame(a, 'pdf') : link(a, 'PDF: ' + a)),
    gist: (a) => link('https://gist.github.com/' + a, 'Gist: ' + a),
    slideshare: (a) => link('https://www.slideshare.net/' + a, 'SlideShare: ' + a),
    speakerdeck: (a) => link('https://speakerdeck.com/' + a, 'Speaker Deck: ' + a),
    figma: (a) => (/^https:\/\//.test(a) ? frame('https://www.figma.com/embed?embed_host=localmd&url=' + encodeURIComponent(a)) : ''),
    // {%preview 網址 %}：HackMD 的連結預覽卡片，這裡顯示成一個連結區塊
    // 標題與摘要由伺服器在儲存時抓取並快取，enhance() 再填進卡片；抓不到時標題就顯示網址
    preview: (a) => (/^https?:\/\//i.test(a)
      ? `<a href="${esc(a)}" class="embed-link embed-preview"><span class="pv-title">${esc(a)}</span><span class="pv-desc"></span><span class="pv-url">${esc(a)}</span></a>`
      : esc(a)),
    // {%hackmd 筆記ID %} 在 HackMD 多半用來套用樣式筆記；這裡顯示成連結，閱讀頁會把它隱藏
    hackmd: (a) => link('https://hackmd.io/' + a.replace(/^https?:\/\/hackmd\.io\//, ''), '筆記: ' + a).replace('class="embed-link"', 'class="embed-link embed-hackmd"'),
  };
  md.inline.ruler.push('embed', (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x7B || state.src.charCodeAt(state.pos + 1) !== 0x25) return false;
    const m = /^\{%\s*(\w+)\s+([^%}]+?)\s*%\}/.exec(state.src.slice(state.pos));
    if (!m || !EMBEDS[m[1]]) return false;
    if (!silent) state.push('embed', '', 0).meta = { kind: m[1], arg: m[2] };
    state.pos += m[0].length;
    return true;
  });
  md.renderer.rules.embed = (tokens, idx) => EMBEDS[tokens[idx].meta.kind](tokens[idx].meta.arg);

  // ------------------------------------------------------------ sanitizing
  const purify = L.DOMPurify;
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'IFRAME') {
      const src = node.getAttribute('src') || '';
      if (!/^https:\/\//i.test(src) && !/^\/uploads\//.test(src)) { node.remove(); return; }
      node.setAttribute('loading', 'lazy');
      node.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
      if (/^https:/i.test(src)) node.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups allow-presentation allow-forms');
    }
    if (node.tagName === 'INPUT' && node.getAttribute('type') !== 'checkbox') node.remove();
    if (node.tagName === 'A' && node.getAttribute('target') === '_blank') node.setAttribute('rel', 'noopener noreferrer');
    if (BASE && node.getAttribute) {  // uploaded files live under the site's base path
      ['src', 'href', 'poster'].forEach((attr) => {
        const v = node.getAttribute(attr);
        if (v && /^\/uploads\//.test(v)) node.setAttribute(attr, BASE + v);
      });
    }
  });
  const PURIFY_CFG = {
    ADD_TAGS: ['iframe'],
    ADD_ATTR: ['allowfullscreen', 'frameborder', 'allow', 'target', 'data-kind'],
    FORBID_TAGS: ['form', 'textarea', 'select', 'button', 'base', 'meta', 'link'],
    FORBID_ATTR: ['name'],
  };

  function splitFrontMatter(src) {
    const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(src);
    if (!m) return { meta: {}, body: src, offset: 0 };
    const meta = {};
    m[1].split(/\r?\n/).forEach((line) => {
      const kv = /^([\w-]+):\s*(.*)$/.exec(line);
      if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
    });
    return { meta, body: src.slice(m[0].length) };
  }

  function render(src) {
    const { meta, body } = splitFrontMatter(src || '');
    md.set({ breaks: meta.breaks !== 'false' });
    return { html: purify.sanitize(md.render(body), PURIFY_CFG), meta };
  }

  // ------------------------------------------------------------ post-processing
  const loaded = {};
  function loadScript(src) {
    if (!loaded[src]) {
      loaded[src] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('無法載入 ' + src));
        document.head.appendChild(s);
      });
    }
    return loaded[src];
  }

  let diagramSeq = 0;
  async function renderDiagrams(root) {
    const nodes = Array.from(root.querySelectorAll('.diagram:not(.done)'));
    if (!nodes.length) return;
    const dark = document.documentElement.dataset.theme === 'dark';
    for (const el of nodes) {
      const code = el.textContent;
      el.classList.add('done');
      try {
        if (el.dataset.kind === 'mermaid') {
          await loadScript(url('/static/vendor/mermaid.min.js'));
          window.mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default' });
          const out = await window.mermaid.render('mmd-' + (++diagramSeq), code);
          el.innerHTML = out.svg;
        } else {
          await loadScript(url('/static/vendor/viz-global.js'));
          const viz = await window.Viz.instance();
          el.textContent = '';
          el.appendChild(viz.renderSVGElement(code));
        }
      } catch (e) {
        el.innerHTML = `<pre class="diagram-error">${esc(el.dataset.kind)} 圖表語法錯誤：${esc(e.message || e)}\n\n${esc(code)}</pre>`;
        document.querySelectorAll('body > [id^="dmmd-"], body > [id^="mmd-"]').forEach((n) => n.remove());
      }
    }
  }

  function slugify(text, used) {
    let base = text.trim().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}\-_]/gu, '') || 'section';
    let id = base, i = 1;
    while (used.has(id)) id = base + '-' + (i++);
    used.add(id);
    return id;
  }

  function buildToc(toc, maxLevel) {
    const ul = document.createElement('ul');
    ul.className = 'toc-list';
    const items = toc.filter((t) => t.level <= (maxLevel || 3));
    const min = items.reduce((a, t) => Math.min(a, t.level), 6);
    items.forEach((t) => {
      const li = document.createElement('li');
      li.className = 'toc-l' + (t.level - min + 1);
      const a = document.createElement('a');
      a.href = '#' + encodeURIComponent(t.id);
      a.textContent = t.text;
      a.dataset.target = t.id;
      li.appendChild(a);
      ul.appendChild(li);
    });
    return ul;
  }

  /**
   * enhance(root, ctx): wire up a freshly rendered note.
   * ctx.linkmap  { hackmdUrl: noteId }   links to imported HackMD notes are redirected to local copies
   * ctx.hrefFor(id) -> url               where an internal note link should point
   * returns the heading list [{level,text,id}]
   */
  function enhance(root, ctx) {
    ctx = ctx || {};
    const used = new Set();
    const toc = [];
    root.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach((hEl) => {
      if (/^tags:/i.test(hEl.textContent.trim())) { hEl.classList.add('tags-line'); return; }
      // a "[!Note] 標題" line turned into a heading by a following "---": it is a callout title, not a section
      if (/^\s*\[!(note|tip|important|warning|caution)\]/i.test(hEl.textContent) && hEl.parentElement.tagName === 'BLOCKQUOTE' &&
          hEl === hEl.parentElement.firstElementChild) return;
      hEl.id = slugify(hEl.textContent, used);
      toc.push({ level: +hEl.tagName[1], text: hEl.textContent.trim(), id: hEl.id });
    });

    root.querySelectorAll('p').forEach((p) => {
      if (/^\[toc\]$/i.test(p.textContent.trim())) {
        const nav = document.createElement('nav');
        nav.className = 'toc-inline';
        nav.appendChild(buildToc(toc, 6));
        p.replaceWith(nav);
      }
    });

    // > [!Note] 自訂標題   (GitHub / HackMD 的提示區塊：Note、Tip、Important、Warning、Caution)
    const CALLOUT_LABEL = { note: '備註', tip: '提示', important: '重要', warning: '警告', caution: '注意' };
    root.querySelectorAll('blockquote').forEach((bq) => {
      const p = bq.firstElementChild;
      // 標題下一行若是 "---"，Markdown 會把標題行變成 <h2>（setext 標題），所以標題元素也要接受
      const first = p && /^(P|H[1-6])$/.test(p.tagName) ? p.firstChild : null;
      if (!first || first.nodeType !== 3) return;
      const ruled = p.tagName === 'H2';
      const m = /^\s*\[!(note|tip|important|warning|caution)\][ \t]*/i.exec(first.nodeValue);
      if (!m) return;
      const type = m[1].toLowerCase();
      first.nodeValue = first.nodeValue.slice(m[0].length);
      // everything up to the first line break is the title; the rest of the paragraph is body text
      const title = document.createElement('p');
      title.className = 'callout-title';
      while (p.firstChild) {
        const node = p.firstChild;
        if (node.nodeName === 'BR') { node.remove(); break; }
        if (node.nodeType === 3 && node.nodeValue.includes('\n')) {
          const i = node.nodeValue.indexOf('\n');
          title.appendChild(document.createTextNode(node.nodeValue.slice(0, i)));
          node.nodeValue = node.nodeValue.slice(i + 1);
          break;
        }
        title.appendChild(node);
      }
      if (!title.textContent.trim()) title.textContent = CALLOUT_LABEL[type];
      if (!p.textContent.trim() && !p.children.length) p.remove();
      const box = document.createElement('div');
      box.className = 'callout callout-' + type;
      box.appendChild(title);
      if (ruled) box.appendChild(document.createElement('hr'));
      while (bq.firstChild) box.appendChild(bq.firstChild);
      bq.replaceWith(box);
    });

    // blockquote tags: [name=小明] [time=2026/01/01] [color=#907bf7]
    root.querySelectorAll('blockquote').forEach((bq) => {
      const walker = document.createTreeWalker(bq, NodeFilter.SHOW_TEXT);
      const texts = [];
      while (walker.nextNode()) texts.push(walker.currentNode);
      texts.forEach((node) => {
        if (!/\[(name|time|color)=[^\]]+\]/.test(node.nodeValue) || node.parentElement.closest('code,pre')) return;
        const frag = document.createDocumentFragment();
        node.nodeValue.split(/(\[(?:name|time|color)=[^\]]+\])/).forEach((part) => {
          const m = /^\[(name|time|color)=([^\]]+)\]$/.exec(part);
          if (!m) { if (part) frag.appendChild(document.createTextNode(part)); return; }
          if (m[1] === 'color') {
            if (/^#[0-9a-f]{3,8}$|^[a-z]+$/i.test(m[2].trim())) node.parentElement.closest('blockquote').style.borderLeftColor = m[2].trim();
            return;
          }
          const span = document.createElement('span');
          span.className = 'bq-tag bq-' + m[1];
          span.textContent = (m[1] === 'name' ? '👤 ' : '🕒 ') + m[2];
          frag.appendChild(span);
        });
        node.replaceWith(frag);
      });
    });

    // {%preview 網址 %} 卡片：填入伺服器快取的網頁標題與摘要
    root.querySelectorAll('a.embed-preview').forEach((a) => {
      const info = ctx.previews && ctx.previews[a.getAttribute('href')];
      if (!info || !a.querySelector('.pv-title')) return;
      a.querySelector('.pv-title').textContent = info.title;
      a.querySelector('.pv-desc').textContent = info.description || '';
    });

    root.querySelectorAll('a[href]').forEach((a) => {
      const raw = a.getAttribute('href');
      if (raw.startsWith('#')) {  // in-page anchor (also fixes footnote links after id stripping)
        a.dataset.target = decodeURIComponent(raw.slice(1));
        return;
      }
      let id = null;
      try {
        const u = new URL(raw, location.href);
        const path = BASE && u.pathname.startsWith(BASE + '/') ? u.pathname.slice(BASE.length) : u.pathname;
        const m = u.origin === location.origin && /^\/(?:n|v|b)\/([A-Za-z0-9]{12})$/.exec(path);
        if (m) id = m[1];
      } catch (e) { /* not a URL */ }
      if (!id && ctx.linkmap) {
        let dec = raw;
        try { dec = decodeURI(raw); } catch (e) { /* keep raw */ }
        id = ctx.linkmap[raw] || ctx.linkmap[dec] || null;
      }
      // 「本站網址/代號」「hackmd.io/@帳號/代號」或只寫「代號」：用最後一段路徑比對筆記代號
      let sameSite = false, lastSeg = '';
      if (!id) {
        try {
          const u = new URL(raw, location.href);
          const host = (hn) => hn.replace(/^www\./i, '').toLowerCase();
          sameSite = /^https?:$/.test(u.protocol) && host(u.hostname) === host(location.hostname);
          lastSeg = decodeURIComponent(u.pathname.replace(/\/+$/, '').split('/').pop() || '');
          if (ctx.aliasmap && lastSeg && (sameSite || /(^|\.)hackmd\.io$/i.test(u.hostname)) &&
              Object.prototype.hasOwnProperty.call(ctx.aliasmap, lastSeg)) id = ctx.aliasmap[lastSeg];
        } catch (e) { /* not a URL */ }
      }
      if (id) {
        a.dataset.note = id;
        a.href = ctx.hrefFor ? ctx.hrefFor(id) : url('/n/' + id);
      } else if (/^https?:/i.test(raw)) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      }
      // 編輯預覽時標出「還沒對應到本機筆記」的連結，方便補上代號
      const looksLikeNote = /^https?:\/\/hackmd\.io\//i.test(raw) || /^\/n\//.test(raw) ||
        (sameSite && lastSeg && !/\.[a-z0-9]{2,5}$/i.test(lastSeg) && !/^(\/uploads\/|\/static\/|#)/.test(raw) &&
         !/\/(uploads|static|api|s)\//.test(raw));
      if (!id && ctx.markUnmapped && looksLikeNote) {
        a.classList.add('link-unmapped');
        a.title = '尚未對應到本機筆記：請在目標筆記設定相同的代號';
      }
    });

    root.querySelectorAll('pre.code').forEach((pre) => {
      const btn = document.createElement('span');
      btn.className = 'copy-btn';
      btn.setAttribute('role', 'button');
      btn.tabIndex = 0;
      btn.textContent = '複製';
      btn.addEventListener('click', () => {
        copyText(pre.querySelector('code').textContent).then(() => {
          btn.textContent = '已複製';
          setTimeout(() => { btn.textContent = '複製'; }, 1500);
        });
      });
      pre.appendChild(btn);
    });

    root.querySelectorAll('img').forEach((img) => { img.loading = 'lazy'; });
    root.querySelectorAll('table').forEach((t) => {
      if (t.parentElement.classList.contains('table-wrap')) return;
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      t.replaceWith(wrap);
      wrap.appendChild(t);
    });
    renderDiagrams(root);
    return toc;
  }

  // ------------------------------------------------------------ helpers
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } finally { ta.remove(); }
    return Promise.resolve();
  }

  async function api(method, url, body) {
    const opt = { method, headers: { 'X-Requested-With': 'LocalMD' }, credentials: 'same-origin' };
    if (body instanceof FormData) opt.body = body;
    else if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    const res = await fetch(BASE + url, opt);
    let data = null;
    try { data = await res.json(); } catch (e) { /* non-JSON response */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || `伺服器錯誤 (${res.status})`);
      err.status = res.status; err.data = data;
      throw err;
    }
    return data;
  }

  // h('div.cls', {onclick, ...attrs}, child, ...)
  function h(spec, props, ...children) {
    const [tag, ...classes] = spec.split('.');
    const el = document.createElement(tag || 'div');
    if (classes.length) el.className = classes.join(' ');
    Object.entries(props || {}).forEach(([k, v]) => {
      if (v === null || v === undefined || v === false) return;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k in el && k !== 'list') el[k] = v;
      else el.setAttribute(k, v);
    });
    children.flat().forEach((c) => { if (c !== null && c !== undefined && c !== false) el.append(c); });
    return el;
  }

  // 標籤列：tags 來自 YAML 前置資料的 tags: 或「###### tags: `a` `b`」那一行
  function tagChips(tags, onClick) {
    if (!tags || !tags.length) return null;
    return h('div.note-tags', { 'aria-label': '標籤' }, tags.map((t) => (onClick
      ? h('button.tag', { type: 'button', title: '搜尋這個標籤', onclick: () => onClick(t) }, '# ' + t)
      : h('span.tag', {}, '# ' + t))));
  }

  function fmtDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function toggleTheme() {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('localmd-theme', next); } catch (e) { /* storage blocked */ }
    document.dispatchEvent(new CustomEvent('themechange', { detail: next }));
  }

  // Smooth in-page anchor navigation that works inside any scroll container.
  document.addEventListener('click', (ev) => {
    const a = ev.target.closest && ev.target.closest('a[data-target]');
    if (!a) return;
    const target = document.getElementById(a.dataset.target);
    if (target) { ev.preventDefault(); target.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  });

  window.LocalMD = { render, enhance, buildToc, api, h, esc, fmtDate, copyText, toggleTheme, BASE, url, tagChips };
})();
