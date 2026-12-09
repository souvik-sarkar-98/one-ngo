<#
.SYNOPSIS
Copy uncommitted files from nested git repos into one folder.

.DESCRIPTION
Runs `npm run ci` and `npm run ci:audit` from the workspace root first. If
either fails, nothing is copied or committed. Use -SkipChecks to skip them.

Copies staged, unstaged, and untracked files, preserving workspace-relative
paths. Deletions are written to deleted-files.json. Each run also merges into
.cursor/copies/merged. After a successful copy, each dirty nested repo is
committed unless -NoCommit is set.

.EXAMPLE
.\utilities\copy-uncommitted.ps1

.EXAMPLE
.\utilities\copy-uncommitted.ps1 -DryRun -Out .cursor/copies

.EXAMPLE
.\utilities\copy-uncommitted.ps1 -SkipChecks
#>
[CmdletBinding()]
param(
    [string] $Out,
    [switch] $DryRun,
    [switch] $StagedOnly,
    [switch] $UnstagedOnly,
    [switch] $Clean,
    [switch] $NoCommit,
    [switch] $SkipChecks,
    [switch] $Help
)

$ErrorActionPreference = "Stop"
if ($Help) {
    Get-Help -Name $PSCommandPath -Full | Out-Host
    exit 0
}
if ($StagedOnly -and $UnstagedOnly) {
    throw "Use only one of -StagedOnly or -UnstagedOnly."
}

$DeletedListName = "deleted-files.json"
# Script may live in utilities/ or .cursor/scripts/. Use the repo that contains it.
$WorkspaceRoot = [System.IO.Path]::GetFullPath($PSScriptRoot)
while ($WorkspaceRoot) {
    if (Test-Path -LiteralPath (Join-Path $WorkspaceRoot ".git")) { break }
    $parent = [System.IO.Path]::GetDirectoryName($WorkspaceRoot)
    if (-not $parent -or $parent -eq $WorkspaceRoot) {
        throw "No git repository above $PSScriptRoot"
    }
    $WorkspaceRoot = $parent
}
Write-Host "Workspace: $WorkspaceRoot"

function Invoke-NpmStep([string] $Script) {
    Write-Host "Running npm run $Script..."
    Push-Location -LiteralPath $WorkspaceRoot
    try {
        & npm run $Script
        $code = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($code -ne 0) {
        throw "npm run $Script failed (exit $code). Aborting before copy."
    }
}

if ($SkipChecks) {
    Write-Host "Skipping checks (-SkipChecks)."
} else {
    Invoke-NpmStep "ci"
    Invoke-NpmStep "ci:audit"
}

if ([string]::IsNullOrWhiteSpace($Out)) {
    $Out = Join-Path $WorkspaceRoot ".cursor\copies"
}

function To-Posix([string] $Path) {
    return ([string] $Path).Replace("\", "/")
}

function Get-RelativePath([string] $Root, [string] $Absolute) {
    $rootFull = [System.IO.Path]::GetFullPath($Root).TrimEnd("\")
    $absFull = [System.IO.Path]::GetFullPath($Absolute)
    if ($absFull.Equals($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) { return "" }
    $prefix = $rootFull + "\"
    if (-not $absFull.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) { return "" }
    return (To-Posix $absFull.Substring($prefix.Length))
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

function Find-GitRepos([string] $Start) {
    $skip = [System.Collections.Generic.HashSet[string]]::new([string[]]@(
        "node_modules", "dist", "build", ".angular", ".next", "coverage", ".git",
        ".turbo", ".output", ".venv", "vendor", "__pycache__"
    ))
    $repos = New-Object System.Collections.Generic.List[string]
    $stack = New-Object System.Collections.Generic.Stack[string]
    $stack.Push($Start)
    while ($stack.Count -gt 0) {
        $dir = $stack.Pop()
        if (Test-Path -LiteralPath (Join-Path $dir ".git")) {
            $repos.Add($dir)
            continue
        }
        foreach ($entry in @(Get-ChildItem -LiteralPath $dir -Force -Directory -ErrorAction SilentlyContinue)) {
            if ($skip.Contains($entry.Name)) { continue }
            $stack.Push($entry.FullName)
        }
    }
    return @($repos | Sort-Object)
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
    # A hidden prompt (credential, askpass) would wait forever with no window.
    $psi.EnvironmentVariables["GIT_TERMINAL_PROMPT"] = "0"
    $proc = [System.Diagnostics.Process]::Start($psi)
    # Read both pipes at once. Reading stdout fully before stderr deadlocks when
    # git fills the stderr buffer (core.autocrlf warnings on git add -A).
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    $proc.WaitForExit()
    $stdout = $outTask.GetAwaiter().GetResult()
    $stderr = $errTask.GetAwaiter().GetResult()
    $proc.WaitForExit()
    return @{ Code = $proc.ExitCode; Out = $stdout; Err = $stderr }
}

function Get-GitStatusParts([string] $Repo) {
    $r = Invoke-GitRaw $Repo @("-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall")
    if ($r.Code -ne 0) {
        $err = ("$($r.Err) $($r.Out)").Trim()
        if (-not $err) { $err = "git status failed in $Repo" }
        throw $err
    }
    return @($r.Out.Split([char]0) | Where-Object { $_.Length -gt 0 })
}

function Test-Staged([string] $X) { return $X -ne " " -and $X -ne "?" }
function Test-Unstaged([string] $X, [string] $Y) { return $Y -ne " " -or ($X -eq "?" -and $Y -eq "?") }
function Test-Include([string] $X, [string] $Y) {
    $staged = Test-Staged $X
    $unstaged = Test-Unstaged $X $Y
    if ($StagedOnly) { return $staged }
    if ($UnstagedOnly) { return $unstaged }
    return $staged -or $unstaged
}
function Get-XyAction([string] $X, [string] $Y) {
    if ($X -eq "?" -or $Y -eq "?") { return "added" }
    if ($X -eq "A" -and $Y -eq "D") { return "removed" }
    if (($X -eq "D" -and $Y -ne "M" -and $Y -ne "A" -and $Y -ne "U") -or $Y -eq "D") { return "removed" }
    if ($X -eq "A" -or $Y -eq "A") { return "added" }
    return "changed"
}

function Get-RunStamp {
    $d = Get-Date
    return "{0:yyyyMMdd}T{0:HHmmss}{1:000}" -f $d, $d.Millisecond
}

function Escape-JsonText([string] $Value) {
    if ($null -eq $Value) { return "" }
    $sb = New-Object System.Text.StringBuilder
    foreach ($ch in $Value.ToCharArray()) {
        switch ($ch) {
            '"' { [void]$sb.Append('\"') }
            '\' { [void]$sb.Append('\\') }
            "`n" { [void]$sb.Append('\n') }
            "`r" { [void]$sb.Append('\r') }
            "`t" { [void]$sb.Append('\t') }
            default {
                $code = [int]$ch
                if ($code -lt 32) { [void]$sb.AppendFormat('\u{0:x4}', $code) }
                else { [void]$sb.Append($ch) }
            }
        }
    }
    return $sb.ToString()
}

function ConvertTo-JsonText($Value, [int] $Indent = 0) {
    $pad = " " * $Indent
    $inner = " " * ($Indent + 2)
    if ($null -eq $Value) { return "null" }
    if ($Value -is [bool]) { if ($Value) { return "true" } else { return "false" } }
    if ($Value -is [ValueType]) { return "$Value" }
    if ($Value -is [string]) { return '"' + (Escape-JsonText $Value) + '"' }
    if ($Value -is [System.Collections.IList]) {
        if ($Value.Count -eq 0) { return "[]" }
        $lines = New-Object System.Collections.Generic.List[string]
        foreach ($item in $Value) { $lines.Add($inner + (ConvertTo-JsonText $item ($Indent + 2))) }
        return ("[" + "`n" + ($lines -join ("," + "`n")) + "`n" + $pad + "]")
    }
    if ($Value -is [System.Collections.IDictionary]) {
        if ($Value.Count -eq 0) { return "{}" }
        $lines = New-Object System.Collections.Generic.List[string]
        foreach ($key in @($Value.Keys)) {
            $lines.Add($inner + '"' + (Escape-JsonText "$key") + '": ' + (ConvertTo-JsonText $Value[$key] ($Indent + 2)))
        }
        return ("{" + "`n" + ($lines -join ("," + "`n")) + "`n" + $pad + "}")
    }
    return '"' + (Escape-JsonText "$Value") + '"'
}

function Write-JsonFile([string] $Path, $Value) {
    [System.IO.File]::WriteAllText($Path, (ConvertTo-JsonText $Value) + "`n")
}

function Read-DeletedEntries([string] $File) {
    if (-not (Test-Path -LiteralPath $File)) { return @() }
    try { $data = Get-Content -LiteralPath $File -Raw | ConvertFrom-Json } catch { return @() }
    $raw = @()
    if ($data.entries) { $raw = @($data.entries) }
    elseif ($data.paths) { $raw = @($data.paths) }
    $out = @()
    foreach ($item in $raw) {
        if ($item -is [string]) { $out += @{ path = $item } }
        elseif ($item.path) { $out += @{ path = [string] $item.path; repo = [string] $item.repo; index = [string] $item.index; worktree = [string] $item.worktree; staged = [bool] $item.staged; unstaged = [bool] $item.unstaged; note = [string] $item.note } }
    }
    return $out
}

function Convert-DeletedDocument($Entries, $Meta) {
    $seen = @{}
    $list = New-Object System.Collections.Generic.List[object]
    foreach ($e in @($Entries)) {
        $path = Get-SafeShipPath $e.path
        if (-not $path -or $seen.ContainsKey($path)) { continue }
        $seen[$path] = $true
        $row = [ordered]@{
            path = $path
            repo = [string] $e.repo
            index = [string] $e.index
            worktree = [string] $e.worktree
            staged = [bool] $e.staged
            unstaged = [bool] $e.unstaged
        }
        if ($e.note) { $row.note = [string] $e.note }
        $list.Add($row)
    }
    $sorted = @($list | Sort-Object { $_.path })
    $doc = [ordered]@{
        version = 1
        generatedAt = (Get-Date).ToUniversalTime().ToString("o")
    }
    foreach ($key in @($Meta.Keys)) { $doc[$key] = $Meta[$key] }
    $doc.count = $sorted.Count
    $doc.paths = @($sorted | ForEach-Object { $_.path })
    $doc.entries = $sorted
    return $doc
}

function Remove-EmptyParents([string] $FileAbs, [string] $StopAbs) {
    $dir = Split-Path $FileAbs -Parent
    $stop = [System.IO.Path]::GetFullPath($StopAbs)
    while ($dir -and ([System.IO.Path]::GetFullPath($dir) -ne $stop)) {
        $children = @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue)
        if ($children.Count -gt 0) { break }
        Remove-Item -LiteralPath $dir -Force
        $dir = Split-Path $dir -Parent
    }
}

$copiesParent = [System.IO.Path]::GetFullPath($Out)
if (-not [System.IO.Path]::IsPathRooted($Out)) {
    $copiesParent = [System.IO.Path]::GetFullPath((Join-Path $WorkspaceRoot $Out))
}
$runName = "uncommitted_$(Get-RunStamp)"
$outDir = Join-Path $copiesParent $runName
$copiedDir = Join-Path $outDir "copied"
$mergedDir = Join-Path $copiesParent "merged"
$destRel = Get-RelativePath $WorkspaceRoot $copiesParent

Write-Host "Scanning git repos..."
$repos = Find-GitRepos $WorkspaceRoot
if ($repos.Count -eq 0) { throw "No git repositories under $WorkspaceRoot" }

$byPath = @{}
$perRepo = @()
foreach ($repoAbs in $repos) {
    $prefix = Get-RelativePath $WorkspaceRoot $repoAbs
    $parts = Get-GitStatusParts $repoAbs
    $count = 0
    for ($i = 0; $i -lt $parts.Count; $i++) {
        $rec = $parts[$i]
        if ($rec.Length -lt 3) { continue }
        $x = $rec.Substring(0, 1)
        $y = $rec.Substring(1, 1)
        $repoPath = $rec.Substring(3)
        $rename = $x -in @("R", "C") -or $y -in @("R", "C")
        $push = {
            param($px, $py, $fileInRepo, $action, $note)
            if (-not $fileInRepo -or -not (Test-Include $px $py)) { return }
            $rel = if ($prefix) { "$prefix/$(To-Posix $fileInRepo)" } else { To-Posix $fileInRepo }
            if (-not $rel) { return }
            if ($destRel -and ($rel -eq $destRel -or $rel.StartsWith("$destRel/"))) { return }
            $script:byPath[$rel] = @{
                path = $rel
                abs = [System.IO.Path]::GetFullPath((Join-Path $WorkspaceRoot ($rel.Replace("/", "\"))))
                action = $(if ($action) { $action } else { Get-XyAction $px $py })
                index = $px
                worktree = $py
                staged = (Test-Staged $px)
                unstaged = (Test-Unstaged $px $py)
                repo = $(if ($prefix) { $prefix } else { "." })
                note = $note
            }
            $script:count++
        }
        if ($rename) {
            $i++
            $next = if ($i -lt $parts.Count) { $parts[$i] } else { "" }
            if (Test-Include $x $y) {
                $removedIndex = if ($x -eq "R" -or $x -eq "C") { "R" } else { $x }
            if ($repoPath) { & $push $removedIndex " " $repoPath "removed" "renamed/copied to $next" }
                if ($next) { & $push $x $(if ($y -eq " ") { " " } else { $y }) $next "added" "renamed/copied from $repoPath" }
            }
            continue
        }
        & $push $x $y $repoPath $null $null
    }
    $perRepo += @{ repo = $(if ($prefix) { $prefix } else { "." }); count = $count }
}

$copied = @()
$removed = @()
$missing = @()
foreach ($key in @($byPath.Keys | Sort-Object)) {
    $entry = $byPath[$key]
    if ($entry.action -eq "removed") { $removed += $entry; continue }
    if (-not (Test-Path -LiteralPath $entry.abs)) {
        $missing += $entry
        continue
    }
    if ((Get-Item -LiteralPath $entry.abs).PSIsContainer) {
        $note = if ($entry.note) { "$($entry.note) | not a file" } else { "not a file" }
        $missing += @{ path = $entry.path; action = $entry.action; note = $note }
        continue
    }
    $copied += $entry
}

$filter = if ($StagedOnly) { "staged-only" } elseif ($UnstagedOnly) { "unstaged-only" } else { "staged+unstaged" }
$deletedDoc = Convert-DeletedDocument $removed @{
    sourceRoot = $WorkspaceRoot
    outputDir = $outDir
    filter = $filter
}

if (-not $DryRun) {
    if ($Clean -and (Test-Path -LiteralPath $outDir)) { Remove-Item -LiteralPath $outDir -Recurse -Force }
    New-Item -ItemType Directory -Path $copiedDir -Force | Out-Null
    foreach ($item in $copied) {
        $dest = Join-Path $copiedDir ($item.path.Replace("/", "\"))
        New-Item -ItemType Directory -Path (Split-Path $dest -Parent) -Force | Out-Null
        Copy-Item -LiteralPath $item.abs -Destination $dest -Force
    }
    Write-JsonFile (Join-Path $outDir $DeletedListName) $deletedDoc
    $fileList = @($copied | ForEach-Object {
        $flags = @($(if ($_.staged) { "staged" }), $(if ($_.unstaged) { "unstaged" })) | Where-Object { $_ }
        "{0}`t{1}`t{2}`tXY={3}{4}" -f $_.path, $_.action, ($flags -join "+"), $_.index, $_.worktree
    })
    $deletedLines = @($removed | ForEach-Object {
        $note = if ($_.note) { "`t$($_.note)" } else { "" }
        "{0}`tindex={1}`tworktree={2}{3}" -f $_.path, $_.index, $_.worktree, $note
    })
    $manifest = @(
        "Run: $runName",
        "Output: $outDir",
        ("Repos: " + (($perRepo | ForEach-Object { "$($_.repo)($($_.count))" }) -join ", ")),
        "Unique paths: $($byPath.Count)",
        "Copied: $($copied.Count)",
        "Deleted (${DeletedListName}): $($removed.Count)",
        "Missing on disk: $($missing.Count)",
        "Filter: $filter",
        "",
        "# Copied",
        ($fileList -join "`n"),
        "",
        "# Deleted",
        ($deletedLines -join "`n"),
        "",
        "# Missing on disk",
        (($missing | ForEach-Object {
            $note = if ($_.note) { "`t$($_.note)" } else { "" }
            "MISSING`t$($_.path)`t$($_.action)$note"
        }) -join "`n"),
        ""
    ) -join "`n"
    [System.IO.File]::WriteAllText((Join-Path $outDir "copy-manifest.txt"), $manifest)

    New-Item -ItemType Directory -Path (Join-Path $mergedDir "copied") -Force | Out-Null
    $removedFromMerged = 0
    $script:mergeUpdated = $copied.Count
    $script:mergeRemoved = 0
    $script:mergeDeletions = 0
    foreach ($item in $removed) {
        $dest = Join-Path $mergedDir ("copied\" + $item.path.Replace("/", "\"))
        if (Test-Path -LiteralPath $dest -PathType Leaf) {
            Remove-Item -LiteralPath $dest -Force
            Remove-EmptyParents $dest (Join-Path $mergedDir "copied")
            $removedFromMerged++
        }
    }
    foreach ($item in $copied) {
        $dest = Join-Path $mergedDir ("copied\" + $item.path.Replace("/", "\"))
        New-Item -ItemType Directory -Path (Split-Path $dest -Parent) -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $copiedDir ($item.path.Replace("/", "\"))) -Destination $dest -Force
    }
    $previous = Read-DeletedEntries (Join-Path $mergedDir $DeletedListName)
    $mergedMap = @{}
    foreach ($entry in $previous) {
        $p = Get-SafeShipPath $entry.path
        if ($p) { $mergedMap[$p] = $entry }
    }
    foreach ($entry in $removed) {
        $p = Get-SafeShipPath $entry.path
        if ($p) { $mergedMap[$p] = $entry }
    }
    foreach ($entry in $copied) {
        $p = Get-SafeShipPath $entry.path
        if ($p) { $mergedMap.Remove($p) }
    }
    $mergedDeleted = Convert-DeletedDocument @($mergedMap.Values) @{ outputDir = $mergedDir; lastRun = $runName; filter = $filter }
    Write-JsonFile (Join-Path $mergedDir $DeletedListName) $mergedDeleted
    $script:mergeRemoved = $removedFromMerged
    $script:mergeDeletions = $mergedDeleted.count
    Add-Content -LiteralPath (Join-Path $mergedDir "merge-log.txt") -Value $runName -Encoding utf8
    $mergeManifest = @(
        "Last run: $runName",
        "Output: $mergedDir",
        "Updated from last run: $($copied.Count)",
        "Removed from merged tree: $removedFromMerged",
        "Cumulative deletions: $($mergedDeleted.count)",
        "Filter: $filter",
        "",
        "# Cumulative deletions",
        ($mergedDeleted.paths -join "`n"),
        ""
    ) -join "`n"
    [System.IO.File]::WriteAllText((Join-Path $mergedDir "copy-manifest.txt"), $mergeManifest)
}

$reposToCommit = @($perRepo | Where-Object { $_.count -gt 0 })
$commitFailed = $false
$commitLines = @()
if ($DryRun) {
    if ($reposToCommit.Count) {
        $commitLines += "Would commit: $runName"
        $commitLines += @($reposToCommit | ForEach-Object { "  $($_.repo)" })
    } else { $commitLines += "Would commit: no dirty repos." }
}
elseif ($NoCommit) { $commitLines += "Commit skipped (-NoCommit)." }
else {
    foreach ($repo in $reposToCommit) {
        $repoAbs = if ($repo.repo -eq ".") { $WorkspaceRoot } else { Join-Path $WorkspaceRoot ($repo.repo.Replace("/", "\")) }
        if (-not $StagedOnly) {
            Write-Host "Staging $($repo.repo)..."
            $add = Invoke-GitRaw $repoAbs @("add", "-A")
            if ($add.Code -ne 0) {
                $commitFailed = $true
                $commitLines += "Commit $($repo.repo): FAILED — $("$($add.Err) $($add.Out)".Trim())"
                continue
            }
        }
        $commit = Invoke-GitRaw $repoAbs @("commit", "-m", $runName)
        $text = "$($commit.Out)`n$($commit.Err)".Trim()
        if ($commit.Code -ne 0) {
            if ($text -match "nothing to commit|no changes added to commit") {
                $commitLines += "Commit $($repo.repo): skipped — nothing to commit"
            } else {
                $commitFailed = $true
                $commitLines += "Commit $($repo.repo): FAILED — $text"
            }
        } else {
            $first = ($commit.Out.Trim() -split "`r?`n")[0]
            $commitLines += "Commit $($repo.repo): committed — $first"
        }
    }
    if (-not $commitLines.Count) { $commitLines += "Commit: no dirty repos." }
}

$lines = @(
    $(if ($DryRun) { "Dry run (no files written)." } else { "Copy complete." }),
    "Run: $runName",
    "Output: $outDir"
)
$lines += @($perRepo | ForEach-Object { "  $($_.repo): $($_.count) status path(s)" })
$mergeLines = if ($DryRun) {
    @(
        "Would merge into: $mergedDir",
        "  Overlay: $($copied.Count)",
        "  Deletions: $($removed.Count)"
    )
} else {
    @(
        "Merged: $mergedDir",
        "  Overlay: $($script:mergeUpdated)",
        "  Removed from merged tree: $($script:mergeRemoved)",
        "  Cumulative deletions: $($script:mergeDeletions)"
    )
}
$lines += @(
    "Copied: $($copied.Count)",
    "Deleted (${DeletedListName}): $($removed.Count)",
    "Missing on disk: $($missing.Count)"
)
$lines += $mergeLines
$lines += $commitLines
$lines -join "`n" | Write-Host
if ($commitFailed) { exit 1 }
