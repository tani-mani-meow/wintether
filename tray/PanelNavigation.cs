using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;
using RoutedEventArgs = System.Windows.RoutedEventArgs;

namespace Wintether;

public partial class ActivityWindow
{
    private string currentView = "home";
    private string detailReturn = "home";
    private string approvalMode = "approve";
    private DateTime settingsStamp = DateTime.MinValue;

    private static readonly Dictionary<string, (string Label, string Sentence)> ModeText = new()
    {
        ["ask"] = ("Ask for approval", "Ask before taking action."),
        ["approve"] = ("Approve for me", "Ask when an action could have consequences."),
        ["full"] = ("Full access", "Run actions on allowed sites and apps without asking."),
    };

    private void ShowView(string view)
    {
        currentView = view;
        HomeView.Visibility = view == "home" ? Visibility.Visible : Visibility.Collapsed;
        SessionsView.Visibility = view == "sessions" ? Visibility.Visible : Visibility.Collapsed;
        LibraryView.Visibility = view == "library" ? Visibility.Visible : Visibility.Collapsed;
        SettingsView.Visibility = view == "settings" ? Visibility.Visible : Visibility.Collapsed;
        DetailView.Visibility = view == "detail" ? Visibility.Visible : Visibility.Collapsed;
        if (view == "library") RefreshLibrary();
        if (view == "sessions") RefreshTabs();
        if (expanded) Dispatcher.BeginInvoke((Action)UpdatePopupBounds);
        // Cross-fade with a small settle from the presentation value (§11, §14):
        // replacing the animation mid-flight starts from what is on screen now.
        var entering = view switch
        {
            "home" => (FrameworkElement)HomeView,
            "sessions" => SessionsView,
            "library" => LibraryView,
            "settings" => SettingsView,
            "detail" => DetailView,
            _ => HomeView
        };
        if (AnimatePopup && expanded)
        {
            entering.RenderTransform ??= new TranslateTransform();
            if (entering.RenderTransform is TranslateTransform shift)
            {
                shift.Y = 6;
                shift.BeginAnimation(TranslateTransform.YProperty,
                    new DoubleAnimation(6, 0, TimeSpan.FromMilliseconds(220))
                    {
                        EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
                        FillBehavior = FillBehavior.Stop
                    });
            }
            var fromOpacity = entering.Opacity;
            entering.Opacity = 0;
            entering.BeginAnimation(UIElement.OpacityProperty,
                new DoubleAnimation(fromOpacity == 1 ? 0 : fromOpacity, 1, TimeSpan.FromMilliseconds(200))
                {
                    EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
                    FillBehavior = FillBehavior.Stop
                });
        }
        // Focus return: if the previously focused control was in the view just hidden,
        // land on the first visible control of the entering view instead of losing focus.
        var focused = Keyboard.FocusedElement as FrameworkElement;
        if (expanded && (focused == null || !focused.IsVisible || !focused.IsEnabled))
            FocusFirstVisible(entering);
    }

    private static bool FocusFirstVisible(DependencyObject node)
    {
        for (var i = 0; i < VisualTreeHelper.GetChildrenCount(node); i++)
        {
            var child = VisualTreeHelper.GetChild(node, i);
            if (child is FrameworkElement { IsVisible: true, IsEnabled: true, Focusable: true } element)
            {
                element.Focus();
                return true;
            }
            if (FocusFirstVisible(child)) return true;
        }
        return false;
    }

    private void NavigateHome(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { Tag: string view }) ShowView(view);
    }

    private void BackHome(object sender, RoutedEventArgs e) => ShowView("home");

    private void DetailBack(object sender, RoutedEventArgs e) => ShowView(detailReturn);

    internal void ShowDetail(string title, string body)
    {
        if (currentView != "detail") detailReturn = currentView;
        DetailTitle.Text = title;
        DetailBody.Text = body;
        SetExpanded(true);
        ShowView("detail");
    }

    internal void ShowActivityDetail()
    {
        var sessions = Path.Combine(home, "sessions");
        var recent = new List<(long Timestamp, string Tool)>();
        if (Directory.Exists(sessions))
        {
            foreach (var file in Directory.EnumerateFiles(sessions, "*.json"))
            {
                try
                {
                    if (DateTime.UtcNow - File.GetLastWriteTimeUtc(file) > TimeSpan.FromSeconds(3)) continue;
                    using var snapshot = JsonDocument.Parse(File.ReadAllText(file));
                    foreach (var entry in snapshot.RootElement.GetProperty("activity").EnumerateArray())
                        recent.Add((entry.GetProperty("timestamp").GetInt64(), entry.GetProperty("tool").GetString() ?? ""));
                }
                catch (Exception error) when (error is IOException or JsonException or KeyNotFoundException) { }
            }
        }
        var summary = string.Join(Environment.NewLine, recent.OrderByDescending(item => item.Timestamp).Take(12)
            .Select(item => $"{DateTimeOffset.FromUnixTimeMilliseconds(item.Timestamp).ToLocalTime():HH:mm:ss}   {item.Tool}"));
        ShowDetail("Session activity", summary.Length == 0 ? "No recent activity." : summary);
    }

    internal void ShowUsageDetail()
    {
        using var tray = Process.GetCurrentProcess();
        var rows = new List<string> { $"Tray working set: {tray.WorkingSet64 / 1048576.0:F1} MiB" };
        var directory = Path.Combine(home, "sessions");
        if (Directory.Exists(directory))
        {
            foreach (var file in Directory.EnumerateFiles(directory, "*.json"))
            {
                if (DateTime.UtcNow - File.GetLastWriteTimeUtc(file) > TimeSpan.FromSeconds(3) ||
                    !int.TryParse(Path.GetFileNameWithoutExtension(file), out var pid)) continue;
                try
                {
                    using var host = Process.GetProcessById(pid);
                    rows.Add($"MCP session {pid}: {host.WorkingSet64 / 1048576.0:F1} MiB");
                }
                catch (Exception error) when (error is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception) { }
            }
        }
        ShowDetail("Process usage", string.Join(Environment.NewLine, rows));
    }

    internal void ShowLibraryDetail()
    {
        SetExpanded(true);
        ShowView("library");
    }

    private static string ToolPhrase(string? tool) => tool switch
    {
        "browser_tables" => "Reading a table",
        "browser_text" => "Reading page text",
        "browser_navigate" => "Opening a page",
        "browser_download" => "Downloading",
        "click" => "Clicking",
        "type" => "Typing",
        "key" => "Pressing keys",
        "browser_click" => "Clicking",
        "browser_type" => "Typing",
        null => "",
        _ => tool.Replace('_', ' ')
    };

    private void UpdateHomeActivity(bool waitingForApproval, bool active, bool recording, string agent, long now)
    {
        string line;
        var showDismiss = false;
        if (waitingForApproval) line = "Waiting for approval";
        else if (!active && !recording && LatestFailed() is { } failedOp)
        {
            // Errors needing input: what completed (verified count in the
            // formatted progress) plus the next action. Focus is not taken;
            // the launcher badge carries "Needs attention" on its own.
            var failedText = FormatProgress(failedOp);
            line = failedText.Length > 0
                ? $"{failedText} — open Sessions to review and continue."
                : "A step needs your attention — open Sessions to review and continue.";
            showDismiss = true;
        }
        else if (recording) line = "Recording";
        else if (active)
        {
            // 5C pulse rule: after ~400 ms of continuous work the safe
            // progress label + verified count takes the primary line; before
            // that the launcher ring pulses and the legacy tool line shows.
            var progress = PrimaryProgress();
            var progressText = progress != null ? FormatProgress(progress) : "";
            var elapsed = activeSince == 0 ? 0 : now - activeSince;
            if (elapsed >= 400 && progressText.Length > 0) line = progressText;
            else
            {
            var tool = sessions.Values.Concat(recovered.Values)
                .Where(state => state.Active > 0)
                .OrderByDescending(state => state.LastActivity)
                .Select(state => state.Activity.EnumerateArray().LastOrDefault())
                .FirstOrDefault(entry => entry.ValueKind == JsonValueKind.Object);
            var phrase = tool.ValueKind == JsonValueKind.Object && tool.TryGetProperty("tool", out var name)
                ? ToolPhrase(name.GetString()) : "";
            var tab = LiveTab();
            var who = tab?.Desktop == true ? null : tab?.Browser;
            line = string.Join(" · ", new[] { who, phrase.Length > 0 ? phrase : agent }.Where(text => !string.IsNullOrEmpty(text)));
            if (line.Length == 0) line = "Working";
            }
        }
        else if (completionSummary != null && now < completionSummary.ExpiresAt)
        {
            line = completionSummary.Text;
        }
        else line = "Idle";
        if (CurrentActivity.Text != line)
        {
            CurrentActivity.Text = line;
            RecordPanelTiming("progress_state", line);
        }
        DismissFailedButton.Visibility = showDismiss ? Visibility.Visible : Visibility.Collapsed;
        HomeStopRecord.Visibility = recording ? Visibility.Visible : Visibility.Collapsed;
    }

    private void UpdateScopedRule()
    {
        var text = "";
        var tab = LiveTab();
        if (tab != null)
        {
            try
            {
                var settings = ReadSettings();
                if (tab.Desktop)
                {
                    var rule = settings["appPolicies"]?[tab.Browser.ToLowerInvariant()]?.ToString();
                    text = rule switch
                    {
                        "read-only" => "Read only · application rule",
                        "blocked" => "Blocked · application rule",
                        "ask" => "Ask before interacting · application rule",
                        _ => ""
                    };
                }
                else
                {
                    if (settings["blockedSites"] is JsonArray sites)
                    {
                        var host = new Uri(tab.Origin).Host;
                        if (sites.Any(site => host.Equals(site?.ToString(), StringComparison.OrdinalIgnoreCase) ||
                            host.EndsWith("." + site?.ToString(), StringComparison.OrdinalIgnoreCase)))
                            text = "Blocked · site rule";
                    }
                    if (text.Length == 0)
                    {
                        text = settings["sitePolicies"]?[tab.Origin]?["action"]?.ToString() switch
                        {
                            "read-only" => "Read only · site rule",
                            "every-action" => "Asks every time · site rule",
                            _ => ""
                        };
                    }
                }
            }
            catch (Exception error) when (error is IOException or JsonException or InvalidOperationException or UriFormatException) { }
        }
        foreach (var block in new[] { ScopedRuleText, SessionsScopedRule })
        {
            block.Text = text;
            block.Visibility = text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        }
    }

    private void OpenAppRules(object sender, RoutedEventArgs e)
    {
        ShowSettingsPage("Permissions");
        settingsStamp = DateTime.MinValue;
        Dispatcher.BeginInvoke(() => AppPolicyName.Focus());
    }

    private void OpenBlockedSites(object sender, RoutedEventArgs e)
    {
        ShowSettingsPage("Permissions");
        Dispatcher.BeginInvoke(() => Blocked.Focus());
    }

    private void OpenSecrets(object sender, RoutedEventArgs e)
    {
        ShowSettingsPage("Secrets");
        RefreshSecrets();
    }

    private void RefreshSecrets()
    {
        var rows = new List<string>();
        var directory = Path.Combine(home, "secrets");
        if (Directory.Exists(directory))
        {
            foreach (var file in Directory.EnumerateFiles(directory, "*.json").OrderBy(file => file))
            {
                try
                {
                    using var data = JsonDocument.Parse(File.ReadAllText(file));
                    rows.Add(data.RootElement.TryGetProperty("origin", out var origin) ? origin.GetString() ?? Path.GetFileNameWithoutExtension(file)
                        : Path.GetFileNameWithoutExtension(file));
                }
                catch (Exception error) when (error is IOException or JsonException) { }
            }
        }
        SecretsList.ItemsSource = rows.Count == 0 ? ["No protected secrets saved."] : rows.ToArray();
    }

    private void UpdateModeUI()
    {
        var (label, sentence) = ModeText[approvalMode];
        ModeNameText.Text = label;
        ModeSubText.Text = sentence;
        ModeIconAsk.Visibility = approvalMode == "ask" ? Visibility.Visible : Visibility.Collapsed;
        ModeIconApprove.Visibility = approvalMode == "approve" ? Visibility.Visible : Visibility.Collapsed;
        ModeIconFull.Visibility = approvalMode == "full" ? Visibility.Visible : Visibility.Collapsed;
        ModeCheckAsk.Visibility = approvalMode == "ask" ? Visibility.Visible : Visibility.Collapsed;
        ModeCheckApprove.Visibility = approvalMode == "approve" ? Visibility.Visible : Visibility.Collapsed;
        ModeCheckFull.Visibility = approvalMode == "full" ? Visibility.Visible : Visibility.Collapsed;
        // Selected row carries the accent tint; colour lives on the solid layer (§12).
        var tint = Resources["PopupAccentBg"] as System.Windows.Media.Brush;
        ModeRowAsk.Background = approvalMode == "ask" ? tint : System.Windows.Media.Brushes.Transparent;
        ModeRowApprove.Background = approvalMode == "approve" ? tint : System.Windows.Media.Brushes.Transparent;
        ModeRowFull.Background = approvalMode == "full" ? tint : System.Windows.Media.Brushes.Transparent;
        var isFull = approvalMode == "full";
        FullAccessNote.Visibility = isFull ? Visibility.Visible : Visibility.Collapsed;
        if (isFull && Resources["PopupAmber"] is System.Windows.Media.Brush amber) ModeNameText.Foreground = amber;
        else if (Resources["PopupText"] is System.Windows.Media.Brush text) ModeNameText.Foreground = text;
        AutomationProperties.SetName(ApprovalModeButton, $"Approval mode: {label}");
    }

    private void SyncApprovalMode()
    {
        try
        {
            var stamp = File.Exists(SettingsFile) ? File.GetLastWriteTimeUtc(SettingsFile) : DateTime.MinValue;
            if (stamp == settingsStamp) return;
            settingsStamp = stamp;
            var saved = ReadSettings()["approvalMode"]?.ToString();
            if (saved is "ask" or "approve" or "full" && saved != approvalMode)
            {
                approvalMode = saved;
                UpdateModeUI();
            }
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidOperationException) { }
    }

    private void OpenModeMenu(object sender, RoutedEventArgs e)
    {
        UpdateModeUI();
        ModePopup.PlacementTarget = ApprovalModeButton;
        ModePopup.IsOpen = true;
        // Grow from the triggering button (§7 spatial anchoring), no bounce on a plain menu (§4).
        MaterializeTransition(ModeMenuCard);
        var selected = approvalMode switch { "ask" => (System.Windows.Controls.Button)ModeRowAsk, "full" => ModeRowFull, _ => ModeRowApprove };
        Dispatcher.BeginInvoke(() => selected.Focus());
    }

    private void SelectApprovalMode(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { Tag: string mode } && ModeText.ContainsKey(mode))
            SetApprovalMode(mode);
    }

    internal string CurrentApprovalMode() => approvalMode;

    internal void SetApprovalMode(string mode)
    {
        try
        {
            var settings = ReadSettings();
            settings["approvalMode"] = mode;
            WriteEntry(SettingsFile, settings, replace: true);
            settingsStamp = DateTime.MinValue;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException)
        {
            ScopedRuleText.Text = "Could not save the approval mode.";
            ScopedRuleText.Visibility = Visibility.Visible;
            return;
        }
        approvalMode = mode;
        UpdateModeUI();
        ModePopup.IsOpen = false;
        Play("plop");
        ApprovalModeButton.Focus();
    }

    private void ModeMenuKeyDown(object sender, System.Windows.Input.KeyEventArgs e)
    {
        var rows = new[] { ModeRowAsk, ModeRowApprove, ModeRowFull };
        var focused = rows.FirstOrDefault(row => row.IsKeyboardFocused);
        if (e.Key == Key.Escape)
        {
            ModePopup.IsOpen = false;
            ApprovalModeButton.Focus();
            e.Handled = true;
            return;
        }
        if (e.Key is Key.Down or Key.Up)
        {
            var index = focused == null ? -1 : Array.IndexOf(rows, focused);
            var next = e.Key == Key.Down ? (index + 1) % rows.Length : (index - 1 + rows.Length) % rows.Length;
            rows[next].Focus();
            e.Handled = true;
            return;
        }
        if (e.Key is Key.Enter or Key.Space && focused?.Tag is string mode)
        {
            SetApprovalMode(mode);
            e.Handled = true;
        }
    }
}
