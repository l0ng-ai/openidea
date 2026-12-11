/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Unity Technologies.
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
using System;
using System.IO;
using UnityEngine;

namespace OpenIdea.Unity.Editor
{
	internal static class FileUtility
	{
		public const char WinSeparator = '\\';
		public const char UnixSeparator = '/';

		public static string GetAbsolutePath(string path)
		{
#if UNITY_6000_5_OR_NEWER
			return UnityEditor.FileUtil
				.PathToAbsolutePath(path)
				.NormalizePathSeparators();
#else
			return Path.GetFullPath(path);
#endif
		}

		public static string GetAssetFullPath(string asset)
		{
			var basePath = GetAbsolutePath(Path.Combine(Application.dataPath, ".."));
			return GetAbsolutePath(Path.Combine(basePath, NormalizePathSeparators(asset)));
		}

		public static string NormalizePathSeparators(this string path)
		{
			if (string.IsNullOrEmpty(path))
				return path;

			if (Path.DirectorySeparatorChar == WinSeparator)
				path = path.Replace(UnixSeparator, WinSeparator);
			if (Path.DirectorySeparatorChar == UnixSeparator)
				path = path.Replace(WinSeparator, UnixSeparator);

			return CollapseDoubledWinSeparators(path);
		}

		/// <summary>
		/// Collapses every run of backslashes to one, except that a path starting with two or more keeps
		/// <c>\\</c> as its UNC prefix.
		/// </summary>
		internal static string CollapseDoubledWinSeparators(string path)
		{
			var doubled = string.Concat(WinSeparator, WinSeparator);
			var unc = path.StartsWith(doubled, StringComparison.Ordinal);
			while (path.Contains(doubled))
				path = path.Replace(doubled, WinSeparator.ToString());
			return unc ? WinSeparator + path : path;
		}

		public static string NormalizeWindowsToUnix(this string path)
		{
			if (string.IsNullOrEmpty(path))
				return path;

			return path.Replace(WinSeparator, UnixSeparator);
		}

		internal static bool IsFileInProjectRootDirectory(string fileName)
		{
			var relative = MakeRelativeToProjectPath(fileName);
			if (string.IsNullOrEmpty(relative))
				return false;

			return relative == Path.GetFileName(relative);
		}

		internal static bool IsMSBuildGeneratedProject(string path)
		{
			return !string.IsNullOrEmpty(path) && path.EndsWith(".gen.csproj", StringComparison.OrdinalIgnoreCase);
		}

		public static string MakeAbsolutePath(this string path)
		{
			if (string.IsNullOrEmpty(path)) { return string.Empty; }
			return Path.IsPathRooted(path) ? path : GetAbsolutePath(path);
		}
		
		// returns null if outside of the project scope
		internal static string MakeRelativeToProjectPath(string fileName)
		{
			var basePath = GetAbsolutePath(Path.Combine(Application.dataPath, ".."));
			fileName = NormalizePathSeparators(fileName);

			if (!Path.IsPathRooted(fileName))
				fileName = Path.Combine(basePath, fileName);

			if (!fileName.StartsWith(basePath, StringComparison.OrdinalIgnoreCase))
				return null;

			return fileName
				.Substring(basePath.Length)
				.Trim(Path.DirectorySeparatorChar);
		}

		internal static void SafeDelete(string file)
		{
			try
			{
				if (File.Exists(file))
					File.Delete(file);
			}
			catch (IOException)
			{
				// ignore
			}
		}
	}
}
