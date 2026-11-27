"""Xuất nhanh cho OpenCut: ghép video với các ảnh phủ do OpenCut vẽ sẵn, bằng ffmpeg.

OpenCut gửi sang (qua window.pywebview.api) một kế hoạch ghép và các file PNG/WAV:
- nền phía sau video (ảnh hoặc làm mờ chính video),
- video đặt vào khung theo vị trí/kích thước/xoay,
- các ảnh phủ (chữ, logo...) nối tiếp nhau theo thời gian,
- các lớp phía trên theo đúng thứ tự: nhóm ảnh phủ hoặc video phủ (ffmpeg tự ghép video phủ),
- âm thanh của video và phần âm thanh khác đã trộn sẵn.
Mỗi video là một tiến trình ffmpeg riêng, mã hoá bằng GPU nếu có, chạy nhiều video cùng lúc.
"""
import base64
import math
import re
import shutil
import subprocess
import threading
import uuid
from functools import lru_cache
from pathlib import Path

from PIL import Image

import editor

TMP_DIR = editor.TMP_DIR / 'opencut'
SAFE_NAME = re.compile(r'^[A-Za-z0-9_.-]{1,64}$')
BAD_FILENAME_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
MAX_PARALLEL = 4
SHARED_DIR = TMP_DIR / 'shared'  # media dùng chung cho cả loạt (video phủ...), tải lên một lần
TEMPLATES_ROOT = Path(__file__).resolve().parent / 'oc_templates'

# Mbps cho 1080p 30fps, co giãn theo số điểm ảnh mỗi giây
QUALITY_MBPS = {'low': 3, 'medium': 6, 'high': 10, 'very_high': 16}

shutil.rmtree(TMP_DIR, ignore_errors=True)  # dọn file tạm của lần chạy trước


@lru_cache(maxsize=1)
def encoder():
    """(tên, tham số, định dạng điểm ảnh): NVENC, rồi GPU qua Media Foundation, cuối cùng CPU."""
    candidates = [
        ('GPU NVENC', ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr'], 'yuv420p'),
        # h264_mf chỉ nhận nv12; -hw_encoding 1 bắt buộc dùng bộ mã hoá phần cứng của card
        ('GPU', ['-c:v', 'h264_mf', '-hw_encoding', '1'], 'nv12'),
    ]
    for name, args, pix in candidates:
        try:
            r = subprocess.run([editor._ffmpeg(), '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=640x360:d=0.2',
                                '-vf', f'format={pix}', *args, '-b:v', '2M', '-f', 'null', '-'],
                               capture_output=True, timeout=30, creationflags=editor.NO_WINDOW)
            if r.returncode == 0:
                return name, args, pix
        except (OSError, subprocess.SubprocessError):
            pass
    return 'CPU', ['-c:v', 'libx264', '-preset', 'veryfast'], 'yuv420p'


@lru_cache(maxsize=1)
def hwaccel():
    """Giải mã video bằng GPU (NVDEC, rồi D3D11) để CPU rảnh cho các bộ lọc: nhanh hơn ~30% khi xuất song song."""
    for name in ('cuda', 'd3d11va'):
        try:
            r = subprocess.run([editor._ffmpeg(), '-v', 'error', '-hwaccel', name, '-f', 'lavfi',
                                '-i', 'testsrc=s=640x360:d=0.2', '-f', 'null', '-'],
                               capture_output=True, timeout=30, creationflags=editor.NO_WINDOW)
            if r.returncode == 0:
                return ['-hwaccel', name]
        except (OSError, subprocess.SubprocessError):
            pass
    return []


def _even(v):
    return max(2, int(round(v / 2)) * 2)


def _num(v):
    return f'{v:.6f}'.rstrip('0').rstrip('.') or '0'


class FastJob:
    def __init__(self):
        self.id = uuid.uuid4().hex[:12]
        self.dir = TMP_DIR / self.id
        self.dir.mkdir(parents=True, exist_ok=True)
        self.plan = None
        self.status = 'new'
        self.progress = 0.0
        self.error = None
        self.output = None
        self.proc = None
        self.cancel = threading.Event()

    def to_dict(self):
        return {'status': 'queued' if self.status == 'new' else self.status, 'progress': self.progress,
                'error': self.error, 'output': self.output}

    def stop(self):
        self.cancel.set()
        if self.proc and self.proc.poll() is None:
            self.proc.kill()


JOBS: dict = {}
_lock = threading.Lock()
_reserved: set = set()
_slots = threading.BoundedSemaphore(3)


def begin_batch(parallel):
    global _slots
    _slots = threading.BoundedSemaphore(max(1, min(int(parallel), MAX_PARALLEL)))


def create_job():
    job = FastJob()
    JOBS[job.id] = job
    return job.id


def upload(job_id, name, data, append):
    job = JOBS[job_id]
    if not SAFE_NAME.match(name):
        raise ValueError(f'Tên file không hợp lệ: {name}')
    with open(job.dir / name, 'ab' if append else 'wb') as f:
        f.write(base64.b64decode(data))


def stage(key, name, data, append):
    """Lưu media dùng chung cho cả loạt (vd. video phủ của project), trả về đường dẫn trên máy."""
    if not SAFE_NAME.match(key) or not SAFE_NAME.match(name):
        raise ValueError('Tên file không hợp lệ')
    folder = SHARED_DIR / key
    folder.mkdir(parents=True, exist_ok=True)
    with open(folder / name, 'ab' if append else 'wb') as f:
        f.write(base64.b64decode(data))
    return str(folder / name)


def _media_path(path):
    """Chỉ cho dùng media nằm trong thư mục tạm của app hoặc thư mục mẫu."""
    p = Path(path).resolve()
    for root in (TMP_DIR.resolve(), TEMPLATES_ROOT):
        if p.is_relative_to(root) and p.is_file():
            return str(p)
    raise ValueError('Đường dẫn media không hợp lệ')


def start(job_id, plan):
    job = JOBS[job_id]
    job.plan = plan
    job.status = 'queued'
    threading.Thread(target=_run, args=(job, _slots), daemon=True).start()


def status(job_ids):
    return {i: JOBS[i].to_dict() for i in job_ids if i in JOBS}


def cancel(job_ids):
    for i in job_ids:
        if i in JOBS:
            JOBS[i].stop()


def _reserve_output(folder, title):
    base = BAD_FILENAME_CHARS.sub('_', title).strip(' .') or 'video'
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    with _lock:
        for i in range(1, 10000):
            path = folder / (f'{base}.mp4' if i == 1 else f'{base} ({i}).mp4')
            if str(path).lower() not in _reserved and not path.exists():
                _reserved.add(str(path).lower())
                return path
    raise RuntimeError('Không đặt được tên file')


def _ensure_rgba(path):
    """Ảnh phủ phải cùng định dạng điểm ảnh: ffmpeg dựng lại cả bộ lọc (mất ảnh phủ) khi định dạng đổi giữa chừng."""
    with Image.open(path) as im:
        if im.mode == 'RGBA':
            return
        rgba = im.convert('RGBA')
    rgba.save(path)


def build_command(plan, workdir, out):
    W, H = int(plan['width']), int(plan['height'])
    num, den = plan['fps']
    fps = f'{int(num)}/{int(den)}'
    D = float(plan['duration'])
    v = plan['video']
    start_t = float(v['start'])
    bg = plan['background']
    plates = plan['plates']
    audio = plan['audio']
    enc_name, enc_args, pix = encoder()

    trim = float(v.get('trimStart') or 0)  # bỏ đoạn đầu video nguồn (vd. intro)
    inputs = [*hwaccel(), *(['-ss', _num(trim)] if trim > 0 else []),
              '-t', _num(float(v['duration'])), '-i', plan['source']]
    n_inputs = 1
    chains = [f'color=c=black:s={W}x{H}:r={fps}:d={_num(D)},format=yuv420p[b0]']
    cur, step = 'b0', 0

    def nxt():
        nonlocal step
        step += 1
        return f'b{step}'

    def add_input(*args):
        nonlocal n_inputs
        inputs.extend(args)
        n_inputs += 1
        return n_inputs - 1

    if bg['kind'] == 'image':
        i = add_input('-i', str(workdir / bg['file']))
        label = nxt()
        chains.append(f'[{cur}][{i}:v]overlay=0:0[{label}]')
        cur = label

    # Video mới: lệch thời gian tới vị trí trên timeline, đổi về fps của project
    blur = bg['kind'] == 'blur'
    chains.append(f'[0:v]setpts=PTS-STARTPTS,fps={fps},setpts=PTS+{_num(start_t)}/TB'
                  + (',split=2[vsrc][vblur]' if blur else '[vsrc]'))

    if blur:
        bw, bh = _even(W / 4), _even(H / 4)
        sx, sy = float(bg['sigmaX']) / 4, float(bg['sigmaY']) / 4
        blur_f = f',gblur=sigma={_num(sx)}:sigmaV={_num(sy)}' if max(sx, sy) >= 0.1 else ''
        chains.append(f'[vblur]scale={bw}:{bh}:force_original_aspect_ratio=increase,crop={bw}:{bh}'
                      f'{blur_f},scale={W}:{H}[blur]')
        label = nxt()
        chains.append(f'[{cur}][blur]overlay=0:0:eof_action=pass[{label}]')
        cur = label

    w, h = _even(float(v['w'])), _even(float(v['h']))
    vf = [f'scale={w}:{h}']
    if v.get('flipX'):
        vf.append('hflip')
    if v.get('flipY'):
        vf.append('vflip')
    opacity = float(v.get('opacity', 1))
    angle = math.radians(float(v.get('rotate', 0)) % 360)
    if opacity < 0.999 or abs(angle) > 1e-6:
        vf.append('format=rgba')
        if opacity < 0.999:
            vf.append(f'colorchannelmixer=aa={_num(max(0.0, opacity))}')
        if abs(angle) > 1e-6:
            a = _num(angle)
            vf.append(f'rotate={a}:ow=rotw({a}):oh=roth({a}):c=none')
    chains.append(f'[vsrc]{",".join(vf)}[fg]')
    label = nxt()
    chains.append(f"[{cur}][fg]overlay=x='{_num(float(v['x']))}-w/2':y='{_num(float(v['y']))}-h/2'"
                  f':eof_action=pass[{label}]')
    cur = label

    def add_plates(seq, tag):
        """Chuỗi ảnh PNG nối tiếp nhau theo thời gian, phủ toàn khung."""
        nonlocal cur
        if not seq:
            return
        lines = ['ffconcat version 1.0']
        for name in {p['file'] for p in seq}:
            if not SAFE_NAME.match(name):
                raise ValueError('Tên ảnh phủ không hợp lệ')
            _ensure_rgba(workdir / name)
        for p in seq:
            lines += [f"file '{p['file']}'", f"duration {_num(float(p['duration']))}"]
        lines.append(f"file '{seq[-1]['file']}'")  # concat cần lặp lại file cuối để giữ thời lượng
        listfile = workdir / f'{tag}.ffconcat'
        listfile.write_text('\n'.join(lines) + '\n', encoding='utf-8')
        i = add_input('-f', 'concat', '-safe', '0', '-i', str(listfile))
        chains.append(f'[{i}:v]format=rgba[{tag}]')
        label = nxt()
        chains.append(f'[{cur}][{tag}]overlay=0:0[{label}]')
        cur = label

    def add_video(ov, tag):
        """Video phủ: cắt theo trim, dời tới vị trí trên timeline, đặt vào khung."""
        nonlocal cur
        start, dur = float(ov['start']), float(ov['duration'])
        if dur <= 0:
            return
        i = add_input(*hwaccel(), '-ss', _num(float(ov.get('trimStart', 0))), '-t', _num(dur),
                      '-i', _media_path(ov['path']))
        w, h = _even(float(ov['w'])), _even(float(ov['h']))
        vf = [f'setpts=PTS-STARTPTS', f'fps={fps}', f'setpts=PTS+{_num(start)}/TB', f'scale={w}:{h}']
        if ov.get('flipX'):
            vf.append('hflip')
        if ov.get('flipY'):
            vf.append('vflip')
        vf.append('format=rgba')
        op = float(ov.get('opacity', 1))
        if op < 0.999:
            vf.append(f'colorchannelmixer=aa={_num(max(0.0, op))}')
        ang = math.radians(float(ov.get('rotate', 0)) % 360)
        if abs(ang) > 1e-6:
            a = _num(ang)
            vf.append(f'rotate={a}:ow=rotw({a}):oh=roth({a}):c=none')
        chains.append(f'[{i}:v]{",".join(vf)}[{tag}]')
        label = nxt()
        chains.append(f"[{cur}][{tag}]overlay=x='{_num(float(ov['x']))}-w/2':y='{_num(float(ov['y']))}-h/2'"
                      f":eof_action=pass:enable='between(t,{_num(start)},{_num(start + dur)})'[{label}]")
        cur = label

    wave_inputs = []  # nhãn âm thanh cần tách ra cho từng lớp sóng âm

    def add_wave(wv, tag):
        """Sóng âm (showwaves, giống cách OpenCut vẽ nhãn dán Sóng âm) từ bản trộn âm thanh."""
        nonlocal cur
        start, dur = float(wv['start']), float(wv['duration'])
        cols = max(4, min(400, int(wv['cols'])))
        n = max(1, int(wv['n']))
        rows = max(2, min(1024, int(wv.get('rows') or 256)))
        maps = []
        for key in ('xmap', 'ymap', 'fill'):
            name = str(wv[key])
            if not SAFE_NAME.match(name) or not (workdir / name).is_file():
                raise ValueError('Thiếu bảng tra của sóng âm')
            maps.append(add_input('-loop', '1', '-t', _num(D), '-i', str(workdir / name)))
        alabel = f'a{tag}'
        wave_inputs.append(alabel)
        # Ảnh sóng nguồn: mỗi cột là vạch đối xứng cao (biên độ × số hàng); showwaves gắn mốc thời gian
        # vào cuối mỗi đoạn sóng nên lùi lại một đoạn cho khớp với OpenCut
        chains.append(f'[{alabel}]aformat=sample_rates=8000:channel_layouts=mono,'
                      f'volume={_num(max(0.0, float(wv.get("gain", 1))))},'
                      'aformat=sample_fmts=s16,'  # biên độ vượt mức bị chặn ở tối đa, giống OpenCut
                      f'showwaves=s={cols}x{rows}:mode=cline:n={n}:draw=full:colors=white,format=rgba,'
                      f'setpts=PTS-{_num(n * cols / 8000)}/TB[{tag}s]')
        chains.append(f'[{maps[0]}:v]format=gray16[{tag}x];[{maps[1]}:v]format=gray16[{tag}y]')
        # Kiểu vẽ (vạch, chấm, vòng tròn...) nằm trong bảng tra do OpenCut dựng; hình sóng thành khuôn
        # (điểm sáng = trắng) để cắt ảnh lớp màu (một màu / chuyển màu / cầu vồng)
        chains.append(f'[{tag}s][{tag}x][{tag}y]remap=fill=black@0,format=gray[{tag}m]')
        chains.append(f'[{maps[2]}:v]format=rgba[{tag}f];[{tag}f][{tag}m]alphamerge[{tag}r]')
        vf = [f'fps={fps}']
        if wv.get('flipX'):
            vf.append('hflip')
        if wv.get('flipY'):
            vf.append('vflip')
        op = float(wv.get('opacity', 1))
        if op < 0.999:
            vf.append(f'colorchannelmixer=aa={_num(max(0.0, op))}')
        ang = math.radians(float(wv.get('rotate', 0)) % 360)
        if abs(ang) > 1e-6:
            a = _num(ang)
            vf.append(f'rotate={a}:ow=rotw({a}):oh=roth({a}):c=none')
        chains.append(f'[{tag}r]{",".join(vf)}[{tag}]')
        label = nxt()
        chains.append(f"[{cur}][{tag}]overlay=x='{_num(float(wv['x']))}-w/2':y='{_num(float(wv['y']))}-h/2'"
                      f":eof_action=pass:enable='between(t,{_num(start)},{_num(start + dur)})'[{label}]")
        cur = label

    add_plates(plates, 'plates')
    for k, layer in enumerate(plan.get('layers') or []):
        if layer.get('kind') == 'video':
            add_video(layer, f'ov{k}')
        elif layer.get('kind') == 'wave':
            add_wave(layer, f'wv{k}')
        else:
            add_plates(layer.get('plates') or [], f'pl{k}')

    chains.append(f'[{cur}]format={pix}[vout]')

    maps = ['-map', '[vout]']
    has_mix = False
    if audio:
        parts = []
        if audio.get('videoVolume') is not None:
            delay = int(round(start_t * 1000))
            chains.append(f'[0:a]asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,'
                          f'volume={_num(float(audio["videoVolume"]))},adelay={delay}:all=1[a0]')
            parts.append('[a0]')
        if audio.get('extra'):
            i = add_input('-i', str(workdir / audio['extra']))
            chains.append(f'[{i}:a]aresample=48000,aformat=channel_layouts=stereo[a1]')
            parts.append('[a1]')
        if parts:
            mixed = parts[0] if len(parts) == 1 else \
                f'{"".join(parts)}amix=inputs={len(parts)}:normalize=0:duration=longest[amix];[amix]'
            # Giống bộ giới hạn âm lượng (limiter -1dB, chừa 0.98) của OpenCut
            limiter = f'{mixed}alimiter=limit=0.891:attack=1:release=120:level=0,volume=0.98'
            if wave_inputs:  # sóng âm vẽ theo đúng bản trộn này
                outs = ''.join(f'[{a}]' for a in wave_inputs)
                chains.append(f'{limiter},asplit={len(wave_inputs) + 1}[apre]{outs}')
                chains.append('[apre]apad[aout]')
            else:
                chains.append(f'{limiter},apad[aout]')
            has_mix = True
            maps += ['-map', '[aout]', '-c:a', 'aac', '-b:a', '192k']
    if wave_inputs and not has_mix:  # không có âm thanh: sóng đứng yên (không vẽ gì)
        for a in wave_inputs:
            chains.append(f'aevalsrc=0:s=8000:d={_num(D)}[{a}]')

    rate = float(num) / float(den)
    mbps = QUALITY_MBPS.get(plan.get('quality'), QUALITY_MBPS['high']) * (W * H * rate) / (1920 * 1080 * 30)
    bitrate = f'{max(1.0, mbps):.1f}M'

    cmd = [editor._ffmpeg(), '-y', '-hide_banner', '-v', 'error', '-nostats', '-progress', 'pipe:1', *inputs,
           '-filter_complex', ';'.join(chains), *maps, '-t', _num(D), '-r', fps,
           *enc_args, '-b:v', bitrate, '-movflags', '+faststart', str(out)]
    return cmd, enc_name


def _run(job, slots):
    out = None
    try:
        with slots:
            if job.cancel.is_set():
                job.status = 'cancelled'
                return
            plan = job.plan
            out = _reserve_output(plan['folder'], plan['title'])
            job.output = str(out)
            cmd, _ = build_command(plan, job.dir, out)
            duration = float(plan['duration']) or 1.0
            job.status = 'processing'
            job.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                        creationflags=editor.NO_WINDOW, text=True, encoding='utf-8',
                                        errors='replace')
            err_lines = []
            threading.Thread(target=lambda: err_lines.extend(job.proc.stderr), daemon=True).start()
            for line in job.proc.stdout:
                key, _, val = line.strip().partition('=')
                if key == 'out_time_us' and val.isdigit():
                    job.progress = min(0.999, int(val) / 1e6 / duration)
            code = job.proc.wait()
            if job.cancel.is_set():
                job.status = 'cancelled'
            elif code != 0:
                job.status = 'error'
                job.error = (''.join(err_lines).strip().splitlines() or ['ffmpeg lỗi'])[-1]
            else:
                job.status, job.progress = 'done', 1.0
    except Exception as e:  # noqa: BLE001
        job.status = 'cancelled' if job.cancel.is_set() else 'error'
        job.error = job.error or str(e)
    finally:
        if out is not None:
            if job.status != 'done':
                out.unlink(missing_ok=True)
            with _lock:
                _reserved.discard(str(out).lower())
        shutil.rmtree(job.dir, ignore_errors=True)
