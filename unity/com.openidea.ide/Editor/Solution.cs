/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
#if !UNITY_MSBUILD_ENABLED
namespace OpenIdea.Unity.Editor
{
	internal class Solution
	{
		public SolutionProjectEntry[] Projects { get; set; }
		public SolutionProperties[] Properties { get; set; }
	}
}
#endif
