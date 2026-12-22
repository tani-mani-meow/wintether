using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Threading;
using RoutedEventArgs = System.Windows.RoutedEventArgs;

namespace Wintether;

public partial class ActivityWindow : Window
{
    private sealed record State(int Pid, int Active, long LastActivity, bool Sharing, bool Recording, JsonElement Activity, JsonElement Operations);
    private static readonly JsonElement EmptyOperations = JsonDocument.Parse("[]").RootElement.Clone();
    private sealed record ProgressOp(string Id, string Phase, string Label, int? Completed, int? Total);
    private sealed record CompletionSummary(string Text, long ExpiresAt);
    private sealed record Prompt(int Connection, string Id, string Title, string Detail, bool OfferReadOnly, Action<object> Reply);
    private readonly Dictionary<int, State> sessions = [];
    private readonly List<Prompt> prompts = [];
    private Prompt? pressedPrompt;
    private readonly Dictionary<int, State> recovered = [];
    private readonly Dictionary<int, Dictionary<string, ProgressOp>> liveProgress = [];
    private readonly Dictionary<int, ProgressOp> failedProgress = [];
    private readonly Dictionary<string, long> opStartedAt = [];
    private readonly HashSet<int> recoveringConnections = [];
    private readonly HashSet<string> finishedProgress = [];
    private readonly Queue<string> finishedOrder = [];
    private CompletionSummary? completionSummary;
    private long activeSince;
    private long nextRecovery;
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromMilliseconds(200) };
    private readonly string home;
    private readonly Action pause, resume, stop;
    private readonly SoundPlayer sounds = new();
    private bool expanded;
    private bool paused;
    private bool soundEnabled = true;
    private bool clickSounds = true;
    private bool motion = true;
    private double volume = 65;
    private double popupWidth = 400;
    private readonly HashSet<string> mutedEvents = [];
    private string theme = "Dark";

    internal ActivityWindow(string home, Action pause, Action resume, Action stop)
    {
        this.home = home;
        (this.pause, this.resume, this.stop) = (pause, resume, stop);
        InitializeComponent();
        SoundChoice.ItemsSource = sounds.Names;
        SoundChoice.SelectionChanged += (_, _) => UpdateSoundEvent();
        SoundChoice.SelectedItem = "landed";
        LoadSettings();
        RefreshLibrary();
        timer.Tick += (_, _) => Refresh();
        timer.Start();
        InitializePopup();
        Approval.PreviewMouseLeftButtonDown += (_, _) => pressedPrompt = prompts.FirstOrDefault();
        Approval.PreviewKeyDown += (_, e) =>
        {
            if (e.Key is System.Windows.Input.Key.Enter or System.Windows.Input.Key.Space)
                pressedPrompt = prompts.FirstOrDefault();
        };
        Closed += (_, _) => { timer.Stop(); sounds.Dispose(); };
        PreviewKeyDown += (_, e) =>
        {
            if (e.Key == System.Windows.Input.Key.Escape && ModePopup.IsOpen)
            {
                ModePopup.IsOpen = false;
                ApprovalModeButton.Focus();
                e.Handled = true;
                return;
            }
            // Approval shortcuts: Ctrl+Enter allows once, Ctrl+Shift+Enter denies. Gated to
            // non-text-entry focus so typing (e.g. workflow JSON) can never trigger a decision.
            if (e.Key == System.Windows.Input.Key.Enter && prompts.Count > 0 && !ModePopup.IsOpen &&
                System.Windows.Input.Keyboard.FocusedElement is not System.Windows.Controls.Primitives.TextBoxBase)
            {
                var modifiers = System.Windows.Input.Keyboard.Modifiers;
                if (modifiers == System.Windows.Input.ModifierKeys.Control) { Decide(true); e.Handled = true; return; }
                if (modifiers == (System.Windows.Input.ModifierKeys.Control | System.Windows.Input.ModifierKeys.Shift)) { Decide(false); e.Handled = true; return; }
            }
            if (e.Key != System.Windows.Input.Key.Escape || !expanded ||
                System.Windows.Input.Keyboard.FocusedElement is System.Windows.Controls.ComboBox { IsDropDownOpen: true }) return;
            SetExpanded(false);
            e.Handled = true;
        };
    }

    internal void Receive(int connection, JsonElement message, Action<object> reply)
    {
        try
        {
            switch (message.GetProperty("type").GetString())
            {
                case "settings": OpenSettings(); break;
                case "state":
                    sessions[connection] = new(message.GetProperty("pid").GetInt32(), message.GetProperty("active").GetInt32(),
                        message.GetProperty("lastActivity").GetInt64(), message.GetProperty("sharing").GetBoolean(),
                        message.GetProperty("recording").GetBoolean(),
                        message.GetProperty("activity"),
                        message.TryGetProperty("operations", out var operations) &&
                            operations.ValueKind == JsonValueKind.Array ? operations.Clone() : EmptyOperations);
                    IngestProgress(connection, message);
                    if (message.TryGetProperty("cue", out var cue)) Play(cue.GetString());
                    ReceiveTabs(connection, message, reply);
                    break;
                case "tab-result":
                    TabActionStatus.Text = message.GetProperty("ok").GetBoolean() ? "" : message.GetProperty("error").GetString();
                    break;
                case "revoke-result":
                    TabActionStatus.Text = message.GetProperty("ok").GetBoolean() ? "Access revoked." : message.GetProperty("error").GetString();
                    break;
                case "approval":
                    prompts.Add(new(connection, message.GetProperty("id").GetString()!,
                        message.GetProperty("title").GetString()!, message.GetProperty("detail").GetString()!,
                        message.TryGetProperty("offerReadOnly", out var offer) && offer.GetBoolean(), reply));
                    Play("hail");
                    break;
                case "dismiss":
                    prompts.RemoveAll(p => p.Connection == connection && p.Id == message.GetProperty("id").GetString());
                    break;
            }
            Refresh();
        }
        catch (Exception error) when (error is InvalidOperationException or KeyNotFoundException or FormatException) { }
    }

    internal void Leave(int connection)
    {
        sessions.Remove(connection);
        browserTabs.Remove(connection);
        liveProgress.Remove(connection);
        failedProgress.Remove(connection);
        recoveringConnections.Remove(connection);
        var prefix = connection + "\0";
        foreach (var key in opStartedAt.Keys.Where(k => k.StartsWith(prefix, StringComparison.Ordinal)).ToArray())
            opStartedAt.Remove(key);
        RefreshTabs();
        prompts.RemoveAll(p => p.Connection == connection);
        Refresh();
    }

    // Progress contract (5B): absent `operations` means an older host sent no
    // progress and live state is left untouched. When present, the host's
    // snapshot is authoritative for that connection. Late updates for
    // finished operations are ignored.
    private void IngestProgress(int connection, JsonElement message)
    {
        if (!message.TryGetProperty("operations", out var operations) ||
            operations.ValueKind != JsonValueKind.Array) return;
        if (!liveProgress.TryGetValue(connection, out var live)) liveProgress[connection] = live = [];
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var seen = new HashSet<string>();
        foreach (var item in operations.EnumerateArray())
        {
            if (!TryParseProgress(item, out var op)) continue;
            seen.Add(op.Id);
            var key = FinishedKey(connection, op.Id);
            if (finishedProgress.Contains(key)) continue;
            if (op.Phase is "completed" or "failed" or "cancelled")
            {
                var started = opStartedAt.Remove(key, out var opStart) ? opStart : activeSince;
                var elapsed = started > 0 ? Math.Max(0, now - started) : 0;
                live.Remove(op.Id);
                MarkFinished(connection, op.Id);
                if (op.Phase == "failed")
                {
                    failedProgress[connection] = op;
                    completionSummary = null;
                    recoveringConnections.Remove(connection);
                }
                else if (op.Phase == "completed")
                {
                    if (failedProgress.TryGetValue(connection, out var prevFailed) &&
                        (prevFailed.Id == op.Id || recoveringConnections.Remove(connection)))
                    {
                        failedProgress.Remove(connection);
                    }
                    var isMultiOrLong = (op.Total is > 1) || (op.Completed is > 1) || elapsed >= 400;
                    if (isMultiOrLong)
                    {
                        var formatted = FormatProgress(op);
                        completionSummary = new(formatted.Length > 0 ? $"Completed · {formatted}" : "Completed", now + 2500);
                    }
                }
                else
                {
                    recoveringConnections.Remove(connection);
                }
                continue;
            }
            opStartedAt.TryAdd(key, now);
            completionSummary = null;
            if (op.Phase == "recovering") recoveringConnections.Add(connection);
            live[op.Id] = op;
            if (failedProgress.TryGetValue(connection, out var currentFailed) && currentFailed.Id == op.Id)
                failedProgress.Remove(connection);
        }
        foreach (var id in live.Keys.Where(id => !seen.Contains(id)).ToArray()) live.Remove(id);
    }

    // Finished ids are scoped to their connection: a reconnected host may
    // legitimately reuse an operation id for new work.
    private static string FinishedKey(int connection, string id) => connection + "\0" + id;

    private void MarkFinished(int connection, string id)
    {
        var key = FinishedKey(connection, id);
        finishedProgress.Add(key);
        finishedOrder.Enqueue(key);
        while (finishedOrder.Count > 128) finishedProgress.Remove(finishedOrder.Dequeue());
    }

    private static bool TryParseProgress(JsonElement item, out ProgressOp op)
    {
        op = null!;
        if (item.ValueKind != JsonValueKind.Object) return false;
        if (!item.TryGetProperty("operationId", out var idElement) ||
            idElement.ValueKind != JsonValueKind.String) return false;
        var id = idElement.GetString() ?? "";
        if (id.Length == 0 || id.Length > 128 || id.Any(char.IsControl)) return false;
        if (!item.TryGetProperty("phase", out var phaseElement) ||
            phaseElement.ValueKind != JsonValueKind.String) return false;
        var phase = phaseElement.GetString() ?? "";
        if (phase is not ("queued" or "running" or "waiting" or "recovering" or
            "completed" or "failed" or "cancelled")) return false;
        int? completed = null, total = null;
        if (item.TryGetProperty("completed", out var completedElement))
        {
            if (completedElement.ValueKind != JsonValueKind.Number ||
                !completedElement.TryGetInt32(out var value) || value < 0) return false;
            completed = value;
        }
        if (item.TryGetProperty("total", out var totalElement))
        {
            if (totalElement.ValueKind != JsonValueKind.Number ||
                !totalElement.TryGetInt32(out var value) || value < 0) return false;
            total = value;
        }
        if (completed != null && total != null && completed > total) return false;
        var label = item.TryGetProperty("label", out var labelElement) &&
            labelElement.ValueKind == JsonValueKind.String ? SanitizeProgressLabel(labelElement.GetString()) : "";
        op = new(id, phase, label, completed, total);
        return true;
    }

    private static string SanitizeProgressLabel(string? value)
    {
        if (string.IsNullOrEmpty(value)) return "";
        var cleaned = string.Concat(value.Select(ch => char.IsControl(ch) ? ' ' : ch));
        var joined = string.Join(" ", cleaned.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return joined.Length > 80 ? joined[..80].TrimEnd() : joined;
    }

    private ProgressOp? PrimaryProgress()
    {
        ProgressOp? best = null;
        var bestRank = int.MaxValue;
        void Consider(ProgressOp op)
        {
            var rank = op.Phase switch { "waiting" => 0, "recovering" => 1, "running" => 2, _ => 3 };
            if (rank < bestRank) { best = op; bestRank = rank; }
        }
        foreach (var op in liveProgress.Values.SelectMany(ops => ops.Values)) Consider(op);
        // Recovered session files are rebuilt every 500 ms, so their live ops
        // cannot go stale; terminal entries are skipped (the pipe path owns
        // finished/failed state and clears it on disconnect).
        foreach (var state in recovered.Values)
        {
            if (state.Operations.ValueKind != JsonValueKind.Array) continue;
            foreach (var item in state.Operations.EnumerateArray())
                if (TryParseProgress(item, out var op) &&
                    op.Phase is not ("completed" or "failed" or "cancelled")) Consider(op);
        }
        return best;
    }

    private ProgressOp? LatestFailed() => failedProgress.Values.FirstOrDefault();

    private static string FormatProgress(ProgressOp op)
    {
        var count = op.Completed != null && op.Total != null ? $"{op.Completed} of {op.Total}"
            : op.Completed != null ? $"{op.Completed} completed" : "";
        if (op.Label.Length > 0 && count.Length > 0) return $"{op.Label} · {count}";
        return op.Label.Length > 0 ? op.Label : count;
    }

    private void Refresh()
    {
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (now >= nextRecovery)
        {
            nextRecovery = now + 500;
            RecoverSessions(now);
        }
        if (completionSummary != null && now >= completionSummary.ExpiresAt)
            completionSummary = null;
        var states = sessions.Values.Concat(recovered.Values.Where(s => !sessions.Values.Any(live => live.Pid == s.Pid))).ToArray();
        paused = File.Exists(Path.Combine(home, "pause"));
        var stopped = File.Exists(Path.Combine(home, "stop"));
        if (stopped) completionSummary = null;
        var active = states.Any(s => s.Active > 0);
        var sharing = states.Any(s => s.Sharing);
        var recording = states.Any(s => s.Recording);
        var recent = states.Any(s => s.LastActivity > now - 5000);
        var prompt = prompts.FirstOrDefault();
        var failedVisible = !stopped && prompt == null && !paused && !recording && !active && failedProgress.Count > 0;
        Status.Text = stopped ? "Stopped" : prompt != null ? "Approval needed" : paused ? "Paused" :
            recording ? "Recording" : active ? "Working" : failedVisible ? "Needs attention" : sharing ? "Browser shared" : "Idle";
        if (active && prompt == null && !paused && !stopped)
        {
            var last = states.Where(state => state.Active > 0).OrderByDescending(state => state.LastActivity)
                .First().Activity.EnumerateArray().LastOrDefault();
            if (last.ValueKind == JsonValueKind.Object && last.TryGetProperty("agent", out var agent))
                Status.Text += " · " + agent.GetString();
        }
        // Continuous-activity clock for the 5C pulse rule: the launcher ring
        // pulses from the first moment of work, but the action/count label
        // only replaces the plain activity line after ~400 ms (see
        // UpdateHomeActivity). Quick actions therefore never flash detail.
        if (active) { if (activeSince == 0) activeSince = now; completionSummary = null; }
        else activeSince = 0;
        UpdateLauncher(stopped, prompt != null, failedProgress.Count > 0, active, sharing, recording, states.Length);
        SyncApprovalMode();
        var agentLine = "";
        if (active && prompt == null && !paused && !stopped)
        {
            var lastAgent = states.Where(state => state.Active > 0).OrderByDescending(state => state.LastActivity)
                .First().Activity.EnumerateArray().LastOrDefault();
            if (lastAgent.ValueKind == JsonValueKind.Object && lastAgent.TryGetProperty("agent", out var agent))
                agentLine = agent.GetString() ?? "";
        }
        UpdateHomeActivity(prompt != null, active && !paused && !stopped, recording, agentLine, now);
        PauseButton.Content = stopped || paused ? "Resume" : "Pause";
        if (System.Windows.Automation.AutomationProperties.GetName(PauseButton) != PauseButton.Content as string)
            System.Windows.Automation.AutomationProperties.SetName(PauseButton, PauseButton.Content as string);
        SessionStatus.Text = states.Length == 1 ? "1 connected session" : $"{states.Length} connected sessions";
        Approval.Visibility = prompt is null ? Visibility.Collapsed : Visibility.Visible;
        ReadOnlyApproval.Visibility = prompt?.OfferReadOnly == true ? Visibility.Visible : Visibility.Collapsed;
        ApprovalTitle.Text = prompt?.Title ?? "";
        ApprovalDetail.Text = prompt?.Detail ?? "";
        if (expanded && SessionsView.Visibility == Visibility.Visible)
        {
            var rows = states.SelectMany(s => s.Activity.EnumerateArray())
                .OrderByDescending(e => e.GetProperty("timestamp").GetInt64()).Take(12)
                .Select(e => $"{DateTimeOffset.FromUnixTimeMilliseconds(e.GetProperty("timestamp").GetInt64()).ToLocalTime():HH:mm:ss}   {e.GetProperty("tool").GetString()}");
            var next = rows.ToArray();
            if (History.ItemsSource is not string[] current || !current.SequenceEqual(next))
                History.ItemsSource = next;
        }
        // The launcher (with Stop one click away once expanded) stays up while
        // work, a prompt, or an unreviewed failure needs attention; the panel
        // itself is never force-expanded and focus is never taken for these.
        UpdatePopupVisibility(!stopped && (active || sharing || recording || paused || recent || prompt != null || failedProgress.Count > 0 || completionSummary != null), prompt != null);
    }

    private void DismissFailed(object sender, RoutedEventArgs e)
    {
        failedProgress.Clear();
        Refresh();
    }

    private void RecoverSessions(long now)
    {
        recovered.Clear();
        var directory = Path.Combine(home, "sessions");
        if (!Directory.Exists(directory)) return;
        foreach (var path in Directory.EnumerateFiles(directory, "*.json").Take(100))
        {
            try
            {
                using var document = JsonDocument.Parse(File.ReadAllText(path));
                var state = document.RootElement;
                if (state.GetProperty("lastSeen").GetInt64() < now - 3000) continue;
                var pid = state.GetProperty("pid").GetInt32();
                var history = state.GetProperty("activity").Clone();
                var last = history.EnumerateArray().Select(item => item.GetProperty("timestamp").GetInt64()).DefaultIfEmpty(0).Max();
                recovered[pid] = new(pid, state.TryGetProperty("active", out var active) ? active.GetInt32() : 0, last,
                    state.TryGetProperty("sharing", out var sharing) && sharing.GetBoolean(),
                    state.TryGetProperty("recording", out var recording) && recording.GetBoolean(), history,
                    state.TryGetProperty("operations", out var operations) &&
                        operations.ValueKind == JsonValueKind.Array ? operations.Clone() : EmptyOperations);
            }
            catch (Exception error) when (error is IOException or JsonException or InvalidOperationException or KeyNotFoundException) { }
        }
    }

    internal void OpenSettings()
    {
        ShowSettingsPage(null);
        ShowView("settings");
        SetExpanded(true);
        Activate();
        ExpandButton.Focus();
    }

    private void Toggle(object sender, RoutedEventArgs e)
    {
        SetExpanded(!expanded);
        if (expanded) Activate();
    }

    private void TogglePause(object sender, RoutedEventArgs e)
    {
        if (paused || File.Exists(Path.Combine(home, "stop"))) { resume(); Play("float"); }
        else { pause(); Play("drape"); DenyAll(); }
        Refresh();
    }

    private void Stop(object sender, RoutedEventArgs e)
    {
        stop();
        DenyAll();
        Play("hush");
        SetExpanded(false);
    }

    private void DenyAll()
    {
        foreach (var prompt in prompts) prompt.Reply(new { id = prompt.Id, allow = false });
        prompts.Clear();
    }

    private void Allow(object sender, RoutedEventArgs e) => Decide(true);
    private void AllowReadOnly(object sender, RoutedEventArgs e) => Decide(true, readOnly: true);
    private void Deny(object sender, RoutedEventArgs e) => Decide(false);
    private void Decide(bool allow, bool readOnly = false)
    {
        var pressed = pressedPrompt;
        pressedPrompt = null;
        if (prompts.FirstOrDefault() is not { } prompt || pressed != null && !ReferenceEquals(pressed, prompt)) return;
        prompts.RemoveAt(0);
        if (readOnly && prompt.OfferReadOnly) prompt.Reply(new { id = prompt.Id, allow, readOnly });
        else prompt.Reply(new { id = prompt.Id, allow });
        Play(allow ? "paid" : "hush");
        Refresh();
    }

    private string SettingsFile => Path.Combine(home, "settings.json");
    private JsonObject ReadSettings() => File.Exists(SettingsFile)
        ? JsonNode.Parse(File.ReadAllText(SettingsFile))?.AsObject() ?? new() : new();

    private void LoadSettings()
    {
        try
        {
            var settings = ReadSettings();
            AppPolicyName.ItemsSource = (settings["appPolicies"] as JsonObject)?.Select(item => item.Key).Order().ToArray() ?? [];
            Personal.IsChecked = settings["personalBrowser"]?.GetValue<bool>() == true;
            Scripts.IsChecked = settings["allowBrowserScripts"]?.GetValue<bool>() == true;
            Watches.IsChecked = settings["allowBackgroundWatches"]?.GetValue<bool>() == true;
            Blocked.Text = settings["blockedSites"] is JsonArray sites ? string.Join(Environment.NewLine, sites.Select(s => s?.ToString())) : "";
            Sounds.IsChecked = soundEnabled = settings["sounds"]?.GetValue<bool>() != false;
            ClickSounds.IsChecked = clickSounds = settings["clickSounds"]?.GetValue<bool>() != false;
            Motion.IsChecked = motion = settings["popupMotion"]?.GetValue<bool>() != false;
            Volume.Value = volume = settings["soundVolume"]?.GetValue<double>() ?? 65;
            PopupWidth.Value = popupWidth = Math.Clamp(settings["popupWidth"]?.GetValue<double>() ?? 400, 320, 540);
            mutedEvents.Clear();
            if (settings["mutedSounds"] is JsonArray names)
                foreach (var name in names.OfType<JsonValue>()) mutedEvents.Add(name.ToString());
            UpdateSoundEvent();
            theme = settings["theme"]?.ToString() ?? "Dark";
            Theme.SelectedIndex = theme is "Light" ? 1 : theme is "System" ? 2 : 0;
            SendNotifications.IsChecked = settings["ntfyEnabled"]?.GetValue<bool>() == true;
            NotifyServer.Text = settings["ntfyServer"]?.ToString() ?? "https://ntfy.sh";
            NotifyTopic.Text = settings["ntfyTopic"]?.ToString() ?? "";
            AllowPublish.IsChecked = settings["gistEnabled"]?.GetValue<bool>() == true;
            GistAccount.Text = settings["gistAccount"]?.ToString() ?? "";
            approvalMode = settings["approvalMode"]?.ToString() switch { "ask" => "ask", "full" => "full", _ => "approve" };
            SettingsStatus.Text = "";
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidOperationException or FormatException)
        {
            SettingsStatus.Text = "Could not read settings.";
        }
        ApplyTheme();
        UpdateModeUI();
    }

    private void Save(object sender, RoutedEventArgs e)
    {
        try
        {
            var settings = ReadSettings();
            settings["personalBrowser"] = Personal.IsChecked == true;
            settings["allowBrowserScripts"] = Scripts.IsChecked == true;
            settings["allowBackgroundWatches"] = Watches.IsChecked == true;
            settings["blockedSites"] = new JsonArray(Blocked.Text.Split('\n', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
                .Distinct(StringComparer.OrdinalIgnoreCase).Select(s => (JsonNode?)JsonValue.Create(s)).ToArray());
            settings["sounds"] = Sounds.IsChecked == true;
            settings["clickSounds"] = ClickSounds.IsChecked == true;
            settings["popupMotion"] = Motion.IsChecked == true;
            settings["soundVolume"] = Volume.Value;
            settings["popupWidth"] = PopupWidth.Value;
            settings["mutedSounds"] = new JsonArray(mutedEvents.Order().Select(name => (JsonNode?)JsonValue.Create(name)).ToArray());
            settings["theme"] = Theme.SelectedIndex == 1 ? "Light" : Theme.SelectedIndex == 2 ? "System" : "Dark";
            if (SendNotifications.IsChecked == true && !TryNotificationUri(NotifyServer.Text.Trim(), NotifyTopic.Text.Trim(), out _))
            {
                SettingsStatus.Text = "Enter an HTTPS ntfy server and a topic using letters, digits, dashes or underscores.";
                return;
            }
            if (AllowPublish.IsChecked == true && string.IsNullOrWhiteSpace(GistAccount.Text))
            {
                SettingsStatus.Text = "Enter your GitHub account before enabling publishing.";
                return;
            }
            settings["ntfyEnabled"] = SendNotifications.IsChecked == true;
            settings["ntfyServer"] = NotifyServer.Text.Trim();
            settings["ntfyTopic"] = NotifyTopic.Text.Trim();
            settings["gistEnabled"] = AllowPublish.IsChecked == true;
            settings["gistAccount"] = GistAccount.Text.Trim();
            settings["approvalMode"] = approvalMode;
            var temporary = SettingsFile + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(temporary, settings.ToJsonString());
                File.Move(temporary, SettingsFile, overwrite: true);
            }
            finally { File.Delete(temporary); }
            LoadSettings();
            UpdatePopupBounds();
            SettingsStatus.Text = "Saved. Reconnect the MCP client after changing personal browser access.";
            Play("plop");
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidOperationException or UnauthorizedAccessException)
        {
            SettingsStatus.Text = "Could not save settings. Check the settings file and try again.";
        }
    }

    internal void Play(string? name)
    {
        if (soundEnabled && name is not null && !mutedEvents.Contains(name) && (name != "tick" || clickSounds)) sounds.Play(name, volume);
    }
    private void UpdateSoundEvent() => SoundEventEnabled.IsChecked = SoundChoice.SelectedItem is string name && !mutedEvents.Contains(name);
    private void ToggleSoundEvent(object sender, RoutedEventArgs e)
    {
        if (SoundChoice.SelectedItem is not string name) return;
        if (SoundEventEnabled.IsChecked == true) mutedEvents.Remove(name);
        else mutedEvents.Add(name);
    }
    private void PreviewSound(object sender, RoutedEventArgs e)
    {
        if (Sounds.IsChecked == true && SoundChoice.SelectedItem is string name) sounds.Play(name, Volume.Value, force: true);
    }
    private void DetailedActivity(object sender, RoutedEventArgs e) => ShowActivityDetail();
    private void Usage(object sender, RoutedEventArgs e) => ShowUsageDetail();
}
