using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using RoutedEventArgs = System.Windows.RoutedEventArgs;

namespace Wintether;

public partial class ActivityWindow
{
    private (string Site, string Name, long Revision)? editingWorkflow;

    private void EditWorkflowItem(object sender, RoutedEventArgs e)
    {
        if (LibraryItems.SelectedItem is not LibraryEntry entry ||
            entry.Data["site"]?.ToString() is not { } site ||
            entry.Data["name"]?.ToString() is not { } name ||
            !long.TryParse(entry.Data["updated"]?.ToString(), out var revision))
        {
            LibraryStatus.Text = "Select a browser workflow to edit.";
            return;
        }
        editingWorkflow = (site, name, revision);
        var definition = new JsonObject
        {
            ["description"] = entry.Data["description"]?.DeepClone() ?? JsonValue.Create(""),
            ["inputs"] = entry.Data["inputs"]?.DeepClone() ?? new JsonArray(),
            ["steps"] = entry.Data["steps"]?.DeepClone() ?? new JsonArray(),
        };
        WorkflowEditorTitle.Text = $"Edit {name} · {site}";
        WorkflowDefinition.Text = definition.ToJsonString(new JsonSerializerOptions { WriteIndented = true });
        WorkflowEditor.Visibility = Visibility.Visible;
        LibraryStatus.Text = "";
        WorkflowDefinition.Focus();
    }

    private void CloseWorkflowEditor()
    {
        editingWorkflow = null;
        if (WorkflowEditor == null) return;
        WorkflowDefinition.Clear();
        WorkflowEditor.Visibility = Visibility.Collapsed;
    }

    private void CancelWorkflowEdit(object sender, RoutedEventArgs e)
    {
        CloseWorkflowEditor();
        EditFlow.Focus();
    }

    private async void SaveWorkflowEdit(object sender, RoutedEventArgs e)
    {
        if (editingWorkflow is not { } target) return;
        CommitFlow.IsEnabled = false;
        LibraryStatus.Text = "Validating workflow…";
        try
        {
            var value = JsonNode.Parse(WorkflowDefinition.Text) as JsonObject;
            if (value is null) throw new JsonException();
            value["site"] = target.Site;
            value["name"] = target.Name;
            value["expected_updated"] = target.Revision;
            var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "node.exe"))
            {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
                RedirectStandardOutput = true, RedirectStandardError = true
            };
            start.ArgumentList.Add(Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "host", "wintether.js")));
            start.ArgumentList.Add("workflow-update");
            start.Environment["WINTETHER_HOME"] = home;
            using var child = Process.Start(start) ?? throw new InvalidOperationException();
            var output = child.StandardOutput.ReadToEndAsync();
            var diagnostics = child.StandardError.ReadToEndAsync();
            await child.StandardInput.WriteAsync(value.ToJsonString());
            child.StandardInput.Close();
            await child.WaitForExitAsync();
            await output;
            var error = (await diagnostics).Trim();
            if (child.ExitCode != 0)
            {
                LibraryStatus.Text = error.Length > 0 ? error[..Math.Min(280, error.Length)] : "The workflow could not be saved.";
                return;
            }
            if (editingWorkflow == target) CloseWorkflowEditor();
            RefreshLibrary();
            LibraryStatus.Text = "Workflow saved.";
        }
        catch (Exception error) when (error is IOException or JsonException or InvalidOperationException or System.ComponentModel.Win32Exception)
        { LibraryStatus.Text = "The workflow could not be saved. Check the JSON and try again."; }
        finally { CommitFlow.IsEnabled = true; }
    }
}
