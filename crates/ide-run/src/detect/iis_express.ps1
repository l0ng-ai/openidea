$ErrorActionPreference = 'Stop'
$project = $env:OPENIDEA_WEB_PROJECT
$port = [uint16]$env:OPENIDEA_IIS_PORT
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$iis = Join-Path $env:ProgramFiles 'IIS Express\iisexpress.exe'
if (!(Test-Path -LiteralPath $iis)) { $iis = Join-Path ${env:ProgramFiles(x86)} 'IIS Express\iisexpress.exe' }
if (!(Test-Path -LiteralPath $iis)) { throw 'Install IIS Express to run this web application.' }
# VS 2022 and newer no longer ship the .NET Framework 4.0-4.5.1 targeting packs.
$versions = @()
if (Select-String -LiteralPath $project -Pattern '<TargetFrameworkVersion>\s*v4\.(0|5)(\.1)?\s*</TargetFrameworkVersion>' -Quiet) {
    $versions = @('-version', '[16.0,17.0)')
}
$vs = & $vswhere -latest -products '*' @versions -requires Microsoft.Component.MSBuild -property installationPath
if (!$vs) { throw 'No compatible Visual Studio installation with MSBuild was found.' }
$build = Join-Path $vs 'MSBuild\Current\Bin\MSBuild.exe'
Write-Output "MSBuild: $build"
$web = Split-Path -Parent $project
$solutionDir = $web
if (!(Get-ChildItem -LiteralPath $web -Filter '*.sln' -File)) {
    $parent = Split-Path -Parent $web
    if ($parent -and (Get-ChildItem -LiteralPath $parent -Filter '*.sln' -File)) { $solutionDir = $parent }
}
& $build $project -restore "-p:SolutionDir=$solutionDir/" -p:RestorePackagesConfig=true -p:Configuration=Debug -nologo -v:minimal
if ($LASTEXITCODE) { exit $LASTEXITCODE }
Write-Output "http://localhost:$port/"
& $iis "/path:$web" "/port:$port" /clr:v4.0
exit $LASTEXITCODE
