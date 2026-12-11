using System.Linq;
using Unity.CodeEditor;
using UnityEditor;
using UnityEngine;

namespace OpenIdea.Unity.Editor
{
	/// <summary>Lists OpenIDEA under External Script Editor, opens files in it and keeps the C# project files up to date.</summary>
	[InitializeOnLoad]
	internal class OpenIdeaEditor : IExternalCodeEditor
	{
#if !UNITY_MSBUILD_ENABLED
		static IGenerator s_Generator;
		static IGenerator Generator => s_Generator ?? (s_Generator = new SdkStyleProjectGeneration());
#endif

		// OnGUI runs for every repaint and input event.
		static GUIStyle s_StatusStyle;
		static GUIStyle StatusStyle => s_StatusStyle ?? (s_StatusStyle = new GUIStyle { richText = true, margin = new RectOffset(0, 4, 0, 0) });

		static OpenIdeaEditor()
		{
			if (!UnityInstallation.IsMainUnityEditorProcess)
				return;

			CodeEditor.Register(new OpenIdeaEditor());
		}

		internal static string PackageVersion()
		{
			return UnityEditor.PackageManager.PackageInfo.FindForAssembly(typeof(OpenIdeaEditor).Assembly)?.version ?? "0.0.0";
		}

		public CodeEditor.Installation[] Installations => Discovery.Installations();

		public bool TryGetInstallationForPath(string editorPath, out CodeEditor.Installation installation)
		{
			installation = default;
			if (!Discovery.IsOpenIdea(editorPath))
				return false;

			installation = new CodeEditor.Installation { Name = Discovery.DisplayName, Path = editorPath };
			return true;
		}

		// Nothing to prepare: OpenProject reads CodeEditor.CurrentEditorInstallation, which is this path,
		// on every call, so a change in Preferences takes effect without another Initialize.
		public void Initialize(string editorInstallationPath)
		{
		}

		public void OnGUI()
		{
			GUILayout.BeginHorizontal();
			GUILayout.FlexibleSpace();
			GUILayout.Label($"<size=10><color=grey>OpenIDEA Editor v{PackageVersion()} enabled</color></size>", StatusStyle);
			GUILayout.EndHorizontal();

#if UNITY_MSBUILD_ENABLED
			EditorGUILayout.LabelField("Project generation is handled by Unity's MSBuild pipeline.");
#else
			EditorGUILayout.LabelField("Generate .csproj files for:");
			EditorGUI.indentLevel++;
			SettingsButton(ProjectGenerationFlag.Embedded, "Embedded packages", "");
			SettingsButton(ProjectGenerationFlag.Local, "Local packages", "");
			SettingsButton(ProjectGenerationFlag.Registry, "Registry packages", "");
			SettingsButton(ProjectGenerationFlag.Git, "Git packages", "");
			SettingsButton(ProjectGenerationFlag.BuiltIn, "Built-in packages", "");
			SettingsButton(ProjectGenerationFlag.LocalTarBall, "Local tarball", "");
			SettingsButton(ProjectGenerationFlag.Unknown, "Packages from unknown sources", "");
			SettingsButton(ProjectGenerationFlag.PlayerAssemblies, "Player projects", "For each player project generate an additional csproj with the name 'project-player.csproj'");

			var rect = EditorGUI.IndentedRect(EditorGUILayout.GetControlRect());
			rect.width = 252;
			if (GUI.Button(rect, "Regenerate project files"))
				Generator.Sync();
			EditorGUI.indentLevel--;
#endif
		}

#if !UNITY_MSBUILD_ENABLED
		static void SettingsButton(ProjectGenerationFlag preference, string guiMessage, string toolTip)
		{
			var provider = Generator.AssemblyNameProvider;
			var prevValue = provider.ProjectGenerationFlag.HasFlag(preference);
			var newValue = EditorGUILayout.Toggle(new GUIContent(guiMessage, toolTip), prevValue);
			if (newValue != prevValue)
				provider.ToggleProjectGeneration(preference);
		}
#endif

		public void SyncIfNeeded(string[] addedFiles, string[] deletedFiles, string[] movedFiles, string[] movedFromFiles, string[] importedFiles)
		{
#if !UNITY_MSBUILD_ENABLED
			Generator.SyncIfNeeded(addedFiles.Union(deletedFiles).Union(movedFiles).Union(movedFromFiles), importedFiles);
#endif
		}

		public void SyncAll()
		{
#if !UNITY_MSBUILD_ENABLED
			Generator.Sync();
#endif
		}

		public bool OpenProject(string path, int line, int column)
		{
			var projectDirectory = FileUtility.GetAbsolutePath(System.IO.Path.GetDirectoryName(Application.dataPath));
#if !UNITY_MSBUILD_ENABLED
			// Unity opens other files (textures, scenes) with their default application.
			if (!string.IsNullOrEmpty(path) && !Generator.IsSupportedFile(path))
				return false;
			if (!Generator.HasSolutionBeenGenerated())
				Generator.Sync();
#else
			if (!string.IsNullOrEmpty(path) && !IsScriptOrProjectFile(path))
				return false;
#endif
			return Launcher.Open(CodeEditor.CurrentEditorInstallation, projectDirectory, path, line, column);
		}

#if UNITY_MSBUILD_ENABLED
		static bool IsScriptOrProjectFile(string path)
		{
			var extension = System.IO.Path.GetExtension(path).TrimStart('.');
			return extension.Equals("dll", System.StringComparison.OrdinalIgnoreCase)
				|| extension.Equals("asmdef", System.StringComparison.OrdinalIgnoreCase)
				|| extension.Equals("additionalfile", System.StringComparison.OrdinalIgnoreCase)
				|| EditorSettings.projectGenerationBuiltinExtensions.Contains(extension, System.StringComparer.OrdinalIgnoreCase)
				|| EditorSettings.projectGenerationUserExtensions.Contains(extension, System.StringComparer.OrdinalIgnoreCase);
		}
#endif
	}
}
