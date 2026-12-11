// The part of the Unity API the package uses, so it builds and runs without Unity. Signatures follow
// https://docs.unity3d.com/ScriptReference/; static state lets the tests describe a project.
using System;
using System.Collections.Generic;

namespace UnityEngine
{
	public static class Application
	{
		public static string dataPath = "";
		public static string unityVersion = "6000.0.62f1";
	}

	public static class Debug
	{
		public static readonly List<string> Messages = new List<string>();
		public static void Log(object message) => Messages.Add(message.ToString());
		public static void LogWarning(object message) => Messages.Add(message.ToString());
		public static void LogError(object message) => Messages.Add(message.ToString());
		public static void LogException(Exception exception) => Messages.Add(exception.ToString());
	}

	public class RectOffset
	{
		public RectOffset(int left, int right, int top, int bottom) { }
	}

	public class GUIStyle
	{
		public bool richText { get; set; }
		public RectOffset margin { get; set; }
	}

	public class GUIContent
	{
		public GUIContent(string text, string tooltip) { }
	}

	public struct Rect
	{
		public float width { get; set; }
	}

	public static class GUILayout
	{
		public static void BeginHorizontal() { }
		public static void EndHorizontal() { }
		public static void FlexibleSpace() { }
		public static void Label(string text, GUIStyle style) { }
	}

	public static class GUI
	{
		public static bool Button(Rect position, string text) => false;
	}
}

namespace Unity.Profiling
{
	public struct ProfilerMarker
	{
		public ProfilerMarker(string name) { }
		public IDisposable Auto() => new Scope();

		sealed class Scope : IDisposable
		{
			public void Dispose() { }
		}
	}
}

namespace Unity.CodeEditor
{
	public interface IExternalCodeEditor
	{
		CodeEditor.Installation[] Installations { get; }
		bool TryGetInstallationForPath(string editorPath, out CodeEditor.Installation installation);
		void OnGUI();
		void SyncIfNeeded(string[] addedFiles, string[] deletedFiles, string[] movedFiles, string[] movedFromFiles, string[] importedFiles);
		void SyncAll();
		void Initialize(string editorInstallationPath);
		bool OpenProject(string filePath = "", int line = -1, int column = -1);
	}

	public class CodeEditor
	{
		public struct Installation
		{
			public string Name;
			public string Path;
		}

		public static readonly List<IExternalCodeEditor> Registered = new List<IExternalCodeEditor>();
		public static string CurrentEditorInstallation = "";
		public static void Register(IExternalCodeEditor externalCodeEditor) => Registered.Add(externalCodeEditor);
	}
}

namespace UnityEditor
{
	[AttributeUsage(AttributeTargets.Class)]
	public class InitializeOnLoadAttribute : Attribute { }

	public enum BuildTarget
	{
		StandaloneOSX = 2,
	}

	public enum ApiCompatibilityLevel
	{
		NET_Standard = 6,
	}

	public static class EditorUserBuildSettings
	{
		public static BuildTarget activeBuildTarget = BuildTarget.StandaloneOSX;
	}

	public static class EditorSettings
	{
		public static string[] projectGenerationBuiltinExtensions = { "cs", "uxml", "uss", "shader", "compute", "cginc", "hlsl", "glslinc", "template", "raytrace" };
		public static string[] projectGenerationUserExtensions = Array.Empty<string>();
		public static string projectGenerationRootNamespace = "";
	}

	public static class EditorPrefs
	{
		static readonly Dictionary<string, int> s_Ints = new Dictionary<string, int>();
		public static int GetInt(string key, int defaultValue) => s_Ints.TryGetValue(key, out var value) ? value : defaultValue;
		public static void SetInt(string key, int value) => s_Ints[key] = value;
	}

	public static class AssetDatabase
	{
		public static string[] AllAssetPaths = Array.Empty<string>();
		public static string[] GetAllAssetPaths() => AllAssetPaths;
		public static bool IsAssetImportWorkerProcess() => false;
	}

	public class AssetPostprocessor { }

	public static class FileUtil
	{
		public static string PathToAbsolutePath(string path) => System.IO.Path.GetFullPath(path);
	}

	public static class TypeCache
	{
		public static IList<Type> GetTypesDerivedFrom<T>() => Array.Empty<Type>();
	}

	public static class EditorUtility { }

	public static class EditorGUI
	{
		public static int indentLevel { get; set; }
		public static UnityEngine.Rect IndentedRect(UnityEngine.Rect source) => source;
	}

	public static class EditorGUILayout
	{
		public static void LabelField(string label) { }
		public static bool Toggle(UnityEngine.GUIContent label, bool value) => value;
		public static UnityEngine.Rect GetControlRect() => default;
	}
}

namespace UnityEditor.MPE
{
	public enum ProcessLevel
	{
		Main = 1,
		Secondary = 2,
	}

	public static class ProcessService
	{
		public static ProcessLevel level => ProcessLevel.Main;
	}
}

namespace UnityEditor.PackageManager
{
	public enum PackageSource
	{
		Unknown,
		BuiltIn,
		Registry,
		Embedded,
		Local,
		LocalTarball,
		Git,
	}

	public sealed class PackageInfo
	{
		public static readonly List<PackageInfo> All = new List<PackageInfo>();

		public string name { get; set; }
		public string version { get; set; }
		public string assetPath { get; set; }
		public string resolvedPath { get; set; }
		public PackageSource source { get; set; }

		public static PackageInfo FindForAssetPath(string assetPath) =>
			All.Find(p => assetPath.Equals(p.assetPath, StringComparison.OrdinalIgnoreCase)
				|| assetPath.StartsWith(p.assetPath + "/", StringComparison.OrdinalIgnoreCase));

		public static PackageInfo FindForAssembly(System.Reflection.Assembly assembly) => null;
	}
}

namespace UnityEditor.Compilation
{
	public enum AssembliesType
	{
		Editor = 0,
		Player = 1,
		PlayerWithoutTestAssemblies = 2,
	}

	[Flags]
	public enum AssemblyFlags
	{
		None = 0,
		EditorAssembly = 1,
	}

	public class ScriptCompilerOptions
	{
		public bool AllowUnsafeCode { get; set; }
		public ApiCompatibilityLevel ApiCompatibilityLevel { get; set; } = ApiCompatibilityLevel.NET_Standard;
		public string LanguageVersion { get; set; } = "9.0";
		public string[] ResponseFiles { get; set; } = Array.Empty<string>();
		public string[] RoslynAnalyzerDllPaths { get; set; } = Array.Empty<string>();
		public string RoslynAnalyzerRulesetPath { get; set; } = "";
		public string[] RoslynAdditionalFilePaths { get; set; } = Array.Empty<string>();
		public string AnalyzerConfigPath { get; set; } = "";
	}

	public class Assembly
	{
		public Assembly(string name, string outputPath, string[] sourceFiles, string[] defines, Assembly[] assemblyReferences,
			string[] compiledAssemblyReferences, AssemblyFlags flags, ScriptCompilerOptions compilerOptions, string rootNamespace)
		{
			this.name = name;
			this.outputPath = outputPath;
			this.sourceFiles = sourceFiles;
			this.defines = defines;
			this.assemblyReferences = assemblyReferences;
			this.compiledAssemblyReferences = compiledAssemblyReferences;
			this.flags = flags;
			this.compilerOptions = compilerOptions;
			this.rootNamespace = rootNamespace;
		}

		public string name { get; }
		public string outputPath { get; }
		public string[] sourceFiles { get; }
		public string[] defines { get; }
		public Assembly[] assemblyReferences { get; }
		public string[] compiledAssemblyReferences { get; }
		public AssemblyFlags flags { get; }
		public ScriptCompilerOptions compilerOptions { get; }
		public string rootNamespace { get; }
	}

	public class ResponseFileData
	{
		public string[] Defines = Array.Empty<string>();
		public string[] FullPathReferences = Array.Empty<string>();
		public string[] Errors = Array.Empty<string>();
		public string[] OtherArguments = Array.Empty<string>();
		public bool Unsafe;
	}

	public static class CompilationPipeline
	{
		public static Assembly[] Editor = Array.Empty<Assembly>();
		public static Assembly[] Player = Array.Empty<Assembly>();

		public static Assembly[] GetAssemblies(AssembliesType assembliesType) =>
			assembliesType == AssembliesType.Editor ? Editor : Player;

		/// <summary>The assembly a script (or a non-script asset with the script extension added) compiles into.</summary>
		public static string GetAssemblyNameFromScriptPath(string sourceFilePath)
		{
			foreach (var assembly in Editor)
				foreach (var file in assembly.sourceFiles)
					if (System.IO.Path.GetDirectoryName(file) == System.IO.Path.GetDirectoryName(sourceFilePath))
						return assembly.name + ".dll";
			return null;
		}

		public static ResponseFileData ParseResponseFile(string relativePath, string projectDirectory, string[] systemReferenceDirectories) =>
			new ResponseFileData();

		public static string[] GetSystemAssemblyDirectories(ApiCompatibilityLevel apiCompatibilityLevel) => Array.Empty<string>();
	}
}
