using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using Unity.CodeEditor;

namespace OpenIdea.Unity.Editor
{
	/// <summary>Finds OpenIDEA installations. Copies elsewhere are added with Browse.</summary>
	internal static class Discovery
	{
		internal const string DisplayName = "OpenIDEA";
		const string BundleId = "ai.l0ng.openidea";
		const string BinaryName = "openidea";

		static CodeEditor.Installation[] s_Installations;

		public static CodeEditor.Installation[] Installations()
		{
			return s_Installations ?? (s_Installations = Candidates()
				.Where(IsOpenIdea)
				.Select(FileUtility.GetAbsolutePath)
				.Distinct(StringComparer.Ordinal)
				.Select(path => new CodeEditor.Installation { Name = DisplayName, Path = path })
				.ToArray());
		}

		static IEnumerable<string> Candidates()
		{
			var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
			if (IsMac)
			{
				yield return "/Applications/OpenIDEA.app";
				yield return Path.Combine(home, "Applications", "OpenIDEA.app");
				foreach (var app in Spotlight())
					yield return app;
			}
			else if (IsWindows)
			{
				var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
				yield return Path.Combine(local, "OpenIDEA", BinaryName + ".exe");
				yield return Path.Combine(local, "Programs", "OpenIDEA", BinaryName + ".exe");
				yield return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "OpenIDEA", BinaryName + ".exe");
			}
			else
			{
				yield return "/usr/bin/" + BinaryName;
				foreach (var dir in new[] { Path.Combine(home, "Applications"), "/opt" })
					foreach (var image in AppImages(dir))
						yield return image;
			}
		}

		internal static string[] AppImages(string dir)
		{
			try
			{
				return Directory.Exists(dir)
					? Directory.GetFiles(dir).Where(f => f.EndsWith(".AppImage", StringComparison.OrdinalIgnoreCase)).ToArray()
					: Array.Empty<string>();
			}
			catch (Exception exception) when (exception is IOException || exception is UnauthorizedAccessException)
			{
				// An unreadable folder must not take the External Script Editor list down with it.
				return Array.Empty<string>();
			}
		}

		// One Spotlight query with a short timeout; copies outside the index need Browse.
		static IEnumerable<string> Spotlight()
		{
			try
			{
				using (var process = Process.Start(new ProcessStartInfo("mdfind", $"kMDItemCFBundleIdentifier == '{BundleId}'")
				{
					UseShellExecute = false,
					RedirectStandardOutput = true,
					CreateNoWindow = true,
				}))
				{
					var output = process.StandardOutput.ReadToEndAsync();
					if (!process.WaitForExit(2000))
					{
						process.Kill();
						// Let the pending read finish against the closed pipe before the process is disposed.
						output.Wait(1000);
						return Array.Empty<string>();
					}
					return output.Result.Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries);
				}
			}
			catch (Exception)
			{
				return Array.Empty<string>();
			}
		}

		/// <summary>
		/// The app itself, never the separately installed `openidea` command: that one takes other arguments.
		/// </summary>
		public static bool IsOpenIdea(string path)
		{
			if (string.IsNullOrEmpty(path))
				return false;
			path = path.TrimEnd('/', '\\');
			var name = Path.GetFileName(path);

			if (name.EndsWith(".app", StringComparison.OrdinalIgnoreCase))
				return File.Exists(Path.Combine(path, "Contents", "MacOS", BinaryName));
			if (name.EndsWith(".AppImage", StringComparison.OrdinalIgnoreCase))
				return name.IndexOf(DisplayName, StringComparison.OrdinalIgnoreCase) >= 0 && File.Exists(path);
			if (name.Equals(BinaryName + ".exe", StringComparison.OrdinalIgnoreCase) || name == BinaryName)
				return File.Exists(path) && !IsScript(path);
			return false;
		}

		static bool IsScript(string path)
		{
			try
			{
				using (var stream = File.OpenRead(path))
					return stream.ReadByte() == '#' && stream.ReadByte() == '!';
			}
			catch (Exception)
			{
				return false;
			}
		}

		static bool IsMac => RuntimeInformation.IsOSPlatform(OSPlatform.OSX);

		static bool IsWindows => RuntimeInformation.IsOSPlatform(OSPlatform.Windows);
	}

	internal static class Launcher
	{
		public static bool Open(string installation, string projectDirectory, string file, int line, int column)
		{
			try
			{
				var start = new ProcessStartInfo(Executable(installation), Arguments(projectDirectory, file, line, column))
				{
					UseShellExecute = false,
					CreateNoWindow = true,
				};
				Process.Start(start)?.Dispose();
				return true;
			}
			catch (Exception exception)
			{
				UnityEngine.Debug.LogWarning($"Could not start OpenIDEA at {installation}: {exception.Message}. Check Edit > Preferences > External Tools.");
				return false;
			}
		}

		/// <summary>The binary inside an app bundle; other installations are the binary already.</summary>
		internal static string Executable(string installation)
		{
			installation = installation.TrimEnd('/', '\\');
			return installation.EndsWith(".app", StringComparison.OrdinalIgnoreCase)
				? Path.Combine(installation, "Contents", "MacOS", "openidea")
				: installation;
		}

		/// <summary>
		/// `project --file f --line n --column n`, the arguments of the application executable. An already running
		/// OpenIDEA receives them through its single-instance handling and focuses the project's window.
		/// </summary>
		internal static string Arguments(string projectDirectory, string file, int line, int column)
		{
			var arguments = new StringBuilder(Quote(projectDirectory));
			if (string.IsNullOrEmpty(file))
				return arguments.ToString();

			arguments.Append(" --file ").Append(Quote(file));
			// Unity sends -1 (or 0) when it has no position.
			if (line > 0)
			{
				arguments.Append(" --line ").Append(line);
				if (column > 0)
					arguments.Append(" --column ").Append(column);
			}
			return arguments.ToString();
		}

		/// <summary>Quotes one argument for the Windows and Mono command-line parsers.</summary>
		internal static string Quote(string argument)
		{
			var result = new StringBuilder("\"");
			var backslashes = 0;
			foreach (var c in argument)
			{
				if (c == '\\')
				{
					backslashes++;
					continue;
				}
				// Backslashes are literal unless they precede a quote.
				result.Append('\\', c == '"' ? backslashes * 2 + 1 : backslashes);
				backslashes = 0;
				result.Append(c);
			}
			result.Append('\\', backslashes * 2).Append('"');
			return result.ToString();
		}
	}
}
