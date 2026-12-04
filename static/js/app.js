/* LocalMD 管理介面：資料夾樹、編輯器、分享、匯入、版本紀錄、垃圾桶 */
(function () {
  'use strict';
  const { render, enhance, api, h, fmtDate, copyText, toggleTheme, url } = window.LocalMD;
  const CM = window.CM;
  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem('localmd-' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('localmd-' + k, JSON.stringify(v)); } catch (e) { /* storage blocked */ } },
  };

  const state = {
    folders: [], notes: [], trash: 0,
    current: null,            // full payload of the open note
    dirty: false,
    mode: store.get('mode', window.innerWidth < 900 ? 'edit' : 'both'),
    expanded: new Set(store.get('expanded', [])),
    selFolder: null,          // where "new note" goes
    search: null,             // search results or null
  };

  // ================================================================ small UI kit
  function toast(msg, isError) {
    const el = h('div.toast' + (isError ? '.error' : ''), {}, msg);
    document.body.append(el);
    setTimeout(() => el.remove(), isError ? 5000 : 2500);
  }
  const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message, true); } };

  function modal(title, body, opts) {
    opts = opts || {};
    const close = () => { back.remove(); document.removeEventListener('keydown', onKey); if (opts.onClose) opts.onClose(); };
    const onKey = (ev) => { if (ev.key === 'Escape') close(); };
    const box = h('div.modal' + (opts.wide ? '.wide' : ''), { role: 'dialog', 'aria-modal': 'true' },
      h('div.modal-head', {}, h('h2', {}, title), h('button.icon-btn', { onclick: close, title: '關閉' }, '✕')),
      h('div.modal-body', {}, body));
    const back = h('div.modal-back', { onmousedown: (ev) => { if (ev.target === back) close(); } }, box);
    document.body.append(back);
    document.addEventListener('keydown', onKey);
    const first = box.querySelector('input:not([type=hidden]),textarea,select');
    if (first) first.focus();
    return { close, box };
  }

  function promptText(title, label, value) {
    return new Promise((resolve) => {
      let done = false;
      const input = h('input', { type: 'text', value: value || '', maxLength: 100, required: true });
      const form = h('form.form', {
        onsubmit: (ev) => { ev.preventDefault(); done = true; m.close(); resolve(input.value.trim() || null); },
      }, h('label', {}, label, input),
        h('div.form-actions', {}, h('button.btn', { type: 'button', onclick: () => m.close() }, '取消'),
          h('button.btn.primary', { type: 'submit' }, '確定')));
      const m = modal(title, form, { onClose: () => { if (!done) resolve(null); } });
      input.select();
    });
  }

  function confirmBox(title, message, okLabel, danger) {
    return new Promise((resolve) => {
      let done = false;
      const m = modal(title, h('div.form', {}, h('p', {}, message),
        h('div.form-actions', {}, h('button.btn', { onclick: () => m.close() }, '取消'),
          h('button.btn' + (danger ? '.danger' : '.primary'), { onclick: () => { done = true; m.close(); resolve(true); } }, okLabel || '確定'))),
      { onClose: () => { if (!done) resolve(false); } });
    });
  }

  function popMenu(anchor, items) {
    document.querySelectorAll('.menu').forEach((m) => m.remove());
    const menu = h('div.menu', { role: 'menu' }, items.filter(Boolean).map((it) => (it === '-' ? h('hr')
      : h('button' + (it.danger ? '.danger' : ''), { role: 'menuitem', onclick: () => { menu.remove(); it.run(); } }, it.label))));
    document.body.append(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.top = Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8) + 'px';
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    setTimeout(() => document.addEventListener('mousedown', function off(ev) {
      if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('mousedown', off); }
    }), 0);
  }

  function folderSelect(selected) {
    const sel = h('select', {}, h('option', { value: '' }, '（最上層，不放入資料夾）'));
    const walk = (parent, depth) => state.folders.filter((f) => f.parent_id === parent).forEach((f) => {
      sel.append(h('option', { value: f.id, selected: f.id === selected }, '　'.repeat(depth) + '📁 ' + f.name));
      walk(f.id, depth + 1);
    });
    walk(null, 0);
    return sel;
  }
  const selValue = (sel) => (sel.value === '' ? null : Number(sel.value));

  // ================================================================ tree
  async function loadTree() {
    const data = await api('GET', '/api/tree');
    state.folders = data.folders; state.notes = data.notes; state.trash = data.trash_count;
    state.hackmdUser = data.hackmd_user || '';   // remembered HackMD account, for importing by 代號 alone
    $('trash-count').textContent = state.trash ? `(${state.trash})` : '';
    renderTree();
    if ($('home').hidden === false) { if (search.q !== null) renderSearch(); else renderHome(); }
  }

  function noteRow(n, snippet) {
    const active = state.current && state.current.id === n.id;
    const badge = n.share_mode === 'password' ? '🔒' : n.share_mode === 'link' ? '🔗' : '';
    const row = h('a.row.note' + (active ? '.active' : ''), {
      href: '#/n/' + n.id, draggable: true, title: n.title + (n.alias ? `\n代號：${n.alias}` : ''),
      ondragstart: (ev) => ev.dataTransfer.setData('text/plain', 'note:' + n.id),
    }, h('span.ico', {}, '📄'), h('span.label', {}, n.title), badge ? h('span.badge', { title: '已分享' }, badge) : null,
      h('button.row-more', { title: '更多', onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); noteMenu(ev.currentTarget, n); } }, '⋯'));
    return snippet ? h('div', {}, row, h('div.snippet', {}, snippet)) : row;
  }

  function dropTarget(el, folderId) {
    el.addEventListener('dragover', (ev) => { ev.preventDefault(); ev.stopPropagation(); el.classList.add('drop'); });
    el.addEventListener('dragleave', () => el.classList.remove('drop'));
    el.addEventListener('drop', guard(async (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      el.classList.remove('drop');
      const [type, id] = (ev.dataTransfer.getData('text/plain') || '').split(':');
      if (type === 'note') await api('PATCH', '/api/notes/' + id, { folder_id: folderId });
      else if (type === 'folder' && Number(id) !== folderId) await api('PATCH', '/api/folders/' + id, { parent_id: folderId });
      else return;
      if (folderId) { state.expanded.add(folderId); store.set('expanded', [...state.expanded]); }
      await loadTree();
    }));
  }

  function folderNode(f) {
    const open = state.expanded.has(f.id);
    const count = state.notes.filter((n) => n.folder_id === f.id).length;
    const row = h('div.row.folder' + (state.selFolder === f.id ? '.selected' : ''), {
      draggable: true, tabIndex: 0, role: 'button', 'aria-expanded': String(open),
      ondragstart: (ev) => ev.dataTransfer.setData('text/plain', 'folder:' + f.id),
      onclick: () => {
        if (open) state.expanded.delete(f.id); else state.expanded.add(f.id);
        state.selFolder = f.id;
        store.set('expanded', [...state.expanded]);
        renderTree();
      },
      onkeydown: (ev) => { if (ev.key === 'Enter') row.click(); },
    }, h('span.caret', {}, open ? '▾' : '▸'), h('span.ico', {}, open ? '📂' : '📁'), h('span.label', {}, f.name),
      h('span.count', {}, count || ''),
      h('button.row-more', { title: '更多', onclick: (ev) => { ev.stopPropagation(); folderMenu(ev.currentTarget, f); } }, '⋯'));
    dropTarget(row, f.id);
    const node = h('div.tree-folder', {}, row);
    if (open) node.append(h('div.children', {}, children(f.id)));
    return node;
  }

  function children(parent) {
    const out = state.folders.filter((f) => f.parent_id === parent).map(folderNode)
      .concat(state.notes.filter((n) => n.folder_id === parent).map((n) => noteRow(n)));
    if (!out.length && parent !== null) out.push(h('div.empty-hint', {}, '（空資料夾）'));
    return out;
  }

  function renderTree() {
    const tree = $('tree');
    if (state.search) {
      tree.replaceChildren(h('div.tree-caption', {}, `搜尋結果（${state.search.length}）`),
        ...state.search.map((n) => noteRow(n, n.snippet)));
      if (!state.search.length) tree.append(h('div.empty-hint', {}, '找不到符合的筆記'));
      return;
    }
    tree.replaceChildren(...children(null));
    if (!state.notes.length && !state.folders.length) tree.append(h('div.empty-hint', {}, '還沒有筆記，按「新增筆記」或「匯入」開始'));
  }
  dropTarget($('tree'), null);

  function folderMenu(anchor, f) {
    popMenu(anchor, [
      { label: '在此新增筆記', run: () => newNote(f.id) },
      { label: '在此資料夾匯入 MD 檔', run: () => importFilesDialog(f) },
      { label: '在此資料夾匯入 HackMD 筆記', run: () => importUrlDialog(f) },
      '-',
      { label: '新增子資料夾', run: () => newFolder(f.id) },
      { label: '重新命名', run: guard(async () => {
        const name = await promptText('重新命名資料夾', '資料夾名稱', f.name);
        if (name) { await api('PATCH', '/api/folders/' + f.id, { name }); await loadTree(); }
      }) },
      { label: '產生書本目錄', run: guard(async () => {
        const res = await api('POST', `/api/folders/${f.id}/make-book`, {});
        state.expanded.add(f.id);
        await loadTree();
        location.hash = '#/n/' + res.id;
        toast('已建立書本目錄（書本模式），按「開啟閱讀頁」閱讀');
      }) },
      '-',
      { label: '刪除資料夾', danger: true, run: guard(async () => {
        if (await confirmBox('刪除資料夾', `刪除「${f.name}」？裡面的筆記與子資料夾會移到上一層，不會被刪除。`, '刪除', true)) {
          await api('DELETE', '/api/folders/' + f.id);
          if (state.selFolder === f.id) state.selFolder = null;
          await loadTree();
        }
      }) },
    ]);
  }

  function noteMenu(anchor, n) {
    popMenu(anchor, [
      { label: '開啟閱讀頁', run: () => window.open(readUrl(n), '_blank') },
      { label: n.alias ? `代號：${n.alias}（修改…）` : '設定代號…', run: () => aliasDialog(n) },
      { label: '移動到資料夾…', run: () => moveNote(n) },
      { label: '複製筆記連結（Markdown）', run: () => copyText(`[${n.title}](/n/${n.id})`).then(() => toast('已複製，可貼到其他筆記當作書本章節')) },
      { label: '下載 .md', run: () => { location.href = url('/api/export/note/' + n.id); } },
      '-',
      { label: '移到垃圾桶', danger: true, run: () => deleteNote(n) },
    ]);
  }

  function moveNote(n) {
    const sel = folderSelect(n.folder_id);
    const m = modal('移動筆記', h('form.form', {
      onsubmit: guard(async (ev) => {
        ev.preventDefault();
        await api('PATCH', '/api/notes/' + n.id, { folder_id: selValue(sel) });
        m.close();
        await loadTree();
      }),
    }, h('label', {}, `把「${n.title}」移動到`, sel),
      h('div.form-actions', {}, h('button.btn.primary', { type: 'submit' }, '移動'))));
  }

  // 代號：書本目錄連到這篇筆記用的固定名稱（等同 HackMD 網址最後一段）
  // 閱讀頁網址：有代號用 /v/代號，沒有則用 /v/筆記ID
  const readUrl = (n) => url('/v/' + (n.alias ? encodeURIComponent(n.alias) : n.id));

  function updateAliasButton() {
    if (!state.current || !$('btn-alias')) return;
    $('btn-alias').textContent = state.current.alias ? '# ' + state.current.alias : '＋ 設定代號';
  }

  function aliasDialog(n) {
    const input = h('input', { type: 'text', value: n.alias || '', maxLength: 100, placeholder: '例如 outline_cross_platform_v1', spellcheck: false });
    const form = h('form.form', {
      onsubmit: guard(async (ev) => {
        ev.preventDefault();
        const meta = await api('PATCH', '/api/notes/' + n.id, { alias: input.value.trim() });
        if (meta.alias === undefined) throw new Error('伺服器尚未更新，請重新啟動 LocalMD 服務後再試');
        m.close();
        const item = state.notes.find((x) => x.id === n.id);
        if (item) item.alias = meta.alias;
        if (state.current) {
          if (state.current.id === n.id) { state.current.alias = meta.alias; $('btn-view').href = readUrl(state.current); }
          // other notes' links may now resolve (or stop resolving): refresh the open note's link map
          const fresh = await api('GET', '/api/notes/' + state.current.id);
          state.current.linkmap = fresh.linkmap;
          state.current.aliasmap = fresh.aliasmap;
          state.current.linked = fresh.linked;
          updateAliasButton();
          renderPreview();
        }
        renderTree();
        toast(meta.alias ? '代號已設定：' + meta.alias : '代號已清除');
      }),
    },
      h('p.muted', {}, '代號是這篇筆記的固定名稱。書本目錄裡的連結只要結尾是這個代號，就會在書本右側開啟這篇筆記，以下寫法都可以：'),
      h('p', {}, h('code', {}, `${location.origin}${LocalMD.BASE}/代號`), h('br'),
        h('code', {}, 'https://hackmd.io/@帳號/代號'), h('br'), h('code', {}, '/n/代號')),
      h('label', {}, `「${n.title}」的代號（留空表示清除）`, input),
      h('div.form-actions', {}, h('button.btn.primary', { type: 'submit' }, '儲存')));
    const m = modal('設定筆記代號', form);
    input.select();
  }

  const deleteNote = guard(async (n) => {
    if (state.current && state.current.id === n.id) { await flushSave(); state.current = null; location.hash = '#/'; }
    await api('DELETE', '/api/notes/' + n.id);
    await loadTree();
    toast('已移到垃圾桶');
  });

  // 新筆記的預設內容：前置資料（標題、標籤）加上一級標題
  const NEW_NOTE_TEMPLATE = '---\ntitle: 文章標題\ntags: 文章標籤\n---\n# 文章標題\n\n';

  const newNote = guard(async (folderId) => {
    const folder = folderId !== undefined ? folderId : state.selFolder;
    const res = await api('POST', '/api/notes', { folder_id: folder, content: NEW_NOTE_TEMPLATE });
    if (folder) { state.expanded.add(folder); store.set('expanded', [...state.expanded]); }
    await loadTree();
    location.hash = '#/n/' + res.id;
  });

  const newFolder = guard(async (parentId) => {
    const name = await promptText('新增資料夾', '資料夾名稱', '');
    if (!name) return;
    const f = await api('POST', '/api/folders', { name, parent_id: parentId === undefined ? null : parentId });
    if (parentId) state.expanded.add(parentId);
    state.selFolder = f.id;
    await loadTree();
  });

  // ================================================================ editor
  let view = null, previewTimer = null, saveTimer = null, saveChain = Promise.resolve();
  const themeComp = new CM.Compartment();
  const isDark = () => document.documentElement.dataset.theme === 'dark';

  function makeState(doc) {
    return CM.EditorState.create({
      doc,
      extensions: [
        CM.basicSetup,
        CM.keymap.of([
          CM.indentWithTab,
          { key: 'Mod-s', run: () => { flushSave(); return true; } },
          { key: 'Mod-b', run: () => { wrap('**', '**', '粗體'); return true; } },
          { key: 'Mod-i', run: () => { wrap('*', '*', '斜體'); return true; } },
          { key: 'Mod-k', run: () => { wrap('[', '](https://)', '連結文字'); return true; } },
        ]),
        CM.markdown({ base: CM.markdownLanguage, codeLanguages: CM.languages }),
        CM.EditorView.lineWrapping,
        themeComp.of(isDark() ? CM.oneDark : []),
        CM.EditorView.updateListener.of((u) => { if (u.docChanged) onChange(); }),
        CM.EditorView.domEventHandlers({
          paste: (ev) => takeFiles(ev, ev.clipboardData && ev.clipboardData.files),
          drop: (ev) => takeFiles(ev, ev.dataTransfer && ev.dataTransfer.files),
        }),
      ],
    });
  }

  function takeFiles(ev, files) {
    if (!files || !files.length) return false;
    ev.preventDefault();
    uploadFiles(Array.from(files));
    return true;
  }

  const getDoc = () => view.state.doc.toString();

  function setStatus(text, cls) {
    const el = $('save-status');
    el.textContent = text;
    el.className = 'save-status ' + (cls || '');
  }

  function onChange() {
    state.dirty = true;
    setStatus('尚未儲存…', 'pending');
    clearTimeout(previewTimer); previewTimer = setTimeout(renderPreview, 250);
    clearTimeout(saveTimer); saveTimer = setTimeout(flushSave, 1500);
  }

  function renderPreview() {
    if (!state.current) return;
    const out = render(getDoc());
    $('preview').innerHTML = out.html;
    enhance($('preview'), { linkmap: state.current.linkmap, aliasmap: state.current.aliasmap, previews: state.current.previews,
      hrefFor: (id) => '#/n/' + id, markUnmapped: true });
    // 標籤列：點一下就用這個標籤搜尋
    const chips = window.LocalMD.tagChips(state.current.tags, (t) => {
      Object.assign(home, { tab: 'tags', tag: t, page: 1 });   // 回首頁的「標籤」分頁，列出這個標籤的文章
      store.set('home-tab', 'tags');
      if (location.hash === '#/') showHome(); else location.hash = '#/';
    });
    if (chips) $('preview').prepend(chips);
  }

  // {%preview 網址 %}：伺服器在儲存後才於背景抓取網頁標題，所以稍等幾秒再把結果取回來更新預覽
  let cardTimer = null;
  function refreshPreviewCards(id, content) {
    const urls = Array.from(content.matchAll(/\{%\s*preview\s+(https?:\/\/[^\s%}]+)\s*%\}/g), (m) => m[1]);
    const known = state.current.previews || {};
    if (!urls.some((u) => !known[u])) return;
    clearTimeout(cardTimer);
    cardTimer = setTimeout(async () => {
      try {
        const fresh = await api('GET', '/api/notes/' + id);
        if (state.current && state.current.id === id) { state.current.previews = fresh.previews; renderPreview(); }
      } catch (e) { /* not important: the card just keeps showing the URL */ }
    }, 6000);
  }

  function flushSave() {
    clearTimeout(saveTimer);
    saveChain = saveChain.then(async () => {
      if (!state.dirty || !state.current) return;
      const id = state.current.id, content = getDoc();
      state.dirty = false;
      setStatus('儲存中…', 'pending');
      try {
        const meta = await api('PATCH', '/api/notes/' + id, { content });
        const item = state.notes.find((n) => n.id === id);
        const renamed = item && item.title !== meta.title;
        if (item) Object.assign(item, meta);
        if (state.current && state.current.id === id) {
          state.current.content = content;
          state.current.title = meta.title;
          refreshPreviewCards(id, content);
          if (meta.tags && meta.tags.join('\n') !== (state.current.tags || []).join('\n')) {
            state.current.tags = meta.tags;   // tags changed (front matter / tags line edited): refresh the chips
            renderPreview();
          }
          $('note-title').textContent = meta.title;
          document.title = meta.title + ' - LocalMD';
          if (!state.dirty) setStatus('已儲存 ' + fmtDate(meta.updated_at).slice(11), 'ok');
        }
        if (renamed) renderTree();
      } catch (e) {
        state.dirty = true;
        setStatus('儲存失敗：' + e.message, 'error');
      }
    });
    return saveChain;
  }

  function wrap(before, after, placeholder) {
    const sel = view.state.selection.main;
    const text = view.state.sliceDoc(sel.from, sel.to) || placeholder;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: before + text + after },
      selection: { anchor: sel.from + before.length, head: sel.from + before.length + text.length },
    });
    view.focus();
  }

  function linePrefix(prefix) {
    const sel = view.state.selection.main;
    const changes = [];
    for (let n = view.state.doc.lineAt(sel.from).number; n <= view.state.doc.lineAt(sel.to).number; n++) {
      changes.push({ from: view.state.doc.line(n).from, insert: typeof prefix === 'function' ? prefix(n) : prefix });
    }
    view.dispatch({ changes });
    view.focus();
  }

  function insertBlock(text, selectFrom, selectLen) {
    const pos = view.state.selection.main.to;
    const line = view.state.doc.lineAt(pos);
    const lead = line.text.trim() ? '\n\n' : (line.number > 1 && view.state.doc.line(line.number - 1).text.trim() ? '\n' : '');
    const at = line.text.trim() ? line.to : pos;
    const start = at + lead.length + (selectFrom || 0);
    view.dispatch({
      changes: { from: at, insert: lead + text + '\n' },
      selection: selectFrom !== undefined ? { anchor: start, head: start + (selectLen || 0) } : { anchor: at + lead.length + text.length },
    });
    view.focus();
  }

  async function uploadFiles(files) {
    for (const f of files) {
      const fd = new FormData();
      fd.append('file', f, f.name || 'image.png');
      setStatus('上傳中… ' + (f.name || ''), 'pending');
      try {
        const res = await api('POST', '/api/upload', fd);
        const name = (f.name || 'image').replace(/\.[^.]+$/, '').replace(/[\[\]]/g, '');
        const isImg = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i.test(res.url);
        const text = isImg ? `![${name}](${res.url})` : /\.pdf$/i.test(res.url) ? `{%pdf ${res.url} %}` : `[${name}](${res.url})`;
        const pos = view.state.selection.main.to;
        view.dispatch({ changes: { from: pos, insert: text + '\n' }, selection: { anchor: pos + text.length + 1 } });
      } catch (e) { toast('上傳失敗：' + e.message, true); }
    }
  }

  const FORMAT = [
    ['B', '粗體 (Ctrl+B)', () => wrap('**', '**', '粗體')],
    ['I', '斜體 (Ctrl+I)', () => wrap('*', '*', '斜體')],
    ['S', '刪除線', () => wrap('~~', '~~', '刪除線')],
    ['H', '標題', () => linePrefix('## ')],
    ['</>', '程式碼區塊', () => insertBlock('```python=\n\n```', 10, 0)],
    ['❝', '引用', () => linePrefix('> ')],
    ['•', '項目清單', () => linePrefix('- ')],
    ['1.', '編號清單', () => { let i = 0; linePrefix(() => `${++i}. `); }],
    ['☑', '待辦清單', () => linePrefix('- [ ] ')],
    ['🔗', '連結 (Ctrl+K)', () => wrap('[', '](https://)', '連結文字')],
    ['🖼', '上傳圖片（也可直接貼上或拖曳）', () => $('file-image').click()],
    ['▦', '表格', () => insertBlock('| 欄位 | 欄位 | 欄位 |\n| ---- | ---- | ---- |\n| 內容 | 內容 | 內容 |')],
    ['―', '分隔線', () => insertBlock('---')],
    ['ℹ', '提示區塊 (info / success / warning / danger)', () => insertBlock(':::info\n提示內容\n:::', 8, 4)],
    ['▸', '摺疊區塊 (spoiler)', () => insertBlock(':::spoiler 點擊展開\n隱藏的內容\n:::', 19, 5)],
    ['∑', '數學式 (LaTeX)', () => wrap('$', '$', 'E=mc^2')],
    ['TOC', '插入目錄', () => insertBlock('[TOC]')],
    ['☺ 圖示', '插入小圖示／符號', (ev) => symbolPanel(ev.currentTarget)],
  ];

  // ---- 小圖示面板：點一下就把符號插入游標位置；面板會留著，可以連續點 ----
  // 每一列是一組；重複的符號只保留第一次出現的
  const SYMBOL_ROWS = [
    '✔️❌📌☑️✅🔲【】「」‼️❓⁉️❗',
    '><=≠≦≧≥αβγρϵλ∑➕➖✖️➗🟰',
    '◈※🔹🔸▪️▫️⏺︎⚡',
    '📜📋📄📝📖📚🗂️📂🪶🖊️✏️🗃️💾📐🔍🔗',
    '👨‍👥🏢🏠🏫🌐🌍🧱🖥️🖨️🖱️🎙️📸🔌🔒🏞️',
    '🪟🍎🐧⚠️🎓🎯📤⚙️🔧🆕✨🎭🧠🚀🐍',
    '🎨🖼️🌈👉⭐❤️🐛🔖🕷️',
    'ℹ️0️⃣1️⃣2️⃣3️⃣4️⃣5️⃣6️⃣7️⃣8️⃣9️⃣🔟🔠🔡🔢🔣',
    '◻︎✔︎▶︎⏹︎©↑↓←→↔↕↖↗↘↙↜↝↵↶↷↺↻',
    '⬅⬆⬇⮕⬈⬉⬊⬋⬌⬍',
    '➀➁➂➃➄➅➆➇➈➉',
    '⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳',
    '◾◼️⬛🔶♦️🔘',
    '🔴🟠🟢🔵🟣🟤⚫',
    '❇️✳️💠#️⃣*️⃣➡️⛔',
    '·∙•⊙⊚⊛◉○◌◍◎●◘◦。☉⦾⦿',
    '⁃⁌⁍‣▶▷▸▹►▻◆◇★☆■□☐☑☒',
    '✓✔❖⋄❥❧☙',
    '↠↣↦↬⇛⇝⇢⇨➔➙➛➜➝➞➟➠➡',
    '➢➣➤➥➦➧➨➮➱➲➳➵➸➼➽➾⇾⇒',
    '☸✤✱✲✦✧',
  ];
  let symbolGroups = null;
  function getSymbolGroups() {
    if (symbolGroups) return symbolGroups;
    // 表情符號常由好幾個字元組成（例如 1️⃣、👨‍👥、✔️），要用「字位」切，不能逐字元切
    const split = (s) => (window.Intl && Intl.Segmenter
      ? Array.from(new Intl.Segmenter('zh-Hant', { granularity: 'grapheme' }).segment(s), (x) => x.segment)
      : Array.from(s));
    const seen = new Set();
    symbolGroups = SYMBOL_ROWS.map((row) => split(row).filter((ch) => {
      if (!ch.trim() || seen.has(ch)) return false;
      seen.add(ch);
      return true;
    })).filter((g) => g.length);
    return symbolGroups;
  }

  function insertSymbol(ch) {
    const sel = view.state.selection.main;
    view.dispatch({ changes: { from: sel.from, to: sel.to, insert: ch }, selection: { anchor: sel.from + ch.length } });
    const recent = [ch].concat(store.get('symbols', []).filter((x) => x !== ch)).slice(0, 18);
    store.set('symbols', recent);
  }

  function symbolPanel(anchor) {
    const old = document.querySelector('.symbol-panel');
    if (old) { old.remove(); return; }           // 再按一次按鈕 = 關閉
    const cell = (ch) => h('button.symbol', {
      type: 'button', title: ch,
      onmousedown: (ev) => ev.preventDefault(),   // keep the editor's cursor / selection
      onclick: () => { insertSymbol(ch); renderRecent(); },
    }, ch);
    const recentBox = h('div.symbol-group');
    const recentWrap = h('div', {}, h('div.symbol-caption', {}, '最近使用'), recentBox);
    const renderRecent = () => {
      const recent = store.get('symbols', []);
      recentWrap.hidden = !recent.length;
      recentBox.replaceChildren(...recent.map(cell));
    };
    const panel = h('div.symbol-panel', { role: 'dialog', 'aria-label': '選擇小圖示' },
      h('div.symbol-head', {}, h('b', {}, '小圖示'), h('span.muted', {}, '點一下插入到游標位置，可連續點選'),
        h('button.icon-btn', { type: 'button', title: '關閉', onclick: () => close() }, '✕')),
      recentWrap,
      getSymbolGroups().map((g) => h('div.symbol-group', {}, g.map(cell))));
    const onDown = (ev) => { if (!panel.contains(ev.target) && ev.target !== anchor) close(); };
    const onKey = (ev) => { if (ev.key === 'Escape') close(); };
    function close() {
      panel.remove();
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    }
    renderRecent();
    document.body.append(panel);
    const r = anchor.getBoundingClientRect();
    panel.style.top = Math.min(r.bottom + 6, window.innerHeight - 120) + 'px';
    panel.style.left = Math.max(8, Math.min(r.left, window.innerWidth - panel.offsetWidth - 8)) + 'px';
    panel.style.maxHeight = Math.max(160, window.innerHeight - r.bottom - 24) + 'px';
    setTimeout(() => { document.addEventListener('mousedown', onDown); document.addEventListener('keydown', onKey); }, 0);
  }

  function setupEditor() {
    view = new CM.EditorView({ parent: $('editor-pane'), state: makeState('') });
    $('format-bar').replaceChildren(...FORMAT.map(([label, title, run]) => h('button', { title, onclick: run }, label)));
    $('file-image').addEventListener('change', (ev) => { uploadFiles(Array.from(ev.target.files)); ev.target.value = ''; });
    // editor -> preview proportional scroll sync
    view.scrollDOM.addEventListener('scroll', () => {
      if (state.mode !== 'both') return;
      const s = view.scrollDOM, p = $('preview-pane');
      const ratio = s.scrollTop / Math.max(1, s.scrollHeight - s.clientHeight);
      p.scrollTop = ratio * (p.scrollHeight - p.clientHeight);
    }, { passive: true });
    document.addEventListener('themechange', () => {
      view.dispatch({ effects: themeComp.reconfigure(isDark() ? CM.oneDark : []) });
      renderPreview();
    });
  }

  function setMode(mode) {
    state.mode = mode;
    store.set('mode', mode);
    $('app').dataset.mode = mode;
    $('mode-switch').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    if (mode !== 'edit') renderPreview();
  }

  // 從閱讀頁按「編輯文章」進來時（view.js 會在 sessionStorage 留下返回資訊），
  // 工具列多一顆「完成並返回」：先存檔，再回到原本那一頁
  const returnInfo = () => {
    try { return JSON.parse(sessionStorage.getItem('localmd-return') || 'null'); } catch (e) { return null; }
  };
  const btnReturn = h('button.btn.primary.btn-return', {
    hidden: true, title: '儲存後回到剛才的閱讀頁',
    onclick: async () => {
      const info = returnInfo();
      await flushSave();
      if (state.dirty) return;   // save failed: stay here (the status line shows the error)
      try { sessionStorage.removeItem('localmd-return'); } catch (e) { /* storage blocked */ }
      // 若這次是在閱讀頁輸入密碼才取得的編輯權，返回時一併結束（下次編輯要再輸入密碼）；正常登入不受影響
      try { await api('POST', '/api/login/end', {}); } catch (e) { /* not important */ }
      if (info && /^https?:/.test(info.url) && new URL(info.url).origin === location.origin) location.href = info.url;
    },
  }, '✓ 完成並返回');
  $('note-actions').prepend(btnReturn);
  function updateReturnButton() {
    const info = returnInfo();
    btnReturn.hidden = !(info && state.current && info.noteId === state.current.id);
  }

  // ---- 左側選單寬度：拖曳右邊緣調整，雙擊恢復預設；寬度記在這台瀏覽器 ----
  (function sideResizer() {
    const MIN = 200, DEFAULT = 290;
    const maxWidth = () => Math.max(MIN, Math.min(720, Math.round(window.innerWidth * 0.6)));
    const apply = (w) => document.documentElement.style.setProperty('--side-w', Math.min(Math.max(w, MIN), maxWidth()) + 'px');
    const saved = store.get('side-width', null);
    if (saved) apply(saved);
    const handle = h('div.side-resizer', { title: '拖曳調整選單寬度（雙擊恢復預設）', role: 'separator', 'aria-orientation': 'vertical' });
    $('sidebar').append(handle);
    let width = saved || DEFAULT;
    handle.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      try { handle.setPointerCapture(ev.pointerId); } catch (e) { /* capture is only a nicety */ }
      document.body.classList.add('resizing-side');
      const move = (e) => { width = Math.round(e.clientX - $('sidebar').getBoundingClientRect().left); apply(width); };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        document.body.classList.remove('resizing-side');
        width = Math.min(Math.max(width, MIN), maxWidth());
        store.set('side-width', width);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', up);
    });
    handle.addEventListener('dblclick', () => { width = DEFAULT; apply(DEFAULT); store.set('side-width', DEFAULT); });
    window.addEventListener('resize', () => apply(width));   // keep it within 60% of a smaller window
  })();

  // ================================================================ routing
  async function openNote(id) {
    await flushSave();
    let note;
    try { note = await api('GET', '/api/notes/' + id); } catch (e) { toast(e.message, true); location.hash = '#/'; return; }
    state.current = note;
    state.dirty = false;
    state.selFolder = note.folder_id;
    view.setState(makeState(note.content));
    $('home').hidden = true;
    $('app').classList.add('has-note');
    $('note-title').textContent = note.title;
    document.title = note.title + ' - LocalMD';
    $('btn-view').href = readUrl(note);
    updateReturnButton();
    if ($('sel-viewmode')) $('sel-viewmode').value = note.view_mode === 'book' ? 'book' : 'view';
    updateShareButton();
    updateAliasButton();
    setStatus(note.deleted_at ? '此筆記在垃圾桶中' : '', note.deleted_at ? 'error' : '');
    renderPreview();
    $('preview-pane').scrollTop = 0;
    // reveal in tree
    let f = note.folder_id, changed = false;
    while (f) {
      if (!state.expanded.has(f)) { state.expanded.add(f); changed = true; }
      const folder = state.folders.find((x) => x.id === f);
      f = folder ? folder.parent_id : null;
    }
    if (changed) store.set('expanded', [...state.expanded]);
    renderTree();
    $('app').classList.remove('side-open');
  }

  // ---- 首頁：最近編輯／依資料夾一層一層瀏覽／依標籤瀏覽；文章多時分頁 ----
  const PAGE_SIZE = 12;      // 資料夾、標籤、搜尋結果每頁的篇數
  const RECENT_LIMIT = 20;   // 「最近編輯」最多列出的篇數
  const home = { tab: store.get('home-tab', 'recent'), folder: null, tag: null, page: 1 };
  const byRecent = (list) => list.slice().sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
  const byTitle = (list) => list.slice().sort((a, b) => a.title.localeCompare(b.title, 'zh-Hant', { numeric: true }));
  const folderCount = (fid) => state.notes.filter((n) => n.folder_id === fid).length +
    state.folders.filter((f) => f.parent_id === fid).reduce((sum, f) => sum + folderCount(f.id), 0);

  function goHome(patch) {
    Object.assign(home, { page: 1 }, patch);
    store.set('home-tab', home.tab);
    renderHome();
  }

  function noteCard(n) {
    const badge = n.share_mode === 'password' ? '🔒' : n.share_mode === 'link' ? '🔗' : '';
    return h('a.card', { href: '#/n/' + n.id, title: n.title },
      h('div.card-title', {}, n.title, badge ? h('span.badge', { title: '已分享' }, ' ' + badge) : null),
      h('div.card-tags', {}, n.tags.slice(0, 4).map((t) => h('span.tag', {
        title: '顯示這個標籤的所有文章', role: 'button',
        onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); goHome({ tab: 'tags', tag: t }); },
      }, t))),
      h('div.card-date', {}, fmtDate(n.updated_at)));
  }

  // 一頁 PAGE_SIZE 篇；超過才顯示分頁列
  function pagedCards(list) {
    const pages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    home.page = Math.min(Math.max(1, home.page), pages);
    const start = (home.page - 1) * PAGE_SIZE;
    const out = [h('div.cards', {}, list.slice(start, start + PAGE_SIZE).map(noteCard))];
    const nav = pagerNav(list.length, home.page, (p) => { home.page = p; renderHome(); });
    if (nav) out.push(nav);
    return out;
  }

  // 分頁列：頁碼、上一頁／下一頁、總篇數；只有一頁時回傳 null
  function pagerNav(total, page, go) {
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (pages <= 1) return null;
    const items = [];
    let prev = 0;
    for (let p = 1; p <= pages; p++) {
      if (p !== 1 && p !== pages && Math.abs(p - page) > 2) continue;
      if (p - prev > 1) items.push(h('span.pager-gap', {}, '…'));
      items.push(h('button' + (p === page ? '.active' : ''), { onclick: () => go(p), 'aria-current': p === page ? 'page' : null }, String(p)));
      prev = p;
    }
    return h('nav.pager', { 'aria-label': '分頁' },
      h('button', { disabled: page === 1, onclick: () => go(page - 1) }, '‹ 上一頁'),
      ...items,
      h('button', { disabled: page === pages, onclick: () => go(page + 1) }, '下一頁 ›'),
      h('span.pager-info', {}, `共 ${total} 篇`));
  }

  // ---- 搜尋：首頁的搜尋框送出後，切到獨立的搜尋結果頁（網址 #/search/關鍵字，可用上一頁返回） ----
  const search = { q: null, results: [], page: 1, error: null };

  function searchForm(value) {
    const input = h('input.search-input', { type: 'search', value: value || '', placeholder: '搜尋標題、內容、標籤…', 'aria-label': '搜尋筆記' });
    return h('form.search-form', {
      role: 'search',
      onsubmit: (ev) => {
        ev.preventDefault();
        const q = input.value.trim();
        if (q) location.hash = '#/search/' + encodeURIComponent(q);
      },
    }, input, h('button.btn', { type: 'submit' }, '搜尋'));
  }

  function folderPath(fid) {
    const parts = [];
    for (let f = state.folders.find((x) => x.id === fid); f; f = state.folders.find((x) => x.id === f.parent_id)) parts.unshift(f.name);
    return parts.join(' › ');
  }

  function renderSearch() {
    const start = (search.page - 1) * PAGE_SIZE;
    const rows = search.results.slice(start, start + PAGE_SIZE).map((n) => h('a.result', { href: '#/n/' + n.id },
      h('div.result-title', {}, n.title, n.share_mode !== 'private' ? h('span.badge', { title: '已分享' }, n.share_mode === 'password' ? ' 🔒' : ' 🔗') : null),
      n.snippet ? h('div.result-snippet', {}, n.snippet) : null,
      h('div.result-meta', {},
        folderPath(n.folder_id) ? h('span', {}, '📁 ' + folderPath(n.folder_id)) : null,
        h('span', {}, fmtDate(n.updated_at)),
        n.tags.slice(0, 5).map((t) => h('span.tag', {}, t)))));
    const nav = pagerNav(search.results.length, search.page, (p) => { search.page = p; renderSearch(); $('home').scrollTop = 0; });
    $('home').replaceChildren(h('div.home-inner', {},
      h('a.back-link', { href: '#/' }, '← 回首頁'),
      h('h1', {}, '搜尋結果'),
      searchForm(search.q),
      search.error ? h('p.form-error', {}, search.error)
        : h('p.muted', {}, search.results.length ? `「${search.q}」找到 ${search.results.length} 篇文章` : `找不到符合「${search.q}」的文章`),
      h('div.results', {}, rows),
      nav));
  }

  async function showSearch(q) {
    await flushSave();
    state.current = null;
    $('app').classList.remove('has-note');
    $('home').hidden = false;
    document.title = '搜尋：' + q + ' - LocalMD';
    Object.assign(search, { q, results: [], page: 1, error: null });
    try { search.results = await api('GET', '/api/search?q=' + encodeURIComponent(q)); } catch (e) { search.error = e.message; }
    if (search.q !== q) return;   // a newer search started meanwhile
    renderSearch();
    renderTree();
    $('home').scrollTop = 0;
  }

  function homeRecent() {
    if (!state.notes.length) return [h('p.muted', {}, '還沒有筆記。')];
    // 只列最近編輯的 RECENT_LIMIT 篇，一頁顯示完；要找更早的文章請用資料夾、標籤或搜尋
    const out = [h('div.cards', {}, byRecent(state.notes).slice(0, RECENT_LIMIT).map(noteCard))];
    if (state.notes.length > RECENT_LIMIT) {
      out.push(h('p.muted.recent-note', {}, `只顯示最近編輯的 ${RECENT_LIMIT} 篇（共 ${state.notes.length} 篇）。其他文章請從「資料夾」「標籤」或搜尋尋找。`));
    }
    return out;
  }

  function homeFolders() {
    let cur = home.folder !== null ? state.folders.find((f) => f.id === home.folder) : null;
    if (!cur) home.folder = null;
    const path = [];
    for (let f = cur; f; f = state.folders.find((x) => x.id === f.parent_id)) path.unshift(f);
    const crumbs = h('nav.crumbs', { 'aria-label': '資料夾路徑' },
      cur ? h('button', { onclick: () => goHome({ folder: null }) }, '全部資料夾') : h('b', {}, '全部資料夾'),
      ...path.flatMap((f, i) => [h('span', {}, '›'),
        i === path.length - 1 ? h('b', {}, f.name) : h('button', { onclick: () => goHome({ folder: f.id }) }, f.name)]));
    const subs = state.folders.filter((f) => f.parent_id === home.folder);
    const notes = byTitle(state.notes.filter((n) => n.folder_id === home.folder));
    const out = [crumbs];
    if (subs.length) {
      out.push(h('div.cards.folder-cards', {}, subs.map((f) => h('button.card.folder-card', { type: 'button', onclick: () => goHome({ folder: f.id }) },
        h('span.folder-ico', {}, '📁'), h('span.card-title', {}, f.name), h('span.card-date', {}, `${folderCount(f.id)} 篇`)))));
    }
    if (notes.length) out.push(h('h2', {}, cur ? '這個資料夾的文章' : '未放入資料夾的文章'), ...pagedCards(notes));
    else if (!subs.length) out.push(h('p.muted', {}, cur ? '這個資料夾是空的。' : '還沒有資料夾與筆記。'));
    // 每一層（包含最上層）都可以新增子資料夾；進到資料夾裡才有新增筆記與匯入
    out.push(h('div.home-actions', {},
      h('button.btn', { onclick: () => newFolder(cur ? cur.id : null) }, '＋ 在目前資料夾新增資料夾'),
      cur ? h('button.btn', { onclick: () => newNote(cur.id) }, '＋ 在這個資料夾新增筆記') : null,
      cur ? h('button.btn', { onclick: () => importUrlDialog(cur) }, '＋ 在這個資料夾匯入 HackMD 筆記') : null));
    return out;
  }

  // 送出網址匯入。若站內已有代號或標題相同的文章，先問要不要更新它；
  // 回傳匯入工作的 id，使用者選擇不更新時回傳 null（什麼都不會匯入）
  async function postImportUrls(payload) {
    try {
      return (await api('POST', '/api/import/urls', payload)).job;
    } catch (e) {
      if (!(e.status === 409 && e.data && e.data.need_confirm)) throw e;
      const list = e.data.conflicts.map((c) => `「${c.title}」（${c.reason}${c.alias ? '：' + c.alias : ''}）`).join('、');
      const ok = await confirmBox('已經有相同的文章',
        `站內已經有 ${list}。要用 HackMD 上的內容更新${e.data.conflicts.length > 1 ? '這些文章' : '這篇文章'}嗎？` +
        '更新後原本的內容會保留在版本紀錄中；選「取消」則不會匯入。', '更新文章');
      if (!ok) return null;
      return (await api('POST', '/api/import/urls', Object.assign({}, payload, { confirm_update: true }))).job;
    }
  }

  // 貼上一個 HackMD 筆記網址，匯入到指定的資料夾
  // 選擇 .md（或 HackMD 匯出的 .zip）檔，匯入到指定的資料夾
  function importFilesDialog(folder) {
    const fileInput = h('input', { type: 'file', multiple: true, accept: '.md,.markdown,.txt,.zip', required: true });
    const localize = h('input', { type: 'checkbox', checked: true });
    const status = h('div.job-status');
    const submit = h('button.btn.primary', { type: 'submit' }, '匯入');
    const form = h('form.form', {
      onsubmit: guard(async (ev) => {
        ev.preventDefault();
        if (!fileInput.files.length) return;
        const fd = new FormData();
        Array.from(fileInput.files).forEach((file) => fd.append('files', file, file.name));
        fd.append('folder_id', folder.id);
        fd.append('localize', localize.checked ? '1' : '0');
        // 匯入期間隱藏「匯入」按鈕並鎖住欄位，避免重複送出；失敗時再恢復，讓使用者可以重試
        let finished = false;
        submit.hidden = true;
        fileInput.disabled = true; localize.disabled = true;
        status.replaceChildren(h('p.muted', {}, '匯入中…' + (localize.checked ? '（含下載圖片，可能需要一點時間）' : '')));
        try {
          const jobId = (await api('POST', '/api/import/files', fd)).job;
          let job;
          for (;;) {
            job = await api('GET', '/api/import/jobs/' + jobId);
            if (job.status !== 'running') break;
            status.replaceChildren(h('p.muted', {}, `匯入中… ${job.done} / ${job.total}　${job.current || ''}`));
            await new Promise((r) => setTimeout(r, 700));
          }
          state.expanded.add(folder.id);
          store.set('expanded', [...state.expanded]);
          await loadTree();
          const summary = `已匯入到「${folder.name}」：新增 ${job.created} 篇` + (job.updated ? `、更新 ${job.updated} 篇` : '');
          finished = job.imported.length > 0;
          if (job.errors.length) {
            status.replaceChildren(h('p', {}, summary),
              h('p.form-error', {}, `${job.errors.length} 則訊息：`),
              h('ul.errors', {}, job.errors.slice(0, 50).map((e) => h('li', {}, e))));
          } else if (job.imported.length) {
            m.close();
            toast(summary);
            if (job.imported.length === 1) location.hash = '#/n/' + job.imported[0];   // 只匯入一篇時直接打開它
          } else {
            status.replaceChildren(h('p.form-error', {}, '沒有找到可以匯入的 .md 檔。'));
          }
        } finally {
          if (!finished) { submit.hidden = false; fileInput.disabled = false; localize.disabled = false; }
        }
      }),
    },
      h('p.muted', {}, `匯入到「${folder.name}」。可一次選多個 .md 檔，也可以選 HackMD 匯出的 .zip（壓縮檔內的資料夾會在「${folder.name}」底下自動建立）。`),
      h('label', {}, 'Markdown 檔案', fileInput),
      h('label.check', {}, localize, h('span', {}, '把筆記中的外部圖片下載到本機，並把內文的圖片連結改成本機位址')),
      status,
      h('div.form-actions', {}, submit));
    const m = modal('匯入 MD 檔', form);
  }

  function importUrlDialog(folder) {
    const input = h('input', { type: 'text', required: true, placeholder: '例如 aieaa07，或完整網址', spellcheck: false, autocomplete: 'off' });
    const hint = h('p.muted.import-hint');
    const localize = h('input', { type: 'checkbox', checked: true });
    const status = h('div.job-status');
    const submit = h('button.btn.primary', { type: 'submit' }, '匯入');
    // 即時顯示實際會去抓的網址，讓「只輸入代號」時看得到結果
    const refreshHint = () => {
      const v = input.value.trim();
      if (!v) hint.textContent = '';
      else if (v.includes('://')) hint.textContent = '將匯入：' + v;
      else hint.textContent = `將檢查並匯入：https://hackmd.io/@${state.hackmdUser}/${v.replace(/^[@/]+/, '')}`;
    };
    input.addEventListener('input', refreshHint);
    const form = h('form.form', {
      onsubmit: guard(async (ev) => {
        ev.preventDefault();
        const urls = input.value.split(/\s+/).filter(Boolean);
        if (!urls.length) return;
        // 匯入期間隱藏「匯入」按鈕並鎖住欄位，避免重複送出；失敗或取消時再恢復，讓使用者可以重試
        let finished = false;
        submit.hidden = true;
        input.disabled = true; localize.disabled = true;
        status.replaceChildren(h('p.muted', {}, '匯入中…（含下載圖片，可能需要一點時間）'));
        try {
          let jobId;
          try {
            jobId = await postImportUrls({ urls, folder_id: folder.id, localize: localize.checked });
          } catch (e) {
            status.replaceChildren(h('p.form-error', {}, e.message));
            if (e.data && e.data.need_full_url) setTimeout(() => { input.focus(); input.select(); }, 0);   // 代號找不到：改貼完整網址
            return;
          }
          if (!jobId) { status.replaceChildren(h('p.muted', {}, '已取消，沒有匯入任何內容。')); return; }
          status.replaceChildren(h('p.muted', {}, '匯入中…（含下載圖片，可能需要一點時間）'));
          let job;
          for (;;) {
            job = await api('GET', '/api/import/jobs/' + jobId);
            if (job.status !== 'running') break;
            await new Promise((r) => setTimeout(r, 700));
          }
          await loadTree();
          finished = job.imported.length > 0;
          if (job.imported.length && job.errors.length) {
            // 筆記匯入了，但有圖片沒下載成功：留在對話框把清單列出來，那些圖片仍指向原本的網址
            const note = state.notes.find((n) => n.id === job.imported[0]);
            status.replaceChildren(
              h('p', {}, (job.updated ? '已更新：' : '已匯入：') + (note ? note.title : '筆記')),
              h('p.form-error', {}, `有 ${job.errors.length} 張圖片沒有下載成功，內文中這些圖片仍指向原本的網址：`),
              h('ul.errors', {}, job.errors.slice(0, 50).map((e) => h('li', {}, e))));
          } else if (job.imported.length) {
            const note = state.notes.find((n) => n.id === job.imported[0]);
            m.close();
            toast((job.updated ? '已更新：' : '已匯入：') + (note ? note.title : '筆記') + (localize.checked ? '（圖片已存到本機）' : ''));
          } else {
            status.replaceChildren(h('p.form-error', {}, job.errors[0] || '匯入失敗'),
              h('p.muted', {}, '請確認網址正確，而且這篇筆記在 HackMD 的閱讀權限是「所有人」。'));
          }
        } finally {
          if (!finished) { submit.hidden = false; input.disabled = false; localize.disabled = false; }
        }
      }),
    },
      h('p.muted', {}, `匯入到「${folder.name}」。只輸入筆記代號時，會到 https://hackmd.io/@${state.hackmdUser}/ 底下找；找不到的話請改貼完整網址。筆記在 HackMD 的閱讀權限必須是「所有人」。`),
      h('label', {}, '筆記代號或完整網址', input),
      hint,
      h('label.check', {}, localize, h('span', {}, '把筆記中的圖片下載到本機，並把內文的圖片連結改成本機位址')),
      h('p.muted', {}, '代號會自動成為這篇筆記的代號；同一篇再匯入一次會更新內容，不會重複。'),
      status,
      h('div.form-actions', {}, submit));
    const m = modal('匯入 HackMD 筆記', form);
  }

  function homeTags() {
    const counts = new Map();
    state.notes.forEach((n) => n.tags.forEach((t) => counts.set(t, (counts.get(t) || 0) + 1)));
    const tags = Array.from(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-Hant'));
    if (!tags.length) return [h('p.muted', {}, '還沒有任何標籤。在筆記最上方的前置資料寫「tags: 標籤一, 標籤二」就能加上標籤。')];
    if (home.tag && !counts.has(home.tag)) home.tag = null;
    const cloud = h('div.tag-cloud', {}, tags.map(([t, c]) => h('button.tag' + (t === home.tag ? '.active' : ''), {
      type: 'button', onclick: () => goHome({ tag: t === home.tag ? null : t }),
    }, t, h('span.tag-count', {}, String(c)))));
    if (!home.tag) return [cloud, h('p.muted', {}, '點選標籤，顯示有這個標籤的文章。')];
    return [cloud, h('h2', {}, `標籤「${home.tag}」的文章`),
      ...pagedCards(byRecent(state.notes.filter((n) => n.tags.includes(home.tag))))];
  }

  function renderHome() {
    const TABS = [['recent', '最近編輯', homeRecent], ['folders', '資料夾', homeFolders], ['tags', '標籤', homeTags]];
    if (!TABS.some((t) => t[0] === home.tab)) home.tab = 'recent';
    const view = TABS.find((t) => t[0] === home.tab)[2]();
    $('home').replaceChildren(h('div.home-inner', {},
      h('h1', {}, '歡迎使用 LocalMD'),
      h('p.muted', {}, '在自己的主機上撰寫、整理與分享 Markdown 筆記，相容 HackMD 語法。'),
      h('div.home-actions', {},
        h('button.btn.primary', { onclick: () => newNote() }, '＋ 新增筆記'),
        h('button.btn', { onclick: importDialog }, '匯入 HackMD 筆記'),
        searchForm('')),
      h('div.tabs.home-tabs', { role: 'tablist' }, TABS.map(([id, label]) => h('button' + (id === home.tab ? '.active' : ''), {
        type: 'button', role: 'tab', 'aria-selected': String(id === home.tab), onclick: () => goHome({ tab: id }),
      }, label))),
      ...view));
  }

  async function showHome() {
    await flushSave();
    search.q = null;
    state.current = null;
    $('app').classList.remove('has-note');
    $('home').hidden = false;
    document.title = 'LocalMD';
    renderHome();
    renderTree();
  }

  function route() {
    const m = /^#\/n\/([A-Za-z0-9]{12})$/.exec(location.hash);
    const s = /^#\/search\/(.+)$/.exec(location.hash);
    let q = '';
    if (s) { try { q = decodeURIComponent(s[1]).trim(); } catch (e) { q = s[1]; } }
    if (m) openNote(m[1]); else if (q) showSearch(q); else showHome();
  }

  // ================================================================ share
  function updateShareButton() {
    const mode = state.current.share_mode;
    $('btn-share').textContent = mode === 'password' ? '🔒 已分享' : mode === 'link' ? '🔗 已分享' : '分享';
  }

  function shareDialog() {
    const note = state.current;
    if (!note) return;
    const radio = (value, label, desc) => h('label.radio', {},
      h('input', { type: 'radio', name: 'mode', value, checked: note.share_mode === value, onchange: refresh }),
      h('span', {}, h('b', {}, label), h('small', {}, desc)));
    const pw = h('input', { type: 'password', autocomplete: 'new-password', placeholder: note.has_share_pw ? '（已設定，留空表示不變更）' : '至少 4 個字元' });
    const pwRow = h('label', {}, '分享密碼', pw);
    const links = h('div.share-links');
    const form = h('form.form', {
      onsubmit: guard(async (ev) => { ev.preventDefault(); await save(false); }),
    },
      radio('private', '不分享', '只有登入後的你可以看到'),
      radio('link', '知道連結的人都能看', '不需要密碼'),
      radio('password', '需要密碼才能看', '把連結與密碼分別告訴對方'),
      pwRow, links,
      h('div.form-actions', {},
        h('button.btn', { type: 'button', onclick: guard(async () => {
          if (await confirmBox('重新產生連結', '舊的分享連結會立刻失效，確定嗎？', '重新產生', true)) await save(true);
        }) }, '重新產生連結'),
        h('button.btn.primary', { type: 'submit' }, '儲存分享設定')));

    const mode = () => form.querySelector('input[name=mode]:checked').value;
    function linkRow(label, url) {
      const input = h('input', { type: 'text', readOnly: true, value: url, onfocus: (ev) => ev.target.select() });
      return h('label', {}, label, h('div.copy-row', {}, input,
        h('button.btn', { type: 'button', onclick: () => copyText(url).then(() => toast('已複製連結')) }, '複製')));
    }
    function refresh() {
      pwRow.hidden = mode() !== 'password';
      links.replaceChildren();
      if (note.share_mode !== 'private' && note.share_token && mode() !== 'private') {
        // 有代號就用好記的 /v/代號；沒有才用亂碼連結
        const base = location.origin + url(note.alias ? '/v/' + encodeURIComponent(note.alias) : '/s/' + note.share_token);
        const book = note.view_mode === 'book';
        links.append(linkRow('分享連結', base),
          h('p.muted', {}, note.alias
            ? `網址使用這篇筆記的代號「${note.alias}」。代號容易被猜到，內容不想公開時請選「需要密碼才能看」。`
            : '這篇筆記還沒有設定代號，所以使用亂碼網址。設定代號後（標題右邊的「＋ 設定代號」），分享連結會變成 …/v/代號。'),
          h('p.muted', {}, book
            ? '對方會以「書本模式」閱讀，並可閱讀目錄中連結到的章節筆記。閱讀模式請在工具列的下拉選單設定。'
            : '對方會以「瀏覽模式」閱讀。閱讀模式請在工具列的下拉選單設定。'),
          h('p.muted', {}, '分享頁面不提供列印與下載功能。'));
      }
    }
    async function save(regenerate) {
      const res = await api('PUT', `/api/notes/${note.id}/share`, { mode: mode(), password: pw.value, regenerate });
      Object.assign(note, res);
      const item = state.notes.find((n) => n.id === note.id);
      if (item) item.share_mode = res.share_mode;
      pw.value = '';
      pw.placeholder = res.has_share_pw ? '（已設定，留空表示不變更）' : '至少 4 個字元';
      updateShareButton(); renderTree(); refresh();
      toast(res.share_mode === 'private' ? '已停止分享' : '分享設定已儲存');
    }
    modal('分享「' + note.title + '」', form);
    refresh();
  }

  // ================================================================ import
  function importDialog() {
    const folder = folderSelect(state.selFolder);
    const localize = h('input', { type: 'checkbox', checked: true });
    const status = h('div.job-status');
    const common = h('div.form', {},
      h('label', {}, '匯入到資料夾', folder),
      h('label.check', {}, localize, h('span', {}, '把筆記中的圖片下載到本機（建議：HackMD 當機時圖片仍可顯示）')));

    async function track(jobId) {
      panes.forEach((p) => { p.hidden = true; });
      tabs.hidden = true; common.hidden = true;
      for (;;) {
        const job = await api('GET', '/api/import/jobs/' + jobId);
        status.replaceChildren(
          h('p', {}, job.status === 'running' ? `匯入中… ${job.done} / ${job.total}　${job.current || ''}`
            : `匯入完成：新增 ${job.created} 篇、更新 ${job.updated} 篇`),
          h('progress', { max: Math.max(1, job.total), value: job.done }),
          job.errors.length ? h('details.errors', { open: job.status !== 'running' },
            h('summary', {}, `${job.errors.length} 則訊息`), h('ul', {}, job.errors.slice(0, 200).map((e) => h('li', {}, e)))) : null,
          job.status !== 'running' ? h('div.form-actions', {}, h('button.btn.primary', { onclick: () => m.close() }, '完成')) : null);
        if (job.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 800));
      }
      await loadTree();
    }

    // --- files
    const fileInput = h('input', { type: 'file', multiple: true, accept: '.md,.markdown,.txt,.zip' });
    const paneFiles = h('form.form', {
      onsubmit: guard(async (ev) => {
        ev.preventDefault();
        if (!fileInput.files.length) return toast('請先選擇檔案', true);
        const fd = new FormData();
        Array.from(fileInput.files).forEach((f) => fd.append('files', f, f.name));
        if (selValue(folder) !== null) fd.append('folder_id', selValue(folder));
        fd.append('localize', localize.checked ? '1' : '0');
        await track((await api('POST', '/api/import/files', fd)).job);
      }),
    }, h('p.muted', {}, '選擇 .md 檔，或 HackMD「設定 → 筆記設定 → 匯出」下載的 ZIP 壓縮檔（ZIP 內的資料夾會自動建立）。'),
      fileInput, h('div.form-actions', {}, h('button.btn.primary', { type: 'submit' }, '開始匯入')));

    // --- urls
    const urlBox = h('textarea', { rows: 6, placeholder: 'https://hackmd.io/@user/note-id\nhttps://hackmd.io/xxxxxxxxxxxxxxxxxxxxxx' });
    const paneUrls = h('form.form', {
      hidden: true,
      onsubmit: guard(async (ev) => {
        ev.preventDefault();
        const urls = urlBox.value.split(/\s+/).filter(Boolean);
        const jobId = await postImportUrls({ urls, folder_id: selValue(folder), localize: localize.checked });
        if (jobId) await track(jobId); else toast('已取消，沒有匯入任何內容');
      }),
    }, h('p.muted', {}, '貼上 HackMD 筆記網址或筆記代號（每行一個）。筆記的閱讀權限必須是「所有人」。' +
        `只寫代號時會到 https://hackmd.io/@${state.hackmdUser}/ 底下找，找不到就不會匯入。`),
      urlBox, h('div.form-actions', {}, h('button.btn.primary', { type: 'submit' }, '開始匯入')));

    // --- HackMD API
    const token = h('input', { type: 'password', autocomplete: 'off', placeholder: 'HackMD API Token' });
    const list = h('div.hackmd-list');
    let remote = [];
    const paneApi = h('div.form', { hidden: true },
      h('p.muted', {}, '到 HackMD「設定 → API → 建立 API token」取得 Token，即可一次匯入（含私人筆記）。Token 只在這次匯入使用，不會被儲存。重複匯入會更新既有筆記，不會產生重複。'),
      h('div.copy-row', {}, token, h('button.btn', { type: 'button', onclick: guard(async () => {
        list.replaceChildren(h('p.muted', {}, '讀取中…'));
        try { remote = await api('POST', '/api/import/hackmd/list', { token: token.value }); } catch (e) { list.replaceChildren(); throw e; }
        const boxes = remote.map((n, i) => h('label.check', {},
          h('input', { type: 'checkbox', checked: true, dataset: { i } }),
          h('span', {}, n.title, n.team ? h('span.tag', {}, n.team_name || n.team) : null, n.imported ? h('span.tag.ok', {}, '已匯入') : null)));
        const all = h('input', { type: 'checkbox', checked: true, onchange: () => boxes.forEach((b) => { b.firstChild.checked = all.checked; }) });
        list.replaceChildren(h('label.check.all', {}, all, h('b', {}, `全選（共 ${remote.length} 篇）`)), h('div.scroll', {}, boxes),
          h('div.form-actions', {}, h('button.btn.primary', { type: 'button', onclick: guard(async () => {
            const picked = Array.from(list.querySelectorAll('.scroll input:checked')).map((b) => remote[b.dataset.i]);
            if (!picked.length) return toast('請至少選擇一篇筆記', true);
            const notes = picked.map((n) => ({ id: n.id, team: n.team, team_name: n.team_name, title: n.title }));
            await track((await api('POST', '/api/import/hackmd/run', { token: token.value, notes, folder_id: selValue(folder), localize: localize.checked })).job);
          }) }, '匯入選取的筆記')));
      }) }, '讀取筆記清單')),
      list);

    const panes = [paneFiles, paneUrls, paneApi];
    const tabs = h('div.tabs', {}, ['檔案 (.md / .zip)', 'HackMD 網址', 'HackMD API（全部筆記）'].map((label, i) =>
      h('button' + (i === 0 ? '.active' : ''), { type: 'button', onclick: (ev) => {
        panes.forEach((p, j) => { p.hidden = i !== j; });
        tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === ev.currentTarget));
      } }, label)));
    const m = modal('匯入筆記', h('div', {}, tabs, common, ...panes, status), { wide: true });
  }

  // ================================================================ history / trash
  const historyDialog = guard(async () => {
    const note = state.current;
    await flushSave();
    const revs = await api('GET', `/api/notes/${note.id}/revisions`);
    const pre = h('pre.rev-content', {}, revs.length ? '選擇左側的版本以檢視內容' : '');
    const restore = h('button.btn.primary', { hidden: true }, '還原成這個版本');
    let picked = null;
    const items = revs.map((r) => h('button.rev', { onclick: guard(async (ev) => {
      picked = await api('GET', '/api/revisions/' + r.id);
      pre.textContent = picked.content;
      restore.hidden = false;
      items.forEach((b) => b.classList.toggle('active', b === ev.currentTarget));
    }) }, h('b', {}, fmtDate(r.created_at)), h('small', {}, `${r.size} 字元`)));
    restore.onclick = () => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: picked.content } });
      m.close();
      toast('已還原（目前的內容也會保留在版本紀錄中）');
    };
    const m = modal('版本紀錄', revs.length
      ? h('div.rev-layout', {}, h('div.rev-list', {}, items), h('div.rev-view', {}, pre, h('div.form-actions', {}, restore)))
      : h('p.muted', {}, '還沒有舊版本。編輯時系統會自動保留舊版（約每 10 分鐘一份，最多 50 份）。'), { wide: true });
  });

  const trashDialog = guard(async () => {
    const list = h('div.trash-list');
    async function load() {
      const items = await api('GET', '/api/trash');
      list.replaceChildren(...items.map((n) => h('div.trash-row', {},
        h('span.label', {}, n.title), h('small.muted', {}, fmtDate(n.deleted_at)),
        h('button.btn', { onclick: guard(async () => {
          const res = await api('POST', `/api/notes/${n.id}/restore`, {});
          if (res.alias_cleared) toast(`已還原。代號「${res.alias_cleared}」已被其他筆記使用，這篇的代號已清除`, true);
          await load(); await loadTree();
        }) }, '還原'),
        h('button.btn.danger', { onclick: guard(async () => {
          if (await confirmBox('永久刪除', `永久刪除「${n.title}」？此動作無法復原。`, '永久刪除', true)) {
            await api('DELETE', `/api/notes/${n.id}?permanent=1`); await load(); await loadTree();
          }
        }) }, '永久刪除'))));
      if (!items.length) list.append(h('p.muted', {}, '垃圾桶是空的'));
      empty.hidden = !items.length;
    }
    const empty = h('button.btn.danger', { onclick: guard(async () => {
      if (await confirmBox('清空垃圾桶', '永久刪除垃圾桶中的所有筆記？此動作無法復原。', '清空', true)) {
        await api('DELETE', '/api/trash'); await load(); await loadTree();
      }
    }) }, '清空垃圾桶');
    modal('垃圾桶', h('div', {}, list, h('div.form-actions', {}, empty)), { wide: true });
    await load();
  });

  // ================================================================ wiring
  $('btn-new-note').addEventListener('click', () => newNote());
  $('btn-new-folder').addEventListener('click', () => newFolder(state.selFolder === null ? undefined : state.selFolder));
  $('btn-import').addEventListener('click', importDialog);
  $('btn-trash').addEventListener('click', trashDialog);
  $('btn-theme').addEventListener('click', toggleTheme);
  $('btn-share').addEventListener('click', shareDialog);
  // 這兩個元件來自較新的頁面樣板；若伺服器還沒重啟（樣板是舊的），略過它們而不是讓整個介面停擺
  if ($('btn-alias')) $('btn-alias').addEventListener('click', () => { if (state.current) aliasDialog(state.current); });
  if (!$('btn-alias') || !$('sel-viewmode')) setTimeout(() => toast('程式檔已更新，但伺服器還在使用舊的頁面樣板：請重新啟動 LocalMD 服務', true), 500);
  if ($('sel-viewmode')) $('sel-viewmode').addEventListener('change', guard(async (ev) => {
    const n = state.current, mode = ev.target.value;
    try {
      const meta = await api('PATCH', '/api/notes/' + n.id, { view_mode: mode });
      if (meta.view_mode !== mode) throw new Error('伺服器尚未更新，請重新啟動 LocalMD 服務後再試');
      n.view_mode = mode;
      toast(mode === 'book' ? '已設為書本模式' : '已設為瀏覽模式');
    } catch (e) { ev.target.value = n.view_mode === 'book' ? 'book' : 'view'; throw e; }
  }));
  $('btn-side').addEventListener('click', () => {
    if (window.innerWidth < 900) $('app').classList.toggle('side-open'); else $('app').classList.toggle('side-hidden');
  });
  $('btn-more').addEventListener('click', (ev) => {
    const n = state.current;
    popMenu(ev.currentTarget, [
      { label: '版本紀錄', run: historyDialog },
      { label: '移動到資料夾…', run: () => moveNote(state.notes.find((x) => x.id === n.id) || n) },
      { label: '複製筆記連結（Markdown）', run: () => copyText(`[${n.title}](/n/${n.id})`).then(() => toast('已複製')) },
      { label: '下載 .md', run: async () => { await flushSave(); location.href = url('/api/export/note/' + n.id); } },
      '-',
      { label: '移到垃圾桶', danger: true, run: () => deleteNote(n) },
    ]);
  });
  $('mode-switch').addEventListener('click', (ev) => { if (ev.target.dataset.mode) setMode(ev.target.dataset.mode); });
  window.addEventListener('hashchange', route);
  window.addEventListener('beforeunload', (ev) => { if (state.dirty) { flushSave(); ev.preventDefault(); ev.returnValue = ''; } });

  setupEditor();
  setMode(state.mode);
  loadTree().then(route).catch((e) => {
    if (e.status === 401) location.href = url('/login'); else toast(e.message, true);
  });
})();
