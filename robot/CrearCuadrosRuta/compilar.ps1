# Compila CrearCuadrosRuta.exe (x64, .NET Framework 4.8) con el csc del sistema. Correr en el servidor, en esta carpeta.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if (-not (Test-Path .\Interop.SAPbobsCOM.dll)) {
    $origen = Get-ChildItem C:\Servicios, C:\Slim4 -Recurse -Filter Interop.SAPbobsCOM.dll -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $origen) { throw 'No encuentro Interop.SAPbobsCOM.dll (cópiala junto a Program.cs)' }
    Copy-Item $origen.FullName .\Interop.SAPbobsCOM.dll
}
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /target:exe /platform:x64 /optimize+ /utf8output /codepage:65001 /out:CrearCuadrosRuta.exe /r:Interop.SAPbobsCOM.dll /r:System.Web.Extensions.dll Program.cs
if ($LASTEXITCODE -ne 0) { throw "csc terminó con código $LASTEXITCODE" }
Get-Item .\CrearCuadrosRuta.exe | ForEach-Object { "{0}  {1} bytes  {2}" -f $_.Name, $_.Length, $_.LastWriteTime }
