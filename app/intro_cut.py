"""Tự dò và cắt intro: so "dấu vân tay âm thanh" (Chromaprint, có sẵn trong ffmpeg) của intro mẫu với đầu mỗi video.

Intro mẫu = một đoạn [start, end] của một video có intro. Mỗi video mới: lấy dấu vân tay của vài phút đầu,
trượt intro mẫu dọc theo đó, chỗ khớp nhất (tỉ lệ bit khác nhau thấp) là nơi intro nằm → cắt tới hết intro.
Không thấy intro (khớp kém) thì không cắt gì. Độ chính xác khoảng 0,1 giây.
"""
import struct
import subprocess

import editor

FP_STEP = 4096 / 3 / 11025       # mỗi giá trị dấu vân tay ứng với ~0,124 giây (Chromaprint: 11025 Hz, khung 4096, chồng 2/3)
SEARCH_SECONDS = 240             # tìm intro trong 4 phút đầu video
MATCH_MAX_BER = 0.30             # tỉ lệ bit khác nhau tối đa để coi là khớp (ngẫu nhiên ≈ 0,5)
MIN_INTRO_SECONDS = 1.5
MAX_INTRO_SECONDS = 180
_NOWINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)


def fingerprint(path, start=0.0, duration=None):
    """Dấu vân tay thô (list số nguyên 32 bit) của đoạn âm thanh [start, start+duration]."""
    cmd = [editor._ffmpeg(), '-v', 'error', '-nostdin']
    if start:
        cmd += ['-ss', f'{start:.3f}']
    if duration:
        cmd += ['-t', f'{duration:.3f}']
    cmd += ['-i', str(path), '-vn', '-sn', '-dn', '-ac', '1', '-f', 'chromaprint', '-fp_format', 'raw', '-']
    r = subprocess.run(cmd, capture_output=True, timeout=180, creationflags=_NOWINDOW)
    if r.returncode != 0:
        raise RuntimeError('Không đọc được âm thanh: ' + (r.stderr.decode('utf-8', 'replace').strip()[-200:] or 'ffmpeg lỗi'))
    data = r.stdout[:len(r.stdout) // 4 * 4]
    return list(struct.unpack(f'<{len(data) // 4}I', data))


def make_intro(path, start, end):
    """Tạo intro mẫu từ đoạn [start, end] (giây) của một video."""
    start, end = max(0.0, float(start)), float(end)
    if end - start < MIN_INTRO_SECONDS:
        raise ValueError(f'Intro phải dài ít nhất {MIN_INTRO_SECONDS:g} giây')
    if end - start > MAX_INTRO_SECONDS:
        raise ValueError('Intro dài quá 3 phút')
    fp = fingerprint(path, start, end - start)
    if len(fp) < 8:
        raise ValueError('Đoạn intro không có âm thanh, không dò được')
    return {'fp': fp, 'duration': round(end - start, 3), 'start': round(start, 3), 'end': round(end, 3)}


def preview_strip(path, window, thumbs=12, peaks=600):
    """Dữ liệu cho thanh chọn intro: dải ảnh xem trước (JPEG base64) + sóng âm (0–1) của `window` giây đầu video."""
    import array
    import base64
    from concurrent.futures import ThreadPoolExecutor
    window = max(1.0, float(window))
    ff = editor._ffmpeg()

    def frame(t):
        # Tua thẳng tới điểm cần lấy rồi giải mã một khung: nhanh cả với video 4K dài
        r = subprocess.run([ff, '-v', 'error', '-nostdin', '-ss', f'{t:.3f}', '-i', str(path), '-an', '-frames:v', '1',
                            '-vf', 'scale=-2:72', '-q:v', '5', '-f', 'mjpeg', '-'],
                           capture_output=True, timeout=60, creationflags=_NOWINDOW)
        return 'data:image/jpeg;base64,' + base64.b64encode(r.stdout).decode() if r.returncode == 0 and r.stdout else None

    def strip():
        with ThreadPoolExecutor(4) as ex2:
            return list(ex2.map(frame, [window * (i + 0.5) / thumbs for i in range(thumbs)]))

    def wave():
        rate = 2000
        r = subprocess.run([ff, '-v', 'error', '-nostdin', '-t', f'{window:.3f}', '-i', str(path), '-vn', '-ac', '1',
                            '-ar', str(rate), '-f', 's16le', '-'], capture_output=True, timeout=120, creationflags=_NOWINDOW)
        if r.returncode != 0 or not r.stdout:
            return []
        a = array.array('h', r.stdout[:len(r.stdout) // 2 * 2])
        step = max(1, int(window * rate / peaks))
        out = [max(max(a[i:i + step]), -min(a[i:i + step])) / 32768 for i in range(0, len(a), step)]
        top = max(out) or 1
        return [round(min(1.0, (v / top) ** 0.6), 3) for v in out]  # nén biên độ cho dễ nhìn chỗ nhỏ tiếng

    with ThreadPoolExecutor(2) as ex:
        s, w = ex.submit(strip), ex.submit(wave)
        return {'thumbs': s.result(), 'peaks': w.result(), 'window': window}


def _ber(a, b):
    diff = sum((x ^ y).bit_count() for x, y in zip(a, b))
    return diff / (32 * len(a))


def match(video_fp, intro_fp):
    """(vị trí bắt đầu theo số bước, tỉ lệ bit sai) của chỗ khớp nhất."""
    n, m = len(video_fp), len(intro_fp)
    if n < m or m == 0:
        return None, 1.0
    # Lọc nhanh bằng một phần intro, rồi tính đủ ở các vị trí tốt nhất
    probe = intro_fp[:: max(1, m // 24)]
    stride = max(1, m // 24)
    coarse = []
    for off in range(n - m + 1):
        diff = 0
        for i, x in enumerate(probe):
            diff += (video_fp[off + i * stride] ^ x).bit_count()
        coarse.append((diff, off))
    coarse.sort()
    best = (1.0, None)
    for _, off in coarse[:12]:
        e = _ber(video_fp[off:off + m], intro_fp)
        if e < best[0]:
            best = (e, off)
    return best[1], best[0]


def find_cut(path, intro, search=SEARCH_SECONDS):
    """Số giây cần cắt ở đầu video (hết intro), hoặc None nếu không thấy intro. Trả về (giây, độ khớp 0–1)."""
    fp = fingerprint(path, 0, search + intro['duration'])
    off, ber = match(fp, intro['fp'])
    if off is None or ber > MATCH_MAX_BER:
        return None, round(1 - ber, 3)
    return round(off * FP_STEP + intro['duration'], 2), round(1 - ber, 3)
