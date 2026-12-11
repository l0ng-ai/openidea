// Runs the package against the stubs: `dotnet run --project unity/com.openidea.ide/Tests~`.
// Exit code 0 when every check passes.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using OpenIdea.Unity.Editor;
using Unity.CodeEditor;
using UnityEditor;
using UnityEditor.Compilation;
using UnityEditor.PackageManager;
using UnityEngine;
using Assembly = UnityEditor.Compilation.Assembly;

static class Program
{
	static readonly string PackageRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../.."));
	static readonly string Fixture = Path.GetFullPath(Path.Combine(PackageRoot, "../../fixtures/unity-app"));
	// Everything the checks write goes under this folder, deleted when they finish.
	static readonly string Scratch = Path.Combine(Path.GetTempPath(), "openidea-unity-" + Guid.NewGuid().ToString("N"));
	static int s_Failures;

	static string NewScratchFolder() => Directory.CreateDirectory(Path.Combine(Scratch, Guid.NewGuid().ToString("N"))).FullName;

	static int Main()
	{
		try
		{
			return RunAll();
		}
		finally
		{
			// Never let a cleanup error replace the result.
			if (Directory.Exists(Scratch))
				Directory.Delete(Scratch, true);
		}
	}

	static int RunAll()
	{
		// A home without VS Code, so the developer's own extensions never leak into the output.
		Environment.SetEnvironmentVariable("HOME", NewScratchFolder());
		Run(nameof(GeneratesTheFixtureProjects), GeneratesTheFixtureProjects);
		Run(nameof(UpdatesOnlyTheAffectedProjectWhenAScriptIsAdded), UpdatesOnlyTheAffectedProjectWhenAScriptIsAdded);
		Run(nameof(ListsUnityAnalyzersAndSourceGenerators), ListsUnityAnalyzersAndSourceGenerators);
		Run(nameof(ListsTheVsCodeUnityExtensionsAnalyzers), ListsTheVsCodeUnityExtensionsAnalyzers);
		Run(nameof(PicksTheNewestVsCodeUnityExtensionByVersion), PicksTheNewestVsCodeUnityExtensionByVersion);
		Run(nameof(KeepsTheUncPrefixWhenCollapsingSeparators), KeepsTheUncPrefixWhenCollapsingSeparators);
		Run(nameof(FindsAppImagesInAnyCaseAndSkipsUnreadableFolders), FindsAppImagesInAnyCaseAndSkipsUnreadableFolders);
		Run(nameof(LeavesPackageScriptsOutUnlessTheirKindIsTicked), LeavesPackageScriptsOutUnlessTheirKindIsTicked);
		Run(nameof(RegistersAndRecognizesInstallations), RegistersAndRecognizesInstallations);
		Run(nameof(BuildsTheApplicationArguments), BuildsTheApplicationArguments);
		Run(nameof(EveryPackageAssetHasAMetaFile), EveryPackageAssetHasAMetaFile);
		Console.WriteLine(s_Failures == 0 ? "all checks passed" : $"{s_Failures} check(s) failed");
		return s_Failures == 0 ? 0 : 1;
	}

	static void Run(string name, Action check)
	{
		try
		{
			check();
			Console.WriteLine($"ok   {name}");
		}
		catch (Exception exception)
		{
			s_Failures++;
			Console.WriteLine($"FAIL {name}: {exception.Message}");
		}
	}

	static void Check(bool condition, string message)
	{
		if (!condition)
			throw new Exception(message);
	}

	static readonly string[] Defines = "UNITY_6000_0_62;UNITY_6000_0;UNITY_6000;UNITY_5_3_OR_NEWER;UNITY_EDITOR;UNITY_EDITOR_64;UNITY_EDITOR_OSX;UNITY_STANDALONE_OSX;UNITY_STANDALONE;ENABLE_MONO;NET_STANDARD_2_1;NET_STANDARD;NET_UNITY_4_8;DEBUG;TRACE".Split(';');

	/// <summary>A fresh project folder named like the fixture, described to the stubs as the fixture's three assemblies.</summary>
	static string NewProject(ScriptCompilerOptions options = null)
	{
		var root = Path.Combine(NewScratchFolder(), "unity-app");
		Directory.CreateDirectory(Path.Combine(root, "Assets"));
		Application.dataPath = Path.Combine(root, "Assets");
		string Managed(string path) => Path.Combine(root, "UnityStubs", "Managed", path);
		options = options ?? new ScriptCompilerOptions { RoslynAnalyzerDllPaths = new[] { Managed("Analyzers/Microsoft.Unity.Analyzers.dll") } };

		var engine = new[] { Managed("NetStandard/netstandard.dll"), Managed("UnityEngine/UnityEngine.CoreModule.dll") };
		Assembly Make(string name, string[] sources, Assembly[] references, string[] compiled) =>
			new Assembly(name, "Library/ScriptAssemblies/" + name + ".dll", sources, Defines, references, compiled, AssemblyFlags.None, options, "");

		var core = Make("Game.Core", new[] { "Assets/Core/Health.cs" }, new Assembly[0], engine);
		var game = Make("Assembly-CSharp", new[] { "Assets/Scripts/PlayerController.cs", "Assets/Scripts/Spawner.cs" }, new[] { core }, engine);
		var editor = Make("Assembly-CSharp-Editor", new[] { "Assets/Editor/PlayerControllerEditor.cs" }, new[] { game, core },
			engine.Append(Managed("UnityEditor/UnityEditor.CoreModule.dll")).ToArray());
		CompilationPipeline.Editor = new[] { game, editor, core };
		AssetDatabase.AllAssetPaths = CompilationPipeline.Editor.SelectMany(a => a.sourceFiles).ToArray();
		PackageInfo.All.Clear();
		return root;
	}

	static IGenerator NewGenerator() => new SdkStyleProjectGeneration();

	/// <summary>
	/// The fixture reproduces the Visual Studio Editor package's output with paths relative to the project;
	/// only its version stamp may differ.
	/// </summary>
	static string Comparable(string text, string root = null) => string.Join("\n", text.Replace("\r\n", "\n")
		.Replace(root == null ? "\0" : root + "/", "").Split('\n')
		.Where(line => !line.Contains("<UnityProjectGeneratorVersion>") && !line.Contains("<ProjectTypeGuids>")));

	static string FirstDifference(string expected, string actual)
	{
		var e = expected.Split('\n');
		var a = actual.Split('\n');
		var i = 0;
		while (i < e.Length && i < a.Length && e[i] == a[i])
			i++;
		return $"line {i + 1}:\n  expected: {(i < e.Length ? e[i] : "<end>")}\n  actual:   {(i < a.Length ? a[i] : "<end>")}";
	}

	static void GeneratesTheFixtureProjects()
	{
		var root = NewProject();
		File.WriteAllText(Path.Combine(root, "unity-app.sln"), "");
		NewGenerator().Sync();

		foreach (var name in new[] { "unity-app.slnx", "Assembly-CSharp.csproj", "Assembly-CSharp-Editor.csproj", "Game.Core.csproj" })
		{
			var expected = Comparable(File.ReadAllText(Path.Combine(Fixture, name)));
			var actual = Comparable(File.ReadAllText(Path.Combine(root, name)), root);
			Check(expected == actual, $"{name} differs from the fixture at {FirstDifference(expected, actual)}");
		}
		Check(!File.Exists(Path.Combine(root, "unity-app.sln")), "the .sln next to the .slnx was not removed");
		Check(!Directory.Exists(Path.Combine(root, ".vscode")), "wrote .vscode");
	}

	static void ListsTheVsCodeUnityExtensionsAnalyzers()
	{
		var home = Environment.GetEnvironmentVariable("HOME");
		var extensions = Path.Combine(home, ".vscode", "extensions");
		foreach (var version in new[] { "1.0.5", "1.2.1" })
		{
			var dir = Directory.CreateDirectory(Path.Combine(extensions, $"visualstudiotoolsforunity.vstuc-{version}", "Analyzers"));
			File.WriteAllText(Path.Combine(dir.FullName, "Microsoft.Unity.Analyzers.dll"), "");
		}
		try
		{
			var root = NewProject(new ScriptCompilerOptions());
			NewGenerator().Sync();
			var project = File.ReadAllText(Path.Combine(root, "Assembly-CSharp.csproj"));
			var expected = Path.Combine(extensions, "visualstudiotoolsforunity.vstuc-1.2.1", "Analyzers", "Microsoft.Unity.Analyzers.dll");
			Check(project.Contains($"<Analyzer Include=\"{expected}\" />"), "the extension's analyzer is not listed:\n" + project);
			Check(!project.Contains("vstuc-1.0.5"), "listed an older extension version");
		}
		finally
		{
			Directory.Delete(Path.Combine(home, ".vscode"), true);
		}
	}

	static void PicksTheNewestVsCodeUnityExtensionByVersion()
	{
		string Newest(params string[] versions) =>
			ProjectGeneration.NewestVersion(versions.Select(v => "/ext/visualstudiotoolsforunity.vstuc-" + v));

		Check(Newest("1.9.0", "1.10.0") == "/ext/visualstudiotoolsforunity.vstuc-1.10.0", "1.10.0 must beat 1.9.0");
		Check(Newest("1.2.1", "1.10.0", "1.9.9") == "/ext/visualstudiotoolsforunity.vstuc-1.10.0", "1.10.0 must beat 1.2.1 and 1.9.9");
		Check(Newest("1.2.0-darwin-arm64", "1.1.9") == "/ext/visualstudiotoolsforunity.vstuc-1.2.0-darwin-arm64", "a platform-tagged version");
		Check(Newest("preview", "0.1.0") == "/ext/visualstudiotoolsforunity.vstuc-0.1.0", "a non-version suffix sorts last");
		Check(Newest() == null, "no extension");
	}

	static void KeepsTheUncPrefixWhenCollapsingSeparators()
	{
		string Collapse(string path) => FileUtility.CollapseDoubledWinSeparators(path);
		Check(Collapse(@"\\server\share\dir") == @"\\server\share\dir", "a UNC path");
		Check(Collapse(@"\\server\share\\Game") == @"\\server\share\Game", "doubled separators after the UNC prefix");
		Check(Collapse(@"C:\\Games\\My Game") == @"C:\Games\My Game", "a drive path");
		Check(Collapse(@"\\\\server\share") == @"\\server\share", "four leading separators become a UNC prefix");
		Check(Collapse(@"\\\\\\server\\\share") == @"\\server\share", "longer runs, at the start and inside");
	}

	static void FindsAppImagesInAnyCaseAndSkipsUnreadableFolders()
	{
		var dir = NewScratchFolder();
		foreach (var name in new[] { "OpenIDEA_0.1.59_amd64.AppImage", "openidea.appimage", "notes.txt" })
			File.WriteAllText(Path.Combine(dir, name), "");
		var found = Discovery.AppImages(dir).Select(Path.GetFileName).OrderBy(n => n, StringComparer.Ordinal).ToArray();
		Check(found.SequenceEqual(new[] { "OpenIDEA_0.1.59_amd64.AppImage", "openidea.appimage" }), "found: " + string.Join(", ", found));
		Check(Discovery.AppImages(Path.Combine(dir, "missing")).Length == 0, "a missing folder");

		// Root reads a mode-000 folder anyway, and Windows has no Unix modes.
		if (OperatingSystem.IsWindows() || Environment.IsPrivilegedProcess)
			return;
		var locked = Directory.CreateDirectory(Path.Combine(dir, "locked")).FullName;
		File.SetUnixFileMode(locked, UnixFileMode.None);
		try
		{
			Check(Discovery.AppImages(locked).Length == 0, "an unreadable folder");
		}
		finally
		{
			File.SetUnixFileMode(locked, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
		}
	}

	static void UpdatesOnlyTheAffectedProjectWhenAScriptIsAdded()
	{
		var root = NewProject();
		var generator = NewGenerator();
		generator.Sync();
		var core = Path.Combine(root, "Game.Core.csproj");
		var before = File.GetLastWriteTimeUtc(core);
		File.SetLastWriteTimeUtc(core, before.AddMinutes(-5));
		var stamped = File.GetLastWriteTimeUtc(core);

		Check(!generator.SyncIfNeeded(new[] { "Assets/Textures/Grass.png" }, new string[0]), "synced for a texture");

		var game = CompilationPipeline.Editor[0];
		CompilationPipeline.Editor[0] = new Assembly(game.name, game.outputPath, game.sourceFiles.Append("Assets/Scripts/Enemy.cs").ToArray(),
			game.defines, game.assemblyReferences, game.compiledAssemblyReferences, game.flags, game.compilerOptions, game.rootNamespace);
		Check(generator.SyncIfNeeded(new[] { "Assets/Scripts/Enemy.cs" }, new string[0]), "did not sync for a new script");

		Check(File.ReadAllText(Path.Combine(root, "Assembly-CSharp.csproj")).Contains("<Compile Include=\"Assets/Scripts/Enemy.cs\" />"),
			"the new script is missing from Assembly-CSharp.csproj");
		Check(File.GetLastWriteTimeUtc(core) == stamped, "rewrote Game.Core.csproj");
	}

	static void ListsUnityAnalyzersAndSourceGenerators()
	{
		var analyzer = "/Applications/Unity/Hub/Editor/6000.0.62f1/Unity.app/Contents/Tools/Unity.SourceGenerators/Unity.SourceGenerators.dll";
		var root = NewProject(new ScriptCompilerOptions { RoslynAnalyzerDllPaths = new[] { analyzer }, LanguageVersion = "latest" });
		NewGenerator().Sync();
		var project = File.ReadAllText(Path.Combine(root, "Assembly-CSharp.csproj"));
		Check(project.Contains($"<Analyzer Include=\"{analyzer}\" />"), "no <Analyzer> item:\n" + project);
		Check(project.Contains("<LangVersion>14.0</LangVersion>"), "\"latest\" was not resolved to Unity's C# version");
	}

	static void LeavesPackageScriptsOutUnlessTheirKindIsTicked()
	{
		var root = NewProject();
		PackageInfo.All.Add(new PackageInfo { name = "com.example.tool", assetPath = "Packages/com.example.tool", source = PackageSource.Registry });
		var tool = new Assembly("Example.Tool", "Library/ScriptAssemblies/Example.Tool.dll", new[] { "Packages/com.example.tool/Tool.cs" },
			Defines, new Assembly[0], new string[0], AssemblyFlags.None, new ScriptCompilerOptions(), "");
		CompilationPipeline.Editor = CompilationPipeline.Editor.Append(tool).ToArray();
		var generator = NewGenerator();

		generator.Sync();
		Check(!File.Exists(Path.Combine(root, "Example.Tool.csproj")), "generated a registry package project by default");

		generator.AssemblyNameProvider.ToggleProjectGeneration(ProjectGenerationFlag.Registry);
		try
		{
			generator.Sync();
			Check(File.Exists(Path.Combine(root, "Example.Tool.csproj")), "Registry packages ticked, but no project");
		}
		finally
		{
			generator.AssemblyNameProvider.ToggleProjectGeneration(ProjectGenerationFlag.Registry);
		}
	}

	static void RegistersAndRecognizesInstallations()
	{
		RuntimeHelpers.RunClassConstructor(typeof(OpenIdeaEditor).TypeHandle);
		var editor = CodeEditor.Registered.OfType<OpenIdeaEditor>().SingleOrDefault();
		Check(editor != null, "not registered with CodeEditor");

		var dir = NewScratchFolder();
		string Make(string relative, string content)
		{
			var path = Path.Combine(dir, relative);
			Directory.CreateDirectory(Path.GetDirectoryName(path));
			File.WriteAllText(path, content);
			return path;
		}

		Make("OpenIDEA.app/Contents/MacOS/openidea", "\x7fELF");
		Directory.CreateDirectory(Path.Combine(dir, "Empty.app"));
		var exe = Make("win/openidea.exe", "MZ");
		var linux = Make("usr/bin/openidea", "\x7fELF");
		var command = Make("local/bin/openidea", "#!/bin/sh\nexec app \"$@\"\n");
		var appImage = Make("Applications/OpenIDEA_0.1.59_amd64.AppImage", "\x7fELF");
		var other = Make("Applications/Other.AppImage", "\x7fELF");

		Check(editor.TryGetInstallationForPath(Path.Combine(dir, "OpenIDEA.app"), out var installation) && installation.Name == "OpenIDEA",
			"OpenIDEA.app not recognized");
		Check(editor.TryGetInstallationForPath(Path.Combine(dir, "OpenIDEA.app") + "/", out _), "OpenIDEA.app/ not recognized");
		Check(!editor.TryGetInstallationForPath(Path.Combine(dir, "Empty.app"), out _), "an app without the openidea binary was recognized");
		Check(editor.TryGetInstallationForPath(exe, out _), "openidea.exe not recognized");
		Check(editor.TryGetInstallationForPath(linux, out _), "/usr/bin/openidea not recognized");
		Check(editor.TryGetInstallationForPath(appImage, out _), "the OpenIDEA AppImage not recognized");
		Check(!editor.TryGetInstallationForPath(command, out _), "the 'openidea' shell command was taken for the app");
		Check(!editor.TryGetInstallationForPath(other, out _), "another AppImage was recognized");
		Check(!editor.TryGetInstallationForPath(Path.Combine(dir, "missing.exe"), out _), "a missing file was recognized");

		Check(Launcher.Executable(Path.Combine(dir, "OpenIDEA.app")) == Path.Combine(dir, "OpenIDEA.app", "Contents", "MacOS", "openidea"),
			"the app bundle's binary");
		Check(Launcher.Executable(exe) == exe, "a binary is started as it is");

		NewProject();
		Check(!editor.OpenProject("Assets/Textures/Grass.png", -1, -1), "claimed a texture");
	}

	static void BuildsTheApplicationArguments()
	{
		var project = "/Users/me/My Game";
		Check(Launcher.Arguments(project, "", -1, -1) == "\"/Users/me/My Game\"", "Open C# Project");
		Check(Launcher.Arguments(project, "/Users/me/My Game/Assets/A.cs", 12, 5)
			== "\"/Users/me/My Game\" --file \"/Users/me/My Game/Assets/A.cs\" --line 12 --column 5", "file, line and column");
		Check(Launcher.Arguments(project, "/p/A.cs", -1, -1) == "\"/Users/me/My Game\" --file \"/p/A.cs\"", "unknown position");
		Check(Launcher.Arguments(project, "/p/A.cs", 3, 0) == "\"/Users/me/My Game\" --file \"/p/A.cs\" --line 3", "unknown column");

		Check(Launcher.Quote(@"C:\Games\My Game") == "\"C:\\Games\\My Game\"", "backslashes inside");
		Check(Launcher.Quote(@"C:\Games\") == "\"C:\\Games\\\\\"", "trailing backslash");
		Check(Launcher.Quote("a\"b") == "\"a\\\"b\"", "a quote");
		Check(Launcher.Quote("a\\\"b") == "\"a\\\\\\\"b\"", "a backslash before a quote");
	}

	/// <summary>Unity ignores files without a .meta file in an immutable (git) package.</summary>
	static void EveryPackageAssetHasAMetaFile()
	{
		var missing = new List<string>();
		foreach (var path in Directory.EnumerateFileSystemEntries(PackageRoot, "*", SearchOption.AllDirectories))
		{
			var relative = Path.GetRelativePath(PackageRoot, path);
			// Unity skips hidden names and names ending in '~'.
			if (relative.Split(Path.DirectorySeparatorChar).Any(part => part.StartsWith(".") || part.EndsWith("~")))
				continue;
			if (path.EndsWith(".meta"))
				Check(File.Exists(path[..^5]) || Directory.Exists(path[..^5]), $"{relative} has no asset");
			else if (!File.Exists(path + ".meta"))
				missing.Add(relative);
		}
		Check(missing.Count == 0, "no .meta file: " + string.Join(", ", missing));
	}
}
