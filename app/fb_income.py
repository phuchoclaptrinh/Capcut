"""Theo dõi thu nhập (ước tính) của các page Facebook đã kết nối, cộng thêm các khoản nhập tay.

Nguồn số liệu: Page Insights, metric `monetization_approximate_earnings`
(xem developers.facebook.com/docs/graph-api/reference/insights):
  - cấp page, period=day → thu nhập từng ngày, tách theo công cụ kiếm tiền (breakdown=monetization_tool)
  - cấp bài viết ({page_id}_{post_id}), period=lifetime → thu nhập của từng video/Reels
Cần quyền read_insights (thiếu quyền thì Facebook trả về rỗng chứ không báo lỗi, nên phải kiểm tra trước).
Số liệu là ước tính, chậm khoảng 1 ngày và có thể được Facebook điều chỉnh, nên mỗi lần cập nhật đều lấy lại
vài tuần gần nhất. Lịch sử lưu trong income.json cạnh app (không đưa lên git).
"""
import csv
import io
import json
import os
import re
import threading
import time
import urllib.parse
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import fb_poster as fb

STORE = fb.APP_DIR / 'income.json'
METRIC = 'monetization_approximate_earnings'
FIRST_DAYS = 180          # lần đầu lấy 6 tháng
REFETCH_DAYS = 21         # các lần sau lấy lại 3 tuần gần nhất (Facebook có thể sửa số liệu)
CHUNK_DAYS = 90           # since/until tối đa 90 ngày mỗi lần gọi
VIDEO_DAYS = 90           # cập nhật thu nhập của video đăng trong 90 ngày gần đây
MAX_VIDEOS = 500          # mỗi page
BATCH = 50                # Graph batch tối đa 50 yêu cầu
PAGE_WORKERS = 6          # số page đọc cùng lúc (mỗi page có giới hạn gọi API riêng)
BATCH_WORKERS = 3         # số batch cùng lúc trong một page
VIDEO_FRESH_DAYS = 14     # video mới đăng: lần nào cũng cập nhật thu nhập
VIDEO_STALE_SECONDS = 20 * 3600  # video cũ hơn: cập nhật lại tối đa mỗi ~1 ngày
INSIGHTS_SCOPE = 'read_insights'

_lock = threading.Lock()
_state = {'running': False, 'step': '', 'done': 0, 'total': 0, 'error': None}


# ---------------------------------------------------------------- Lưu trữ

def _load():
    try:
        data = json.loads(STORE.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        data = {}
    data.setdefault('currency', 'USD')
    data.setdefault('pages', {})    # page_id -> {name, daily{ngày: tiền}, tools{ngày: {công cụ: tiền}}, status, error, updated}
    data.setdefault('videos', {})   # video_id -> {page_id, title, url, created, kind, length, views, earnings, updated}
    data.setdefault('manual', [])   # [{id, date, source, amount, note}]
    data.setdefault('last_refresh', 0)
    return data


def _save(data):
    tmp = STORE.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding='utf-8')
    os.replace(tmp, STORE)


def _app_posts():
    """video_id -> tên file đã đăng qua app (để đánh dấu video nào làm từ app)."""
    out = {}
    for page_posts in fb._load()['posted'].values():
        for info in page_posts.values():
            vid = info.get('video_id') or ''
            if not vid:
                m = re.search(r'/(?:reel|videos)/(\d+)', info.get('url') or '')
                vid = m.group(1) if m else ''
            if vid:
                out[vid] = info.get('name') or ''
    return out


def snapshot():
    """Toàn bộ số liệu cho giao diện (giao diện tự cộng theo khoảng thời gian/page đang chọn)."""
    data = _load()
    pages_cfg = {p['id']: p for p in fb._load()['pages']}
    app_posts = _app_posts()
    pages = []
    for pid, cfg in pages_cfg.items():
        st = data['pages'].get(pid) or {}
        pages.append({'id': pid, 'name': cfg.get('name') or st.get('name') or pid, 'picture': cfg.get('picture') or '',
                      'hidden': bool(cfg.get('hidden')), 'daily': st.get('daily') or {}, 'tools': st.get('tools') or {},
                      'status': st.get('status') or 'never', 'error': st.get('error'), 'updated': st.get('updated') or 0})
    for pid, st in data['pages'].items():  # page đã gỡ kết nối: vẫn giữ lịch sử thu nhập
        if pid not in pages_cfg and st.get('daily'):
            pages.append({'id': pid, 'name': (st.get('name') or pid) + ' (đã gỡ)', 'picture': '', 'hidden': False,
                          'daily': st['daily'], 'tools': st.get('tools') or {}, 'status': 'removed', 'error': None,
                          'updated': st.get('updated') or 0})
    videos = [{**v, 'id': vid, 'app_file': app_posts.get(vid)} for vid, v in data['videos'].items()]
    return {'currency': data['currency'], 'pages': pages, 'videos': videos, 'manual': data['manual'],
            'last_refresh': data['last_refresh'], 'state': dict(_state)}


def status():
    return dict(_state)


# ---------------------------------------------------------------- Khoản nhập tay / cài đặt

def _clean_amount(v):
    try:
        amount = float(str(v).replace(',', '.').replace(' ', ''))
    except ValueError:
        raise ValueError('Số tiền không hợp lệ') from None
    if not (-1e12 < amount < 1e12):
        raise ValueError('Số tiền không hợp lệ')
    return round(amount, 4)


def add_manual(entry):
    d = str(entry.get('date') or '')
    try:
        date.fromisoformat(d)
    except ValueError:
        raise ValueError('Ngày không hợp lệ') from None
    source = str(entry.get('source') or '').strip()[:60]
    if not source:
        raise ValueError('Chưa nhập nguồn tiền')
    item = {'id': uuid.uuid4().hex[:10], 'date': d, 'source': source,
            'amount': _clean_amount(entry.get('amount')), 'note': str(entry.get('note') or '').strip()[:200]}
    with _lock:
        data = _load()
        data['manual'].append(item)
        data['manual'].sort(key=lambda m: m['date'])
        _save(data)
    return item


def delete_manual(entry_id):
    with _lock:
        data = _load()
        data['manual'] = [m for m in data['manual'] if m['id'] != entry_id]
        _save(data)


def set_currency(code):
    code = re.sub(r'[^A-Za-z₫$€¥£]', '', str(code or ''))[:6].upper() or 'USD'
    with _lock:
        data = _load()
        data['currency'] = code
        data['currency_set'] = True
        _save(data)
    return code


# ---------------------------------------------------------------- Đọc số liệu từ Facebook

def _day_of(end_time):
    """end_time của Insights là thời điểm KẾT THÚC ngày (giờ Thái Bình Dương) → lùi 1 ngày để ra ngày được tính."""
    try:
        dt = datetime.fromisoformat(end_time.replace('+0000', '+00:00'))
    except (AttributeError, ValueError):
        return None
    return (dt - timedelta(days=1)).date().isoformat()


def _num(v):
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, str):
        try:
            return float(v)
        except ValueError:
            return 0.0
    if isinstance(v, dict):
        return sum(_num(x) for x in v.values())
    return 0.0


BREAKDOWN_KEYS = ('monetization_tool', 'earning_source')


def _item_day(item):
    st = item.get('start_time')
    if st:  # start_time = đầu ngày (giờ Thái Bình Dương) → ngày UTC của nó chính là ngày được tính
        try:
            return datetime.fromisoformat(st.replace('+0000', '+00:00')).date().isoformat()
        except ValueError:
            pass
    return _day_of(item.get('end_time'))


def _currency_of(resp):
    """Facebook ghi đơn vị trong description, ví dụ '... Earnings in USD'."""
    for series in resp.get('data') or []:
        m = re.search(r'\bin ([A-Z]{3})\b', series.get('description') or '')
        if m:
            return m.group(1)
    return None


def _parse_daily(resp):
    """{ngày: tiền}, {ngày: {công cụ: tiền}} từ kết quả /insights (có hoặc không có breakdown)."""
    totals, tools = {}, {}
    for series in resp.get('data') or []:
        for item in series.get('values') or []:
            day = _item_day(item)
            if not day:
                continue
            val = item.get('value')
            totals[day] = totals.get(day, 0.0) + _num(val)
            key = next((item[k] for k in BREAKDOWN_KEYS if item.get(k)), None)
            if key:
                slot = tools.setdefault(day, {})
                slot[key] = slot.get(key, 0.0) + _num(val)
            elif isinstance(val, dict):
                slot = tools.setdefault(day, {})
                for k, x in val.items():
                    slot[k] = slot.get(k, 0.0) + _num(x)
        # Dạng breakdown mới: total_value.breakdowns[].results[{dimension_values, value}]
        for bd in ((series.get('total_value') or {}).get('breakdowns') or []):
            for res in bd.get('results') or []:
                day = _day_of(res.get('end_time'))
                if day:
                    key = '/'.join(res.get('dimension_values') or []) or 'khác'
                    slot = tools.setdefault(day, {})
                    slot[key] = slot.get(key, 0.0) + _num(res.get('value'))
    return totals, tools


def _parse_lifetime(resp):
    best = None
    for series in resp.get('data') or []:
        vals = series.get('values') or []
        if vals:
            best = (best or 0.0) + _num(vals[-1].get('value'))
        elif 'total_value' in series:
            best = (best or 0.0) + _num((series['total_value'] or {}).get('value'))
    return best


def _graph_batch(token, relative_urls):
    """Gọi nhiều GET trong một yêu cầu (Graph batch). Trả về list (dict | FbError)."""
    def one(part):
        try:
            resp = fb.with_retry(lambda: fb._request(
                f'{fb.GRAPH}/', urllib.parse.urlencode({
                    'access_token': token, 'include_headers': 'false',
                    'batch': json.dumps([{'method': 'GET', 'relative_url': u} for u in part])}).encode(),
                {'Content-Type': 'application/x-www-form-urlencoded'}))
        except fb.FbError as e:
            return [e] * len(part)
        return _batch_results(resp, len(part))

    parts = [relative_urls[i:i + BATCH] for i in range(0, len(relative_urls), BATCH)]
    with ThreadPoolExecutor(BATCH_WORKERS) as ex:
        return [r for chunk in ex.map(one, parts) for r in chunk]


def _batch_results(resp, n):
    out = []
    for r in (resp if isinstance(resp, list) else [])[:n]:
        if not r:
            out.append(fb.FbError('Không có phản hồi'))
            continue
        body = r.get('body') or ''
        if r.get('code') == 200:
            try:
                out.append(json.loads(body))
            except ValueError:
                out.append(fb.FbError('Dữ liệu lạ'))
        else:
            out.append(fb._parse_error(body, r.get('code') or 500))
    out += [fb.FbError('Không có phản hồi')] * (n - len(out))
    return out


def _is_scope_error(e):
    return isinstance(e, fb.FbError) and (e.code in (10, 200) or INSIGHTS_SCOPE in str(e))


def _fetch_daily(page, since_day, until_day):
    """(tổng theo ngày, nguồn theo ngày, đơn vị tiền). Các đoạn 90 ngày được gọi song song."""
    ranges, start = [], since_day
    while start <= until_day:
        end = min(until_day, start + timedelta(days=CHUNK_DAYS - 1))
        ranges.append((start, end))
        start = end + timedelta(days=1)

    def one(rng):
        params = dict(metric=METRIC, period='day', access_token=page['token'],
                      since=rng[0].isoformat(), until=(rng[1] + timedelta(days=1)).isoformat())
        try:  # có breakdown: tổng = cộng các nguồn
            r = fb.with_retry(lambda: fb.graph_get(f"{page['id']}/insights", breakdown='monetization_tool', **params))
        except fb.FbError as e:
            if _is_scope_error(e):
                raise
            r = fb.with_retry(lambda: fb.graph_get(f"{page['id']}/insights", **params))
        return r

    totals, tools, currency = {}, {}, None
    with ThreadPoolExecutor(len(ranges) or 1) as ex:
        for r in ex.map(one, ranges):
            t, tl = _parse_daily(r)
            totals.update(t)
            tools.update(tl)
            currency = currency or _currency_of(r)
    return totals, tools, currency


def _fetch_videos(page, since_ts):
    vids, url = [], f"{page['id']}/videos"
    params = {'fields': 'id,title,description,created_time,permalink_url,post_id,length,views', 'limit': 100,
              'access_token': page['token']}
    while url and len(vids) < MAX_VIDEOS:
        r = fb.with_retry(lambda: fb._request(url) if url.startswith('http')
                          else fb.graph_get(url, **params))
        stop = False
        for v in r.get('data') or []:
            created = _ts(v.get('created_time'))
            if created and created < since_ts:
                stop = True
                break
            vids.append(v)
        url = None if stop else (r.get('paging') or {}).get('next')
    return vids


def _ts(s):
    try:
        return int(datetime.fromisoformat(s.replace('+0000', '+00:00')).timestamp())
    except (AttributeError, ValueError):
        return 0


def _refresh_page(page, data, today):
    pid = page['id']
    st = data['pages'].setdefault(pid, {})
    st['name'] = page.get('name') or pid
    scopes = fb.token_scopes(page['token'])
    insights = scopes is None or INSIGHTS_SCOPE in scopes
    daily = st.setdefault('daily', {})
    problem = None  # (status, error)
    if not insights:
        problem = ('need_scope', 'Token thiếu quyền read_insights')
    else:
        since = today - timedelta(days=(REFETCH_DAYS if daily else FIRST_DAYS))
        try:
            totals, tools, currency = _fetch_daily(page, since, today)
            if currency:
                st['currency'] = currency
            for d, v in totals.items():
                daily[d] = round(v, 4)
            if tools:
                st.setdefault('tools', {}).update({d: {k: round(x, 4) for k, x in t.items()} for d, t in tools.items()})
        except fb.FbError as e:
            insights = False
            problem = ('need_scope' if _is_scope_error(e) else 'error', fb._friendly(e))

    # Video đăng gần đây: lượt xem đọc được cả khi thiếu read_insights; thu nhập từng bài thì cần quyền đó
    _state['step'] = f"{page.get('name')}: đọc danh sách video…"
    try:
        vids = _fetch_videos(page, int(time.time()) - VIDEO_DAYS * 86400)
    except fb.FbError:
        vids = []
    now = int(time.time())

    def due(v):
        old = data['videos'].get(v['id']) or {}
        return (old.get('earnings') is None or _ts(v.get('created_time')) > now - VIDEO_FRESH_DAYS * 86400
                or now - (old.get('earned_at') or 0) > VIDEO_STALE_SECONDS)
    with_post = [v for v in vids if v.get('post_id') and due(v)] if insights else []
    _state['step'] = f"{page.get('name')}: thu nhập {len(with_post)} video…"
    results = _graph_batch(page['token'], [f"{pid}_{v['post_id']}/insights?metric={METRIC}&period=lifetime"
                                          for v in with_post]) if with_post else []
    earn = {v['id']: (r if isinstance(r, dict) else None) for v, r in zip(with_post, results)}
    for v in vids:
        link = v.get('permalink_url') or ''
        old = data['videos'].get(v['id']) or {}
        r = earn.get(v['id'])
        e = _parse_lifetime(r) if r else None
        data['videos'][v['id']] = {
            'page_id': pid, 'title': (v.get('title') or v.get('description') or '').strip().split('\n')[0][:200],
            'url': link if link.startswith('http') else ('https://www.facebook.com' + link if link else ''),
            'created': _ts(v.get('created_time')), 'kind': 'reel' if '/reel/' in link else 'video',
            'length': v.get('length'), 'views': v.get('views', old.get('views')),
            'earnings': round(e, 4) if e is not None else old.get('earnings'),
            'earned_at': now if e is not None else old.get('earned_at'), 'updated': now}
    if problem:
        st.update(status=problem[0], error=problem[1], updated=now)
    else:
        st.update(status='ok' if any(daily.values()) else 'no_data', error=None, updated=now)


def refresh(page_ids=None):
    """Chạy nền: cập nhật số liệu các page đang hiển thị (hoặc page_ids)."""
    with _lock:
        if _state['running']:
            return status()
        pages = [p for p in fb._load()['pages']
                 if (p['id'] in page_ids if page_ids else not p.get('hidden'))]
        _state.update(running=True, step='Bắt đầu…', done=0, total=len(pages), error=None)
    threading.Thread(target=_refresh_all, args=(pages,), daemon=True).start()
    return status()


def _refresh_one(p, today):
    _state['step'] = f"{p.get('name')}: đọc thu nhập…"
    data = _load()
    try:
        _refresh_page(p, data, today)
    except Exception as e:  # noqa: BLE001
        data['pages'].setdefault(p['id'], {}).update(status='error', error=str(e), updated=int(time.time()))
    with _lock:
        fresh = _load()  # giữ khoản nhập tay / page khác vừa ghi trong lúc chạy
        fresh['pages'][p['id']] = data['pages'][p['id']]
        fresh['videos'].update({k: v for k, v in data['videos'].items() if v.get('page_id') == p['id']})
        cur = data['pages'][p['id']].get('currency')
        if cur and not fresh.get('currency_set'):  # Facebook ghi rõ đơn vị (vd. USD) → dùng luôn
            fresh['currency'] = cur
        fresh['last_refresh'] = int(time.time())
        _save(fresh)
        _state['done'] += 1


def _refresh_all(pages):
    try:
        today = datetime.now(timezone.utc).date()
        with ThreadPoolExecutor(PAGE_WORKERS) as ex:
            list(ex.map(lambda p: _refresh_one(p, today), pages))
    except Exception as e:  # noqa: BLE001
        _state['error'] = str(e)
    finally:
        _state.update(running=False, step='')


# ---------------------------------------------------------------- Xuất CSV

TOOL_NAMES = {'ad_breaks': 'Quảng cáo trong video', 'in_stream_ads': 'Quảng cáo trong video',
              'instream_ads': 'Quảng cáo trong video', 'reels_ads': 'Quảng cáo trên Reels',
              'ads_on_reels': 'Quảng cáo trên Reels', 'stars': 'Sao (Stars)', 'subscriptions': 'Người đăng ký',
              'fan_subscriptions': 'Người đăng ký', 'content_monetization': 'Kiếm tiền từ nội dung',
              'performance_bonus': 'Tiền thưởng hiệu suất', 'live': 'Phát trực tiếp'}


def _tool_name(key):
    return TOOL_NAMES.get(str(key).lower()) or str(key).replace('_', ' ').capitalize()


def export_csv(kind, since=None, until=None, page_ids=None):
    """CSV (UTF-8 có BOM để Excel đọc đúng tiếng Việt). kind: 'daily' | 'videos'."""
    snap = snapshot()
    names = {p['id']: p['name'] for p in snap['pages']}
    keep_page = (lambda pid: pid in page_ids) if page_ids else (lambda pid: True)
    in_range = lambda d: (not since or d >= since) and (not until or d <= until)  # noqa: E731
    buf = io.StringIO()
    w = csv.writer(buf)
    cur = snap['currency']
    if kind == 'videos':
        w.writerow(['Ngày đăng', 'Page', 'Loại', 'Tiêu đề', 'Lượt xem', f'Thu nhập ({cur})', 'Đăng từ app', 'Link'])
        for v in sorted(snap['videos'], key=lambda v: -(v.get('earnings') or 0)):
            d = datetime.fromtimestamp(v['created']).date().isoformat() if v.get('created') else ''
            if not keep_page(v['page_id']) or (d and not in_range(d)):
                continue
            w.writerow([d, names.get(v['page_id'], v['page_id']), 'Reels' if v['kind'] == 'reel' else 'Video',
                        v.get('title') or '', v.get('views') or '', v.get('earnings') if v.get('earnings') is not None else '',
                        v.get('app_file') or '', v.get('url') or ''])
    else:
        w.writerow(['Ngày', 'Nguồn', 'Page / ghi chú', f'Số tiền ({cur})'])
        rows = []
        for p in snap['pages']:
            if not keep_page(p['id']):
                continue
            for d, amount in p['daily'].items():
                if in_range(d) and amount:
                    tools = p['tools'].get(d) or {}
                    if tools and abs(sum(tools.values()) - amount) < 0.01:
                        rows += [(d, f'Facebook – {_tool_name(k)}', p['name'], round(x, 2)) for k, x in tools.items() if x]
                    else:
                        rows.append((d, 'Facebook', p['name'], round(amount, 2)))
        if not page_ids:
            rows += [(m['date'], m['source'], m['note'], m['amount']) for m in snap['manual'] if in_range(m['date'])]
        for r in sorted(rows):
            w.writerow(r)
    return '﻿' + buf.getvalue()
