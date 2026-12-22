using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows.Controls;
using RoutedEventArgs = System.Windows.RoutedEventArgs;

namespace Wintether;

public partial class ActivityWindow
{
    private void SelectAppPolicy(object sender, SelectionChangedEventArgs e)
    {
        if (AppPolicyMode == null || AppPolicyName.SelectedItem is not string app) return;
        try
        {
            AppPolicyMode.SelectedIndex = ReadSettings()["appPolicies"]?[app]?.ToString() switch
            { "ask" => 1, "read-only" => 2, "blocked" => 3, _ => 0 };
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidOperationException)
        { SettingsStatus.Text = "Could not read this application policy."; }
    }

    private void SaveAppPolicy(object sender, RoutedEventArgs e)
    {
        var app = AppPolicyName.Text.Trim().ToLowerInvariant();
        if (app.EndsWith(".exe", StringComparison.Ordinal)) app = app[..^4];
        if (app.Length is < 1 or > 120 || app.Any(char.IsControl))
        {
            SettingsStatus.Text = "Enter the application name shown by Wintether.";
            return;
        }
        try
        {
            var settings = ReadSettings();
            if (settings["appPolicies"] is not JsonObject rules)
                settings["appPolicies"] = rules = new JsonObject();
            var mode = AppPolicyMode.SelectedIndex switch { 1 => "ask", 2 => "read-only", 3 => "blocked", _ => "allow" };
            if (mode == "allow") rules.Remove(app);
            else rules[app] = mode;
            WriteEntry(SettingsFile, settings, replace: true);
            AppPolicyName.ItemsSource = rules.Select(item => item.Key).Order().ToArray();
            AppPolicyName.Text = app;
            SettingsStatus.Text = $"Saved application policy for {app}.";
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException)
        { SettingsStatus.Text = "Could not save this application policy."; }
    }
}
