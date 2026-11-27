// Bộ cài một file: phần cuối của file .exe này là gói zip chứa toàn bộ ứng dụng.
// Chạy lần đầu (hoặc khi có bản mới): giải nén vào %LOCALAPPDATA%\YT Downloader, tạo lối tắt, rồi mở app.
// Dữ liệu người dùng trong thư mục app (cài đặt, mẫu, token Facebook...) được giữ nguyên khi cập nhật.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("YT Downloader Setup")]
[assembly: System.Reflection.AssemblyProduct("YT Downloader")]

static class Setup
{
    const string Magic = "YTDPACK1";
    const string AppName = "YT Downloader";
    // Thư mục chỉ chứa chương trình: xoá hẳn trước khi giải nén bản mới (tránh sót file cũ)
    static readonly string[] ProgramDirs = { "_tools", "opencut", "yt-dlp" };

    // Tuỳ chọn dòng lệnh: /dir=<thư mục cài>  /noshortcut (không tạo lối tắt)  /nolaunch (cài xong không mở app)
    static string customDir;
    static bool noShortcut, noLaunch;

    static string InstallDir
    {
        get
        {
            return customDir ?? Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), AppName);
        }
    }

    static string LauncherPath { get { return Path.Combine(InstallDir, AppName + ".exe"); } }

    [STAThread]
    static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        foreach (var arg in args)
        {
            if (arg.StartsWith("/dir=", StringComparison.OrdinalIgnoreCase)) customDir = Path.GetFullPath(arg.Substring(5));
            else if (arg.Equals("/noshortcut", StringComparison.OrdinalIgnoreCase)) noShortcut = true;
            else if (arg.Equals("/nolaunch", StringComparison.OrdinalIgnoreCase)) noLaunch = true;
        }
        string self = Application.ExecutablePath;
        long zipStart, zipLength;
        string version;
        try
        {
            ReadTrailer(self, out zipStart, out zipLength, out version);
        }
        catch (Exception e)
        {
            MessageBox.Show("File cài đặt bị hỏng: " + e.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }

        string versionFile = Path.Combine(InstallDir, "version.txt");
        bool upToDate = File.Exists(LauncherPath) && File.Exists(versionFile) &&
                        File.ReadAllText(versionFile).Trim() == version;
        if (!upToDate)
        {
            if (IsAppRunning())
            {
                MessageBox.Show("YT Downloader đang mở. Hãy tắt app rồi chạy lại bộ cài.", AppName,
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (!RunInstall(self, zipStart, zipLength, version)) return;
        }
        if (!noLaunch) Process.Start(new ProcessStartInfo(LauncherPath) { WorkingDirectory = InstallDir });
    }

    static void ReadTrailer(string path, out long zipStart, out long zipLength, out string version)
    {
        using (var fs = File.OpenRead(path))
        {
            // Đuôi file: [version (UTF-8)] [độ dài version: 4 byte] [độ dài zip: 8 byte] [MAGIC: 8 byte]
            var tail = new byte[20];
            fs.Seek(-20, SeekOrigin.End);
            ReadExactly(fs, tail);
            if (Encoding.ASCII.GetString(tail, 12, 8) != Magic) throw new Exception("không thấy gói ứng dụng");
            int versionLength = BitConverter.ToInt32(tail, 0);
            zipLength = BitConverter.ToInt64(tail, 4);
            var vb = new byte[versionLength];
            fs.Seek(-20 - versionLength, SeekOrigin.End);
            ReadExactly(fs, vb);
            version = Encoding.UTF8.GetString(vb);
            zipStart = fs.Length - 20 - versionLength - zipLength;
            if (zipStart <= 0) throw new Exception("độ dài gói không hợp lệ");
        }
    }

    static void ReadExactly(Stream s, byte[] buffer)
    {
        int read = 0;
        while (read < buffer.Length)
        {
            int n = s.Read(buffer, read, buffer.Length - read);
            if (n <= 0) throw new EndOfStreamException();
            read += n;
        }
    }

    static bool IsAppRunning()
    {
        string tools = Path.Combine(InstallDir, "_tools").ToLowerInvariant();
        foreach (var name in new[] { "pythonw", "python", "node" })
        {
            foreach (var p in Process.GetProcessesByName(name))
            {
                try
                {
                    if (p.MainModule.FileName.ToLowerInvariant().StartsWith(tools)) return true;
                }
                catch { }
            }
        }
        return false;
    }

    static bool RunInstall(string self, long zipStart, long zipLength, string version)
    {
        var form = new Form
        {
            Text = AppName + " — Cài đặt",
            Width = 460,
            Height = 150,
            FormBorderStyle = FormBorderStyle.FixedDialog,
            MaximizeBox = false,
            MinimizeBox = false,
            StartPosition = FormStartPosition.CenterScreen,
        };
        try { form.Icon = Icon.ExtractAssociatedIcon(self); } catch { }
        var label = new Label { Left = 16, Top = 16, Width = 410, Text = "Đang chuẩn bị…" };
        var bar = new ProgressBar { Left = 16, Top = 46, Width = 410, Height = 22, Maximum = 1000 };
        form.Controls.Add(label);
        form.Controls.Add(bar);

        Exception error = null;
        bool done = false;
        form.Shown += (s, e) =>
        {
            var worker = new Thread(() =>
            {
                try
                {
                    Install(self, zipStart, zipLength, version, (text, fraction) =>
                        form.BeginInvoke((Action)(() =>
                        {
                            label.Text = text;
                            bar.Value = Math.Max(0, Math.Min(1000, (int)(fraction * 1000)));
                        })));
                    done = true;
                }
                catch (Exception ex) { error = ex; }
                form.BeginInvoke((Action)(() => form.Close()));
            });
            worker.IsBackground = true;
            worker.Start();
        };
        form.FormClosing += (s, e) => { if (!done && error == null) e.Cancel = true; };
        Application.Run(form);

        if (error != null)
        {
            MessageBox.Show("Cài đặt không thành công:\n" + error.Message, AppName, MessageBoxButtons.OK,
                MessageBoxIcon.Error);
            return false;
        }
        return true;
    }

    static void Install(string self, long zipStart, long zipLength, string version, Action<string, double> progress)
    {
        Directory.CreateDirectory(InstallDir);
        progress("Đang chép gói cài đặt…", 0);
        string tempZip = Path.Combine(Path.GetTempPath(), "ytd-setup-" + Guid.NewGuid().ToString("N") + ".zip");
        try
        {
            using (var src = File.OpenRead(self))
            using (var dst = File.Create(tempZip))
            {
                src.Seek(zipStart, SeekOrigin.Begin);
                var buffer = new byte[1 << 20];
                long left = zipLength;
                while (left > 0)
                {
                    int n = src.Read(buffer, 0, (int)Math.Min(buffer.Length, left));
                    if (n <= 0) throw new EndOfStreamException();
                    dst.Write(buffer, 0, n);
                    left -= n;
                    progress("Đang chép gói cài đặt…", 0.1 * (1 - (double)left / zipLength));
                }
            }

            foreach (var dir in ProgramDirs)
            {
                string path = Path.Combine(InstallDir, dir);
                if (Directory.Exists(path))
                {
                    progress("Đang gỡ bản cũ…", 0.1);
                    Directory.Delete(path, true);
                }
            }

            string root = Path.GetFullPath(InstallDir).TrimEnd('\\') + "\\";
            using (var zip = ZipFile.OpenRead(tempZip))
            {
                long total = 0, doneBytes = 0;
                foreach (var entry in zip.Entries) total += entry.Length;
                foreach (var entry in zip.Entries)
                {
                    string dest = Path.GetFullPath(Path.Combine(InstallDir, entry.FullName));
                    if (!dest.StartsWith(root, StringComparison.OrdinalIgnoreCase)) continue;  // chặn đường dẫn lạ
                    if (entry.FullName.EndsWith("/"))
                    {
                        Directory.CreateDirectory(dest);
                        continue;
                    }
                    Directory.CreateDirectory(Path.GetDirectoryName(dest));
                    entry.ExtractToFile(dest, true);
                    doneBytes += entry.Length;
                    progress("Đang cài: " + entry.Name, 0.1 + 0.88 * doneBytes / Math.Max(1, total));
                }
            }
        }
        finally
        {
            try { File.Delete(tempZip); } catch { }
        }

        if (!noShortcut)
        {
            progress("Đang tạo lối tắt…", 0.99);
            CreateShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), AppName + ".lnk"));
            CreateShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), AppName + ".lnk"));
        }
        File.WriteAllText(Path.Combine(InstallDir, "version.txt"), version);
        progress("Xong", 1);
    }

    static void CreateShortcut(string path)
    {
        try
        {
            var type = Type.GetTypeFromProgID("WScript.Shell");
            object shell = Activator.CreateInstance(type);
            object link = type.InvokeMember("CreateShortcut", System.Reflection.BindingFlags.InvokeMethod, null, shell,
                new object[] { path });
            var lt = link.GetType();
            lt.InvokeMember("TargetPath", System.Reflection.BindingFlags.SetProperty, null, link, new object[] { LauncherPath });
            lt.InvokeMember("WorkingDirectory", System.Reflection.BindingFlags.SetProperty, null, link, new object[] { InstallDir });
            lt.InvokeMember("IconLocation", System.Reflection.BindingFlags.SetProperty, null, link,
                new object[] { Path.Combine(InstallDir, @"app\icon.ico") });
            lt.InvokeMember("Save", System.Reflection.BindingFlags.InvokeMethod, null, link, null);
        }
        catch { }
    }
}
