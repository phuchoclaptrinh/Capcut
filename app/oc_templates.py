"""Mẫu OpenCut: thiết kế trong OpenCut, lưu sang app, rồi áp vào nhiều video ngay từ app.

Mỗi mẫu là một thư mục oc_templates/<id>/:
- template.json: timeline (tracks), media, cài đặt khung hình, thư mục xuất...
- media/: file logo, ảnh, video phủ, nhạc... mà timeline dùng (trừ video mẫu, vì sẽ được thay).

Áp mẫu: app mở một cửa sổ OpenCut ẩn (trang /batch-runner). Trang đó đọc lượt xuất qua
window.pywebview.api (các hàm runner_*), dựng từng video bằng OpenCut + ffmpeg rồi báo tiến độ về đây.
"""
import base64
import json
import os
import re
import secrets
import shutil
import threading
import time
import uuid
from pathlib import Path

import editor
import intro_cut

APP_DIR = Path(__file__).resolve().parent
ROOT = APP_DIR / 'oc_templates'
STAGING = ROOT / '.staging'
SAFE_ID = re.compile(r'^[a-f0-9]{8,32}$')
SAFE_NAME = re.compile(r'^[A-Za-z0-9_.-]{1,80}$')
BAD_FILENAME_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')

_lock = threading.Lock()
shutil.rmtree(STAGING, ignore_errors=True)  # lần lưu dở dang của lần chạy trước


# ---------------------------------------------------------------- Mẫu

def _dir(tid):
    if not SAFE_ID.match(tid or ''):
        raise ValueError('Mã mẫu không hợp lệ')
    return ROOT / tid


def _read(tid):
    return json.loads((_dir(tid) / 'template.json').read_text(encoding='utf-8'))


def _write(tid, data):
    f = _dir(tid) / 'template.json'
    tmp = f.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
    os.replace(tmp, f)


TITLE_PLACEHOLDER = '{title}'


def text_layers(t):
    """Các lớp chữ của mẫu, lớp trên cùng trước: [{id, content}]."""
    tr = t.get('tracks') or {}
    out = []
    for track in [*(tr.get('overlay') or []), tr.get('main') or {}]:
        for e in track.get('elements') or []:
            if e.get('type') == 'text':
                p = e.get('params') or {}
                content = p.get('content')

                def num(v, d):
                    return v if isinstance(v, (int, float)) and not isinstance(v, bool) else d
                size = num(p.get('fontSize'), 15) * abs(num(p.get('transform.scaleX'), 1))
                out.append({'id': e['id'], 'content': content if isinstance(content, str) else '', 'size': size})
    return out


def resolve_title_ids(t):
    """Lớp chữ sẽ được thay bằng tiêu đề từng video (tự chọn, không cần cài đặt).

    - Mẫu có chữ {title} → chỉ thay {title}, các chữ khác giữ nguyên.
    - Không có: lớp chữ to nhất (cỡ chữ × độ phóng) là tiêu đề; bằng nhau thì lấy lớp trên cùng.
    """
    texts = text_layers(t)
    if not texts or any(TITLE_PLACEHOLDER in x['content'] for x in texts):
        return []
    return [max(texts, key=lambda x: x['size'])['id']]


def summary(t):
    s = t.get('settings') or {}
    size = s.get('canvasSize') or {}
    return {'id': t['id'], 'name': t.get('name') or 'Không tên', 'output_dir': t.get('output_dir') or '',
            'updated': t.get('updated'), 'project_id': t.get('project_id'),
            'width': size.get('width'), 'height': size.get('height'),
            'fast': not t.get('fast_incompatibility'), 'fast_reason': t.get('fast_incompatibility'),
            'template_video': t.get('template_video_name'),
            'intro': {k: (t.get('intro') or {}).get(k) for k in ('duration', 'source', 'start', 'end')}
            if t.get('intro') else None,
            'texts': [{'id': x['id'], 'content': x['content'][:80],
                       'placeholder': TITLE_PLACEHOLDER in x['content']} for x in text_layers(t)],
            'title_ids': resolve_title_ids(t), 'title_chosen': isinstance(t.get('title_element_ids'), list)}


def list_templates():
    ROOT.mkdir(exist_ok=True)
    out = []
    for d in ROOT.iterdir():
        if d.is_dir() and SAFE_ID.match(d.name) and (d / 'template.json').is_file():
            try:
                out.append(summary(_read(d.name)))
            except (OSError, ValueError, KeyError):
                pass
    return sorted(out, key=lambda t: -(t['updated'] or 0))


def get_template(tid):
    return _read(tid)


def find_by_project(project_id):
    for t in list_templates():
        if project_id and t['project_id'] == project_id:
            return t
    return None


# server.py gán hàm trả về thư mục xuất trong cài đặt (không import server ở đây: server chạy dưới tên __main__)
export_dir = lambda: str(editor.media_root() / 'exports')  # noqa: E731


def default_output_dir(name):
    base = BAD_FILENAME_CHARS.sub('_', name).strip(' .') or 'Mẫu'
    return str(Path(export_dir()) / base)


class _Save:
    def __init__(self, tid):
        self.tid = tid
        self.token = secrets.token_hex(8)
        self.dir = STAGING / self.token
        (self.dir / 'media').mkdir(parents=True)


_saves: dict = {}


def begin_save(project_id):
    """Bắt đầu lưu mẫu; dùng lại mẫu cũ nếu project này đã từng được lưu làm mẫu."""
    old = find_by_project(project_id)
    save = _Save(old['id'] if old else uuid.uuid4().hex[:12])
    _saves[save.token] = save
    return {'token': save.token, 'template': old}


def upload_media(token, name, data, append):
    save = _saves[token]
    if not SAFE_NAME.match(name):
        raise ValueError(f'Tên file không hợp lệ: {name}')
    with open(save.dir / 'media' / name, 'ab' if append else 'wb') as f:
        f.write(base64.b64decode(data))


def commit_save(token, template):
    """Ghi template.json rồi thay thư mục mẫu cũ bằng bản mới (không bao giờ để lại mẫu dở dang)."""
    save = _saves.pop(token)
    for asset in template.get('mediaAssets') or []:
        if not (save.dir / 'media' / asset['file']).is_file():
            raise ValueError(f'Thiếu file media {asset.get("name") or asset["file"]}')
    name = (template.get('name') or '').strip() or 'Mẫu không tên'
    template.update(id=save.tid, name=name, updated=int(time.time()),
                    output_dir=(template.get('output_dir') or '').strip() or default_output_dir(name))
    with _lock:
        target = _dir(save.tid)
        if (target / 'template.json').is_file():  # lưu lại từ OpenCut: giữ cài đặt đã chỉnh trong app
            try:
                old = _read(save.tid)
            except (OSError, ValueError):
                old = {}
            for key in ('intro', 'title_element_ids'):
                if key not in template and key in old:
                    template[key] = old[key]
        (save.dir / 'template.json').write_text(json.dumps(template, ensure_ascii=False), encoding='utf-8')
        if target.exists():
            trash = STAGING / f'old-{save.token}'
            os.replace(target, trash)
            shutil.rmtree(trash, ignore_errors=True)
        ROOT.mkdir(exist_ok=True)
        os.replace(save.dir, target)
    return summary(template)


def cancel_save(token):
    save = _saves.pop(token, None)
    if save:
        shutil.rmtree(save.dir, ignore_errors=True)


def update_template(tid, name=None, output_dir=None, title_ids=None):
    with _lock:
        t = _read(tid)
        if title_ids is not None:
            ids = {x['id'] for x in text_layers(t)}
            t['title_element_ids'] = [i for i in title_ids if i in ids]
        if name is not None and name.strip():
            t['name'] = name.strip()
        if output_dir is not None:
            t['output_dir'] = output_dir.strip()
        _write(tid, t)
    return summary(t)


def set_intro(tid, src, start, end):
    """Đặt intro mẫu cho mẫu: đoạn [start, end] giây của video src."""
    intro = intro_cut.make_intro(src, start, end)
    intro['source'] = Path(src).name
    with _lock:
        t = _read(tid)
        t['intro'] = intro
        _write(tid, t)
    return summary(t)


def clear_intro(tid):
    with _lock:
        t = _read(tid)
        t.pop('intro', None)
        _write(tid, t)
    return summary(t)


def detect_intro(tid, src):
    """(số giây cắt hoặc None, độ khớp) của video src theo intro mẫu của mẫu tid."""
    intro = get_template(tid).get('intro')
    if not intro:
        return None, None
    return intro_cut.find_cut(src, intro)


def delete_template(tid):
    with _lock:
        d = _dir(tid)
        if d.exists():
            shutil.rmtree(d)


def media_path(tid, rel):
    if not SAFE_NAME.match(rel or ''):
        raise ValueError('Tên file không hợp lệ')
    p = _dir(tid) / 'media' / rel
    if not p.is_file():
        raise ValueError(f'Thiếu file media {rel}')
    return p


# ---------------------------------------------------------------- Lượt xuất (áp mẫu cho nhiều video)

class ExportJob:
    """Một video trong lượt xuất, hiện trong danh sách công việc của app (giống RenderJob)."""
    kind = 'render'

    def __init__(self, run, src, title, trim=None):
        self.id = uuid.uuid4().hex[:8]
        # Cắt đầu video: số giây người dùng nhập (0 = không cắt), None = tự dò theo intro mẫu
        self.trim = trim
        self.cut = float(trim) if trim else 0.0
        self.note = ''
        self.run = run
        self.src = str(src)
        self.title = Path(src).name
        self.custom_title = title
        self.status = 'queued'
        self.stage = run.template_name
        self.percent = 0.0
        self.speed = self.eta = self.item = None
        self.error = None
        self.filepath = None
        self.outdir = run.output_dir
        self.cancel = threading.Event()

    def to_dict(self):
        d = {k: getattr(self, k) for k in (
            'id', 'kind', 'title', 'status', 'stage', 'percent', 'speed', 'eta', 'item', 'error', 'filepath')}
        d['url'] = self.src
        return d

    def stop(self):
        self.cancel.set()
        if self.status == 'queued':
            self.status = 'cancelled'


class Run:
    def __init__(self, tid, files, titles, output_dir, quality, trims=None):
        t = get_template(tid)
        self.intro = t.get('intro')
        self.id = uuid.uuid4().hex[:12]
        self.template_id = tid
        self.template_name = t.get('name') or ''
        self.output_dir = output_dir or t.get('output_dir') or default_output_dir(self.template_name)
        self.quality = quality or 'high'
        trims = trims or {}
        self.jobs = [ExportJob(self, f, (titles or {}).get(f) or '', _trim_value(trims.get(f))) for f in files]
        self.writers: dict = {}
        self.reserved: set = set()
        self.window = None
        self.finished = threading.Event()

    def job(self, job_id):
        for j in self.jobs:
            if j.id == job_id:
                return j
        raise KeyError(job_id)


def _trim_value(v):
    if v is None or v == '':
        return None
    try:
        return max(0.0, float(v))
    except (TypeError, ValueError):
        return None


def detect_run_intros(run, workers=4):
    """Dò intro cho các video chưa có số giây cắt (chạy trước khi dựng video)."""
    if not run.intro:
        return
    todo = [j for j in run.jobs if j.trim is None and not j.cancel.is_set()]

    def one(j):
        j.status, j.stage = 'processing', 'Đang dò intro…'
        try:
            cut, score = intro_cut.find_cut(j.src, run.intro)
        except Exception as e:  # noqa: BLE001 - không dò được thì xuất nguyên video
            cut, j.note = None, f' · không dò được intro ({e})'
        else:
            j.note = f' · cắt intro {cut:.1f}s' if cut else ' · không thấy intro'
        j.cut = cut or 0.0
        if j.status == 'processing':
            j.status, j.stage = 'queued', run.template_name + j.note
    if todo:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(workers) as ex:
            list(ex.map(one, todo))
    for j in run.jobs:
        if j.trim:
            j.note = f' · cắt {j.cut:.1f}s đầu'
            j.stage = run.template_name + j.note


RUNS: dict = {}


def create_run(tid, files, titles=None, output_dir=None, quality=None, trims=None):
    files = [str(Path(f)) for f in files if Path(f).is_file()]
    if not files:
        raise ValueError('Chưa chọn video nào')
    run = Run(tid, files, titles, output_dir, quality, trims)
    Path(run.output_dir).mkdir(parents=True, exist_ok=True)
    RUNS[run.id] = run
    return run


def describe_run(run, file_url):
    """Thông tin cho trang /batch-runner. file_url(path) -> địa chỉ tải file qua server của app."""
    t = get_template(run.template_id)
    media_urls = {a['id']: file_url(media_path(run.template_id, a['file'])) for a in t.get('mediaAssets') or []}
    media_paths = {a['id']: str(media_path(run.template_id, a['file'])) for a in t.get('mediaAssets') or []}
    items = []
    for j in run.jobs:
        try:
            info = editor.probe(j.src)
        except Exception as e:  # noqa: BLE001
            j.status, j.error = 'error', f'Không đọc được video: {e}'
            continue
        items.append({'id': j.id, 'path': j.src, 'name': Path(j.src).name, 'title': j.custom_title,
                      'duration': info['duration'], 'width': info['w'], 'height': info['h'],
                      'hasAudio': info['has_audio'], 'url': file_url(j.src),
                      'trimStart': j.cut if 0 < j.cut < (info['duration'] or 0) - 0.5 else 0})
    t['title_element_ids'] = resolve_title_ids(t)
    return {'run_id': run.id, 'template': t, 'media_urls': media_urls, 'media_paths': media_paths,
            'items': items, 'output_dir': run.output_dir, 'quality': run.quality}


def update_job(run, job_id, patch):
    j = run.job(job_id)
    status = patch.get('status')
    if status in ('preparing', 'exporting'):
        j.status = 'processing'
        j.stage = 'Đang chuẩn bị' if status == 'preparing' else run.template_name + j.note
    elif status in ('done', 'error', 'cancelled'):
        j.status = status
        j.stage = run.template_name + j.note
    if 'progress' in patch and patch['progress'] is not None:
        j.percent = max(0.0, min(100.0, float(patch['progress']) * 100))
    if patch.get('error'):
        j.error = patch['error']
    if patch.get('output'):
        j.filepath = patch['output']
    elif patch.get('outputName') and not j.filepath:
        j.filepath = str(Path(run.output_dir) / patch['outputName'])
    if j.status == 'done':
        j.percent = 100.0


def cancelled_ids(run):
    return [j.id for j in run.jobs if j.cancel.is_set()]


# ---- Ghi video do OpenCut tự dựng (khi mẫu có chuyển động/hiệu ứng, không xuất nhanh được)

def reserve_output(folder, title, ext='.mp4', reserved=None):
    base = BAD_FILENAME_CHARS.sub('_', title).strip(' .')[:180] or 'video'
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    with _lock:
        for i in range(1, 10000):
            p = folder / (f'{base}{ext}' if i == 1 else f'{base} ({i}){ext}')
            key = str(p).lower()
            if (reserved is None or key not in reserved) and not p.exists():
                if reserved is not None:
                    reserved.add(key)
                return p
    raise RuntimeError('Không đặt được tên file')


def open_output(run, job_id, title, ext):
    j = run.job(job_id)
    if not re.fullmatch(r'\.[a-z0-9]{2,5}', ext or ''):
        raise ValueError('Đuôi file không hợp lệ')
    path = reserve_output(run.output_dir, title, ext, run.reserved)
    handle = secrets.token_hex(6)
    f = open(path, 'w+b')
    run.writers[handle] = (f, path, j)
    j.filepath = str(path)
    return {'handle': handle, 'name': path.name, 'path': str(path)}


def write_output(run, handle, data, position):
    f, _, _ = run.writers[handle]
    f.seek(int(position))
    f.write(base64.b64decode(data))


def close_output(run, handle, ok):
    f, path, j = run.writers.pop(handle)
    f.close()
    run.reserved.discard(str(path).lower())
    if not ok:
        Path(path).unlink(missing_ok=True)
        j.filepath = None


def finish_run(run):
    for handle in list(run.writers):
        close_output(run, handle, False)
    for j in run.jobs:
        if j.status in ('queued', 'processing'):
            j.status = 'cancelled' if j.cancel.is_set() else 'error'
            j.error = j.error or (None if j.cancel.is_set() else 'Cửa sổ xuất đã đóng giữa chừng')
    run.finished.set()
