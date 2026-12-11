/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

using System;
using UnityEditor;
#if !UNITY_MSBUILD_ENABLED
using UnityEditor.Compilation;
#endif

namespace OpenIdea.Unity.Editor
{
	internal static class UnityInstallation
	{
		public static bool IsMainUnityEditorProcess
		{
			get
			{
				if (AssetDatabase.IsAssetImportWorkerProcess())
					return false;

				if (UnityEditor.MPE.ProcessService.level == UnityEditor.MPE.ProcessLevel.Secondary)
					return false;

				return true;
			}
		}

		private static readonly Lazy<bool> _lazyIsInSafeMode = new Lazy<bool>(() =>
		{
			// internal static extern bool isInSafeMode { get {} }
			var ieu = typeof(EditorUtility);
			var pinfo = ieu.GetProperty("isInSafeMode", System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic);
			if (pinfo == null)
				return false;

			return Convert.ToBoolean(pinfo.GetValue(null));
		});

		public static bool IsInSafeMode => _lazyIsInSafeMode.Value;

#if !UNITY_MSBUILD_ENABLED
		// C# version that "latest" resolves to with the compiler Unity ships for .NET 10
		private static readonly Version _latestLanguageVersion = new Version(14, 0);

		public static Version LatestLanguageVersionSupported(Assembly assembly)
		{
			var languageVersion = assembly?.compilerOptions?.LanguageVersion;

			if (string.Equals(languageVersion, "latest", StringComparison.OrdinalIgnoreCase))
				return _latestLanguageVersion;

			if (Version.TryParse(languageVersion, out var result))
				return result;

			// if parsing fails, we know at least we have support for 8.0
			return new Version(8, 0);
		}
#endif
	}
}
