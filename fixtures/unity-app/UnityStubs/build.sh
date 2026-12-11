#!/bin/sh
# Builds the stand-ins for the Unity install the generated projects reference (UnityStubs/Managed).
set -e
cd "$(dirname "$0")"
dotnet build UnityEngine.CoreModule -nologo -v q
dotnet build UnityEditor.CoreModule -nologo -v q
dotnet build Microsoft.Unity.Analyzers -nologo -v q
