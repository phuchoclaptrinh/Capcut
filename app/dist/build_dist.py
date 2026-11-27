"""Đóng gói YT Downloader để chạy trên máy khác (Windows 10/11 64-bit).

Chạy:  _tools\\Python314\\python.exe app\\dist\\build_dist.py
Kết quả trong D:\\ytb\\dist:
  - "YT Downloader\\"        bản chạy ngay (chép cả thư mục sang máy khác, mở "YT Downloader.exe")
  - "YT Downloader Setup.exe" bộ cài một file: chạy là cài vào %LOCALAPPDATA%\\YT Downloader, tạo lối tắt, mở app

Không đóng gói dữ liệu cá nhân: token Facebook, cài đặt, thu nhập, mẫu OpenCut, nhật ký, video.
Cần build OpenCut trước (app\\build_opencut.ps1).
"""
import fnmatch
import hashlib
import os
import shutil
import struct
import subprocess
import sys
import time
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
APP = HERE.parent
ROOT = APP.parent
DIST = ROOT / 'dist'
OUT = DIST / 'YT Downloader'
SETUP = DIST / 'YT Downloader Setup.exe'
CSC = Path(os.environ.get('WINDIR', r'C:\Windows')) / 'Microsoft.NET' / 'Framework64' / 'v4.0.30319' / 'csc.exe'
STANDALONE = ROOT / 'opencut' / 'apps' / 'web' / '.next' / 'standalone'

# Tên file/thư mục bỏ qua ở mọi nơi
SKIP_ANY = {'__pycache__', '.git', '.pytest_cache'}
# app\: chỉ chép mã nguồn và tài nguyên, không chép dữ liệu cá nhân
APP_SKIP = {'facebook.json', 'income.json', 'income.tmp', 'settings.json', 'app.log', 'opencut.log', '_tmp',
            'oc_templates', '.webview', 'dist', 'build_opencut.ps1'}
PY_SKIP = ['Doc', 'include', 'libs', 'Scripts', 'tcl', 'NEWS.txt', 'Lib/test', 'Lib/idlelib', 'Lib/tkinter',
           'Lib/turtledemo', 'Lib/ensurepip', 'Lib/site-packages/pip', 'Lib/site-packages/pip-*',
           'Lib/site-packages/_editable_impl_yt_dlp.pth', 'Lib/site-packages/yt_dlp-*.dist-info',
           'DLLs/_tkinter.pyd', 'DLLs/tcl*.dll', 'DLLs/tk*.dll']
# Cấu hình OpenCut cho bản phát hành: chỉ giá trị mẫu, không mang khoá bí mật của máy build
ENV_LOCAL = """NODE_ENV=production
NEXT_PUBLIC_SITE_URL=http://127.0.0.1:3917
NEXT_PUBLIC_MARBLE_API_URL=https://api.marblecms.com
DATABASE_URL="postgresql://opencut:opencut@localhost:5432/opencut"
BETTER_AUTH_SECRET={secret}
UPSTASH_REDIS_REST_URL=http://localhost:8079
UPSTASH_REDIS_REST_TOKEN=example_token
MARBLE_WORKSPACE_KEY=your_workspace_key_here
FREESOUND_CLIENT_ID=your_client_id_here
FREESOUND_API_KEY=your_api_key_here
"""


def log(msg):
    print(msg, flush=True)


def copy_tree(src, dst, skip_rel=()):
    """Chép thư mục, bỏ qua SKIP_ANY và các đường dẫn tương đối (glob) trong skip_rel."""
    src, dst = Path(src), Path(dst)
    count = 0
    for dirpath, dirnames, filenames in os.walk(src):
        rel_dir = Path(dirpath).relative_to(src)
        keep = []
        for d in dirnames:
            rel = (rel_dir / d).as_posix()
            if d in SKIP_ANY or any(fnmatch.fnmatch(rel, pat) for pat in skip_rel):
                continue
            keep.append(d)
        dirnames[:] = keep
        target = dst / rel_dir
        target.mkdir(parents=True, exist_ok=True)
        for f in filenames:
            rel = (rel_dir / f).as_posix()
            if f in SKIP_ANY or f.endswith(('.pyc', '.pyo')) or any(fnmatch.fnmatch(rel, pat) for pat in skip_rel):
                continue
            shutil.copy2(Path(dirpath) / f, target / f)
            count += 1
    return count


def assemble():
    if not (STANDALONE / 'apps' / 'web' / 'server.js').is_file():
        sys.exit('Chưa build OpenCut: chạy app\\build_opencut.ps1 trước')
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)

    log('• app')
    n = copy_tree(APP, OUT / 'app', skip_rel=sorted(APP_SKIP))
    for d in ('templates', 'templates/assets', 'fonts'):
        (OUT / 'app' / d).mkdir(parents=True, exist_ok=True)
    log(f'  {n} file')

    log('• Python')
    log(f"  {copy_tree(ROOT / '_tools' / 'Python314', OUT / '_tools' / 'Python314', PY_SKIP)} file")

    log('• ffmpeg, node, deno')
    for rel in ('ffmpeg/bin/ffmpeg.exe', 'ffmpeg/bin/ffprobe.exe', 'ffmpeg/LICENSE.txt', 'node/node.exe',
                'node/LICENSE', 'deno/deno.exe'):
        src = ROOT / '_tools' / rel
        if src.is_file():
            (OUT / '_tools' / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, OUT / '_tools' / rel)

    log('• yt-dlp')
    copy_tree(ROOT / 'yt-dlp' / 'yt_dlp', OUT / 'yt-dlp' / 'yt_dlp')
    for f in ('LICENSE', 'THIRD_PARTY_LICENSES.txt'):
        if (ROOT / 'yt-dlp' / f).is_file():
            shutil.copy2(ROOT / 'yt-dlp' / f, OUT / 'yt-dlp' / f)

    log('• OpenCut')
    dst = OUT / 'opencut' / 'apps' / 'web' / '.next' / 'standalone'
    # Thư viện của bản standalone (Bun) là liên kết tắt trỏ về node_modules của máy build: bỏ đi rồi dựng lại
    # một node_modules phẳng từ nội dung thật mà Next đã chọn sẵn trong node_modules/.bun
    log(f"  {copy_tree(STANDALONE, dst, ['node_modules', 'apps/web/node_modules'])} file mã")
    log(f'  {flatten_node_modules(STANDALONE / "node_modules" / ".bun", dst / "node_modules")} thư viện')
    # Khoá ngẫu nhiên mỗi lần đóng gói (app không dùng đăng nhập, chỉ để OpenCut khỏi cảnh báo)
    env = ENV_LOCAL.replace('{secret}', __import__('secrets').token_urlsafe(36))
    (dst / 'apps' / 'web' / '.env.local').write_text(env, encoding='utf-8')
    if (ROOT / 'opencut' / 'LICENSE').is_file():
        shutil.copy2(ROOT / 'opencut' / 'LICENSE', OUT / 'opencut' / 'LICENSE')

    log('• Trình khởi động')
    compile_cs(HERE / 'launcher.cs', OUT / 'YT Downloader.exe')
    shutil.copy2(ROOT / 'README.md', OUT / 'README.md')


def _is_link(path):
    return path.is_symlink() or (hasattr(path, 'is_junction') and path.is_junction())


def _next_version():
    import json
    pkg = json.loads((ROOT / 'opencut' / 'apps' / 'web' / 'package.json').read_text(encoding='utf-8'))
    return (pkg.get('dependencies') or {}).get('next', '').lstrip('^~')


def flatten_node_modules(bun_dir, out):
    """node_modules/.bun/<gói@phiên bản>/node_modules/<tên> (thư mục thật) -> out/<tên>.

    Trùng tên (vd. next 16.1.3 và 16.2.4 cùng có) thì lấy bản trùng phiên bản next của OpenCut.
    """
    want = _next_version()
    chosen = {}
    for entry in sorted(bun_dir.iterdir()):
        nm = entry / 'node_modules'
        if not nm.is_dir():
            continue
        candidates = []
        for child in nm.iterdir():
            if child.name.startswith('@') and child.is_dir() and not _is_link(child):
                candidates += [c for c in child.iterdir()]
            else:
                candidates.append(child)
        for pkg in candidates:
            if _is_link(pkg) or not pkg.is_dir():
                continue  # liên kết tới gói khác: gói đó có thư mục thật riêng
            name = pkg.relative_to(nm).as_posix()
            prev = chosen.get(name)
            if prev is None or (want and f'@{want}' in entry.name and f'@{want}' not in prev[0]):
                chosen[name] = (entry.name, pkg)
    out.mkdir(parents=True, exist_ok=True)
    for name, (_, pkg) in chosen.items():
        copy_tree(pkg, out / name)
    return len(chosen)


def compile_cs(src, out):
    if not CSC.is_file():
        sys.exit(f'Không thấy trình biên dịch C# của .NET Framework: {CSC}')
    r = subprocess.run([str(CSC), '/nologo', '/target:winexe', '/optimize+', '/codepage:65001',
                        f'/win32icon:{APP / "icon.ico"}', f'/out:{out}',
                        '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
                        '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll', str(src)],
                       capture_output=True, text=True, encoding='utf-8', errors='replace')
    if r.returncode != 0:
        sys.exit('Biên dịch lỗi:\n' + r.stdout + r.stderr)


def make_setup():
    version = time.strftime('%Y.%m.%d.%H%M') + '-' + hashlib.sha1(str(time.time()).encode()).hexdigest()[:6]
    (OUT / 'version.txt').write_text(version, encoding='utf-8')
    stub = DIST / '_setup_stub.exe'
    compile_cs(HERE / 'setup.cs', stub)
    zpath = DIST / '_payload.zip'
    log('• Nén gói cài đặt')
    files = [p for p in OUT.rglob('*') if p.is_file() and p.name != 'version.txt']
    total = sum(p.stat().st_size for p in files)
    with zipfile.ZipFile(zpath, 'w', zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as z:
        done = 0
        for i, p in enumerate(files):
            z.write(p, p.relative_to(OUT).as_posix())
            done += p.stat().st_size
            if i % 500 == 0:
                log(f'  {done * 100 // total}%')
    vb = version.encode('utf-8')
    with open(SETUP, 'wb') as out:
        out.write(stub.read_bytes())
        with open(zpath, 'rb') as z:
            shutil.copyfileobj(z, out, 1 << 20)
        out.write(vb)
        out.write(struct.pack('<iq', len(vb), zpath.stat().st_size))
        out.write(b'YTDPACK1')
    stub.unlink()
    zpath.unlink()
    return version


def main():
    t0 = time.time()
    assemble()
    size = sum(p.stat().st_size for p in OUT.rglob('*') if p.is_file())
    log(f'Thư mục: {OUT} ({size / 2**20:.0f} MB)')
    version = make_setup()
    log(f'Bộ cài: {SETUP} ({SETUP.stat().st_size / 2**20:.0f} MB), phiên bản {version}')
    log(f'Xong sau {time.time() - t0:.0f} giây')


if __name__ == '__main__':
    main()
