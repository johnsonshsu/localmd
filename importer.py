"""匯入功能：.md / .zip 檔案、HackMD 公開網址、HackMD API；並可把遠端圖片下載到本機。"""
import io
import ipaddress
import re
import secrets
import socket
import threading
import time
import zipfile
from datetime import datetime, timezone
from pathlib import PurePosixPath
from urllib.parse import urljoin, urlparse

import requests

import app as core

HACKMD_API = 'https://api.hackmd.io/v1'
UA = {'User-Agent': 'LocalMD-importer/1.0'}
MAX_IMAGE = 30 * 1024 * 1024
IMG_MD_RE = re.compile(r'(!\[[^\]]*\]\()\s*<?(https?://[^\s)>]+)>?')
IMG_HTML_RE = re.compile(r'(<img\b[^>]*?\bsrc=)(["\'])(https?://[^"\']+)\2', re.I)
# reference-style definitions that clearly point at an image:  [logo]: https://host/pic.png "title"
IMG_REF_RE = re.compile(r'^([ \t]{0,3}\[[^\]\n]+\]:[ \t]*)(https?://[^\s>]+\.(?:png|jpe?g|gif|webp|svg|bmp|avif))(?=[ \t]|$)',
                        re.I | re.M)
CT_EXT = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
          'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/avif': 'avif', 'image/x-icon': 'ico'}

JOBS = {}


class ImportError_(Exception):
    pass


# ---------------------------------------------------------------- safe fetching

def _check_public(url):
    """Refuse non-http(s) URLs and hosts that resolve to private / loopback addresses."""
    p = urlparse(url)
    if p.scheme not in ('http', 'https') or not p.hostname:
        raise ImportError_('不支援的網址: ' + url)
    try:
        infos = socket.getaddrinfo(p.hostname, p.port or (443 if p.scheme == 'https' else 80))
    except socket.gaierror:
        raise ImportError_('無法解析主機: ' + p.hostname)
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise ImportError_('不允許存取內部網路位址: ' + p.hostname)


def safe_get(url, max_bytes, timeout=30):
    """GET with manual redirect handling so every hop is validated; returns (bytes, content_type)."""
    for _ in range(5):
        _check_public(url)
        r = requests.get(url, headers=UA, timeout=timeout, stream=True, allow_redirects=False)
        if r.status_code in (301, 302, 303, 307, 308) and r.headers.get('Location'):
            url = urljoin(url, r.headers['Location'])
            r.close()
            continue
        if r.status_code != 200:
            r.close()
            raise ImportError_(f'下載失敗 (HTTP {r.status_code}): {url}')
        buf = io.BytesIO()
        for chunk in r.iter_content(65536):
            buf.write(chunk)
            if buf.tell() > max_bytes:
                r.close()
                raise ImportError_('檔案太大: ' + url)
        return buf.getvalue(), (r.headers.get('Content-Type') or '').split(';')[0].strip().lower()
    raise ImportError_('重新導向次數過多: ' + url)


def hackmd_note_exists(url):
    """True when a HackMD note URL can be downloaded as Markdown (i.e. it exists and is readable by anyone)."""
    target = _download_url(url)
    try:
        for _ in range(5):
            _check_public(target)
            r = requests.get(target, headers=UA, timeout=15, stream=True, allow_redirects=False)
            if r.status_code in (301, 302, 303, 307, 308) and r.headers.get('Location'):
                target = urljoin(target, r.headers['Location'])
                r.close()
                continue
            ok = r.status_code == 200 and 'html' not in (r.headers.get('Content-Type') or '').lower()
            r.close()
            return ok
    except (ImportError_, requests.RequestException):
        return False
    return False


def fetch_preview(url):
    """Return (title, description) of a web page for a {%preview %} card. Reads at most ~400 KB."""
    import html as htmllib
    for _ in range(5):
        _check_public(url)
        r = requests.get(url, timeout=12, stream=True, allow_redirects=False,
                         headers={**UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8'})
        if r.status_code in (301, 302, 303, 307, 308) and r.headers.get('Location'):
            url = urljoin(url, r.headers['Location'])
            r.close()
            continue
        break
    else:
        raise ImportError_('重新導向次數過多')
    if r.status_code != 200 or 'html' not in (r.headers.get('Content-Type') or '').lower():
        r.close()
        raise ImportError_('不是網頁')
    buf = b''
    for chunk in r.iter_content(32768):
        buf += chunk
        if len(buf) > 400 * 1024 or b'</head>' in buf.lower():
            break
    r.close()
    enc = re.search(rb'charset=["\']?([\w-]+)', buf[:4096], re.I)
    enc = (enc.group(1).decode('ascii', 'ignore') if enc else None) or r.encoding or 'utf-8'
    try:
        text = buf.decode(enc, errors='replace')
    except LookupError:
        text = buf.decode('utf-8', errors='replace')

    def meta(*names):
        for n in names:
            m = (re.search(r'<meta[^>]+(?:property|name)=["\']%s["\'][^>]*content=["\']([^"\']*)["\']' % re.escape(n), text, re.I)
                 or re.search(r'<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']%s["\']' % re.escape(n), text, re.I))
            if m and m.group(1).strip():
                return m.group(1)
        return None

    clean = lambda s: re.sub(r'\s+', ' ', htmllib.unescape(s)).strip() if s else None   # noqa: E731
    t = re.search(r'<title[^>]*>(.*?)</title>', text, re.I | re.S)
    title = clean(meta('og:title', 'twitter:title')) or clean(t.group(1) if t else None)
    desc = clean(meta('og:description', 'description', 'twitter:description'))
    if not title:
        raise ImportError_('找不到網頁標題')
    return title[:200], (desc or '')[:300]


def localize_images(content, cache, errors):
    """Download every remote image referenced in the markdown and point the links at /uploads/."""
    def fetch(url):
        if url in cache:
            return cache[url]
        local = None
        try:
            data, ctype = safe_get(url, MAX_IMAGE)
            ext = CT_EXT.get(ctype)
            if not ext:
                guess = PurePosixPath(urlparse(url).path).suffix.lower().lstrip('.')
                if ctype.startswith('image/') or (ctype in ('application/octet-stream', '') and
                                                  guess in ('png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif')):
                    ext = guess or 'png'
            if ext:
                local = core.save_upload_bytes(data, ext)
            else:
                errors.append(f'不是圖片，保留原連結: {url}')
        except (ImportError_, requests.RequestException, ValueError) as e:
            errors.append(f'圖片下載失敗，保留原連結: {url} ({e})')
        cache[url] = local
        return local

    def md_sub(m):
        local = fetch(m.group(2))
        return m.group(1) + local if local else m.group(0)

    def html_sub(m):
        local = fetch(m.group(3))
        return f'{m.group(1)}{m.group(2)}{local}{m.group(2)}' if local else m.group(0)

    def ref_sub(m):
        local = fetch(m.group(2))
        return m.group(1) + local if local else m.group(0)

    content = IMG_MD_RE.sub(md_sub, content)
    content = IMG_REF_RE.sub(ref_sub, content)
    return IMG_HTML_RE.sub(html_sub, content)


# ---------------------------------------------------------------- job runner

def start_job(func, *args):
    job_id = secrets.token_hex(8)
    job = {'id': job_id, 'status': 'running', 'total': 0, 'done': 0, 'current': '',
           'imported': [], 'updated': 0, 'created': 0, 'errors': []}
    JOBS[job_id] = job
    if len(JOBS) > 50:
        for old in list(JOBS)[:-50]:
            JOBS.pop(old, None)

    def run():
        db = core.connect_db()
        try:
            func(job, db, *args)
            job['status'] = 'done'
        except Exception as e:  # report anything unexpected to the UI instead of dying silently
            job['errors'].append(str(e))
            job['status'] = 'failed'
        finally:
            job['current'] = ''
            db.close()

    threading.Thread(target=run, daemon=True).start()
    return job_id


def _store(job, db, content, folder_id, localize, cache, title=None, hackmd=None,
           created_at=None, updated_at=None, target_id=None):
    """Create a note, or refresh the existing one when the same HackMD note was imported before.

    target_id: an existing note the user agreed to overwrite (e.g. one with the same title).
    """
    content = content.replace('\r\n', '\n')
    if localize:
        content = localize_images(content, cache, job['errors'])
    existing = target_id
    for key in (hackmd or {}).values():
        existing = existing or core.find_by_hackmd_key(db, key)
    if existing:
        row = db.execute('SELECT * FROM notes WHERE id=?', (existing,)).fetchone()
        core.save_note_content(db, row, content)
        # matched by title only: give it the HackMD 代號 too, so book links find it from now on
        alias = (hackmd or {}).get('permalink')
        if alias and not row['hackmd_permalink'] and not core.find_by_hackmd_key(db, alias):
            db.execute('UPDATE notes SET hackmd_permalink=? WHERE id=?', (alias, existing))
        job['updated'] += 1
        nid = existing
    else:
        nid = core.create_note(db, content, folder_id=folder_id, title=title, hackmd=hackmd,
                               created_at=created_at, updated_at=updated_at)
        job['created'] += 1
    db.commit()
    job['imported'].append(nid)
    return nid


def _decode(data):
    for enc in ('utf-8-sig', 'utf-16', 'cp950'):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode('utf-8', errors='replace')


# ---------------------------------------------------------------- jobs

def job_files(job, db, files, folder_id, localize):
    """files: [(filename, bytes)] - markdown files and/or zip archives (e.g. HackMD's export)."""
    entries = []  # (folder path parts, title, text)
    for name, data in files:
        low = name.lower()
        if low.endswith('.zip'):
            try:
                with zipfile.ZipFile(io.BytesIO(data)) as z:
                    for info in z.infolist():
                        p = PurePosixPath(info.filename.replace('\\', '/'))
                        if info.is_dir() or p.suffix.lower() not in ('.md', '.markdown', '.txt'):
                            continue
                        if info.file_size > 20 * 1024 * 1024 or p.name.startswith('.') or '__MACOSX' in p.parts:
                            continue
                        parts = [x for x in p.parts[:-1] if x not in ('.', '..')]
                        entries.append((parts, p.stem, _decode(z.read(info))))
            except zipfile.BadZipFile:
                job['errors'].append(f'無法讀取壓縮檔: {name}')
        elif low.endswith(('.md', '.markdown', '.txt')):
            entries.append(([], PurePosixPath(name).stem, _decode(data)))
        else:
            job['errors'].append(f'略過不支援的檔案: {name}')
    job['total'] = len(entries)
    cache = {}
    for parts, title, text in entries:
        job['current'] = title
        fid = folder_id
        for part in parts:
            fid = core.get_or_create_folder(db, part, fid)
        _store(job, db, text, fid, localize, cache, title=title)
        job['done'] += 1


def _download_url(url):
    """Turn a HackMD note URL into its raw-markdown download URL."""
    p = urlparse(url)
    if p.hostname and p.hostname.endswith('hackmd.io'):
        path = p.path.rstrip('/')
        for suffix in ('/edit', '/download', '/publish', '/view', '/both'):
            if path.endswith(suffix):
                path = path[:-len(suffix)]
        return f'https://hackmd.io{path}/download'
    return url


def fetch_markdown(url):
    """Download a (HackMD) note as Markdown text; raises ImportError_ when it is not available."""
    data, ctype = safe_get(_download_url(url), 20 * 1024 * 1024)
    text = _decode(data)
    if ctype == 'text/html' or text.lstrip()[:15].lower().startswith(('<!doctype', '<html')):
        raise ImportError_('這個網址沒有回傳 Markdown（筆記可能不是公開的）: ' + url)
    return text


def job_urls(job, db, urls, folder_id, localize, overwrite=None):
    """overwrite: {url: note id} for existing notes the user agreed to update (matched by title)."""
    overwrite = overwrite or {}
    job['total'] = len(urls)
    cache = {}
    for url in urls:
        job['current'] = url
        try:
            text = fetch_markdown(url)
            key = core.hackmd_key(url) if 'hackmd.io' in url else None
            hackmd = None
            if key:
                if '/@' in url:      # https://hackmd.io/@user/permalink -> becomes the note's 代號
                    hackmd = {'permalink': key}
                else:
                    hackmd = {'id': key} if len(key) >= 20 else {'short': key}
            _store(job, db, text, folder_id, localize, cache, title=key or '匯入的筆記', hackmd=hackmd,
                   target_id=overwrite.get(url))
        except (ImportError_, requests.RequestException) as e:
            job['errors'].append(str(e))
        job['done'] += 1


def _hackmd_request(token, path):
    for attempt in range(6):
        try:
            r = requests.get(HACKMD_API + path, timeout=30,
                             headers={**UA, 'Authorization': 'Bearer ' + token})
        except requests.RequestException as e:
            raise ImportError_(f'無法連線到 HackMD API: {e}')
        if r.status_code == 429:  # rate limited: wait and retry
            time.sleep(min(60, 5 * (attempt + 1)))
            continue
        if r.status_code in (401, 403):
            raise ImportError_('HackMD API Token 無效或權限不足')
        if r.status_code != 200:
            raise ImportError_(f'HackMD API 回應錯誤 (HTTP {r.status_code})')
        return r.json()
    raise ImportError_('HackMD API 流量限制中，請稍後再試')


def _iso(ms):
    if not ms:
        return None
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def hackmd_list(token):
    """List the user's own notes plus the notes of every team they belong to."""
    out = []
    for n in _hackmd_request(token, '/notes'):
        out.append({'id': n.get('id'), 'title': n.get('title') or '(無標題)', 'tags': n.get('tags') or [],
                    'short': n.get('shortId'), 'permalink': n.get('permalink'), 'team': None,
                    'created': n.get('createdAt'), 'changed': n.get('lastChangedAt')})
    try:
        teams = _hackmd_request(token, '/teams')
    except ImportError_:
        teams = []
    for t in teams:
        try:
            for n in _hackmd_request(token, f"/teams/{t.get('path')}/notes"):
                out.append({'id': n.get('id'), 'title': n.get('title') or '(無標題)', 'tags': n.get('tags') or [],
                            'short': n.get('shortId'), 'permalink': n.get('permalink'),
                            'team': t.get('path'), 'team_name': t.get('name'),
                            'created': n.get('createdAt'), 'changed': n.get('lastChangedAt')})
        except ImportError_:
            continue
    out.sort(key=lambda n: n.get('changed') or 0, reverse=True)
    return out


def job_hackmd_api(job, db, token, notes, folder_id, localize):
    """notes: [{id, team?}] as returned by hackmd_list (selected by the user)."""
    job['total'] = len(notes)
    cache, team_folders = {}, {}
    for item in notes:
        nid, team = item.get('id'), item.get('team')
        job['current'] = item.get('title') or nid
        try:
            path = f'/teams/{team}/notes/{nid}' if team else f'/notes/{nid}'
            n = _hackmd_request(token, path)
            fid = folder_id
            if team:
                if team not in team_folders:
                    team_folders[team] = core.get_or_create_folder(db, item.get('team_name') or team, folder_id)
                fid = team_folders[team]
            _store(job, db, n.get('content') or '', fid, localize, cache,
                   title=n.get('title'),
                   hackmd={'id': n.get('id'), 'short': n.get('shortId'), 'permalink': n.get('permalink')},
                   created_at=_iso(n.get('createdAt')), updated_at=_iso(n.get('lastChangedAt')))
        except ImportError_ as e:
            job['errors'].append(f"{item.get('title') or nid}: {e}")
        job['done'] += 1
        time.sleep(0.25)  # stay well under HackMD's API rate limit
