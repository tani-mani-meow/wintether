using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using RoutedEventArgs = System.Windows.RoutedEventArgs;

namespace Wintether;

public partial class ActivityWindow
{
    private sealed record BrowserTab(int Connection, string Target, string Origin, string Browser, JsonElement Recording,
        bool CanSave, bool Desktop, string? Mode, string? Access, Action<object> Reply)
    {
        public bool IsRecording => Recording.ValueKind == JsonValueKind.Object;
        public bool IsPaused => IsRecording && Recording.TryGetProperty("paused", out var paused) &&
            paused.ValueKind == JsonValueKind.True;
        public string Label => $"{Browser} · {Origin} · {Target}";
    }

    private readonly Dictionary<int, BrowserTab[]> browserTabs = [];

    private void ReceiveTabs(int connection, JsonElement message, Action<object> reply)
    {
        if (!message.TryGetProperty("tabs", out var tabs)) return;
        browserTabs[connection] = tabs.EnumerateArray().Select(tab => new BrowserTab(connection,
            tab.GetProperty("target").GetString()!, tab.GetProperty("origin").GetString()!,
            tab.GetProperty("browser").GetString()!, tab.GetProperty("recording"),
            tab.TryGetProperty("lastRecording", out var last) && last.ValueKind == JsonValueKind.Object,
            tab.TryGetProperty("desktop", out var desktop) && desktop.ValueKind == JsonValueKind.True,
            tab.TryGetProperty("mode", out var mode) ? mode.GetString() : null,
            tab.TryGetProperty("access", out var access) ? access.GetString() : null, reply)).ToArray();
        RefreshTabs();
    }

    private void RefreshTabs()
    {
        var selected = BrowserTabs.SelectedItem as BrowserTab;
        var available = browserTabs.Values.SelectMany(tabs => tabs).ToArray();
        if (BrowserTabs.ItemsSource is not BrowserTab[] previous ||
            !previous.Select(t => (t.Connection, t.Target, t.Origin, t.Browser))
                .SequenceEqual(available.Select(t => (t.Connection, t.Target, t.Origin, t.Browser))))
        {
            BrowserTabs.ItemsSource = available;
            BrowserTabs.SelectedItem = available.FirstOrDefault(t => t.Connection == selected?.Connection && t.Target == selected.Target);
            if (BrowserTabs.SelectedIndex < 0 && available.Length == 1) BrowserTabs.SelectedIndex = 0;
        }
        UpdateTabButtons();
    }

    private BrowserTab? LiveTab() => BrowserTabs.SelectedItem is BrowserTab selected &&
        browserTabs.TryGetValue(selected.Connection, out var tabs) ? tabs.FirstOrDefault(t => t.Target == selected.Target) : null;

    private void UpdateTabButtons()
    {
        var tab = LiveTab();
        var mode = tab?.Mode switch
        {
            "personal" => "Personal profile",
            "dedicated" => "Dedicated profile",
            "temporary" => "Temporary profile",
            _ => tab?.Desktop == true ? "Windows application" : null
        };
        var access = tab?.Access switch
        {
            "read-only" => "Read only",
            "ask" => "Ask before interacting",
            "every-action" => "Ask every time",
            "risky" => "Ask before risky actions",
            "allow" => "Interaction allowed",
            _ => null
        };
        TargetAccess.Text = string.Join(" · ", new[] { mode, access }.OfType<string>());
        StartRecord.IsEnabled = tab is { IsRecording: false } && tab.Origin != "null";
        StopRecord.IsEnabled = tab is { IsRecording: true };
        ToggleRecord.IsEnabled = tab is { IsRecording: true };
        ToggleRecord.Content = tab is { IsPaused: true } ? "Resume recording" : "Pause recording";
        System.Windows.Automation.AutomationProperties.SetName(ToggleRecord, ToggleRecord.Content as string);
        TakeOver.IsEnabled = tab is { Desktop: false };
        RevokeTab.IsEnabled = tab != null;
        System.Windows.Automation.AutomationProperties.SetName(RevokeTab,
            tab == null ? "Revoke access for selected tab" : $"Revoke access for {tab.Browser} tab {tab.Origin}");
        if (pendingRevoke != null && (tab == null || pendingRevoke.Connection != tab.Connection || pendingRevoke.Target != tab.Target))
        {
            pendingRevoke = null;
            RevokeConfirmPanel.Visibility = Visibility.Collapsed;
        }
        SaveRecordingPanel.Visibility = tab is { CanSave: true, IsRecording: false } ? Visibility.Visible : Visibility.Collapsed;
        UpdateScopedRule();
        RecordingStatus.Text = tab is not { IsRecording: true } ? "" :
            $"{(tab.IsPaused ? "Recording paused" : "Recording")} · {tab.Recording.GetProperty("events").GetInt32()} actions · " +
            TimeSpan.FromMilliseconds(Math.Max(0, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() -
                tab.Recording.GetProperty("startedAt").GetInt64())).ToString(@"mm\:ss");
    }

    private void SelectBrowserTab(object sender, RoutedEventArgs e)
    {
        if (StartRecord == null) return;
        UpdateTabButtons();
        if (LiveTab() is { Origin: not "null", Desktop: false } tab)
        {
            PolicyOrigin.Text = tab.Origin;
            ShowSitePolicy();
        }
    }

    private void SendTabCommand(string command, string? name = null)
    {
        if (LiveTab() is not { } tab) return;
        tab.Reply(new { type = "tab-command", id = Guid.NewGuid().ToString(), target = tab.Target, command, name });
        TabActionStatus.Text = "Sending request…";
    }

    private void StartRecording(object sender, RoutedEventArgs e) => SendTabCommand("record-start");
    private void ToggleRecording(object sender, RoutedEventArgs e) =>
        SendTabCommand(LiveTab() is { IsPaused: true } ? "record-resume" : "record-pause");
    private void StopRecording(object sender, RoutedEventArgs e) => SendTabCommand("record-stop");
    private void TakeOverTab(object sender, RoutedEventArgs e) => SendTabCommand("handoff");

    // Revocation is tab-level: the tray only knows the selected tab's host
    // target handle (BrowserTab.Target), not an underlying grant/session id.
    private BrowserTab? pendingRevoke;

    private void RevokeTabSession(object sender, RoutedEventArgs e)
    {
        if (LiveTab() is not { } tab) return;
        pendingRevoke = tab;
        RevokeConfirmText.Text = $"Revoke access for {tab.Browser} · {tab.Origin}? Pending approvals will be denied " +
            "and this tab's access in Wintether will end. For a personal browser, other tabs on the same site in the same window will need approval again.";
        RevokeConfirmPanel.Visibility = Visibility.Visible;
        TabActionStatus.Text = "";
        Dispatcher.BeginInvoke((Action)(() => RevokeConfirmYes.Focus()));
    }

    private void ConfirmRevoke(object sender, RoutedEventArgs e)
    {
        var tab = pendingRevoke ?? LiveTab();
        pendingRevoke = null;
        RevokeConfirmPanel.Visibility = Visibility.Collapsed;
        if (tab == null) return;
        tab.Reply(new { type = "revoke", id = Guid.NewGuid().ToString(), target = tab.Target, origin = tab.Origin });
        TabActionStatus.Text = "Revoking access…";
        Play("hush");
        RevokeTab.Focus();
    }

    private void CancelRevoke(object sender, RoutedEventArgs e)
    {
        pendingRevoke = null;
        RevokeConfirmPanel.Visibility = Visibility.Collapsed;
        RevokeTab.Focus();
    }
    private void SaveRecording(object sender, RoutedEventArgs e)
    {
        var name = RecordingName.Text.Trim();
        if (name.Length == 0) { TabActionStatus.Text = "Enter a workflow name."; return; }
        SendTabCommand("save-recording", name);
    }

    private string? PolicySite()
    {
        if (!Uri.TryCreate(PolicyOrigin.Text.Trim(), UriKind.Absolute, out var site) ||
            site.Scheme is not ("http" or "https") || site.UserInfo.Length > 0 || site.AbsolutePath != "/" ||
            site.Query.Length > 0 || site.Fragment.Length > 0) return null;
        var authority = site.IdnHost.Contains(':') ? $"[{site.IdnHost.Trim('[', ']')}]" : site.IdnHost;
        return $"{site.Scheme}://{authority}" + (site.IsDefaultPort ? "" : $":{site.Port}");
    }

    private void LoadSitePolicy(object sender, RoutedEventArgs e) => ShowSitePolicy();

    private void ShowSitePolicy()
    {
        if (PolicySite() is not { } origin) return;
        try
        {
            var rule = ReadSettings()["sitePolicies"]?[origin];
            SitePolicyChoice.SelectedIndex = rule?["action"]?.ToString() switch { "every-action" => 1, "read-only" => 2, _ => 0 };
            RecordText.IsChecked = rule?["recordText"]?.GetValue<bool>() == true;
            AutoRecord.IsChecked = rule?["autoRecord"]?.GetValue<bool>() == true;
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidOperationException)
        { SettingsStatus.Text = "Could not load this site policy."; }
    }

    private void SaveSitePolicy(object sender, RoutedEventArgs e)
    {
        if (PolicySite() is not { } origin)
        {
            SettingsStatus.Text = "Enter a site origin such as https://example.com.";
            return;
        }
        try
        {
            var settings = ReadSettings();
            var rules = settings["sitePolicies"] as JsonObject;
            if (rules is null) settings["sitePolicies"] = rules = new JsonObject();
            rules[origin] = new JsonObject
            {
                ["action"] = SitePolicyChoice.SelectedIndex switch { 1 => "every-action", 2 => "read-only", _ => "risky" },
                ["recordText"] = RecordText.IsChecked == true,
                ["autoRecord"] = AutoRecord.IsChecked == true
            };
            WriteEntry(SettingsFile, settings, replace: true);
            SettingsStatus.Text = $"Saved policy for {origin}.";
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException)
        { SettingsStatus.Text = "Could not save this site policy."; }
    }
}
