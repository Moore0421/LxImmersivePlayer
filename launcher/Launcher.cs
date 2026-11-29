using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

[assembly: AssemblyTitle("洛雪沉浸播放器启动器")]
[assembly: AssemblyDescription("自动查找并启动最新版本的洛雪沉浸播放器")]
[assembly: AssemblyProduct("LxImmersivePlayerLauncher")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace LxImmersivePlayerLauncher
{
    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            try
            {
                string dir = AppDomain.CurrentDomain.BaseDirectory;
                string self = Path.GetFullPath(Assembly.GetExecutingAssembly().Location);
                string target = FindLatestPlayer(dir, self);

                if (target == null)
                {
                    MessageBox.Show(
                        "没有找到播放器。\r\n\r\n请把本启动器与 LxImmersivePlayer-x.x.x.exe 放在同一个文件夹。",
                        "洛雪沉浸播放器",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Warning);
                    return;
                }

                var info = new ProcessStartInfo(target);
                info.WorkingDirectory = dir;
                info.UseShellExecute = true;
                if (args.Length > 0) info.Arguments = BuildArguments(args);
                Process.Start(info);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "启动播放器失败：\r\n" + ex.Message,
                    "洛雪沉浸播放器",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }
        }

        private static string FindLatestPlayer(string dir, string self)
        {
            var versioned = new List<PlayerCandidate>();
            foreach (string file in Directory.GetFiles(dir, "LxImmersivePlayer-*.exe"))
            {
                string full = Path.GetFullPath(file);
                if (String.Equals(full, self, StringComparison.OrdinalIgnoreCase)) continue;

                Version version = ParseVersion(Path.GetFileName(file));
                if (version == null) continue;

                versioned.Add(new PlayerCandidate
                {
                    Path = full,
                    Version = version,
                    Modified = SafeModified(full)
                });
            }

            if (versioned.Count > 0)
            {
                versioned.Sort(delegate(PlayerCandidate a, PlayerCandidate b)
                {
                    int byVersion = b.Version.CompareTo(a.Version);
                    return byVersion != 0 ? byVersion : b.Modified.CompareTo(a.Modified);
                });
                return versioned[0].Path;
            }

            // 文件名没有版本号时，退回按修改时间选择最新的播放器。
            var fallback = Directory.GetFiles(dir, "LxImmersivePlayer*.exe")
                .Select(path => new { Path = Path.GetFullPath(path), Modified = SafeModified(path) })
                .Where(item => !String.Equals(item.Path, self, StringComparison.OrdinalIgnoreCase))
                .OrderByDescending(item => item.Modified)
                .FirstOrDefault();

            return fallback == null ? null : fallback.Path;
        }

        private static Version ParseVersion(string fileName)
        {
            Match match = Regex.Match(
                fileName,
                @"^LxImmersivePlayer-(\d+(?:\.\d+){0,3})\.exe$",
                RegexOptions.IgnoreCase);
            if (!match.Success) return null;

            Version version;
            return Version.TryParse(match.Groups[1].Value, out version) ? version : null;
        }

        private static DateTime SafeModified(string path)
        {
            try
            {
                return File.GetLastWriteTimeUtc(path);
            }
            catch
            {
                return DateTime.MinValue;
            }
        }

        private static string BuildArguments(string[] args)
        {
            var builder = new StringBuilder();
            for (int i = 0; i < args.Length; i++)
            {
                if (i > 0) builder.Append(' ');
                builder.Append(QuoteArgument(args[i]));
            }
            return builder.ToString();
        }

        private static string QuoteArgument(string value)
        {
            if (String.IsNullOrEmpty(value)) return "\"\"";
            if (value.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return value;
            return "\"" + value.Replace("\"", "\\\"") + "\"";
        }

        private sealed class PlayerCandidate
        {
            public string Path;
            public Version Version;
            public DateTime Modified;
        }
    }
}
