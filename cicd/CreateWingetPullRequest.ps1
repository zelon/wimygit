
param(
    [Parameter(Mandatory)]
    [string]$packageIdentifier,

    [Parameter(Mandatory)]
    [string]$newVersion,

    [Parameter(Mandatory)]
    [string]$newDownloadUrl,

    [string]$method,

    [string]$token
)

if (-not $method) {
    $method = "dry-run"
}
if ($method.ToLower() -eq "submit") {
    $method = "Submit"
}

Write-Host "PackageIdentifier: $packageIdentifier"
Write-Host "NewVersion       : $newVersion"
Write-Host "DownloadUrl      : $newDownloadUrl"
Write-Host "Method           : $method"

# download winget-create if not exists
$exeFilename = "wingetcreate.exe"
if (-not (Test-Path $exeFilename)) {
    $repo = "microsoft/winget-create"
    $latestUrl = "https://api.github.com/repos/$repo/releases/latest"
    $releaseContent = Invoke-RestMethod -Uri $latestUrl -Method Get
    $asset = $releaseContent.assets | Where-Object { $_.name -eq $exeFilename }
    if (-not $asset) {
        Write-Error "Cannot download wingetcreate.exe"
        exit 1
    }

    $url = $asset.browser_download_url
    Write-Host "Starting Download $exeFilename from $url"
    Invoke-WebRequest -Uri $url -OutFile $exeFilename
}

# using wingetcreate.exe, update version
Write-Host Starting wingetcreate.exe...
$tokenArgs = if ($token) { @("--token", $token) } else { @() }
$outDir = "winget-manifests"
Remove-Item $outDir -Recurse -Force -ErrorAction SilentlyContinue
.\wingetcreate.exe update --urls $newDownloadUrl --version $newVersion --out $outDir @tokenArgs $packageIdentifier
if ($LASTEXITCODE -ne 0) {
    Write-Error "wingetcreate update failed (exit code $LASTEXITCODE)"
    exit 1
}

# RelativeFilePath must match PortableCommandAlias exactly, including case.
# (e.g. WimyGitN.exe vs wimygitn breaks portable install: "Hash not found for hardlink target")
$installerManifest = Get-ChildItem $outDir -Recurse -Filter "$packageIdentifier.installer.yaml" | Select-Object -First 1
if (-not $installerManifest) {
    Write-Error "Installer manifest not found in $outDir"
    exit 1
}
# Read and write as UTF-8 without BOM explicitly; Windows PowerShell 5.1 defaults to ANSI.
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
$content = [System.IO.File]::ReadAllText($installerManifest.FullName, $utf8NoBom)
$aliasMatch = [regex]::Match($content, 'PortableCommandAlias:\s*[''"]?([^\s''"]+)[''"]?')
if (-not $aliasMatch.Success) {
    Write-Error "PortableCommandAlias not found in $($installerManifest.Name)"
    exit 1
}
# Strip a trailing .exe so the replacement below does not produce "xxx.exe.exe"
$alias = $aliasMatch.Groups[1].Value -replace '\.exe$', ''
$content = $content -replace 'RelativeFilePath:\s*\S+', "RelativeFilePath: $alias.exe"
[System.IO.File]::WriteAllText($installerManifest.FullName, $content, $utf8NoBom)
Write-Host $content

if ($method -eq "submit") {
    .\wingetcreate.exe submit @tokenArgs $installerManifest.DirectoryName
    if ($LASTEXITCODE -ne 0) {
        Write-Error "wingetcreate submit failed (exit code $LASTEXITCODE)"
        exit 1
    }
}

if ($method -eq "dry-run") {
    Write-Host "-----------------------------------------------------------------"
    Write-Host "| If you want to submit PullRequest, run with 'submit' argument |"
    Write-Host "-----------------------------------------------------------------"
}
