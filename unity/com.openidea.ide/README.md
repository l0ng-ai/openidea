# OpenIDEA Editor for Unity

Unity package `com.openidea.ide`: lists OpenIDEA under **Preferences › External Tools › External Script
Editor**, opens scripts in it, and generates and updates the `.slnx` / `.csproj` files its C# language
server reads. See [Unity](../../docs/en/languages/unity.mdx) for installation and use.

App-owned code is under this repository's Apache-2.0 license. The project generator is adapted from
Unity's Visual Studio Editor package (MIT); see [Third Party Notices](Third%20Party%20Notices.md).

`Tests~` (ignored by Unity) builds the package against a small stub of the UnityEditor API and checks it
with the .NET SDK, without Unity:

```bash
dotnet run --project unity/com.openidea.ide/Tests~
dotnet build unity/com.openidea.ide/Tests~/Unity7
```

The second command compiles the branches for Unity 6.5 and later and for Unity's own MSBuild project
generation, which the checks leave out.
