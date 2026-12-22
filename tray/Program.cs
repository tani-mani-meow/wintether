
using System.Text.Json;
using System.Diagnostics;
using System.IO;
using Application = System.Windows.Forms.Application;

namespace Wintether;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        var home = Environment.GetEnvironmentVariable("WINTETHER_HOME")
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".wintether");
        using var instance = new Mutex(true, "Local\\" + ActivityPipe.Name(home), out var unique);
        if (!unique)
        {
            if (args.Contains("--settings")) ActivityPipe.ShowSettings(home);
            return;
        }
        ApplicationConfiguration.Initialize();
        using var tray = new Tray(home);
        if (args.Contains("--settings")) tray.OpenSettings();
        Application.Run(tray);
    }
}

internal sealed class Tray : ApplicationContext
{
    private readonly string home;
    private readonly NotifyIcon icon;
    private readonly System.Windows.Forms.Timer watchTimer = new() { Interval = 30_000 };
    private bool watching;
    private readonly ActivityWindow popup;
    private readonly ActivityPipe pipe;

    public Tray(string home)
    {
        this.home = home;
        Directory.CreateDirectory(home);
        popup = new ActivityWindow(home, () => SetFlag("pause"), Resume, () => SetFlag("stop"));
        pipe = new ActivityPipe(home, popup.Receive, popup.Leave);
        var menu = new ContextMenuStrip();
        var status = Add(menu, "Wintether", () => { });
        status.Enabled = false;
        Add(menu, "Settings", OpenSettings);
        Add(menu, "Recent activity", () => popup.ShowActivityDetail());
        Add(menu, "Saved browser items", () => popup.ShowLibraryDetail());
        Add(menu, "Process usage", () => popup.ShowUsageDetail());
        var modeAsk = Add(menu, "Ask for approval", () => popup.SetApprovalMode("ask"));
        var modeApprove = Add(menu, "Approve for me", () => popup.SetApprovalMode("approve"));
        var modeFull = Add(menu, "Full access", () => popup.SetApprovalMode("full"));
        Add(menu, "Pause", () => SetFlag("pause"));
        Add(menu, "Resume", Resume);
        Add(menu, "Emergency stop", () => SetFlag("stop"));
        Add(menu, "Exit tray", ExitThread);
        menu.Opening += (_, _) =>
        {
            status.Text = CurrentStatus();
            var mode = popup.CurrentApprovalMode();
            modeAsk.Text = (mode == "ask" ? "✓ " : "") + "Ask for approval";
            modeApprove.Text = (mode == "approve" ? "✓ " : "") + "Approve for me";
            modeFull.Text = (mode == "full" ? "✓ " : "") + "Full access";
        };
        icon = new NotifyIcon { Icon = SystemIcons.Application, Text = "Wintether", ContextMenuStrip = menu, Visible = true };
        icon.DoubleClick += (_, _) => OpenSettings();
        watchTimer.Tick += async (_, _) => await CheckWatches();
        watchTimer.Start();
    }

    private static ToolStripMenuItem Add(ContextMenuStrip menu, string label, Action action)
    {
        var item = new ToolStripMenuItem(label);
        item.Click += (_, _) => action();
        menu.Items.Add(item);
        return item;
    }

    private string CurrentStatus()
    {
        if (File.Exists(Path.Combine(home, "stop"))) return "Wintether stopped";
        if (File.Exists(Path.Combine(home, "pause"))) return "Wintether paused";
        var sessions = Path.Combine(home, "sessions");
        var count = Directory.Exists(sessions)
            ? Directory.EnumerateFiles(sessions, "*.json").Count(file => DateTime.UtcNow - File.GetLastWriteTimeUtc(file) < TimeSpan.FromSeconds(3))
            : 0;
        return count == 1 ? "1 active session" : $"{count} active sessions";
    }

    private void SetFlag(string name) => File.WriteAllText(Path.Combine(home, name), "");
    private void Resume()
    {
        File.Delete(Path.Combine(home, "pause"));
        File.Delete(Path.Combine(home, "stop"));
    }

    private async Task CheckWatches()
    {
        if (watching || File.Exists(Path.Combine(home, "pause")) || File.Exists(Path.Combine(home, "stop"))) return;
        watching = true;
        try
        {
            var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "node.exe"))
            {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
            };
            start.ArgumentList.Add(Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "host", "wintether.js")));
            start.ArgumentList.Add("watches");
            start.Environment["WINTETHER_HOME"] = home;
            using var child = Process.Start(start);
            if (child is null) return;
            var output = child.StandardOutput.ReadToEndAsync();
            var errors = child.StandardError.ReadToEndAsync();
            await child.WaitForExitAsync();
            await errors;
            if (child.ExitCode != 0) return;
            using var result = JsonDocument.Parse(await output);
            foreach (var watch in result.RootElement.EnumerateArray())
            {
                icon.ShowBalloonTip(5000, "Wintether watch", $"{watch.GetProperty("name").GetString()}: {watch.GetProperty("text").GetString()}", ToolTipIcon.Info);
                popup.Play("perk");
            }
            if (result.RootElement.GetArrayLength() > 0)
                await popup.NotifyExternal(result.RootElement.GetArrayLength());
        }
        catch (Exception error) when (error is IOException or JsonException or System.ComponentModel.Win32Exception) { }
        finally { watching = false; }
    }

    public void OpenSettings()
    {
        popup.OpenSettings();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) { pipe.Dispose(); popup.Close(); watchTimer.Dispose(); icon.Dispose(); }
        base.Dispose(disposing);
    }
}
