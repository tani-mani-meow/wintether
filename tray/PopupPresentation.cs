using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Threading;
using Brush = System.Windows.Media.Brush;
using Color = System.Windows.Media.Color;
using SystemColors = System.Windows.SystemColors;

namespace Wintether;

public partial class ActivityWindow
{
    private const double LauncherSize = 52;
    private const double WindowPadding = 28;
    private const double WorkAreaInset = 20;
    private Screen? anchorScreen;
    private bool ringSpinning;
    private bool hasApproval;
    private bool shouldStayVisible;
    private bool exiting;
    private bool wasExpanded;
    private string? lastLauncherState;
    private int transition;
    private int advancedLoadVersion;
    private static readonly string? PanelTimingLogPath = Environment.GetEnvironmentVariable("WINTETHER_PANEL_TIMING_LOG");
    private sealed record PendingPanelTiming(string Event, bool Expanded, string Status, string? Activity, double RequestedMs, long Timestamp);
    private readonly List<PendingPanelTiming> pendingPanelTimings = [];
    private bool panelTimingHooked;
    // Spring state for the reveal (Apple-style: damping ratio 1.0, response 0.35s).
    // Velocity is carried across re-targets so mid-flight reversals have no brick wall.
    private readonly DispatcherTimer springTimer = new() { Interval = TimeSpan.FromMilliseconds(16) };
    private double springVelocity;
    private double springTarget;
    private long springLastTick;
    private bool springRunning;
    private const double SpringResponse = 0.35;
    private const double SpringDampingRatio = 1.0;

    private static readonly DependencyProperty RevealProgressProperty = DependencyProperty.Register(
        "RevealProgress", typeof(double), typeof(ActivityWindow),
        new PropertyMetadata(0d, (source, _) => ((ActivityWindow)source).UpdateReveal()));

    [DllImport("user32.dll")] private static extern nint GetForegroundWindow();
    [DllImport("user32.dll")] private static extern nint GetWindow(nint window, uint command);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(
        nint window, nint after, int x, int y, int width, int height, uint flags);

    internal enum PopupThemeMode { Dark, Light, HighContrast }

    internal static bool ShouldAnimatePopup(bool motion, bool clientAreaAnimation, bool highContrast) =>
        motion && clientAreaAnimation && !highContrast;

    internal static PopupThemeMode ResolveThemeMode(string? themeSetting, bool highContrast, bool appsUseLightTheme) =>
        highContrast
            ? PopupThemeMode.HighContrast
            : (themeSetting == "Light" || (themeSetting == "System" && appsUseLightTheme))
                ? PopupThemeMode.Light
                : PopupThemeMode.Dark;

    private bool AnimatePopup => ShouldAnimatePopup(motion, SystemParameters.ClientAreaAnimation, SystemParameters.HighContrast);
    private double RevealProgress => (double)GetValue(RevealProgressProperty);

    private void InitializePopup()
    {
        SourceInitialized += (_, _) =>
        {
            var source = (HwndSource)PresentationSource.FromVisual(this);
            PositionPopup();
            source.AddHook((nint hwnd, int message, nint wParam, nint lParam, ref bool handled) =>
            {
                // Work area, monitor topology or DPI changed.
                if (message is 0x001A or 0x007E or 0x02E0)
                    Dispatcher.BeginInvoke(DispatcherPriority.Loaded, (Action)UpdatePopupBounds);
                return 0;
            });
        };
        SizeChanged += (_, _) => { PositionPopup(); UpdateReveal(); };
        PopupRoot.SizeChanged += (_, _) => UpdateReveal();
        springTimer.Tick += SpringTick;
        PanelControls.RenderTransform = new TranslateTransform();
        Approval.SizeChanged += (_, _) => UpdateApprovalSpace();
        Deactivated += (_, _) => Dispatcher.BeginInvoke(DispatcherPriority.Input, (Action)(() =>
        {
            if (ModePopup.IsOpen || !expanded || IsActive || System.Windows.Input.Mouse.Captured != null) return;
            var handle = new WindowInteropHelper(this).Handle;
            for (var foreground = GetForegroundWindow(); foreground != 0; foreground = GetWindow(foreground, 4))
                if (foreground == handle) return;
            SetExpanded(false);
        }));
        SystemParameters.StaticPropertyChanged += SystemAppearanceChanged;
        Microsoft.Win32.SystemEvents.UserPreferenceChanged += UserPreferenceChanged;
        Closed += (_, _) =>
        {
            springTimer.Stop();
            if (panelTimingHooked)
            {
                CompositionTarget.Rendering -= OnPanelTimingRendering;
                panelTimingHooked = false;
            }
            SystemParameters.StaticPropertyChanged -= SystemAppearanceChanged;
            Microsoft.Win32.SystemEvents.UserPreferenceChanged -= UserPreferenceChanged;
        };
    }

    private static double MonotonicMs() => Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency;

    private void RecordPanelTiming(string eventName, string? activity = null)
    {
        if (string.IsNullOrWhiteSpace(PanelTimingLogPath)) return;
        pendingPanelTimings.Add(new(eventName, expanded, Status?.Text ?? "", activity, MonotonicMs(),
            DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
        if (!panelTimingHooked)
        {
            panelTimingHooked = true;
            CompositionTarget.Rendering += OnPanelTimingRendering;
        }
    }

    private void OnPanelTimingRendering(object? sender, EventArgs e)
    {
        if (panelTimingHooked)
        {
            CompositionTarget.Rendering -= OnPanelTimingRendering;
            panelTimingHooked = false;
        }
        if (pendingPanelTimings.Count == 0 || string.IsNullOrWhiteSpace(PanelTimingLogPath)) return;
        var renderedMs = MonotonicMs();
        var batch = pendingPanelTimings.ToArray();
        pendingPanelTimings.Clear();
        try
        {
            var dir = Path.GetDirectoryName(PanelTimingLogPath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            var lines = batch.Select(entry => JsonSerializer.Serialize(new
            {
                @event = entry.Event,
                expanded = entry.Expanded,
                status = entry.Status,
                activity = entry.Activity,
                requestedMs = Math.Round(entry.RequestedMs, 3),
                renderedMs = Math.Round(renderedMs, 3),
                elapsedMs = Math.Round(Math.Max(0, renderedMs - entry.RequestedMs), 3),
                ts = entry.Timestamp,
            }));
            File.AppendAllLines(PanelTimingLogPath, lines);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or NotSupportedException) { }
    }

    private void SystemAppearanceChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e) =>
        Dispatcher.BeginInvoke((Action)RefreshAppearance);

    private void UserPreferenceChanged(object sender, Microsoft.Win32.UserPreferenceChangedEventArgs e) =>
        Dispatcher.BeginInvoke((Action)RefreshAppearance);

    private void RefreshAppearance()
    {
        ApplyTheme();
        if (!AnimatePopup)
        {
            ++transition;
            StopSpring();
            BeginAnimation(RevealProgressProperty, null);
            SetValue(RevealProgressProperty, expanded ? 1d : 0d);
            Reveal.Visibility = expanded ? Visibility.Visible : Visibility.Collapsed;
            PanelControls.IsHitTestVisible = PanelControls.IsEnabled = expanded;
            exiting = false;
            PopupRoot.BeginAnimation(OpacityProperty, null);
            PopupRoot.Opacity = 1;
        }
        Refresh();
    }

    private void UpdatePopupBounds()
    {
        anchorScreen = ResolvePopupMonitor(Screen.AllScreens, anchorScreen?.DeviceName,
            screen => screen.DeviceName, () => Screen.FromHandle(GetForegroundWindow()));
        var work = anchorScreen.WorkingArea;
        var scale = VisualTreeHelper.GetDpi(this);
        var open = expanded || Reveal.Visibility == Visibility.Visible;
        var width = open || hasApproval ? popupWidth : LauncherSize;
        // With an approval card on screen the home view grows so no navigation hides behind it.
        var height = open ? (currentView == "home" ? (hasApproval ? 520 : 384) : Math.Max(230, work.Height / scale.DpiScaleY * .80 - WindowPadding)) : hasApproval ? 280 : LauncherSize;
        Width = Math.Min(width + WindowPadding, work.Width / scale.DpiScaleX - 2 * WorkAreaInset);
        Height = Math.Min(height + WindowPadding, Math.Min(544 + WindowPadding, work.Height / scale.DpiScaleY - 2 * WorkAreaInset));
        PositionPopup();
    }

    private void PositionPopup()
    {
        var handle = new WindowInteropHelper(this).Handle;
        if (handle == 0 || anchorScreen == null) return;
        var area = anchorScreen.WorkingArea;
        var scale = VisualTreeHelper.GetDpi(this);
        var position = PopupPosition(area, Width, Height, scale.DpiScaleX, scale.DpiScaleY);
        SetWindowPos(handle, 0, position.X, position.Y, 0, 0, 0x0015);
    }

    internal static T ResolvePopupMonitor<T>(IEnumerable<T> connected, string? anchor,
        Func<T, string> identifier, Func<T> foreground) where T : class =>
        connected.FirstOrDefault(item => identifier(item) == anchor) ?? foreground();

    internal static System.Drawing.Point PopupPosition(System.Drawing.Rectangle area, double width,
        double height, double dpiX, double dpiY)
    {
        var x = area.Right - (int)Math.Round((width + WorkAreaInset - WindowPadding / 2) * dpiX);
        var y = area.Bottom - (int)Math.Round((height + WorkAreaInset - WindowPadding / 2) * dpiY);
        // A display change can leave a smaller work area than the last layout.
        var pixelWidth = (int)Math.Round(width * dpiX);
        var pixelHeight = (int)Math.Round(height * dpiY);
        x = Math.Clamp(x, area.Left, Math.Max(area.Left, area.Right - pixelWidth));
        y = Math.Clamp(y, area.Top, Math.Max(area.Top, area.Bottom - pixelHeight));
        return new System.Drawing.Point(x, y);
    }

    private void UpdateApprovalSpace() => ApprovalSpace.Height = hasApproval ? Approval.ActualHeight + 16 : 0;

    private void UpdatePopupVisibility(bool keepVisible, bool approval)
    {
        var changed = hasApproval != approval;
        hasApproval = approval;
        shouldStayVisible = keepVisible;
        if (changed) UpdateApprovalSpace();
        if (expanded || keepVisible || Reveal.Visibility == Visibility.Visible)
        {
            if (!IsVisible)
            {
                anchorScreen = Screen.FromHandle(GetForegroundWindow());
                UpdatePopupBounds();
                Show();
                UpdatePopupBounds();
                if (AnimatePopup) FadePopup(0, 1);
            }
            else if (changed || wasExpanded != expanded || exiting)
            {
                var opacity = PopupRoot.Opacity;
                exiting = false;
                UpdatePopupBounds();
                if (opacity < 1) FadePopup(opacity, 1);
            }
        }
        else if (IsVisible && !exiting)
        {
            if (AnimatePopup) FadePopup(PopupRoot.Opacity, 0);
            else Hide();
        }
        wasExpanded = expanded;
    }

    private void FadePopup(double from, double to)
    {
        exiting = to == 0;
        PopupRoot.Opacity = to;
        var fade = new DoubleAnimation(from, to, TimeSpan.FromMilliseconds(180))
        {
            FillBehavior = FillBehavior.Stop,
            EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut }
        };
        fade.Completed += (_, _) =>
        {
            if (to != 0 || !exiting) return;
            exiting = false;
            if (!expanded && !shouldStayVisible) Hide();
        };
        PopupRoot.BeginAnimation(OpacityProperty, fade);
    }

    private void SetExpanded(bool value)
    {
        if (expanded == value) return;
        expanded = value;
        RecordPanelTiming(value ? "panel_open" : "panel_close");
        if (!value && ModePopup != null) ModePopup.IsOpen = false;
        AutomationProperties.SetName(ExpandButton, value ? "Collapse Wintether control center" : "Open Wintether control center");
        if (!value && IsActive) ExpandButton.Focus();
        Reveal.Visibility = Visibility.Visible;
        PanelControls.IsHitTestVisible = value;
        PanelControls.IsEnabled = value;
        var destination = value ? 1d : 0d;
        var request = ++transition;
        if (AnimatePopup)
        {
            // Start from the live presentation value and keep its velocity: the spring
            // can be grabbed and reversed mid-flight with no jump or brick wall (§3, §5).
            springTarget = destination;
            if (!springRunning)
            {
                springRunning = true;
                springLastTick = Environment.TickCount64;
                springTimer.Start();
            }
            if (Math.Abs(RevealProgress - destination) < .001 && Math.Abs(springVelocity) < .001)
                FinishSpring(request);
        }
        else
        {
            StopSpring();
            BeginAnimation(RevealProgressProperty, null);
            SetValue(RevealProgressProperty, destination);
            FinishTransition(request);
        }
        Refresh();
        UpdateReveal();
    }

    private void StopSpring()
    {
        springRunning = false;
        springVelocity = 0;
        springTimer.Stop();
    }

    private void FinishSpring(int request)
    {
        StopSpring();
        SetValue(RevealProgressProperty, springTarget);
        UpdateReveal();
        FinishTransition(request);
    }

    private void SpringTick(object? sender, EventArgs e)
    {
        if (!springRunning) return;
        var now = Environment.TickCount64;
        var dt = Math.Clamp((now - springLastTick) / 1000d, 0.001, 1 / 30d);
        springLastTick = now;
        var omega = 2 * Math.PI / SpringResponse;
        var stiffness = omega * omega;
        var damping = 2 * SpringDampingRatio * omega;
        var value = RevealProgress;
        // Substepped semi-implicit Euler: stable, and velocity survives every re-target.
        for (var step = 0; step < 4; step++)
        {
            var sub = dt / 4;
            springVelocity += (-stiffness * (value - springTarget) - damping * springVelocity) * sub;
            value += springVelocity * sub;
        }
        SetValue(RevealProgressProperty, value);
        if (Math.Abs(value - springTarget) < .0025 && Math.Abs(springVelocity) < .03)
            FinishSpring(transition);
    }

    // Materialize a glass surface (§12): scale + fade together from its trigger anchor.
    internal void MaterializeTransition(FrameworkElement element, double fromScale = 0.97)
    {
        if (!AnimatePopup || element == null) return;
        element.RenderTransformOrigin = new System.Windows.Point(0, 0);
        element.RenderTransform ??= new ScaleTransform(1, 1);
        if (element.RenderTransform is not ScaleTransform scale) return;
        element.Opacity = 0;
        var fade = new DoubleAnimation(0, 1, TimeSpan.FromMilliseconds(170))
        {
            EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
            FillBehavior = FillBehavior.Stop
        };
        element.BeginAnimation(UIElement.OpacityProperty, fade);
        var grow = new DoubleAnimation(fromScale, 1, TimeSpan.FromMilliseconds(220))
        {
            EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
            FillBehavior = FillBehavior.Stop
        };
        scale.BeginAnimation(ScaleTransform.ScaleXProperty, grow);
        scale.BeginAnimation(ScaleTransform.ScaleYProperty,
            new DoubleAnimation(fromScale, 1, TimeSpan.FromMilliseconds(220))
            {
                EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut },
                FillBehavior = FillBehavior.Stop
            });
    }

    private void FinishTransition(int request)
    {
        if (request != transition) return;
        if (!expanded) Reveal.Visibility = Visibility.Collapsed;
        UpdatePopupBounds();
        Refresh();
    }

    private static double Ease(double value) => 1 - Math.Pow(1 - Math.Clamp(value, 0, 1), 3);

    private void UpdateReveal()
    {
        if (PopupRoot == null) return;
        var progress = RevealProgress;
        var width = LauncherSize + Math.Max(0, PopupRoot.ActualWidth - LauncherSize) * Ease(progress / .62);
        var height = LauncherSize + Math.Max(0, PopupRoot.ActualHeight - LauncherSize) * Ease((progress - .23) / .77);
        RevealClip.Rect = new Rect(PopupRoot.ActualWidth - width, PopupRoot.ActualHeight - height, width, height);
        PanelControls.Opacity = Math.Clamp((progress - .42) / .58, 0, 1);
        // Hint the direction of travel (§8): content settles upward into the anchored reveal.
        if (PanelControls.RenderTransform is TranslateTransform shift)
            shift.Y = (1 - Ease(progress)) * 8;
    }

    internal static (string Glyph, Brush? Background, Brush? Foreground) ResolveStateBadgeColors(string state, bool highContrast)
    {
        var badge = state switch
        {
            "Approval needed" or "Needs attention" => ("!", "#FF9F0A", "#1C1C1E"),
            "Paused" => ("Ⅱ", "#FF9F0A", "#1C1C1E"),
            "Recording" => ("●", "#FF453A", "#FFFFFF"),
            "Browser shared" => ("↗", "#0A84FF", "#FFFFFF"),
            "Disconnected" or "Stopped" => ("–", "#8E8E93", "#FFFFFF"),
            _ => ("", "", "")
        };
        if (badge.Item1.Length == 0) return ("", null, null);
        if (highContrast) return (badge.Item1, SystemColors.HighlightBrush, SystemColors.HighlightTextBrush);
        return (badge.Item1, ParseBrush(badge.Item2), ParseBrush(badge.Item3));
    }

    internal static void ApplyStateBadge(System.Windows.Controls.Border stateBadge, System.Windows.Controls.TextBlock badgeGlyph,
        string state, bool highContrast)
    {
        var (glyph, background, foreground) = ResolveStateBadgeColors(state, highContrast);
        stateBadge.Visibility = glyph.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        if (badgeGlyph.Text != glyph) badgeGlyph.Text = glyph;
        if (glyph.Length > 0)
        {
            stateBadge.Background = background;
            badgeGlyph.Foreground = foreground;
        }
    }

    internal static Brush ResolveStatusDotBrush(string state, bool highContrast) =>
        highContrast
            ? SystemColors.WindowTextBrush
            : ParseBrush(state switch
            {
                "Approval needed" or "Paused" or "Needs attention" => "#FF9F0A",
                "Recording" or "Stopped" => "#FF453A",
                "Working" => "#30D158",
                "Browser shared" => "#0A84FF",
                _ => "#8E8E93"
            });

    private void UpdateLauncher(bool stopped, bool approval, bool failed, bool active, bool sharing, bool recording, int sessions)
    {
        var state = stopped ? "Stopped" : approval ? "Approval needed" : paused ? "Paused" :
            failed ? "Needs attention" :
            recording ? "Recording" : active ? "Working" : sharing ? "Browser shared" : sessions == 0 ? "Disconnected" : "Idle";
        lastLauncherState = state;
        if (ExpandButton.ToolTip as string != state) ExpandButton.ToolTip = state;
        if (AutomationProperties.GetHelpText(ExpandButton) != state) AutomationProperties.SetHelpText(ExpandButton, state);
        var highContrast = SystemParameters.HighContrast;
        ApplyStateBadge(StateBadge, BadgeGlyph, state, highContrast);
        // Status dot in the header mirrors the launcher badge state.
        StatusDot.Fill = ResolveStatusDotBrush(state, highContrast);
        var working = state == "Working";
        ActivityRing.Visibility = working ? Visibility.Visible : Visibility.Collapsed;
        var spin = working && AnimatePopup;
        if (spin == ringSpinning) return;
        ringSpinning = spin;
        RingRotation.BeginAnimation(RotateTransform.AngleProperty, spin
            ? new DoubleAnimation(0, 360, TimeSpan.FromMilliseconds(1400)) { RepeatBehavior = RepeatBehavior.Forever }
            : null);
    }

    private void OpenSettingsPage(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement { Tag: string page }) return;
        ShowView("settings");
        ShowSettingsPage(page);
    }

    private void SettingsBack(object sender, RoutedEventArgs e) => ShowSettingsPage(null);

    private void ShowSettingsPage(string? page)
    {
        SettingsHeading.Text = page switch
        {
            "Interaction modes" => "Site rules",
            "Secrets" => "Protected secrets",
            null => "",
            _ => page
        };
        SettingsMenu.Visibility = page == null ? Visibility.Visible : Visibility.Collapsed;
        SettingsNavigation.Visibility = SettingsFooter.Visibility = page != null ? Visibility.Visible : Visibility.Collapsed;
        PagePermissions.Visibility = ShowIf("Permissions");
        PageSecrets.Visibility = ShowIf("Secrets");
        PageSite.Visibility = page is "Interaction modes" or "Recording" ? Visibility.Visible : Visibility.Collapsed;
        SitePolicyChoice.Visibility = ShowIf("Interaction modes");
        RecordText.Visibility = AutoRecord.Visibility = ShowIf("Recording");
        PageAppearance.Visibility = ShowIf("Appearance");
        PageSound.Visibility = ShowIf("Sound");
        PageNotifications.Visibility = ShowIf("Notifications");
        PageSharing.Visibility = ShowIf("Sharing");
        PageAdvanced.Visibility = ShowIf("Advanced");
        SaveSettingsButton.Visibility = page is "Interaction modes" or "Recording" or "Advanced" or "Secrets" ? Visibility.Collapsed : Visibility.Visible;
        SettingsScroll.ScrollToTop();
        if (page != null) Dispatcher.BeginInvoke((Action)(() => SettingsBackButton.Focus()));
        if (page == "Advanced")
        {
            var baseline = $"Version {typeof(ActivityWindow).Assembly.GetName().Version?.ToString() ?? "unknown"} · {sessions.Count} connected session(s), {recovered.Count} recovered · Home: {home}";
            DiagnosticsText.Text = baseline + Environment.NewLine + "Checking registration and local-test readiness…";
            _ = LoadFirstRunAdvancedAsync(++advancedLoadVersion, baseline);
        }
        // View entry is handled by ShowView's cross-fade so settings pages do not double-fade.
        Visibility ShowIf(string key) => page == key ? Visibility.Visible : Visibility.Collapsed;
    }

    private async Task LoadFirstRunAdvancedAsync(int version, string baseline)
    {
        var fallback = string.Join(Environment.NewLine,
            baseline,
            "Registration: Run `wintether setup` or `wintether doctor` from your installed bundle to verify coding-client registration.",
            "Short local test: Ask Wintether to open the local sample page and read its heading back to you.");
        var basePath = AppContext.BaseDirectory;
        var nodeExe = Path.Combine(basePath, "node.exe");
        var hostCli = Path.GetFullPath(Path.Combine(basePath, "..", "host", "wintether.js"));
        if (!File.Exists(nodeExe) || !File.Exists(hostCli))
        {
            if (version == advancedLoadVersion) DiagnosticsText.Text = fallback;
            return;
        }
        try
        {
            var start = new ProcessStartInfo(nodeExe)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            start.ArgumentList.Add(hostCli);
            start.ArgumentList.Add("first-run");
            start.ArgumentList.Add("--json");
            start.Environment["WINTETHER_HOME"] = home;
            using var child = Process.Start(start) ?? throw new InvalidOperationException();
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            var stdoutTask = child.StandardOutput.ReadToEndAsync(timeout.Token);
            var stderrTask = child.StandardError.ReadToEndAsync(timeout.Token);
            await child.WaitForExitAsync(timeout.Token);
            await stderrTask;
            if (child.ExitCode != 0) throw new InvalidOperationException();
            var parsed = JsonNode.Parse(await stdoutTask)?.AsObject();
            if (parsed is null || version != advancedLoadVersion) return;
            var healthy = parsed["healthy"]?.GetValue<bool>() == true;
            var codexStatus = parsed["codexStatus"]?.ToString() ?? "not detected";
            var engineAvailable = parsed["engineAvailable"]?.GetValue<bool>() == true;
            var nextMessage = parsed["nextAction"]?["message"]?.ToString() ?? "";
            var testLabel = parsed["localTest"]?["label"]?.ToString() ?? "Short local test";
            var testInstruction = parsed["localTest"]?["instruction"]?.ToString() ??
                "Ask Wintether to open the local sample page and read its heading back to you.";
            DiagnosticsText.Text = string.Join(Environment.NewLine, new[]
            {
                baseline,
                $"Registration: {(healthy ? "Ready" : "Needs attention")} · Codex: {codexStatus} · Engine: {(engineAvailable ? "available" : "unavailable")}",
                string.IsNullOrWhiteSpace(nextMessage) ? null : $"Next step: {nextMessage}",
                $"{testLabel}: {testInstruction}"
            }.Where(line => !string.IsNullOrWhiteSpace(line)));
        }
        catch (Exception error) when (error is IOException or InvalidOperationException or JsonException or OperationCanceledException or System.ComponentModel.Win32Exception)
        {
            if (version == advancedLoadVersion) DiagnosticsText.Text = fallback;
        }
    }

    private static Brush ParseBrush(string color)
    {
        var brush = (Brush)new BrushConverter().ConvertFromString(color)!;
        brush.Freeze();
        return brush;
    }

    private static Brush AlphaBrush(byte alpha, string rgb) => ParseBrush("#" + alpha.ToString("X2") + rgb.TrimStart('#'));

    internal static void ApplyThemeResources(ResourceDictionary resources, PopupThemeMode mode)
    {
        // Materials (§12): Apple system colours. The panel surface is a near-opaque
        // gradient with a bright top edge; cards inside it stay solid (never stack
        // translucent on translucent). Reduced transparency / high contrast = solid.
        if (mode == PopupThemeMode.HighContrast)
        {
            resources["PopupSurface"] = SystemColors.WindowBrush;
            resources["PopupCard"] = resources["PopupHover"] = resources["PopupAccentBg"] =
                resources["PopupRedBg"] = resources["PopupRedHover"] = resources["PopupAmberBg"] = SystemColors.ControlBrush;
            resources["PopupText"] = resources["PopupMuted"] = resources["PopupBorder"] =
                resources["PopupFocus"] = resources["PopupHighlight"] = SystemColors.WindowTextBrush;
            resources["PopupAccent"] = resources["PopupAmber"] = resources["PopupRed"] = SystemColors.HighlightBrush;
            resources["PopupAccentHover"] = SystemColors.HighlightBrush;
            resources["PopupOnAccent"] = SystemColors.HighlightTextBrush;
        }
        else if (mode == PopupThemeMode.Light)
        {
            var surface = new LinearGradientBrush(new GradientStopCollection
            {
                new GradientStop(Color.FromRgb(0xFB, 0xFB, 0xFD), 0),
                new GradientStop(Color.FromRgb(0xF1, 0xF1, 0xF5), 1)
            }) { StartPoint = new System.Windows.Point(0.5, 0), EndPoint = new System.Windows.Point(0.5, 1) };
            surface.Freeze();
            resources["PopupSurface"] = surface;
            resources["PopupCard"] = ParseBrush("#FFFFFF");
            resources["PopupHover"] = ParseBrush("#E9E9EE");
            resources["PopupText"] = ParseBrush("#171717");
            resources["PopupMuted"] = ParseBrush("#5C5C62");
            resources["PopupBorder"] = ParseBrush("#D1D1D6");
            resources["PopupHighlight"] = AlphaBrush(0x8C, "#FFFFFF");
            resources["PopupAccent"] = ParseBrush("#007AFF");
            resources["PopupAccentHover"] = ParseBrush("#0066D6");
            resources["PopupAccentBg"] = AlphaBrush(0x1F, "#007AFF");
            resources["PopupOnAccent"] = ParseBrush("#FFFFFF");
            resources["PopupFocus"] = ParseBrush("#007AFF");
            resources["PopupAmber"] = ParseBrush("#9A6206");
            resources["PopupAmberBg"] = AlphaBrush(0x29, "#FF9F0A");
            resources["PopupRed"] = ParseBrush("#D70015");
            resources["PopupRedBg"] = AlphaBrush(0x24, "#FF3B30");
            resources["PopupRedHover"] = AlphaBrush(0x33, "#FF3B30");
        }
        else
        {
            var surface = new LinearGradientBrush(new GradientStopCollection
            {
                new GradientStop(Color.FromRgb(0x2A, 0x2A, 0x2E), 0),
                new GradientStop(Color.FromRgb(0x1C, 0x1C, 0x1F), 1)
            }) { StartPoint = new System.Windows.Point(0.5, 0), EndPoint = new System.Windows.Point(0.5, 1) };
            surface.Freeze();
            resources["PopupSurface"] = surface;
            resources["PopupCard"] = ParseBrush("#2C2C2E");
            resources["PopupHover"] = ParseBrush("#3A3A3C");
            resources["PopupText"] = ParseBrush("#F5F5F7");
            resources["PopupMuted"] = ParseBrush("#A7A7AD");
            resources["PopupBorder"] = ParseBrush("#45454A");
            resources["PopupHighlight"] = AlphaBrush(0x26, "#FFFFFF");
            resources["PopupAccent"] = ParseBrush("#0A84FF");
            resources["PopupAccentHover"] = ParseBrush("#3B9BFF");
            resources["PopupAccentBg"] = AlphaBrush(0x2E, "#0A84FF");
            resources["PopupOnAccent"] = ParseBrush("#FFFFFF");
            resources["PopupFocus"] = ParseBrush("#0A84FF");
            resources["PopupAmber"] = ParseBrush("#FFB340");
            resources["PopupAmberBg"] = AlphaBrush(0x29, "#FF9F0A");
            resources["PopupRed"] = ParseBrush("#FF453A");
            resources["PopupRedBg"] = AlphaBrush(0x2E, "#FF453A");
            resources["PopupRedHover"] = AlphaBrush(0x40, "#FF453A");
        }
    }

    private void ApplyTheme()
    {
        var mode = ResolveThemeMode(theme, SystemParameters.HighContrast, UsesLightSystemTheme());
        ApplyThemeResources(Resources, mode);
        Foreground = (Brush)Resources["PopupText"];
        if (lastLauncherState is { Length: > 0 } state)
            ApplyStateBadge(StateBadge, BadgeGlyph, state, mode == PopupThemeMode.HighContrast);
    }

    private static bool UsesLightSystemTheme() =>
        Microsoft.Win32.Registry.GetValue(
            @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
            "AppsUseLightTheme", 1) is not 0;
}
