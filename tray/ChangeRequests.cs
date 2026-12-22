using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using RoutedEventArgs = System.Windows.RoutedEventArgs;

namespace Wintether;

public partial class ActivityWindow
{
    private string[] requestImages = [];

    private void NewChangeRequest(object sender, RoutedEventArgs e)
    {
        CloseChangeRequest();
        RequestOrigin.Text = LiveTab()?.Origin ?? "";
        RequestEditor.Visibility = Visibility.Visible;
        RequestOrigin.Focus();
        LibraryStatus.Text = "";
    }

    private void CloseChangeRequest()
    {
        requestImages = [];
        if (RequestEditor == null) return;
        RequestEditor.Visibility = Visibility.Collapsed;
        RequestOrigin.Clear();
        RequestMessage.Clear();
        RequestImageCount.Text = "";
    }

    private void CancelChangeRequest(object sender, RoutedEventArgs e)
    {
        CloseChangeRequest();
        LibraryItems.Focus();
    }

    private void PickRequestImages(object sender, RoutedEventArgs e)
    {
        var picker = new Microsoft.Win32.OpenFileDialog
        {
            Title = "Select reference images",
            Multiselect = true,
            Filter = "Images (*.png;*.jpg;*.jpeg)|*.png;*.jpg;*.jpeg"
        };
        if (picker.ShowDialog(this) != true) return;
        if (picker.FileNames.Length > 2)
        {
            LibraryStatus.Text = "Choose up to two images.";
            return;
        }
        requestImages = picker.FileNames;
        RequestImageCount.Text = string.Join(" · ", requestImages.Select(Path.GetFileName));
    }

    private void SaveChangeRequest(object sender, RoutedEventArgs e)
    {
        var message = RequestMessage.Text.Trim();
        if (message.Length == 0 || !Uri.TryCreate(RequestOrigin.Text.Trim(), UriKind.Absolute, out var site) ||
            !new[] { "http", "https" }.Contains(site.Scheme) || site.UserInfo.Length != 0)
        {
            LibraryStatus.Text = "Enter a web origin and describe what should change.";
            return;
        }
        try
        {
            var attachments = new JsonArray();
            var id = Guid.NewGuid().ToString();
            var root = LibraryDirectory("change-requests");
            var images = Path.Combine(root, "images", id);
            var copied = new List<string>();
            try
            {
                foreach (var source in requestImages)
                {
                    using var file = File.OpenRead(source);
                    if (file.Length is < 8 or > 2 * 1024 * 1024) throw new IOException("Invalid image size.");
                    var bytes = new byte[(int)file.Length];
                    file.ReadExactly(bytes);
                    var extension = bytes.AsSpan(0, 8).SequenceEqual(Convert.FromHexString("89504E470D0A1A0A")) ? "png" :
                        bytes.AsSpan(0, 3).SequenceEqual(Convert.FromHexString("FFD8FF")) ? "jpg" : null;
                    if (extension is null) throw new IOException("Unsupported image.");
                    Directory.CreateDirectory(images);
                    var output = Path.Combine(images, $"{attachments.Count}.{extension}");
                    copied.Add(output);
                    File.WriteAllBytes(output, bytes);
                    attachments.Add(new JsonObject { ["filename"] = Path.GetFileName(source), ["extension"] = extension });
                }
                var title = message.Split('\n')[0].Trim();
                Directory.CreateDirectory(root);
                WriteEntry(Path.Combine(root, id + ".json"), new JsonObject
                {
                    ["id"] = id, ["origin"] = site.GetLeftPart(UriPartial.Authority), ["message"] = message,
                    ["name"] = title[..Math.Min(title.Length, 80)], ["attachments"] = attachments,
                    ["created"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                }, replace: false);
            }
            catch
            {
                foreach (var file in copied) File.Delete(file);
                throw;
            }
            CloseChangeRequest();
            RefreshLibrary();
            LibraryStatus.Text = "Saved. Connected assistants can read this request.";
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        { LibraryStatus.Text = "Could not save the request. Use readable PNG or JPEG images up to 2 MB."; }
    }

    private void ViewChangeRequest(object sender, RoutedEventArgs e)
    {
        if (LibraryItems.SelectedItem is not LibraryEntry entry ||
            !Guid.TryParse(entry.Data["id"]?.ToString(), out var id)) return;
        try
        {
            var path = Path.Combine(LibraryDirectory("change-replies"), id + ".json");
            var reply = File.Exists(path) ? JsonNode.Parse(File.ReadAllText(path))?["reply"]?.ToString() : null;
            ShowDetail("Change request", entry.Data["message"]?.ToString() + (reply is null ? "\n\nAwaiting a reply." :
                "\n\nReply\n" + reply));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException)
        { LibraryStatus.Text = "Could not read the request reply."; }
    }
}
