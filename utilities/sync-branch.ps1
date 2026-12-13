<#
.SYNOPSIS
Sync a git branch into this repo by downloading it as a zip.

.DESCRIPTION
Does not use git clone or git fetch. Downloads the branch archive (or uses
a zip you already have), unzips it, and copies changed files into the local
repository that contains this script.

Tracked files that are missing from the branch are listed first. Nothing is
deleted until you confirm. After the copy (and any confirmed deletes), the
script commits those paths.

Pass -Url for a GitHub, GitLab, Azure DevOps, Bitbucket, or direct .zip
link, or pass -Zip for a file already on disk. Private downloads use -Token
or the GIT_SYNC_TOKEN environment variable. The token is sent as a header
and is not printed.

.EXAMPLE
.\utilities\sync-branch.ps1 -Url https://github.com/org/one-ngo -Branch develop

.EXAMPLE
.\utilities\sync-branch.ps1 -Zip C:\Users\ssarkar392\app\one-ngo-develop.zip -Branch develop -DryRun

.EXAMPLE
.\utilities\sync-branch.ps1 -Url https://dev.azure.com/org/project/_git/one-ngo -Branch develop -Token $env:GIT_SYNC_TOKEN
#>
[CmdletBinding()]
param(
    [string] $Url="https://github.com/souvik-sarkar-98/one-ngo",
    [string] $Zip,
    [string] $Branch="develop",
    [string] $Token,
    [switch] $DryRun,
    [switch] $Force,
    [switch] $Yes,
    [switch] $NoCommit,
    [switch] $Help
)

$ErrorActionPreference = "Stop"
if ($Help) {
    Get-Help -Name $PSCommandPath -Full | Out-Host
    exit 0
}
if ($Url -and $Zip) { throw "Pass only one of -Url or -Zip." }
if (-not $Url -and -not $Zip) { throw "Pass -Url or -Zip. Use -Help for usage." }
if ([string]::IsNullOrWhiteSpace($Branch)) { throw "Pass -Branch (the branch the zip was exported from)." }
if ([string]::IsNullOrWhiteSpace($Token)) { $Token = [string] $env:GIT_SYNC_TOKEN }

$WorkspaceRoot = [System.IO.Path]::GetFullPath($PSScriptRoot)
while ($WorkspaceRoot) {
    if (Test-Path -LiteralPath (Join-Path $WorkspaceRoot ".git")) { break }
    $parent = [System.IO.Path]::GetDirectoryName($WorkspaceRoot)
    if (-not $parent -or $parent -eq $WorkspaceRoot) {
        throw "No git repository above $PSScriptRoot"
    }
    $WorkspaceRoot = $parent
}

function To-Posix([string] $Path) {
    return ([string] $Path).Replace("\", "/")
}

function Get-SafeShipPath([string] $Path) {
    $n = (To-Posix $Path).Trim().TrimStart("/")
    if (-not $n) { return "" }
    if ([System.IO.Path]::IsPathRooted($n) -or $n -match "^[a-zA-Z]:") { return "" }
    $parts = $n.Split("/")
    foreach ($seg in $parts) {
        if (-not $seg -or $seg -eq "." -or $seg -eq "..") { return "" }
    }
    return ($parts -join "/")
}

function Get-RelativePath([string] $Root, [string] $Absolute) {
    $rootFull = [System.IO.Path]::GetFullPath($Root).TrimEnd("\")
    $absFull = [System.IO.Path]::GetFullPath($Absolute)
    if ($absFull.Equals($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) { return "" }
    $prefix = $rootFull + "\"
    if (-not $absFull.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) { return "" }
    return (To-Posix $absFull.Substring($prefix.Length))
}

function Invoke-GitRaw([string] $Repo, [string[]] $GitArgs) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = "git"
    $quoted = @($GitArgs | ForEach-Object { if ($_ -match '\s') { '"{0}"' -f $_.Replace('"', '\"') } else { $_ } })
    $psi.Arguments = $quoted -join " "
    $psi.WorkingDirectory = $Repo
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $psi.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)
    $psi.EnvironmentVariables["GIT_TERMINAL_PROMPT"] = "0"
    $proc = [System.Diagnostics.Process]::Start($psi)
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    $proc.WaitForExit()
    $stdout = $outTask.GetAwaiter().GetResult()
    $stderr = $errTask.GetAwaiter().GetResult()
    $proc.WaitForExit()
    return @{ Code = $proc.ExitCode; Out = $stdout; Err = $stderr }
}

function Test-ConsoleInteractive {
    try {
        if ([Console]::IsInputRedirected) { return $false }
    }
    catch { return $true }
    return $true
}

function Read-YesNo([string] $Prompt) {
    while ($true) {
        $answer = Read-Host $Prompt
        if ($answer -match '^(y|yes)$') { return $true }
        if ([string]::IsNullOrWhiteSpace($answer) -or $answer -match '^(n|no)$') { return $false }
        Write-Host "Answer y or n."
    }
}

function Get-BranchZipUrl([string] $RepoUrl, [string] $BranchName) {
    $u = $RepoUrl.Trim()
    if ($u -match '^(?i)https?://.+\.zip($|\?)') { return $u }
    $u = $u.TrimEnd("/") -replace '\.git$', ''
    $branchEnc = [uri]::EscapeDataString($BranchName)
    if ($u -match '^(?i)https?://github\.com/([^/]+)/([^/]+)') {
        return "https://github.com/$($Matches[1])/$($Matches[2])/archive/refs/heads/$branchEnc.zip"
    }
    if ($u -match '^(?i)https?://gitlab\.com/(.+)/([^/]+)$') {
        $repoName = $Matches[2]
        return "https://gitlab.com/$($Matches[1])/$repoName/-/archive/$branchEnc/$repoName-$branchEnc.zip"
    }
    if ($u -match '^(?i)https?://dev\.azure\.com/([^/]+)/([^/]+)/_git/([^/]+)') {
        $org = $Matches[1]
        $project = [uri]::EscapeDataString($Matches[2])
        $repoName = [uri]::EscapeDataString($Matches[3])
        return "https://dev.azure.com/$org/$project/_apis/git/repositories/$repoName/items?scopePath=/&versionDescriptor.version=$branchEnc&versionDescriptor.versionType=branch&`$format=zip&api-version=7.1"
    }
    if ($u -match '^(?i)https?://([^/]+\.visualstudio\.com)/([^/]+)/_git/([^/]+)') {
        $hostName = $Matches[1]
        $project = [uri]::EscapeDataString($Matches[2])
        $repoName = [uri]::EscapeDataString($Matches[3])
        return "https://$hostName/$project/_apis/git/repositories/$repoName/items?scopePath=/&versionDescriptor.version=$branchEnc&versionDescriptor.versionType=branch&`$format=zip&api-version=7.1"
    }
    if ($u -match '^(?i)https?://bitbucket\.org/([^/]+)/([^/]+)') {
        return "https://bitbucket.org/$($Matches[1])/$($Matches[2])/get/$branchEnc.zip"
    }
    throw "Cannot build a branch zip URL from '$RepoUrl'. Pass a GitHub, GitLab, Azure DevOps, Bitbucket, or direct .zip URL."
}

function Save-BranchZip([string] $ZipUrl, [string] $Destination, [string] $AuthToken) {
    $headers = @{ "User-Agent" = "one-console-sync-branch" }
    if (-not [string]::IsNullOrWhiteSpace($AuthToken)) {
        if ($ZipUrl -match '(?i)dev\.azure\.com|\.visualstudio\.com') {
            $pair = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(":" + $AuthToken))
            $headers["Authorization"] = "Basic $pair"
        }
        else {
            $headers["Authorization"] = "Bearer $AuthToken"
        }
    }
    $prev = $ProgressPreference
    $ProgressPreference = "SilentlyContinue"
    try {
        Invoke-WebRequest -Uri $ZipUrl -OutFile $Destination -Headers $headers -UseBasicParsing
    }
    finally {
        $ProgressPreference = $prev
    }
}

function Expand-ZipSafe([string] $ZipPath, [string] $Destination) {
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $destFull = [System.IO.Path]::GetFullPath($Destination)
    New-Item -ItemType Directory -Path $destFull -Force | Out-Null
    $prefix = $destFull.TrimEnd("\") + "\"
    $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        foreach ($entry in $archive.Entries) {
            $name = ($entry.FullName -replace '\\', '/').Trim('/')
            if (-not $name) { continue }
            $safe = Get-SafeShipPath $name
            if (-not $safe) { throw "Zip entry is not a safe relative path: $($entry.FullName)" }
            $target = [System.IO.Path]::GetFullPath((Join-Path $destFull ($safe.Replace('/', '\'))))
            if (-not $target.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                throw "Zip entry escapes the extract folder: $($entry.FullName)"
            }
            $isDir = $entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('\') -or [string]::IsNullOrEmpty($entry.Name)
            if ($isDir) {
                New-Item -ItemType Directory -Path $target -Force | Out-Null
                continue
            }
            $parent = Split-Path $target -Parent
            if (-not (Test-Path -LiteralPath $parent)) {
                New-Item -ItemType Directory -Path $parent -Force | Out-Null
            }
            [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
        }
    }
    finally {
        $archive.Dispose()
    }
}

function Get-ArchiveRoot([string] $Extracted) {
    $dirs = @(Get-ChildItem -LiteralPath $Extracted -Force -Directory | Where-Object { $_.Name -ne "__MACOSX" })
    $files = @(Get-ChildItem -LiteralPath $Extracted -Force -File)
    if ($files.Count -eq 0 -and $dirs.Count -eq 1) { return $dirs[0].FullName }
    return $Extracted
}

function Get-TreeFiles([string] $Root) {
    $list = New-Object System.Collections.Generic.List[string]
    $stack = New-Object System.Collections.Generic.Stack[string]
    $stack.Push($Root)
    while ($stack.Count -gt 0) {
        $dir = $stack.Pop()
        foreach ($item in @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue)) {
            if ($item.Name -eq "__MACOSX" -or $item.Name -eq ".DS_Store") { continue }
            if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { continue }
            if ($item.PSIsContainer) { $stack.Push($item.FullName) }
            else { $list.Add($item.FullName) }
        }
    }
    return $list
}

function Test-ParentReparsePoint([string] $RootFull, [string] $Absolute) {
    $current = $RootFull
    $relative = $Absolute.Substring($RootFull.Length).TrimStart("\")
    $segments = @($relative.Split("\") | Where-Object { $_ })
    if ($segments.Count -lt 2) { return $false }
    for ($i = 0; $i -lt ($segments.Count - 1); $i++) {
        $current = Join-Path $current $segments[$i]
        if (-not (Test-Path -LiteralPath $current)) { return $false }
        $item = Get-Item -LiteralPath $current -Force
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return $true }
    }
    return $false
}

function Remove-EmptyParents([string] $FileAbs, [string] $StopAbs) {
    $dir = Split-Path $FileAbs -Parent
    $stop = [System.IO.Path]::GetFullPath($StopAbs)
    while ($dir -and ([System.IO.Path]::GetFullPath($dir) -ne $stop)) {
        if (-not (Test-Path -LiteralPath $dir)) { break }
        $children = @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue)
        if ($children.Count -gt 0) { break }
        Remove-Item -LiteralPath $dir -Force
        $dir = Split-Path $dir -Parent
    }
}

if (-not ("SyncBranchHash" -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Security.Cryptography;
public static class SyncBranchHash {
    public static string FileHash(string path) {
        byte[] bytes = File.ReadAllBytes(path);
        bool binary = false;
        for (int i = 0; i < bytes.Length; i++) {
            if (bytes[i] == 0) { binary = true; break; }
        }
        if (!binary) {
            int count = 0;
            for (int i = 0; i < bytes.Length; i++) {
                if (bytes[i] != 13) count++;
            }
            byte[] stripped = new byte[count];
            int j = 0;
            for (int i = 0; i < bytes.Length; i++) {
                if (bytes[i] != 13) stripped[j++] = bytes[i];
            }
            bytes = stripped;
        }
        using (SHA256 sha = SHA256.Create()) {
            return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
        }
    }
}
"@
}

$runStamp = "{0:yyyyMMdd}T{0:HHmmss}{1:000}" -f (Get-Date), (Get-Date).Millisecond
$branchLabel = ($Branch -replace '[^\w.\-]+', '_')
$workDir = Join-Path $WorkspaceRoot (".data\sync\sync_${branchLabel}_$runStamp")
$extractDir = Join-Path $workDir "extract"
$downloadedHere = $false

Write-Host "Workspace: $WorkspaceRoot"
Write-Host "Branch: $Branch"

$status = Invoke-GitRaw $WorkspaceRoot @("-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall")
if ($status.Code -ne 0) {
    throw ("git status failed: " + ("$($status.Err) $($status.Out)").Trim())
}
$dirty = @($status.Out.Split([char]0) | Where-Object { $_.Length -gt 0 })
if ($dirty.Count -and -not $DryRun -and -not $Force) {
    Write-Host "The local repo has $($dirty.Count) uncommitted path(s). Syncing overwrites files that differ from the branch zip."
    $shown = @($dirty | Select-Object -First 20)
    foreach ($row in $shown) { Write-Host ("  " + $row) }
    if ($dirty.Count -gt $shown.Count) { Write-Host "  ... and $($dirty.Count - $shown.Count) more" }
    $continue = $false
    if ($Yes) { $continue = $true }
    elseif (Test-ConsoleInteractive) { $continue = Read-YesNo "Continue and overwrite those files? [y/N]" }
    else { throw "Working tree is not clean. Re-run with -Force to continue without a prompt." }
    if (-not $continue) {
        Write-Host "Sync cancelled. No files were changed."
        exit 0
    }
}

New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
try {
    if ($Zip) {
        if (-not (Test-Path -LiteralPath $Zip -PathType Leaf)) { throw "Zip not found: $Zip" }
        $zipPath = (Get-Item -LiteralPath $Zip).FullName
        Write-Host "Using zip: $zipPath"
    }
    else {
        $zipUrl = Get-BranchZipUrl $Url $Branch
        $zipPath = Join-Path $workDir "branch.zip"
        Write-Host "Downloading $zipUrl"
        Save-BranchZip $zipUrl $zipPath $Token
        $downloadedHere = $true
        Write-Host "Downloaded: $zipPath"
    }

    Write-Host "Unzipping..."
    Expand-ZipSafe $zipPath $extractDir
    $archiveRoot = Get-ArchiveRoot $extractDir
    Write-Host "Archive root: $archiveRoot"

    $incoming = @{}
    foreach ($abs in @(Get-TreeFiles $archiveRoot)) {
        $rel = Get-SafeShipPath (Get-RelativePath $archiveRoot $abs)
        if (-not $rel) { continue }
        if ($rel -eq ".git" -or $rel.StartsWith(".git/")) { continue }
        $incoming[$rel] = $abs
    }
    if ($incoming.Count -eq 0) { throw "The zip has no files to sync." }

    $listed = Invoke-GitRaw $WorkspaceRoot @("-c", "core.quotepath=false", "ls-files", "-z")
    if ($listed.Code -ne 0) {
        throw ("git ls-files failed: " + ("$($listed.Err) $($listed.Out)").Trim())
    }
    $tracked = @($listed.Out.Split([char]0) | Where-Object { $_.Length -gt 0 } | ForEach-Object { Get-SafeShipPath $_ } | Where-Object { $_ })

    $removed = New-Object System.Collections.Generic.List[string]
    foreach ($rel in $tracked) {
        if (-not $incoming.ContainsKey($rel)) { $removed.Add($rel) }
    }

    Write-Host "Comparing $($incoming.Count) archive file(s) with the local repo..."
    $toCopy = New-Object System.Collections.Generic.List[string]
    $compared = 0
    foreach ($rel in @($incoming.Keys | Sort-Object)) {
        $compared++
        if (($compared % 400) -eq 0) { Write-Host "  compared $compared / $($incoming.Count)" }
        $localAbs = Join-Path $WorkspaceRoot ($rel.Replace("/", "\"))
        if (-not (Test-Path -LiteralPath $localAbs -PathType Leaf)) {
            $toCopy.Add($rel)
            continue
        }
        $localHash = [SyncBranchHash]::FileHash($localAbs)
        $remoteHash = [SyncBranchHash]::FileHash($incoming[$rel])
        if ($localHash -ne $remoteHash) { $toCopy.Add($rel) }
    }

    $removedSorted = @($removed | Sort-Object)
    $copySorted = @($toCopy | Sort-Object)
    Write-Host "Changed or added: $($copySorted.Count)"
    Write-Host "Removed on the branch: $($removedSorted.Count)"
    if ($copySorted.Count) {
        $copyPreview = if ($copySorted.Count -le 40) { $copySorted } else { @($copySorted | Select-Object -First 20) }
        Write-Host ""
        Write-Host "These files will be copied from the branch:"
        foreach ($rel in $copyPreview) { Write-Host "  $rel" }
        if ($copySorted.Count -gt $copyPreview.Count) {
            Write-Host "  ... and $($copySorted.Count - $copyPreview.Count) more"
        }
    }

    $applyRemovals = $false
    if ($removedSorted.Count) {
        $preview = if ($removedSorted.Count -le 80) { $removedSorted } else { @($removedSorted | Select-Object -First 40) }
        Write-Host ""
        Write-Host "These files are in the local repo and are not in the branch zip:"
        foreach ($rel in $preview) { Write-Host "  $rel" }
        if ($removedSorted.Count -gt $preview.Count) {
            Write-Host "  ... and $($removedSorted.Count - $preview.Count) more"
        }
        if (-not $DryRun) {
            $listFile = Join-Path $workDir "removed-files.txt"
            [System.IO.File]::WriteAllLines($listFile, $removedSorted)
            Write-Host "Full list: $listFile"
        }
        if ($DryRun) {
            Write-Host "Dry run: removals were not applied."
        }
        elseif ($Yes) {
            $applyRemovals = $true
            Write-Host "Removing them (-Yes)."
        }
        elseif (-not (Test-ConsoleInteractive)) {
            throw "Refusing to delete without a confirmation prompt. Re-run in a console, or pass -Yes to remove the listed files."
        }
        else {
            $applyRemovals = Read-YesNo "These files were removed on the branch. Are you sure you want to remove them locally? [y/N]"
            if (-not $applyRemovals) { Write-Host "Keeping those local files." }
        }
    }

    if ($DryRun) {
        Write-Host "Dry run (no files written, no commit)."
        exit 0
    }

    $copied = New-Object System.Collections.Generic.List[string]
    foreach ($rel in @($toCopy)) {
        $dest = Join-Path $WorkspaceRoot ($rel.Replace("/", "\"))
        if (Test-ParentReparsePoint $WorkspaceRoot $dest) {
            throw "Refusing to write through a link: $rel"
        }
        if ((Test-Path -LiteralPath $dest) -and (Get-Item -LiteralPath $dest -Force).PSIsContainer) {
            throw "Cannot replace a directory with a file: $rel"
        }
        $parent = Split-Path $dest -Parent
        if (-not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        Copy-Item -LiteralPath $incoming[$rel] -Destination $dest -Force
        $copied.Add($rel)
    }

    $deleted = New-Object System.Collections.Generic.List[string]
    if ($applyRemovals) {
        foreach ($rel in $removedSorted) {
            $dest = Join-Path $WorkspaceRoot ($rel.Replace("/", "\"))
            if (-not (Test-Path -LiteralPath $dest)) { continue }
            if (Test-ParentReparsePoint $WorkspaceRoot $dest) {
                throw "Refusing to delete through a link: $rel"
            }
            $item = Get-Item -LiteralPath $dest -Force
            if ($item.PSIsContainer) { throw "Refusing to delete a directory entry: $rel" }
            Remove-Item -LiteralPath $dest -Force
            Remove-EmptyParents $dest $WorkspaceRoot
            $deleted.Add($rel)
        }
    }

    $commitLine = "Commit skipped (-NoCommit)."
    if (-not $NoCommit) {
        if ($copied.Count -eq 0 -and $deleted.Count -eq 0) {
            $commitLine = "Commit skipped: nothing to commit."
        }
        else {
            function Add-GitBatch([string[]] $Paths, [switch] $Update) {
                $size = 40
                for ($i = 0; $i -lt $Paths.Count; $i += $size) {
                    $last = [Math]::Min($i + $size - 1, $Paths.Count - 1)
                    $slice = @($Paths[$i..$last])
                    $gitArgs = @("add")
                    if ($Update) { $gitArgs += "-u" }
                    $gitArgs += "--"
                    $gitArgs += $slice
                    $add = Invoke-GitRaw $WorkspaceRoot $gitArgs
                    if ($add.Code -ne 0) {
                        throw ("git add failed: " + ("$($add.Err) $($add.Out)").Trim())
                    }
                }
            }
            if ($copied.Count) { Add-GitBatch @($copied) }
            if ($deleted.Count) { Add-GitBatch @($deleted) -Update }
            $message = "sync_${branchLabel}_$runStamp"
            $commit = Invoke-GitRaw $WorkspaceRoot @("commit", "-m", $message)
            $text = "$($commit.Out)`n$($commit.Err)".Trim()
            if ($commit.Code -ne 0) {
                if ($text -match "nothing to commit|no changes added to commit") {
                    $commitLine = "Commit skipped: nothing to commit."
                }
                else { throw "git commit failed: $text" }
            }
            else {
                $first = ($commit.Out.Trim() -split "`r?`n" | Where-Object { $_ })[0]
                $commitLine = "Committed: $first"
            }
        }
    }

    @(
        "Sync complete.",
        "Branch: $Branch",
        "Zip: $zipPath",
        "Copied: $($copied.Count)",
        "Removed: $($deleted.Count)",
        "Kept despite removal on the branch: $(if ($applyRemovals) { 0 } else { $removedSorted.Count })",
        $commitLine
    ) -join "`n" | Write-Host
}
finally {
    if ($extractDir -and (Test-Path -LiteralPath $extractDir)) {
        Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($downloadedHere -and $zipPath -and (Test-Path -LiteralPath $zipPath)) {
        Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    }
    if ($DryRun -and $workDir -and (Test-Path -LiteralPath $workDir)) {
        Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    elseif ($workDir -and (Test-Path -LiteralPath $workDir)) {
        $left = @(Get-ChildItem -LiteralPath $workDir -Force -ErrorAction SilentlyContinue)
        if ($left.Count -eq 0) { Remove-Item -LiteralPath $workDir -Force -ErrorAction SilentlyContinue }
    }
}
