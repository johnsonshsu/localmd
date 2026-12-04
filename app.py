"""LocalMD - 自架的 HackMD 風格 Markdown 筆記系統 (Flask + SQLite)。"""
import hashlib
import io
import os
import re
import secrets
import sqlite3
import string
import tempfile
import threading
import time
import zipfile
from datetime import datetime, timedelta, timezone
from functools import wraps
from pathlib import Path
from urllib.parse import unquote, urlparse

from flask import (Flask, abort, g, jsonify, redirect, render_template, request,
                   send_file, send_from_directory, session, url_for)
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.security import check_password_hash, generate_password_hash

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get('LOCALMD_DATA', BASE_DIR / 'data'))
UPLOAD_DIR = DATA_DIR / 'uploads'
DB_PATH = DATA_DIR / 'localmd.db'
UPLOAD_EXTS = {'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico', 'pdf', 'mp4', 'webm', 'mp3'}
ID_ALPHABET = string.ascii_letters + string.digits
UNTITLED = '未命名筆記'
# 只輸入筆記代號匯入時，固定到這個 HackMD 帳號底下找： https://hackmd.io/@<帳號>/<代號>
# （要換帳號可改這裡，或設定環境變數 LOCALMD_HACKMD_USER）
HACKMD_USER = os.environ.get('LOCALMD_HACKMD_USER', '').strip().lstrip('@') or 'johnsonnote'

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS folders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    parent_id INTEGER REFERENCES folders(id)
);
CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '',
    folder_id INTEGER REFERENCES folders(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    share_mode TEXT NOT NULL DEFAULT 'private',
    share_token TEXT UNIQUE,
    share_pw TEXT,
    hackmd_id TEXT,
    hackmd_short TEXT,
    hackmd_permalink TEXT
);
CREATE TABLE IF NOT EXISTS revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    saved_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS previews (
    url TEXT PRIMARY KEY,
    title TEXT,
    description TEXT,
    fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_folder ON notes(folder_id);
CREATE INDEX IF NOT EXISTS idx_notes_hackmd ON notes(hackmd_id);
CREATE INDEX IF NOT EXISTS idx_rev_note ON revisions(note_id);
"""


# ---------------------------------------------------------------- database

def connect_db():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB_PATH, timeout=30)
    con.row_factory = sqlite3.Row
    con.execute('PRAGMA journal_mode=WAL')
    con.execute('PRAGMA foreign_keys=ON')
    return con


def get_db():
    if 'db' not in g:
        g.db = connect_db()
    return g.db


def get_setting(db, key, default=None):
    row = db.execute('SELECT value FROM settings WHERE key=?', (key,)).fetchone()
    return row['value'] if row else default


def set_setting(db, key, value):
    db.execute('INSERT INTO settings(key,value) VALUES(?,?) '
               'ON CONFLICT(key) DO UPDATE SET value=excluded.value', (key, value))


def init_db():
    con = connect_db()
    con.executescript(SCHEMA)
    # migration: each note has exactly one reading mode ('view' or 'book'), chosen by the owner
    if 'view_mode' not in [r['name'] for r in con.execute('PRAGMA table_info(notes)')]:
        con.execute("ALTER TABLE notes ADD COLUMN view_mode TEXT NOT NULL DEFAULT 'view'")
    # keep stored titles in step with the current title rule (first-line heading wins)
    for r in con.execute('SELECT id, title, content FROM notes').fetchall():
        derived = derive_meta(r['content'])[0]
        if derived and derived != r['title']:
            con.execute('UPDATE notes SET title=? WHERE id=?', (derived, r['id']))
    # 代號 (hackmd_permalink) must be unique among live notes because it is part of public URLs.
    # Clear any older duplicates (keep the earliest note), then let the database enforce it.
    dups = con.execute(
        'SELECT hackmd_permalink FROM notes WHERE deleted_at IS NULL AND hackmd_permalink IS NOT NULL '
        'GROUP BY hackmd_permalink HAVING COUNT(*) > 1').fetchall()
    for d in dups:
        keep = con.execute('SELECT id FROM notes WHERE deleted_at IS NULL AND hackmd_permalink=? '
                           'ORDER BY created_at, id LIMIT 1', (d['hackmd_permalink'],)).fetchone()['id']
        con.execute('UPDATE notes SET hackmd_permalink=NULL WHERE deleted_at IS NULL AND hackmd_permalink=? '
                    'AND id!=?', (d['hackmd_permalink'], keep))
    con.execute('CREATE UNIQUE INDEX IF NOT EXISTS idx_notes_alias ON notes(hackmd_permalink) '
                'WHERE deleted_at IS NULL AND hackmd_permalink IS NOT NULL')
    if not get_setting(con, 'secret_key'):
        set_setting(con, 'secret_key', secrets.token_hex(32))
    con.commit()
    key = get_setting(con, 'secret_key')
    con.close()
    return key


def now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def new_note_id(db):
    while True:
        nid = ''.join(secrets.choice(ID_ALPHABET) for _ in range(12))
        if not db.execute('SELECT 1 FROM notes WHERE id=?', (nid,)).fetchone():
            return nid


# ---------------------------------------------------------------- note helpers

FM_RE = re.compile(r'\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|\Z)', re.S)
HACKMD_LINK_RE = re.compile(r'https?://hackmd\.io/[^\s)\]"\'<>]+')
LOCAL_LINK_RE = re.compile(r'/(?:n|v|b)/([A-Za-z0-9]{12})(?![A-Za-z0-9])')  # with or without a site prefix
ALIAS_RE = r'[\w\-.]{1,100}'   # a note's 代號 (same idea as HackMD's permalink)
ALIAS_LINK_RE = re.compile(r'\(\s*<?/n/(' + ALIAS_RE + r')>?\s*(?:"[^"]*"\s*)?\)')
LINK_TARGET_RE = re.compile(r'(?:\]\(\s*<?|\bhref=["\'])([^\s)>"\']+)')   # markdown / html link targets
RESERVED_ALIASES = {'login', 'logout', 'setup', 'static', 'uploads', 'api', 'n', 'v', 'b', 's'}
HACKMD_SUFFIXES = {'edit', 'download', 'publish', 'slide', 'view', 'both', 'info'}


def derive_meta(content):
    """Return (title or None, [tags]) the way HackMD derives them from content."""
    title, tags, body = None, [], content
    m = FM_RE.match(content)
    if m:
        fm, body = m.group(1), content[m.end():]
        t = re.search(r'^title:[ \t]*(.+)$', fm, re.M)
        if t:
            title = t.group(1).strip().strip('"\'')
        tg = re.search(r'^tags:[ \t]*(.+)$', fm, re.M)
        if tg:        # tags: 課程教材, AI, ERP班   /   tags: [a, b]
            tags = [x.strip().strip('"\'') for x in tg.group(1).strip().strip('[]').split(',')]
        else:         # tags:\n  - 課程教材\n  - AI
            block = re.search(r'^tags:[ \t]*\r?\n((?:[ \t]*-[ \t]*.+(?:\r?\n|$))+)', fm, re.M)
            if block:
                tags = [x.strip().strip('"\'') for x in re.findall(r'^[ \t]*-[ \t]*(.+)$', block.group(1), re.M)]
    if not title:
        stripped = re.sub(r'^(```|~~~).*?^\1[ \t]*$', '', body, flags=re.S | re.M)
        heading = r'#{1,6}[ \t]+(?!tags:)(.+?)[ \t]*#*[ \t]*$'
        # 1) a heading of any level on the first non-empty line (what HackMD users expect: the first
        #    line names the note), 2) otherwise the first "# H1", 3) otherwise the first heading at all
        first = re.match(r'\s*' + heading, stripped, re.M | re.I)
        h = first or re.search(r'^#[ \t]+(.+?)[ \t]*#*[ \t]*$', stripped, re.M)
        setext = re.search(r'^([^\s#>\-*`|].*)\n=+[ \t]*$', stripped, re.M)  # "Title\n===" style
        if not first and setext and (not h or setext.start() < h.start()):
            h = setext
        if not h:
            h = re.search(r'^' + heading, stripped, re.M | re.I)
        if h:
            title = re.sub(r'[*_`~]|\[([^\]]*)\]\([^)]*\)', r'\1', h.group(1)).strip()
    m2 = re.search(r'^#{1,6}[ \t]*tags:[ \t]*(.+)$', body, re.M | re.I)
    if m2:
        tags += re.findall(r'`([^`]+)`', m2.group(1))
    seen, out = set(), []
    for t in tags:
        t = t.strip()
        if t and t not in seen:
            seen.add(t)
            out.append(t)
    return (title[:200] if title else None), out


def hackmd_key(url):
    """Extract the note identifier (id / shortId / permalink) from a hackmd.io URL."""
    segs = [unquote(s) for s in urlparse(url).path.split('/') if s]
    while segs and segs[-1] in HACKMD_SUFFIXES:
        segs.pop()
    if not segs:
        return None
    last = [s for s in segs[-1].split('/') if s]  # book chapter urls embed an encoded path
    if not last or last[-1].startswith('@'):
        return None
    return last[-1]


def find_by_hackmd_key(db, key):
    if not key:
        return None
    row = db.execute(
        'SELECT id FROM notes WHERE deleted_at IS NULL AND '
        '(hackmd_id=? OR hackmd_short=? OR hackmd_permalink=?) LIMIT 1', (key, key, key)).fetchone()
    return row['id'] if row else None


def resolve_links(db, content):
    """Return (linkmap: url -> local note id, linked: all local note ids referenced, aliasmap: 代號 -> id)."""
    linkmap, linked = {}, []
    for url in set(HACKMD_LINK_RE.findall(content)):
        url = url.rstrip('.,;')
        nid = find_by_hackmd_key(db, hackmd_key(url))
        if nid:
            linkmap[url] = nid
            linked.append(nid)
    for alias in set(ALIAS_LINK_RE.findall(content)):  # [章節](/n/代號)
        nid = find_by_hackmd_key(db, alias)
        if nid:
            linkmap['/n/' + alias] = nid
            linked.append(nid)
    ids = set(LOCAL_LINK_RE.findall(content))
    if ids:
        q = 'SELECT id FROM notes WHERE deleted_at IS NULL AND id IN (%s)' % ','.join('?' * len(ids))
        linked += [r['id'] for r in db.execute(q, tuple(ids))]
    # Links written as "<this site>/<代號>" (or just "代號"): collect every link target's last path
    # segment and see which ones are a note's 代號. The browser decides whether a given link really
    # points at this site (it knows the public host name; behind a reverse proxy the server may not).
    candidates = set()
    for url in set(LINK_TARGET_RE.findall(content)):
        seg = unquote(urlparse(url).path.rstrip('/').rsplit('/', 1)[-1])
        if seg and re.fullmatch(ALIAS_RE, seg):
            candidates.add(seg)
    aliasmap = {}
    candidates = sorted(candidates)
    for i in range(0, len(candidates), 500):
        chunk = candidates[i:i + 500]
        q = ('SELECT id, hackmd_permalink FROM notes WHERE deleted_at IS NULL AND hackmd_permalink IN (%s)'
             % ','.join('?' * len(chunk)))
        for r in db.execute(q, tuple(chunk)):
            aliasmap[r['hackmd_permalink']] = r['id']
            linked.append(r['id'])
    return linkmap, sorted(set(linked)), aliasmap


# ---- {%preview 網址 %} link cards -------------------------------------------------------------
# Page titles are fetched once, in the background, when the owner saves a note, and cached in the
# database. Readers never trigger a fetch, so the site cannot be used to probe other servers.
PREVIEW_RE = re.compile(r'\{%\s*preview\s+(https?://[^\s%}]+)\s*%\}')
_preview_inflight, _preview_lock = set(), threading.Lock()


def preview_urls(content):
    return sorted(set(PREVIEW_RE.findall(content)))[:100]


def get_previews(db, content):
    out = {}
    for url in preview_urls(content):
        r = db.execute('SELECT title, description FROM previews WHERE url=?', (url,)).fetchone()
        if r and r['title']:
            out[url] = {'title': r['title'], 'description': r['description'] or ''}
    return out


def queue_previews(db, content):
    retry_before = (datetime.now(timezone.utc) - timedelta(days=1)).strftime('%Y-%m-%dT%H:%M:%SZ')
    todo = []
    for url in preview_urls(content):
        r = db.execute('SELECT title, fetched_at FROM previews WHERE url=?', (url,)).fetchone()
        if r and (r['title'] or r['fetched_at'] > retry_before):
            continue   # known, or failed recently
        with _preview_lock:
            if url in _preview_inflight:
                continue
            _preview_inflight.add(url)
        todo.append(url)
    if todo:
        threading.Thread(target=_fetch_previews, args=(todo,), daemon=True).start()


def _fetch_previews(urls):
    con = connect_db()
    try:
        for url in urls:
            try:
                title, desc = importer.fetch_preview(url)
            except Exception:   # unreachable / blocked / not HTML: remember the failure, show the bare link
                title, desc = None, None
            con.execute('INSERT INTO previews(url,title,description,fetched_at) VALUES(?,?,?,?) '
                        'ON CONFLICT(url) DO UPDATE SET title=excluded.title, description=excluded.description, '
                        'fetched_at=excluded.fetched_at', (url, title, desc, now_iso()))
            con.commit()
    finally:
        con.close()
        with _preview_lock:
            _preview_inflight.difference_update(urls)


def note_meta(row):
    return {
        'id': row['id'], 'title': row['title'], 'folder_id': row['folder_id'],
        'tags': [t for t in row['tags'].split(',') if t],
        'created_at': row['created_at'], 'updated_at': row['updated_at'],
        'share_mode': row['share_mode'], 'deleted_at': row['deleted_at'], 'view_mode': row['view_mode'],
        'alias': row['hackmd_permalink'],
    }


def note_payload(db, row, allowed=None, public=False):
    linkmap, linked, aliasmap = resolve_links(db, row['content'])
    if allowed is not None:
        linkmap = {u: i for u, i in linkmap.items() if i in allowed}
        aliasmap = {a: i for a, i in aliasmap.items() if i in allowed}
        linked = [i for i in linked if i in allowed]
    d = {
        'id': row['id'], 'title': row['title'], 'content': row['content'],
        'tags': [t for t in row['tags'].split(',') if t],
        'created_at': row['created_at'], 'updated_at': row['updated_at'],
        'linkmap': linkmap, 'linked': linked, 'aliasmap': aliasmap, 'view_mode': row['view_mode'],
        'previews': get_previews(db, row['content']),
    }
    if not public:
        d.update(folder_id=row['folder_id'], share_mode=row['share_mode'],
                 share_token=row['share_token'], has_share_pw=bool(row['share_pw']),
                 hackmd_id=row['hackmd_id'], deleted_at=row['deleted_at'], alias=row['hackmd_permalink'])
    return d


def save_note_content(db, row, content, keep_revision=True):
    """Update a note's content, deriving title/tags and snapshotting the old version."""
    if content == row['content']:
        return
    now = now_iso()
    if keep_revision and row['content'].strip():
        last = db.execute('SELECT saved_at FROM revisions WHERE note_id=? ORDER BY id DESC LIMIT 1',
                          (row['id'],)).fetchone()
        cutoff = (datetime.now(timezone.utc) - timedelta(minutes=10)).strftime('%Y-%m-%dT%H:%M:%SZ')
        if not last or last['saved_at'] < cutoff:
            db.execute('INSERT INTO revisions(note_id,title,content,created_at,saved_at) VALUES(?,?,?,?,?)',
                       (row['id'], row['title'], row['content'], row['updated_at'], now))
            db.execute('DELETE FROM revisions WHERE note_id=? AND id NOT IN '
                       '(SELECT id FROM revisions WHERE note_id=? ORDER BY id DESC LIMIT 50)',
                       (row['id'], row['id']))
    title, tags = derive_meta(content)
    db.execute('UPDATE notes SET content=?, title=?, tags=?, updated_at=? WHERE id=?',
               (content, title or row['title'] or UNTITLED, ','.join(tags), now, row['id']))
    queue_previews(db, content)


def create_note(db, content='', folder_id=None, title=None, hackmd=None, created_at=None, updated_at=None,
                view_mode='view'):
    derived, tags = derive_meta(content)
    nid = new_note_id(db)
    now = now_iso()
    hackmd = dict(hackmd or {})
    if hackmd.get('permalink') and db.execute(
            'SELECT 1 FROM notes WHERE deleted_at IS NULL AND hackmd_permalink=?', (hackmd['permalink'],)).fetchone():
        hackmd['permalink'] = None   # 代號 already belongs to another note: it must stay unique
    db.execute(
        'INSERT INTO notes(id,title,content,tags,folder_id,created_at,updated_at,'
        'hackmd_id,hackmd_short,hackmd_permalink,view_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        (nid, derived or title or UNTITLED, content, ','.join(tags), folder_id,
         created_at or now, updated_at or now,
         hackmd.get('id'), hackmd.get('short'), hackmd.get('permalink'), view_mode))
    queue_previews(db, content)
    return nid


def get_or_create_folder(db, name, parent_id):
    name = name.strip()[:100] or '未命名資料夾'
    row = db.execute('SELECT id FROM folders WHERE name=? AND parent_id IS ?', (name, parent_id)).fetchone()
    if row:
        return row['id']
    return db.execute('INSERT INTO folders(name,parent_id) VALUES(?,?)', (name, parent_id)).lastrowid


def save_upload_bytes(data, ext):
    """Store bytes under data/uploads/YYYYMM/ and return the public URL."""
    ext = ext.lower().lstrip('.')
    if ext not in UPLOAD_EXTS:
        raise ValueError('不支援的檔案類型: ' + ext)
    sub = datetime.now().strftime('%Y%m')
    (UPLOAD_DIR / sub).mkdir(parents=True, exist_ok=True)
    name = secrets.token_urlsafe(12).replace('-', 'a').replace('_', 'b') + '.' + ext
    (UPLOAD_DIR / sub / name).write_bytes(data)
    return f'/uploads/{sub}/{name}'


# ---------------------------------------------------------------- app

app = Flask(__name__)
app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)
app.config.update(
    SECRET_KEY=init_db(),
    SESSION_COOKIE_NAME='localmd',
    # When hosted under a virtual directory (serve.py --prefix /localmd) keep the cookie to that path.
    SESSION_COOKIE_PATH=('/' + os.environ.get('LOCALMD_PREFIX', '').strip('/')).rstrip('/') or '/',
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE='Lax',
    SESSION_COOKIE_SECURE=os.environ.get('LOCALMD_HTTPS') == '1',  # set when the site is served over HTTPS only
    PERMANENT_SESSION_LIFETIME=timedelta(days=30),
    MAX_CONTENT_LENGTH=300 * 1024 * 1024,
    JSON_AS_ASCII=False,
)
app.json.ensure_ascii = False

import importer  # noqa: E402  (needs the helpers above)

CSP = ("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; "
       "img-src * data: blob:; media-src * data: blob:; font-src 'self' data:; frame-src 'self' https:; "
       "connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'")


@app.url_defaults
def static_cache_buster(endpoint, values):
    """Append ?v=<file mtime> to static URLs so browsers never pair new pages with stale JS/CSS."""
    if endpoint == 'static' and values.get('filename'):
        try:
            values['v'] = int(os.path.getmtime(os.path.join(app.static_folder, values['filename'])))
        except OSError:
            pass


@app.teardown_appcontext
def close_db(_exc):
    db = g.pop('db', None)
    if db is not None:
        db.close()


@app.after_request
def security_headers(resp):
    resp.headers.setdefault('X-Content-Type-Options', 'nosniff')
    resp.headers.setdefault('Referrer-Policy', 'strict-origin-when-cross-origin')
    if resp.mimetype == 'text/html':
        resp.headers.setdefault('Content-Security-Policy', CSP)
        resp.headers.setdefault('Cache-Control', 'no-store')
    return resp


@app.before_request
def csrf_guard():
    # State-changing API calls must come from our own scripts (custom header => not a cross-site form).
    if request.path.startswith('/api/') and request.method not in ('GET', 'HEAD', 'OPTIONS'):
        if request.headers.get('X-Requested-With') != 'LocalMD':
            return jsonify(error='bad request'), 400


def is_owner():
    return bool(session.get('owner'))


def has_admin():
    return bool(get_setting(get_db(), 'admin_pw'))


def owner_page(f):
    @wraps(f)
    def wrapper(*a, **kw):
        if not has_admin():
            return redirect(url_for('setup'))
        if not is_owner():
            return redirect(url_for('login', next=request.full_path.rstrip('?')))
        return f(*a, **kw)
    return wrapper


def owner_api(f):
    @wraps(f)
    def wrapper(*a, **kw):
        if not is_owner():
            return jsonify(error='請先登入'), 401
        return f(*a, **kw)
    return wrapper


# --- brute-force throttling (in memory) ---
_fails, _fail_lock = {}, threading.Lock()


def throttled(key):
    with _fail_lock:
        return _fails.get(key, (0, 0))[1] > time.time()


def record_fail(key):
    with _fail_lock:
        n = _fails.get(key, (0, 0))[0] + 1
        _fails[key] = (0, time.time() + 300) if n >= 5 else (n, 0)


def clear_fail(key):
    with _fail_lock:
        _fails.pop(key, None)


def client_ip():
    """Client address for throttling; IIS/ARR may append the port to X-Forwarded-For."""
    ip = request.remote_addr or ''
    m = re.match(r'^(\d+\.\d+\.\d+\.\d+):\d+$', ip) or re.match(r'^\[(.+)\]:\d+$', ip)
    return m.group(1) if m else ip


def safe_next(target):
    """`target` is an app-relative path (no site prefix); returns a safe same-site redirect URL."""
    if target and target.startswith('/') and not target.startswith('//') and '\\' not in target:
        return request.script_root + target
    return url_for('index')


# ---------------------------------------------------------------- pages

@app.route('/')
@owner_page
def index():
    return render_template('app.html')


@app.route('/setup', methods=['GET', 'POST'])
def setup():
    db = get_db()
    if has_admin():
        return redirect(url_for('login'))
    error = None
    if request.method == 'POST':
        pw, pw2 = request.form.get('password', ''), request.form.get('password2', '')
        if len(pw) < 8:
            error = '密碼至少需要 8 個字元'
        elif pw != pw2:
            error = '兩次輸入的密碼不一致'
        else:
            set_setting(db, 'admin_pw', generate_password_hash(pw))
            db.commit()
            session.permanent = True
            session['owner'] = True
            return redirect(url_for('index'))
    return render_template('auth.html', mode='setup', error=error)


@app.route('/login', methods=['GET', 'POST'])
def login():
    if not has_admin():
        return redirect(url_for('setup'))
    error = None
    nxt = request.values.get('next', '')
    if request.method == 'POST':
        key = 'login:' + client_ip()
        if throttled(key):
            error = '嘗試次數過多，請 5 分鐘後再試'
        elif check_password_hash(get_setting(get_db(), 'admin_pw'), request.form.get('password', '')):
            clear_fail(key)
            session.permanent = True
            session['owner'] = True
            session.pop('temp_owner', None)   # a real login: do not end it after a quick edit
            return redirect(safe_next(nxt))
        else:
            record_fail(key)
            error = '密碼錯誤'
    return render_template('auth.html', mode='login', error=error, next=nxt)


@app.post('/api/login')
def api_login():
    """Password check from the reading page's 「編輯文章」 button (same throttling as the login page).

    The session it creates is not "permanent": it ends when the browser is closed, because this is
    typically used on a classroom computer rather than the owner's own machine.
    """
    if not has_admin():
        return jsonify(error='尚未設定管理密碼'), 400
    key = 'login:' + client_ip()
    if throttled(key):
        return jsonify(error='嘗試次數過多，請 5 分鐘後再試'), 429
    pw = (request.get_json(force=True).get('password') or '')
    if not check_password_hash(get_setting(get_db(), 'admin_pw'), pw):
        record_fail(key)
        return jsonify(error='密碼錯誤'), 403
    clear_fail(key)
    if not session.get('owner'):
        session['temp_owner'] = True   # granted only for this edit: ended again by 「完成並返回」
    session['owner'] = True
    return jsonify(ok=True)


@app.post('/api/login/end')
def api_login_end():
    """End an edit session that was opened with 「編輯文章」 (a normal login is left alone)."""
    if session.pop('temp_owner', None):
        session.pop('owner', None)
        return jsonify(ended=True)
    return jsonify(ended=False)


@app.route('/logout', methods=['POST'])
def logout():
    session.pop('owner', None)
    return redirect(url_for('login'))


def _owner_note_or_404(note_id):
    row = get_db().execute('SELECT * FROM notes WHERE id=?', (note_id,)).fetchone()
    if not row:
        abort(404)
    return row


def read_path(row):
    """Public reading address of a note: /v/<代號> when it has one, else /v/<id> (owner) ."""
    return '/v/' + (row['hackmd_permalink'] or row['id'])


@app.route('/v/<note_id>')
def view_note(note_id):
    """Reading page, addressed by 代號 or id: /v/<代號>.

    The owner always gets in. Visitors get in only when the note is shared (with the password gate
    when one is set). The layout (瀏覽 / 書本) is a fixed property of the note, not a per-visit choice.
    """
    db = get_db()
    row = db.execute('SELECT * FROM notes WHERE id=?', (note_id,)).fetchone()
    if not row:
        nid = find_by_hackmd_key(db, note_id)
        row = db.execute('SELECT * FROM notes WHERE id=?', (nid,)).fetchone() if nid else None
    if is_owner():
        if not row:
            abort(404)
        return render_template('view.html', title=row['title'],
                               cfg={'mode': row['view_mode'], 'noteId': row['id'], 'owner': True})
    if row and not row['deleted_at'] and row['share_mode'] != 'private':
        title = row['title'] if _share_unlocked(row) else '受保護的筆記'
        return render_template('view.html', title=title,
                               cfg={'mode': row['view_mode'], 'share': row['share_token'], 'owner': False})
    if not has_admin():
        return redirect(url_for('setup'))
    # unknown and private notes look the same to visitors: both just ask for the owner's login
    return redirect(url_for('login', next=request.full_path.rstrip('?')))


@app.route('/b/<note_id>')
@owner_page
def book_note(note_id):
    return redirect(url_for('view_note', note_id=note_id))  # old links


@app.route('/n/<note_id>')
def note_link(note_id):
    """Canonical internal link: owners see the view page, visitors the shared page (if shared)."""
    if not get_db().execute('SELECT 1 FROM notes WHERE id=?', (note_id,)).fetchone():
        note_id = find_by_hackmd_key(get_db(), note_id) or note_id   # /n/代號
    row = get_db().execute('SELECT * FROM notes WHERE id=?', (note_id,)).fetchone()
    if is_owner():
        return redirect(request.script_root + (read_path(row) if row else '/v/' + note_id))
    if row and not row['deleted_at'] and row['share_mode'] != 'private':
        if row['hackmd_permalink']:
            return redirect(request.script_root + read_path(row))
        return redirect(request.script_root + '/s/' + row['share_token'])
    return redirect(url_for('login', next=request.path))


@app.route('/<alias>')
def alias_link(alias):
    """<site>/<代號> : the short, readable address of a note (like hackmd.io/@user/permalink)."""
    nid = find_by_hackmd_key(get_db(), alias)
    if not nid:
        abort(404)
    return note_link(nid)


def _shared_row(token):
    return get_db().execute("SELECT * FROM notes WHERE share_token=? AND deleted_at IS NULL "
                            "AND share_mode!='private'", (token,)).fetchone()


@app.route('/s/<token>')
@app.route('/s/<token>/book')
def shared(token):
    row = _shared_row(token)
    if not row:
        return render_template('auth.html', mode='notfound'), 404
    if request.path.endswith('/book'):
        return redirect(request.script_root + '/s/' + token)  # old links: the mode now comes from the note
    # Never leak the title of a password-protected note before it is unlocked.
    title = row['title'] if _share_unlocked(row) else '受保護的筆記'
    return render_template('view.html', title=title,
                           cfg={'mode': row['view_mode'], 'share': token, 'owner': False})


@app.route('/uploads/<path:name>')
def uploads(name):
    resp = send_from_directory(UPLOAD_DIR, name, max_age=31536000)
    # Uploaded files are user content: never let them run script in our origin.
    resp.headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox"
    if name.lower().endswith('.pdf'):
        resp.headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; object-src 'self'"
    return resp


# ---------------------------------------------------------------- API: tree / folders

@app.get('/api/tree')
@owner_api
def api_tree():
    db = get_db()
    folders = [dict(r) for r in db.execute('SELECT id,name,parent_id FROM folders ORDER BY name COLLATE NOCASE')]
    notes = [note_meta(r) for r in db.execute(
        'SELECT * FROM notes WHERE deleted_at IS NULL ORDER BY title COLLATE NOCASE')]
    trash = db.execute('SELECT COUNT(*) c FROM notes WHERE deleted_at IS NOT NULL').fetchone()['c']
    return jsonify(folders=folders, notes=notes, trash_count=trash, hackmd_user=HACKMD_USER)


def _folder_exists(db, fid):
    return fid is None or db.execute('SELECT 1 FROM folders WHERE id=?', (fid,)).fetchone() is not None


@app.post('/api/folders')
@owner_api
def api_folder_create():
    db = get_db()
    data = request.get_json(force=True)
    name = (data.get('name') or '').strip()[:100]
    parent = data.get('parent_id')
    if not name or not _folder_exists(db, parent):
        return jsonify(error='資料夾名稱不可為空'), 400
    fid = db.execute('INSERT INTO folders(name,parent_id) VALUES(?,?)', (name, parent)).lastrowid
    db.commit()
    return jsonify(id=fid, name=name, parent_id=parent)


@app.patch('/api/folders/<int:fid>')
@owner_api
def api_folder_update(fid):
    db = get_db()
    data = request.get_json(force=True)
    if not _folder_exists(db, fid):
        return jsonify(error='找不到資料夾'), 404
    if 'name' in data:
        name = (data['name'] or '').strip()[:100]
        if not name:
            return jsonify(error='資料夾名稱不可為空'), 400
        db.execute('UPDATE folders SET name=? WHERE id=?', (name, fid))
    if 'parent_id' in data:
        parent = data['parent_id']
        if not _folder_exists(db, parent):
            return jsonify(error='找不到目標資料夾'), 400
        cur = parent
        while cur is not None:  # refuse to move a folder into itself / its descendants
            if cur == fid:
                return jsonify(error='不能把資料夾移到自己底下'), 400
            cur = db.execute('SELECT parent_id FROM folders WHERE id=?', (cur,)).fetchone()['parent_id']
        db.execute('UPDATE folders SET parent_id=? WHERE id=?', (parent, fid))
    db.commit()
    return jsonify(ok=True)


@app.delete('/api/folders/<int:fid>')
@owner_api
def api_folder_delete(fid):
    """Delete a folder; its notes and sub-folders move up to the parent (nothing is lost)."""
    db = get_db()
    row = db.execute('SELECT parent_id FROM folders WHERE id=?', (fid,)).fetchone()
    if not row:
        return jsonify(error='找不到資料夾'), 404
    db.execute('UPDATE notes SET folder_id=? WHERE folder_id=?', (row['parent_id'], fid))
    db.execute('UPDATE folders SET parent_id=? WHERE parent_id=?', (row['parent_id'], fid))
    db.execute('DELETE FROM folders WHERE id=?', (fid,))
    db.commit()
    return jsonify(ok=True)


@app.post('/api/folders/<int:fid>/make-book')
@owner_api
def api_folder_make_book(fid):
    """Create a book note (table of contents) listing every note in the folder."""
    db = get_db()
    folder = db.execute('SELECT * FROM folders WHERE id=?', (fid,)).fetchone()
    if not folder:
        return jsonify(error='找不到資料夾'), 404

    def section(folder_id, depth):
        lines = []
        for n in db.execute('SELECT id,title FROM notes WHERE folder_id=? AND deleted_at IS NULL '
                            'ORDER BY title COLLATE NOCASE', (folder_id,)):
            lines.append(f"- [{n['title'].replace('[', '(').replace(']', ')')}](/n/{n['id']})")
        for sub in db.execute('SELECT id,name FROM folders WHERE parent_id=? ORDER BY name COLLATE NOCASE',
                              (folder_id,)):
            inner = section(sub['id'], depth + 1)
            if inner:
                lines += ['', '#' * min(depth + 1, 6) + ' ' + sub['name'], ''] + inner
        return lines

    body = section(fid, 1)
    if not body:
        return jsonify(error='這個資料夾裡沒有筆記'), 400
    content = f"# {folder['name']}\n\n" + '\n'.join(body) + '\n'
    nid = create_note(db, content, folder_id=fid, view_mode='book')
    db.commit()
    return jsonify(id=nid)


# ---------------------------------------------------------------- API: notes

@app.post('/api/notes')
@owner_api
def api_note_create():
    db = get_db()
    data = request.get_json(force=True)
    folder = data.get('folder_id')
    if not _folder_exists(db, folder):
        folder = None
    nid = create_note(db, data.get('content') or '', folder_id=folder, title=(data.get('title') or None))
    db.commit()
    return jsonify(id=nid)


@app.get('/api/notes/<note_id>')
@owner_api
def api_note_get(note_id):
    db = get_db()
    row = db.execute('SELECT * FROM notes WHERE id=?', (note_id,)).fetchone()
    if not row:
        return jsonify(error='找不到筆記'), 404
    queue_previews(db, row['content'])   # owner opened the note: fetch any link-card titles still missing
    return jsonify(note_payload(db, row))


@app.patch('/api/notes/<note_id>')
@owner_api
def api_note_update(note_id):
    db = get_db()
    row = db.execute('SELECT * FROM notes WHERE id=?', (note_id,)).fetchone()
    if not row:
        return jsonify(error='找不到筆記'), 404
    data = request.get_json(force=True)
    if 'alias' in data:
        # 代號：書本目錄用來連到這篇筆記的固定名稱（等同 HackMD 網址的最後一段）
        alias = (data['alias'] or '').strip()
        if alias and not re.fullmatch(ALIAS_RE, alias):
            return jsonify(error='代號只能使用文字、數字、底線 _、連字號 - 與句點 .（不可有空白或斜線）'), 400
        if alias.lower() in RESERVED_ALIASES:
            return jsonify(error=f'「{alias}」是系統保留的名稱，請換一個代號'), 400
        if alias:
            other = db.execute(
                'SELECT title FROM notes WHERE deleted_at IS NULL AND id!=? AND '
                '(id=? OR hackmd_id=? OR hackmd_short=? OR hackmd_permalink=?) LIMIT 1',
                (note_id, alias, alias, alias, alias)).fetchone()
            if other:
                return jsonify(error=f"這個代號已經被「{other['title']}」使用"), 409
        db.execute('UPDATE notes SET hackmd_permalink=? WHERE id=?', (alias or None, note_id))
    if 'content' in data and isinstance(data['content'], str):
        save_note_content(db, row, data['content'])
    if 'title' in data and (data['title'] or '').strip():
        # Only sticks while the content has no "# heading" / front-matter title of its own.
        cur = db.execute('SELECT content FROM notes WHERE id=?', (note_id,)).fetchone()['content']
        if not derive_meta(cur)[0]:
            db.execute('UPDATE notes SET title=? WHERE id=?', (data['title'].strip()[:200], note_id))
    if data.get('view_mode') in ('view', 'book'):
        db.execute('UPDATE notes SET view_mode=? WHERE id=?', (data['view_mode'], note_id))
    if 'folder_id' in data and _folder_exists(db, data['folder_id']):
        db.execute('UPDATE notes SET folder_id=? WHERE id=?', (data['folder_id'], note_id))
    db.commit()
    row = db.execute('SELECT * FROM notes WHERE id=?', (note_id,)).fetchone()
    return jsonify(note_meta(row))


@app.delete('/api/notes/<note_id>')
@owner_api
def api_note_delete(note_id):
    db = get_db()
    if request.args.get('permanent'):
        db.execute('DELETE FROM notes WHERE id=? AND deleted_at IS NOT NULL', (note_id,))
    else:
        db.execute('UPDATE notes SET deleted_at=? WHERE id=?', (now_iso(), note_id))
    db.commit()
    return jsonify(ok=True)


@app.post('/api/notes/<note_id>/restore')
@owner_api
def api_note_restore(note_id):
    db = get_db()
    row = db.execute('SELECT * FROM notes WHERE id=?', (note_id,)).fetchone()
    if not row:
        return jsonify(error='找不到筆記'), 404
    alias_cleared = None
    if row['hackmd_permalink'] and db.execute(
            'SELECT 1 FROM notes WHERE deleted_at IS NULL AND id!=? AND hackmd_permalink=?',
            (note_id, row['hackmd_permalink'])).fetchone():
        # while this note sat in the trash another note took its 代號: restore it without one
        alias_cleared = row['hackmd_permalink']
        db.execute('UPDATE notes SET hackmd_permalink=NULL WHERE id=?', (note_id,))
    db.execute('UPDATE notes SET deleted_at=NULL WHERE id=?', (note_id,))
    db.commit()
    return jsonify(ok=True, alias_cleared=alias_cleared)


@app.get('/api/trash')
@owner_api
def api_trash():
    rows = get_db().execute('SELECT * FROM notes WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC')
    return jsonify([note_meta(r) for r in rows])


@app.delete('/api/trash')
@owner_api
def api_trash_empty():
    db = get_db()
    db.execute('DELETE FROM notes WHERE deleted_at IS NOT NULL')
    db.commit()
    return jsonify(ok=True)


@app.get('/api/notes/<note_id>/revisions')
@owner_api
def api_revisions(note_id):
    rows = get_db().execute('SELECT id,title,created_at,length(content) AS size FROM revisions '
                            'WHERE note_id=? ORDER BY id DESC', (note_id,))
    return jsonify([dict(r) for r in rows])


@app.get('/api/revisions/<int:rid>')
@owner_api
def api_revision_get(rid):
    row = get_db().execute('SELECT * FROM revisions WHERE id=?', (rid,)).fetchone()
    if not row:
        return jsonify(error='找不到版本'), 404
    return jsonify(dict(row))


@app.put('/api/notes/<note_id>/share')
@owner_api
def api_note_share(note_id):
    db = get_db()
    row = db.execute('SELECT * FROM notes WHERE id=?', (note_id,)).fetchone()
    if not row:
        return jsonify(error='找不到筆記'), 404
    data = request.get_json(force=True)
    mode = data.get('mode')
    if mode not in ('private', 'link', 'password'):
        return jsonify(error='分享模式不正確'), 400
    token, pw_hash = row['share_token'], row['share_pw']
    if data.get('regenerate') or (mode != 'private' and not token):
        token = secrets.token_urlsafe(16)
    if mode == 'password':
        pw = data.get('password') or ''
        if pw:
            if len(pw) < 4:
                return jsonify(error='分享密碼至少需要 4 個字元'), 400
            pw_hash = generate_password_hash(pw)
        elif not pw_hash:
            return jsonify(error='請設定分享密碼'), 400
    else:
        pw_hash = None
    db.execute('UPDATE notes SET share_mode=?, share_token=?, share_pw=? WHERE id=?',
               (mode, token, pw_hash, note_id))
    db.commit()
    return jsonify(share_mode=mode, share_token=token, has_share_pw=bool(pw_hash))


@app.get('/api/search')
@owner_api
def api_search():
    q = (request.args.get('q') or '').strip()
    if not q:
        return jsonify([])
    like = '%' + q.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_') + '%'
    rows = get_db().execute(
        "SELECT * FROM notes WHERE deleted_at IS NULL AND (title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' "
        "OR tags LIKE ? ESCAPE '\\') ORDER BY (title LIKE ? ESCAPE '\\') DESC, updated_at DESC LIMIT 500",
        (like, like, like, like))
    out = []
    for r in rows:
        meta = note_meta(r)
        # snippet from the body only (the YAML front matter would just repeat the title and tags)
        body = FM_RE.sub('', r['content'], count=1)
        pos = body.lower().find(q.lower())
        if pos >= 0:
            start = max(0, pos - 40)
            text = ('…' if start else '') + body[start:pos + len(q) + 110]
        else:           # matched on title / tags only: show how the note begins
            text = body.strip()[:150]
        meta['snippet'] = re.sub(r'\s+', ' ', text).strip()
        out.append(meta)
    return jsonify(out)


# ---------------------------------------------------------------- API: uploads / export

@app.post('/api/upload')
@owner_api
def api_upload():
    f = request.files.get('file')
    if not f or not f.filename:
        return jsonify(error='沒有收到檔案'), 400
    ext = f.filename.rsplit('.', 1)[-1] if '.' in f.filename else ''
    if not ext and f.mimetype.startswith('image/'):
        ext = f.mimetype.split('/')[1].split('+')[0]
    try:
        url = save_upload_bytes(f.read(), ext)
    except ValueError as e:
        return jsonify(error=str(e)), 400
    return jsonify(url=url, name=f.filename)


def _safe_filename(name):
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', name).strip(' .')
    return name[:120] or 'untitled'


@app.get('/api/export/note/<note_id>')
@owner_api
def api_export_note(note_id):
    row = get_db().execute('SELECT * FROM notes WHERE id=?', (note_id,)).fetchone()
    if not row:
        abort(404)
    return send_file(io.BytesIO(row['content'].encode('utf-8')), mimetype='text/markdown',
                     as_attachment=True, download_name=_safe_filename(row['title']) + '.md')


@app.get('/api/export/all')
@owner_api
def api_export_all():
    """Full backup: every note as .md inside its folder path, plus the uploads directory."""
    db = get_db()
    folders = {r['id']: r for r in db.execute('SELECT * FROM folders')}

    def folder_path(fid):
        parts = []
        while fid is not None and fid in folders:
            parts.append(_safe_filename(folders[fid]['name']))
            fid = folders[fid]['parent_id']
        return '/'.join(reversed(parts))

    tmp = tempfile.SpooledTemporaryFile(max_size=64 * 1024 * 1024)
    used = set()
    with zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED) as z:
        for n in db.execute('SELECT * FROM notes WHERE deleted_at IS NULL'):
            base = '/'.join(p for p in ('notes', folder_path(n['folder_id']), _safe_filename(n['title'])) if p)
            path, i = base + '.md', 1
            while path.lower() in used:
                i += 1
                path = f'{base} ({i}).md'
            used.add(path.lower())
            z.writestr(path, n['content'])
        for p in UPLOAD_DIR.rglob('*'):
            if p.is_file():
                z.write(p, 'uploads/' + p.relative_to(UPLOAD_DIR).as_posix())
    tmp.seek(0)
    name = 'localmd-backup-' + datetime.now().strftime('%Y%m%d-%H%M') + '.zip'
    return send_file(tmp, mimetype='application/zip', as_attachment=True, download_name=name)


# ---------------------------------------------------------------- API: import

@app.post('/api/import/files')
@owner_api
def api_import_files():
    files = [(f.filename, f.read()) for f in request.files.getlist('files') if f.filename]
    if not files:
        return jsonify(error='沒有收到檔案'), 400
    folder = request.form.get('folder_id', type=int)
    localize = request.form.get('localize') == '1'
    return jsonify(job=importer.start_job(importer.job_files, files, folder, localize))


@app.post('/api/import/urls')
@owner_api
def api_import_urls():
    data = request.get_json(force=True)
    items = [u.strip() for u in (data.get('urls') or []) if u and u.strip()]
    if not items:
        return jsonify(error='請輸入至少一個網址或筆記代號'), 400
    # A bare 代號 such as "aieaa07" always means https://hackmd.io/@<HACKMD_USER>/aieaa07. That address
    # is checked first: if no such note exists the import is refused and a full URL is asked for.
    urls = []
    for u in items:
        if '://' in u:
            urls.append(u)
            continue
        code = u.lstrip('@/')
        if not re.fullmatch(ALIAS_RE, code):
            return jsonify(error=f'看不懂這個輸入：{u}（請輸入筆記代號或完整網址）'), 400
        url = f'https://hackmd.io/@{HACKMD_USER}/{code}'
        if not importer.hackmd_note_exists(url):
            return jsonify(error=f'找不到 {url} 。請輸入這篇筆記的完整網址。', need_full_url=True), 404
        urls.append(url)

    # Already have this article? Same 代號, or failing that the same title: ask before touching it,
    # and then update that note instead of adding a second copy.
    db = get_db()
    conflicts, overwrite = [], {}
    for url in urls:
        existing, reason = None, None
        if 'hackmd.io' in url:
            existing = find_by_hackmd_key(db, hackmd_key(url))
            reason = '代號相同'
        if not existing:
            try:
                title = derive_meta(importer.fetch_markdown(url).replace('\r\n', '\n'))[0]
            except Exception:      # unreachable / not public: the import job reports it properly
                title = None
            if title:
                row = db.execute('SELECT id FROM notes WHERE deleted_at IS NULL AND title=? '
                                 'ORDER BY updated_at DESC LIMIT 1', (title,)).fetchone()
                if row:
                    existing, reason = row['id'], '標題相同'
                    overwrite[url] = existing
        if existing:
            note = db.execute('SELECT id, title, hackmd_permalink, folder_id FROM notes WHERE id=?',
                              (existing,)).fetchone()
            conflicts.append({'url': url, 'id': note['id'], 'title': note['title'],
                              'alias': note['hackmd_permalink'], 'reason': reason})
    if conflicts and not data.get('confirm_update'):
        return jsonify(error='已經有相同的文章', need_confirm=True, conflicts=conflicts), 409
    return jsonify(job=importer.start_job(importer.job_urls, urls, data.get('folder_id'),
                                          bool(data.get('localize')), overwrite))


@app.post('/api/import/hackmd/list')
@owner_api
def api_import_hackmd_list():
    token = (request.get_json(force=True).get('token') or '').strip()
    if not token:
        return jsonify(error='請輸入 HackMD API Token'), 400
    try:
        notes = importer.hackmd_list(token)
    except importer.ImportError_ as e:
        return jsonify(error=str(e)), 400
    db = get_db()
    for n in notes:
        n['imported'] = bool(find_by_hackmd_key(db, n['id']))
    return jsonify(notes)


@app.post('/api/import/hackmd/run')
@owner_api
def api_import_hackmd_run():
    data = request.get_json(force=True)
    token = (data.get('token') or '').strip()
    notes = data.get('notes') or []
    if not token or not notes:
        return jsonify(error='請選擇要匯入的筆記'), 400
    return jsonify(job=importer.start_job(importer.job_hackmd_api, token, notes, data.get('folder_id'),
                                          bool(data.get('localize'))))


@app.get('/api/import/jobs/<job_id>')
@owner_api
def api_import_job(job_id):
    job = importer.JOBS.get(job_id)
    if not job:
        return jsonify(error='找不到匯入工作'), 404
    return jsonify(job)


# ---------------------------------------------------------------- API: shared notes (public)

def _unlock_key(row):
    return row['share_token'] + ':' + hashlib.sha256((row['share_pw'] or '').encode()).hexdigest()[:12]


def _share_unlocked(row):
    if row['share_mode'] == 'link':
        return True
    return _unlock_key(row) in session.get('unlocked', [])


@app.get('/api/share/<token>')
def api_share_get(token):
    row = _shared_row(token)
    if not row:
        return jsonify(error='此分享連結不存在或已停止分享'), 404
    if not _share_unlocked(row):
        return jsonify(need_password=True), 401
    return jsonify(note_payload(get_db(), row, public=True))


@app.post('/api/share/<token>/unlock')
def api_share_unlock(token):
    row = _shared_row(token)
    if not row:
        return jsonify(error='此分享連結不存在或已停止分享'), 404
    key = f'share:{token}:{client_ip()}'
    if throttled(key):
        return jsonify(error='嘗試次數過多，請 5 分鐘後再試'), 429
    pw = (request.get_json(force=True).get('password') or '')
    if row['share_mode'] == 'password' and not check_password_hash(row['share_pw'], pw):
        record_fail(key)
        return jsonify(error='密碼錯誤'), 403
    clear_fail(key)
    unlocked = [k for k in session.get('unlocked', []) if not k.startswith(token + ':')]
    session['unlocked'] = (unlocked + [_unlock_key(row)])[-30:]
    return jsonify(ok=True)


@app.get('/api/share/<token>/note/<note_id>')
def api_share_chapter(token, note_id):
    """A shared book also grants read access to the notes it links to (its chapters)."""
    db = get_db()
    book = _shared_row(token)
    if not book:
        return jsonify(error='此分享連結不存在或已停止分享'), 404
    if not _share_unlocked(book):
        return jsonify(need_password=True), 401
    allowed = set(resolve_links(db, book['content'])[1]) | {book['id']}
    if note_id not in allowed:
        return jsonify(error='這篇筆記不在此分享範圍內'), 403
    row = db.execute('SELECT * FROM notes WHERE id=? AND deleted_at IS NULL', (note_id,)).fetchone()
    if not row:
        return jsonify(error='找不到筆記'), 404
    return jsonify(note_payload(db, row, allowed=allowed, public=True))


@app.errorhandler(404)
def not_found(_e):
    if request.path.startswith('/api/'):
        return jsonify(error='not found'), 404
    return render_template('auth.html', mode='notfound'), 404


@app.errorhandler(413)
def too_large(_e):
    return jsonify(error='檔案太大（上限 300 MB）'), 413

