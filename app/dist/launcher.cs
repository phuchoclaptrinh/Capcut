// Khởi động YT Downloader: chạy app\server.py bằng Python đi kèm (không cần cài Python).
using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("YT Downloader")]
[assembly: System.Reflection.AssemblyProduct("YT Downloader")]

static class Launcher
{
    const string WebView2Id = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";

    static bool HasWebView2()
    {
        string[] keys = {
            @"HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\" + WebView2Id,
            @"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\EdgeUpdate\Clients\" + WebView2Id,
            @"HKEY_CURRENT_USER\Software\Microsoft\EdgeUpdate\Clients\" + WebView2Id,
        };
        foreach (var key in keys)
        {
            var v = Registry.GetValue(key, "pv", null) as string;
            if (!string.IsNullOrEmpty(v) && v != "0.0.0.0") return true;
        }
        return false;
    }

    [STAThread]
    static void Main()
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string py = Path.Combine(root, @"_tools\Python314\pythonw.exe");
        string server = Path.Combine(root, @"app\server.py");
        if (!File.Exists(py) || !File.Exists(server))
        {
            MessageBox.Show("Thiếu file của ứng dụng:\n" + (File.Exists(py) ? server : py) +
                "\n\nHãy cài lại bằng YT Downloader Setup.exe.", "YT Downloader",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        if (!HasWebView2())
        {
            var answer = MessageBox.Show(
                "Máy chưa có Microsoft Edge WebView2 Runtime (cần để hiển thị giao diện).\n\n" +
                "Bấm OK để mở trang tải WebView2 (chọn \"Evergreen Bootstrapper\"), cài xong thì mở lại app.\n" +
                "Bấm Cancel để vẫn thử mở app.",
                "YT Downloader", MessageBoxButtons.OKCancel, MessageBoxIcon.Warning);
            if (answer == DialogResult.OK)
            {
                Process.Start("https://developer.microsoft.com/microsoft-edge/webview2/");
                return;
            }
        }
        var psi = new ProcessStartInfo(py, "\"" + server + "\"")
        {
            WorkingDirectory = Path.Combine(root, "app"),
            UseShellExecute = false,
        };
        Process.Start(psi);
    }
}
