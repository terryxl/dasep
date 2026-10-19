# dasep: route Remove-Item (and its aliases rm / del / erase / rd / rmdir) to the Recycle Bin.
#
# Injected into every pwsh -Command invocation by scripts/patch-shell-trash.mjs, i.e. before
# ENCODING_PREAMBLE. Redefining the function shadows the cmdlet for the whole session, and
# PowerShell resolves the aliases to the function too (alias > function > cmdlet).
#
# Deliberate properties:
#   * NEVER falls back to a permanent delete. If the Recycle Bin move fails, the item stays put
#     and the caller gets an error - the whole point is that deletion is recoverable.
#   * UNC paths / network drives are refused: SHFileOperation cannot put them in the Recycle Bin
#     and would delete them outright.
#   * Wildcards are expanded by the function itself (-LiteralPath is passed through untouched).
#   * -WhatIf / -Confirm keep working (SupportsShouldProcess).
#   * Kept to Windows PowerShell 5.1 syntax: dasep falls back to powershell.exe when pwsh 7 is
#     not installed, and that fallback must not break.
function Remove-Item {
	[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
	param(
		[Parameter(Position = 0, ValueFromPipeline = $true, ValueFromPipelineByPropertyName = $true)]
		[Alias('FullName', 'PSPath')]
		[object[]] $Path,
		[object[]] $LiteralPath,
		[switch] $Force,
		[switch] $Recurse,
		[string] $Filter,
		[string[]] $Include,
		[string[]] $Exclude
	)
	begin {
		# Fresh `powershell.exe -NoProfile -NonInteractive` does NOT auto-load Microsoft.VisualBasic
		# (verified 2026-10-19 by spawning the patched argv as a real child process); load it lazily.
		if (-not ('Microsoft.VisualBasic.FileIO.FileSystem' -as [type])) {
			Add-Type -AssemblyName 'Microsoft.VisualBasic'
		}
		$dasepPaths = New-Object System.Collections.ArrayList
		$dasepLits = New-Object System.Collections.ArrayList
	}
	process {
		foreach ($dasepX in @($Path)) { if ($null -ne $dasepX) { [void]$dasepPaths.Add($dasepX) } }
		foreach ($dasepX in @($LiteralPath)) { if ($null -ne $dasepX) { [void]$dasepLits.Add($dasepX) } }
	}
	end {
		if ($Include -or $Exclude) {
			Write-Error 'dasep trash: -Include / -Exclude are not supported on shell deletes; use wildcards in -Path instead.'
			return
		}

		$dasepWork = New-Object System.Collections.ArrayList
		foreach ($dasepX in $dasepPaths) { [void]$dasepWork.Add(@($dasepX, $false)) }
		foreach ($dasepX in $dasepLits) { [void]$dasepWork.Add(@($dasepX, $true)) }

		# -Filter only ever applies to a container; expand it here so the container itself is never the target.
		if ($Filter) {
			$dasepFiltered = New-Object System.Collections.ArrayList
			foreach ($dasepE in $dasepWork) {
				$dasepT = [string]$dasepE[0]
				if (-not (Test-Path -LiteralPath $dasepT -PathType Container)) {
					[void]$dasepFiltered.Add($dasepE)
					continue
				}
				$dasepKids = @(Get-ChildItem -LiteralPath $dasepT -Filter $Filter -Force -Recurse:$Recurse -ErrorAction SilentlyContinue)
				if ($dasepKids.Count -eq 0) {
					Write-Error "dasep trash: no items matching '$Filter' under '$dasepT'."
					continue
				}
				foreach ($dasepK in $dasepKids) { [void]$dasepFiltered.Add(@($dasepK.FullName, $true)) }
			}
			$dasepWork = $dasepFiltered
		}

		foreach ($dasepE in $dasepWork) {
			$dasepRaw = $dasepE[0]
			$dasepLiteral = [bool]$dasepE[1]
			$dasepTargets = @()

			if ($dasepRaw -is [System.IO.FileSystemInfo]) {
				$dasepTargets = @($dasepRaw.FullName)
			}
			else {
				$dasepText = [string]$dasepRaw
				if ((-not $dasepLiteral) -and ($dasepText -match '[*?\[]')) {
					$dasepTargets = @(Resolve-Path -Path $dasepText -ErrorAction SilentlyContinue | ForEach-Object { $_.ProviderPath })
					if ($dasepTargets.Count -eq 0) {
						Write-Error "Cannot find path '$dasepText' because it does not exist."
						continue
					}
				}
				else {
					$dasepTargets = @($dasepText)
				}
			}

			foreach ($dasepT in $dasepTargets) {
				$dasepFull = [string]$dasepT
				if (-not [System.IO.Path]::IsPathRooted($dasepFull)) {
					$dasepFull = Join-Path -Path (Get-Location).ProviderPath -ChildPath $dasepFull
				}
				$dasepFull = [System.IO.Path]::GetFullPath($dasepFull)

				$dasepRoot = [System.IO.Path]::GetPathRoot($dasepFull)
				$dasepNetwork = $false
				if ($dasepRoot.Length -ge 2 -and $dasepRoot.Substring(0, 2) -eq '\\') {
					$dasepNetwork = $true
				}
				else {
					try {
						if ([System.IO.DriveInfo]::new($dasepRoot).DriveType -eq [System.IO.DriveType]::Network) { $dasepNetwork = $true }
					}
					catch {}
				}
				if ($dasepNetwork) {
					Write-Error "dasep trash: '$dasepFull' is on a network location. The Recycle Bin cannot hold it, and permanently deleting it is not allowed - nothing was deleted."
					continue
				}

				if (-not (Test-Path -LiteralPath $dasepFull)) {
					Write-Error "Cannot find path '$dasepFull' because it does not exist."
					continue
				}

				$dasepIsDir = Test-Path -LiteralPath $dasepFull -PathType Container
				if ($dasepIsDir -and (-not $Recurse)) {
					$dasepChild = @(Get-ChildItem -LiteralPath $dasepFull -Force -ErrorAction SilentlyContinue)
					if ($dasepChild.Count -gt 0) {
						Write-Error "The item at '$dasepFull' has children and the Recurse parameter was not specified. If you continue, all children will be removed with the item."
						continue
					}
				}

				if (-not $PSCmdlet.ShouldProcess($dasepFull, 'Move to Recycle Bin')) { continue }

				try {
					if ($dasepIsDir) {
						[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($dasepFull, 'OnlyErrorDialogs', 'SendToRecycleBin')
					}
					else {
						[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($dasepFull, 'OnlyErrorDialogs', 'SendToRecycleBin')
					}
					Write-Verbose "dasep trash: moved '$dasepFull' to the Recycle Bin"
				}
				catch {
					# 2026-10-19 实测：`FileSystem::DeleteFile/DeleteDirectory` 在部分卷（本机 E:）
					# 会**回收成功却仍抛 `无法找到指定文件`**（C: 卷不抛）。所以异常不能当作成败判据 ——
					# 以「原路径是否还在」为准，再回查该卷回收站的 `$I` 记录确认确实进了站。
					if (Test-Path -LiteralPath $dasepFull) {
						Write-Error ("dasep trash: failed to move '$dasepFull' to the Recycle Bin; nothing was deleted. " + $_.Exception.Message)
						continue
					}
					$dasepBin = Join-Path -Path ([System.IO.Path]::GetPathRoot($dasepFull)) -ChildPath '$Recycle.Bin'
					$dasepFound = $false
					if (Test-Path -LiteralPath $dasepBin) {
						$dasepNeedle = $dasepFull.ToLowerInvariant()
						$dasepSince = (Get-Date).AddSeconds(-120)
						foreach ($dasepInfo in @(Get-ChildItem -LiteralPath $dasepBin -Recurse -Force -File -Filter '$I*' -ErrorAction SilentlyContinue)) {
							if ($dasepInfo.LastWriteTime -lt $dasepSince) { continue }
							try {
								$dasepBytes = [System.IO.File]::ReadAllBytes($dasepInfo.FullName)
								if ($dasepBytes.Length -le 28) { continue }
								$dasepText = [System.Text.Encoding]::Unicode.GetString($dasepBytes, 28, $dasepBytes.Length - 28)
								if ($dasepText.ToLowerInvariant().Contains($dasepNeedle)) { $dasepFound = $true; break }
							}
							catch {}
						}
					}
					if ($dasepFound) {
						Write-Verbose "dasep trash: moved '$dasepFull' to the Recycle Bin (the API reported an error after the move; verified by the Recycle Bin record)"
					}
					else {
						Write-Error ("dasep trash: '$dasepFull' is gone but no matching Recycle Bin record was found - treat it as NOT recoverable. Raw error: " + $_.Exception.Message)
					}
				}
			}
		}
	}
}

# ── 诊断探针（2026-10-19，排障用，验证后可删）─────────────────────────────────
# 证明「这段 preamble 文本真的在被 spawn 出来的 pwsh 里执行了」。
# 现象回放：磁盘上的 vendor lib 已注入本 preamble、DSH 进程晚于补丁启动，但用户实测
# 删除仍直删且无任何报错 —— 唯一解释是「执行的 -Command 里没有这段文本」。
# 双端探针：JS 侧（patch-shell-trash.mjs 注入 argv() 的 trash-argv.log）+ 本 PS 侧
# （trash-ps.log）。DASEP_TRASH_TRACE=1 时各追加一行；两者齐有且删除仍直删 ⇒ 问题在
# preamble 内部（VB/回收站）；JS 有 PS 无 ⇒ -Command 文本没进 pwsh；JS 无 ⇒ argv() 没走补丁。
if ($env:DASEP_TRASH_TRACE -eq '1') {
	try {
		[System.IO.File]::AppendAllText(
			"$env:USERPROFILE\.dasep\logs\trash-ps.log",
			"$(Get-Date -Format o) preamble-executed pid=$PID$([Environment]::NewLine)"
		)
	} catch {}
}
