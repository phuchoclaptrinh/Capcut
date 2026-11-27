"""Đăng video đã xuất lên nhiều page Facebook qua Graph API.

Kết nối: người dùng dán User Access Token (lấy ở Graph API Explorer bằng app Meta của chính họ).
Nếu có App ID + App Secret thì token được đổi sang loại dài hạn, nhờ đó token của page không hết hạn.
Token page lưu trong facebook.json cạnh app (không đưa lên git).

Mỗi bài đăng là một công việc chạy nền: tải file lên page (video thường hoặc Reels), rồi đăng ngay
hoặc hẹn giờ bằng lịch của chính Facebook (máy tắt vẫn lên bài).
"""
import json
import os
import random
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
STORE = APP_DIR / 'facebook.json'
API_VERSION = 'v27.0'  # mới nhất tại 11/2026; xem developers.facebook.com/docs/graph-api/changelog
GRAPH = f'https://graph.facebook.com/{API_VERSION}'
GRAPH_VIDEO = f'https://graph-video.facebook.com/{API_VERSION}'
RUPLOAD = f'https://rupload.facebook.com/video-upload/{API_VERSION}'
PARALLEL = 2
MIN_SCHEDULE_AHEAD = 10 * 60  # Facebook chỉ nhận giờ hẹn cách hiện tại ít nhất 10 phút
MAX_SCHEDULE_AHEAD = {'reel': 29 * 86400, 'video': 180 * 86400}  # Reels: 29 ngày, video: 6 tháng
REEL_DURATION = (3, 90)  # giây
STATUS_CHECK_SECONDS = 15 * 60  # theo dõi Facebook xử lý video sau khi đăng
RETRIES = 4
REQUIRED_SCOPES = ('pages_show_list', 'pages_read_engagement', 'pages_manage_posts')
OPTIONAL_SCOPES = ('read_insights',)  # chỉ cần cho tab Thu nhập
# Mã lỗi Graph nên thử lại: lỗi tạm thời, quá giới hạn gọi API
RETRY_CODES = {1, 2, 4, 17, 32, 341, 368, 613, 80001}

_lock = threading.Lock()


class FbError(Exception):
    def __init__(self, message, code=None, transient=False):
        super().__init__(message)
        self.code = code
        self.transient = transient


# ---------------------------------------------------------------- Gọi Graph API

def _parse_error(body, status):
    try:
        err = json.loads(body).get('error') or {}
    except ValueError:
        err = {}
    code = err.get('code')
    msg = err.get('error_user_msg') or err.get('message') or f'HTTP {status}'
    transient = status >= 500 or code in RETRY_CODES or bool(err.get('is_transient'))
    return FbError(msg, code, transient)


def _request(url, data=None, headers=None, method=None, timeout=120):
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read()
    except urllib.error.HTTPError as e:
        raise _parse_error(e.read(), e.code) from None
    except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
        raise FbError(f'Lỗi mạng: {getattr(e, "reason", e)}', transient=True) from None
    try:
        return json.loads(body)
    except ValueError:
        raise FbError('Facebook trả về dữ liệu lạ') from None


def graph_get(path, **params):
    return _request(f'{GRAPH}/{path}?{urllib.parse.urlencode(params)}')


def graph_post(path, base=None, **params):
    data = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None}).encode()
    return _request(f'{base or GRAPH}/{path}', data, {'Content-Type': 'application/x-www-form-urlencoded'})


def _multipart(fields, file_field, filename, blob):
    boundary = uuid.uuid4().hex
    parts = []
    for k, v in fields.items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{file_field}"; filename="{filename}"\r\n'
                 'Content-Type: application/octet-stream\r\n\r\n'.encode())
    parts += [blob, f'\r\n--{boundary}--\r\n'.encode()]
    return b''.join(parts), f'multipart/form-data; boundary={boundary}'


def with_retry(fn, cancel=None):
    """Thử lại lỗi tạm thời (mạng, quá giới hạn) với thời gian chờ tăng dần."""
    for attempt in range(RETRIES + 1):
        try:
            return fn()
        except FbError as e:
            if not e.transient or attempt == RETRIES or (cancel and cancel.is_set()):
                raise
            wait = min(60, 3 * 2 ** attempt) + random.random()
            if cancel and cancel.wait(wait):
                raise
            if not cancel:
                time.sleep(wait)


# ---------------------------------------------------------------- Tài khoản / page

def _load():
    try:
        data = json.loads(STORE.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        data = {}
    data.setdefault('app_id', '')
    data.setdefault('app_secret', '')
    data.setdefault('pages', [])
    data.setdefault('posted', {})  # page_id -> {khoá video: {name, at, url}}
    return data


def _save(data):
    tmp = STORE.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    os.replace(tmp, STORE)


def public_config():
    """Thông tin cho giao diện, không kèm token."""
    data = _load()
    return {'app_id': data['app_id'], 'has_secret': bool(data['app_secret']),
            'pages': [{**{k: p.get(k) for k in ('id', 'name', 'picture', 'account', 'category')},
                       'can_post': p.get('can_post', True), 'hidden': bool(p.get('hidden')),
                       'prefs': p.get('prefs') or {}, 'posted_count': len(data['posted'].get(p['id']) or {})}
                      for p in data['pages']]}


PREF_KEYS = {'kind', 'when', 'gap', 'capTpl', 'folder', 'start'}


def set_pages(changes):
    """changes: [{id, hidden?, prefs?}] — ẩn/hiện page trong app và lưu cấu hình riêng của từng page."""
    with _lock:
        data = _load()
        by_id = {p['id']: p for p in data['pages']}
        for c in changes:
            page = by_id.get(c.get('id'))
            if not page:
                continue
            if 'hidden' in c:
                page['hidden'] = bool(c['hidden'])
            if isinstance(c.get('prefs'), dict):
                page['prefs'] = {**(page.get('prefs') or {}),
                                 **{k: v for k, v in c['prefs'].items() if k in PREF_KEYS}}
        _save(data)
    return public_config()


def video_key(path):
    """Nhận diện video theo tên + dung lượng: chuyển thư mục vẫn nhận ra là đã đăng."""
    return f'{Path(path).name.lower()}|{os.path.getsize(path)}'


def posted_map(page_id):
    return _load()['posted'].get(page_id) or {}


def _mark_posted(job):
    try:
        key = video_key(job.file)
    except OSError:
        return
    with _lock:
        data = _load()
        data['posted'].setdefault(job.page_id, {})[key] = {
            'name': Path(job.file).name, 'at': int(time.time()), 'url': job.url,
            'publish_at': job.publish_at, 'kind': job.kind, 'video_id': job.video_id}
        _save(data)


def connect(user_token, app_id='', app_secret=''):
    """Lấy toàn bộ page mà tài khoản quản lý; gộp với page đã có (kết nối được nhiều tài khoản)."""
    user_token = (user_token or '').strip()
    if not user_token:
        raise FbError('Chưa dán User Access Token')
    with _lock:
        data = _load()
        app_id = (app_id or '').strip() or data['app_id']
        app_secret = (app_secret or '').strip() or data['app_secret']
        long_lived = False
        if app_id and app_secret:
            r = graph_get('oauth/access_token', grant_type='fb_exchange_token', client_id=app_id,
                          client_secret=app_secret, fb_exchange_token=user_token)
            user_token, long_lived = r['access_token'], True
        me = graph_get('me', fields='id,name', access_token=user_token)
        pages, url = [], f'{GRAPH}/me/accounts?' + urllib.parse.urlencode(
            {'fields': 'id,name,access_token,category,tasks,picture{url}', 'limit': 100, 'access_token': user_token})
        while url:
            r = _request(url)
            pages += r.get('data') or []
            url = (r.get('paging') or {}).get('next')
        if not pages:
            raise FbError('Tài khoản này không quản lý page nào, hoặc token thiếu quyền pages_show_list')
        known = {p['id']: p for p in data['pages']}
        for p in pages:
            if not p.get('access_token'):
                continue
            old = known.get(p['id']) or {}
            known[p['id']] = {**{k: old[k] for k in ('hidden', 'prefs') if k in old},
                              'id': p['id'], 'name': p.get('name') or p['id'], 'token': p['access_token'],
                              'category': p.get('category') or '', 'account': me.get('name') or '',
                              'picture': ((p.get('picture') or {}).get('data') or {}).get('url') or '',
                              'can_post': 'CREATE_CONTENT' in (p.get('tasks') or ['CREATE_CONTENT'])}
        data.update(app_id=app_id, app_secret=app_secret, pages=sorted(known.values(), key=lambda p: p['name'].lower()))
        _save(data)
    missing, expires_at = token_check(user_token)
    scopes = token_scopes(user_token)
    return {**public_config(), 'added': len(pages), 'long_lived': long_lived, 'account': me.get('name'),
            'missing_scopes': missing, 'expires_at': expires_at,
            'missing_optional': [s for s in OPTIONAL_SCOPES if scopes is not None and s not in scopes]}


def _debug_token(token):
    try:
        return graph_get('debug_token', input_token=token, access_token=token).get('data') or {}
    except FbError:
        return None


def token_check(token):
    """(quyền còn thiếu, thời điểm hết hạn hoặc 0 = không hết hạn) của token, theo debug_token."""
    d = _debug_token(token)
    if d is None:
        return [], None
    scopes = set(d.get('scopes') or [])
    return [s for s in REQUIRED_SCOPES if s not in scopes], d.get('expires_at')


def token_scopes(token):
    """Tập quyền của token, hoặc None nếu không hỏi được Facebook."""
    d = _debug_token(token)
    return None if d is None else set(d.get('scopes') or [])


def remove_page(page_id):
    with _lock:
        data = _load()
        data['pages'] = [p for p in data['pages'] if p['id'] != page_id]
        _save(data)
    return public_config()


def _page(page_id):
    for p in _load()['pages']:
        if p['id'] == page_id:
            return p
    raise FbError('Page không còn trong danh sách, hãy kết nối lại')


# ---------------------------------------------------------------- Tải video lên

class _ProgressFile:
    """Bọc file để biết đã gửi bao nhiêu byte (urllib đọc dần khi gửi)."""

    def __init__(self, path, on_read, cancel):
        self.f = open(path, 'rb')
        self.on_read = on_read
        self.cancel = cancel

    def read(self, n=-1):
        if self.cancel.is_set():
            raise FbError('cancelled')
        chunk = self.f.read(n if n and n > 0 else 1 << 20)
        self.on_read(len(chunk))
        return chunk

    def close(self):
        self.f.close()


def upload_video(page, path, caption, title, publish_at, on_progress, cancel, draft=False):
    """Video thường: tải từng phần (upload_phase), file lớn vẫn ổn. Trả về id video."""
    token, size = page['token'], os.path.getsize(path)
    r = with_retry(lambda: graph_post(f'{page["id"]}/videos', GRAPH_VIDEO, access_token=token,
                                      upload_phase='start', file_size=size), cancel)
    session, video_id = r['upload_session_id'], r['video_id']
    start, end = int(r['start_offset']), int(r['end_offset'])
    with open(path, 'rb') as f:
        while start < end:
            if cancel.is_set():
                raise FbError('cancelled')
            f.seek(start)
            blob = f.read(end - start)

            def send(blob=blob, start=start):
                body, ctype = _multipart({'access_token': token, 'upload_phase': 'transfer',
                                          'upload_session_id': session, 'start_offset': start},
                                         'video_file_chunk', 'chunk', blob)
                return _request(f'{GRAPH_VIDEO}/{page["id"]}/videos', body, {'Content-Type': ctype}, timeout=600)
            r = with_retry(send, cancel)
            start, end = int(r['start_offset']), int(r['end_offset'])
            on_progress(min(start, size) / size)
    params = {'access_token': token, 'upload_phase': 'finish', 'upload_session_id': session,
              'description': caption, 'title': title or None}
    if publish_at:
        params.update(published='false', scheduled_publish_time=int(publish_at))
    elif draft:
        params['published'] = 'false'  # tải lên page nhưng không đăng: người theo dõi không thấy
    with_retry(lambda: graph_post(f'{page["id"]}/videos', GRAPH_VIDEO, **params), cancel)
    return video_id


def upload_reel(page, path, caption, title, publish_at, on_progress, cancel, draft=False):
    """Reels: khởi tạo, gửi cả file lên rupload.facebook.com, rồi đăng/hẹn giờ. Trả về id video."""
    token, size = page['token'], os.path.getsize(path)
    r = with_retry(lambda: graph_post(f'{page["id"]}/video_reels', access_token=token, upload_phase='start'), cancel)
    video_id = r['video_id']
    upload_url = r.get('upload_url') or f'{RUPLOAD}/{video_id}'

    def uploaded_bytes():
        try:
            st = graph_get(video_id, fields='status', access_token=token).get('status') or {}
            return int((st.get('uploading_phase') or {}).get('bytes_transfered') or 0)
        except (FbError, ValueError):
            return 0

    first = [True]

    def send():
        # Lần thử lại: hỏi Facebook đã nhận bao nhiêu byte rồi gửi tiếp từ đó
        offset = 0 if first[0] else min(uploaded_bytes(), size)
        first[0] = False
        if offset >= size:
            return {'success': True}
        sent = [offset]

        def on_read(n):
            sent[0] += n
            on_progress(min(1.0, sent[0] / size))
        body = _ProgressFile(path, on_read, cancel)
        body.f.seek(offset)
        try:
            return _request(upload_url, body, {'Authorization': f'OAuth {token}', 'offset': str(offset),
                                               'file_size': str(size), 'Content-Length': str(size - offset),
                                               'Content-Type': 'application/octet-stream'},
                            method='POST', timeout=1800)
        finally:
            body.close()
    with_retry(send, cancel)
    params = {'access_token': token, 'upload_phase': 'finish', 'video_id': video_id, 'description': caption,
              'title': title or None}
    if publish_at:
        params.update(video_state='SCHEDULED', scheduled_publish_time=int(publish_at))
    else:
        params['video_state'] = 'DRAFT' if draft else 'PUBLISHED'
    with_retry(lambda: graph_post(f'{page["id"]}/video_reels', **params), cancel)
    return video_id


# ---------------------------------------------------------------- Hàng đợi đăng bài

class PostJob:
    def __init__(self, page, file, caption, kind, publish_at, title='', draft=False):
        self.id = uuid.uuid4().hex[:12]
        self.page_id, self.page_name = page['id'], page['name']
        self.file, self.caption, self.kind, self.title = file, caption, kind, title
        self.publish_at = publish_at
        self.draft = draft and not publish_at
        self.status, self.progress, self.error, self.url, self.note = 'queued', 0.0, None, None, None
        self.video_id = None
        self.cancel = threading.Event()

    def to_dict(self):
        return {'id': self.id, 'page': self.page_name, 'file': self.file, 'name': Path(self.file).name,
                'kind': self.kind, 'publish_at': self.publish_at, 'draft': self.draft, 'status': self.status,
                'progress': self.progress, 'error': self.error, 'url': self.url, 'note': self.note}


JOBS: dict = {}
_queue: list = []
_cv = threading.Condition()
_started = False


def _worker():
    while True:
        with _cv:
            while not _queue:
                _cv.wait()
            job = _queue.pop(0)
        if job.cancel.is_set():
            job.status = 'cancelled'
            continue
        _run(job)


def _run(job):
    job.status = 'uploading'
    try:
        if job.publish_at and job.publish_at < time.time() + MIN_SCHEDULE_AHEAD - 30:
            raise FbError('Giờ hẹn phải cách hiện tại ít nhất 10 phút')
        page = _page(job.page_id)

        def progress(p):
            job.progress = min(0.99, p)
        if job.kind == 'reel':
            vid = upload_reel(page, job.file, job.caption, job.title, job.publish_at, progress, job.cancel, job.draft)
            job.url = f'https://www.facebook.com/reel/{vid}'
        else:
            vid = upload_video(page, job.file, job.caption, job.title, job.publish_at, progress, job.cancel, job.draft)
            job.url = f'https://www.facebook.com/{job.page_id}/videos/{vid}'
        job.video_id = vid
        job.status, job.progress = ('scheduled' if job.publish_at else 'draft' if job.draft else 'done'), 1.0
        job.note = 'Facebook đang xử lý video…'
        if not job.draft:
            _mark_posted(job)
        threading.Thread(target=_watch, args=(job, vid, page['token']), daemon=True).start()
    except FbError as e:
        job.status = 'cancelled' if job.cancel.is_set() else 'error'
        job.error = None if job.cancel.is_set() else _friendly(e)
    except Exception as e:  # noqa: BLE001
        job.status, job.error = 'error', str(e)


def _watch(job, video_id, token):
    """Hỏi trạng thái video sau khi đăng: Facebook có thể báo lỗi xử lý (sai định dạng, bản quyền...) vài phút sau."""
    deadline = time.time() + STATUS_CHECK_SECONDS
    while time.time() < deadline:
        time.sleep(20)
        try:
            info = graph_get(video_id, fields='status,permalink_url', access_token=token)
        except FbError:
            continue
        st = info.get('status') or {}
        link = info.get('permalink_url') or ''
        if link:  # đường dẫn thật do Facebook cấp (video ngang cũng có thể thành /reel/...)
            job.url = link if link.startswith('http') else 'https://www.facebook.com' + link
        vs = st.get('video_status')
        pub = (st.get('publishing_phase') or {}).get('publish_status')
        if vs in ('error', 'upload_failed', 'expired') or pub == 'error':
            errs = [e.get('message') for ph in ('processing_phase', 'publishing_phase', 'uploading_phase')
                    for e in ((st.get(ph) or {}).get('errors') or []) if e.get('message')]
            job.status, job.note = 'error', None
            job.error = 'Facebook xử lý video thất bại' + (f': {errs[0]}' if errs else '')
            return
        if vs == 'ready' or pub in ('published', 'scheduled', 'draft'):
            job.note = None
            return
    job.note = None


def _friendly(e):
    hints = {190: 'Token hết hạn hoặc bị thu hồi — kết nối lại tài khoản.',
             200: 'Thiếu quyền đăng bài (cần pages_manage_posts, pages_read_engagement).',
             10: 'Thiếu quyền đăng bài (cần pages_manage_posts, pages_read_engagement).',
             368: 'Facebook tạm chặn vì đăng quá nhiều — thử lại sau.'}
    if e.code in hints:
        return f'{e} — {hints[e.code]}'
    if 'permission' in str(e).lower():
        return f'{e} — Token thiếu quyền pages_manage_posts: lấy token mới có đủ 3 quyền rồi kết nối lại.'
    return str(e)


def enqueue(posts):
    """posts: [{page_id, file, caption, kind: 'video'|'reel', publish_at: unix|None, title}]"""
    global _started
    with _cv:
        if not _started:
            for _ in range(PARALLEL):
                threading.Thread(target=_worker, daemon=True).start()
            _started = True
    pages = {p['id']: p for p in _load()['pages']}
    now, jobs = time.time(), []
    for p in posts:
        if p['page_id'] not in pages:
            raise FbError(f'Không tìm thấy page {p["page_id"]}')
        if not Path(p['file']).is_file():
            raise FbError(f'Không thấy file {p["file"]}')
        at = int(p['publish_at']) if p.get('publish_at') else None
        kind = 'reel' if p.get('kind') == 'reel' else 'video'
        if at and at < now + MIN_SCHEDULE_AHEAD - 30:
            raise FbError('Giờ hẹn phải cách hiện tại ít nhất 10 phút')
        if at and at > now + MAX_SCHEDULE_AHEAD[kind]:
            raise FbError('Reels chỉ hẹn giờ được trong 29 ngày tới' if kind == 'reel'
                          else 'Video chỉ hẹn giờ được trong 6 tháng tới')
        if not pages[p['page_id']].get('can_post', True):
            raise FbError(f'Bạn không có quyền tạo nội dung trên page {pages[p["page_id"]]["name"]}')
        jobs.append(PostJob(pages[p['page_id']], p['file'], p.get('caption') or '', kind, at, p.get('title') or '',
                            bool(p.get('draft'))))
    with _cv:
        for j in jobs:
            JOBS[j.id] = j
            _queue.append(j)
        _cv.notify_all()
    return [j.to_dict() for j in jobs]


def list_jobs():
    return [j.to_dict() for j in reversed(list(JOBS.values()))]


def cancel(job_id=None):
    for j in ([JOBS[job_id]] if job_id else list(JOBS.values())):
        if j.status in ('queued', 'uploading'):
            j.cancel.set()
            if j.status == 'queued':
                j.status = 'cancelled'


def clear_finished():
    for jid in [j.id for j in JOBS.values() if j.status in ('done', 'scheduled', 'draft', 'error', 'cancelled')]:
        del JOBS[jid]
