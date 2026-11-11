# dasep: route every Remove-Item (aliases rm / del / erase / rd / rmdir / ri) to the Recycle Bin.
#
# Injected into every shell invocation by scripts/patch-shell-trash.mjs.
#
# 2026-11-11 架构调整（重要，别改回去）：
#   旧版在**被沙箱限制的 PowerShell 进程里**直接调
#   [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(..., SendToRecycleBin)。
#   实测：workspace-write / read-only 档下该进程持有 WRITE_RESTRICTED 令牌，
#   对 E:\$RECYCLE.Bin\<SID> 没有写权限 ⇒ SHFileOperation 的 FOF_ALLOWUNDO 失败后
#   **退化成永久删除**（文件没了、回收站没有 $I 记录）。10-19 的「真实闭环」验证是
#   直接 spawn 完整权限 powershell.exe，没走 confine，所以一直没暴露这个洞。
#   read-only 档更狠：PowerShell 强制 ConstrainedLanguage，Add-Type / 非核心 .NET
#   静态调用直接被禁，旧 preamble 连类型都拿不到。
#
#   现在：本函数只做「解析路径 + 校验 + 投递请求」，真正的送回收站动作由
#   **DSH 主进程**（完整权限、FullLanguage）里的 dasep-trash-worker 代做：
#       $env:TEMP/dasep-trash-queue/<id>.request  →  worker 读原路径、调 VB 回收站 API
#       $env:TEMP/dasep-trash-queue/<id>.done     →  'ok' / 'err:...'
#   confine 时 runner 会把 $env:TEMP 指到私有 temp 子目录，worker 会扫描 tmpdir 下
#   一层子目录找到它；非 confine 时队列就在 tmpdir 根下。两侧都覆盖。
#
#   **fail-closed**：worker 没起来 / 超时 / 返回 err ⇒ 报错，文件原样保留，绝不真删。
#   本文件里出现的任何删除动作都不许回落成 Remove-Item 原生 cmdlet。
#
# 只用 cmdlet 与核心语言结构（ConstrainedLanguage 下也成立），不依赖 Add-Type / COM /
# 非核心 .NET 静态调用。兼容 Windows PowerShell 5.1 与 pwsh 7。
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
	begin { $dasepJobs = @() }
	process {
		foreach ($dasepX in @($Path)) { if ($null -ne $dasepX) { $dasepJobs += ,@([string]$dasepX, $false) } }
		foreach ($dasepX in @($LiteralPath)) { if ($null -ne $dasepX) { $dasepJobs += ,@([string]$dasepX, $true) } }
	}
	end {
		if ($Include -or $Exclude) {
			Write-Error 'dasep trash: -Include / -Exclude are not supported on shell deletes; use wildcards in -Path instead.'
			return
		}

		# -Filter 只作用于容器；在这里展开，容器本身永不作为删除目标。
		if ($Filter) {
			$dasepFiltered = @()
			foreach ($dasepE in $dasepJobs) {
				$dasepT = [string]$dasepE[0]
				if (-not (Test-Path -LiteralPath $dasepT -PathType Container)) { $dasepFiltered += ,$dasepE; continue }
				$dasepKids = @(Get-ChildItem -LiteralPath $dasepT -Filter $Filter -Force -Recurse:$Recurse -ErrorAction SilentlyContinue)
				if ($dasepKids.Count -eq 0) { Write-Error "dasep trash: no items matching '$Filter' under '$dasepT'."; continue }
				foreach ($dasepK in $dasepKids) { $dasepFiltered += ,@($dasepK.FullName, $true) }
			}
			$dasepJobs = $dasepFiltered
		}

		$dasepQueue = Join-Path $env:TEMP 'dasep-trash-queue'
		try {
			if (-not (Test-Path -LiteralPath $dasepQueue)) { New-Item -ItemType Directory -Path $dasepQueue -Force | Out-Null }
		} catch {
			Write-Error "dasep trash: cannot create queue directory '$dasepQueue'; nothing was deleted. $_"
			return
		}

		foreach ($dasepE in $dasepJobs) {
			$dasepRaw = [string]$dasepE[0]
			$dasepLiteral = [bool]$dasepE[1]
			$dasepTargets = @()

			if ((-not $dasepLiteral) -and ($dasepRaw -match '[*?\[]')) {
				$dasepTargets = @(Resolve-Path -Path $dasepRaw -ErrorAction SilentlyContinue | ForEach-Object { $_.ProviderPath })
				if ($dasepTargets.Count -eq 0) { Write-Error "Cannot find path '$dasepRaw' because it does not exist."; continue }
			}
			else { $dasepTargets = @($dasepRaw) }

			foreach ($dasepT in $dasepTargets) {
				$dasepResolved = @(Resolve-Path -LiteralPath $dasepT -ErrorAction SilentlyContinue)
				if ($dasepResolved.Count -eq 0) { Write-Error "Cannot find path '$dasepT' because it does not exist."; continue }
				$dasepFull = [string]$dasepResolved[0].ProviderPath

				# UNC / 网络盘：SHFileOperation 会永久删除，直接拒绝。
				if ($dasepFull -match '^\\\\') {
					Write-Error "dasep trash: '$dasepFull' is on a network location; the Recycle Bin cannot hold it - nothing was deleted."
					continue
				}
				$dasepDrive = Get-PSDrive -Name ($dasepFull.Substring(0, 1)) -PSProvider FileSystem -ErrorAction SilentlyContinue
				if ($null -ne $dasepDrive -and $dasepDrive.DisplayRoot) {
					Write-Error "dasep trash: '$dasepFull' is on a mapped network drive; nothing was deleted."
					continue
				}

				$dasepIsDir = Test-Path -LiteralPath $dasepFull -PathType Container
				if ($dasepIsDir -and (-not $Recurse)) {
					$dasepChild = @(Get-ChildItem -LiteralPath $dasepFull -Force -ErrorAction SilentlyContinue)
					if ($dasepChild.Count -gt 0) {
						Write-Error "The item at '$dasepFull' has children and the Recurse parameter was not specified."
						continue
					}
				}
				if (-not $PSCmdlet.ShouldProcess($dasepFull, 'Move to Recycle Bin')) { continue }

				$dasepId = "$PID-$(Get-Random)"
				$dasepReq = Join-Path $dasepQueue "$dasepId.request"
				$dasepDone = Join-Path $dasepQueue "$dasepId.done"
				try {
					Set-Content -LiteralPath $dasepReq -Value $dasepFull -Encoding UTF8 -ErrorAction Stop
				} catch {
					Write-Error "dasep trash: cannot submit delete request for '$dasepFull'; nothing was deleted. $_"
					continue
				}

				$dasepAnswered = $false
				for ($dasepI = 0; $dasepI -lt 120; $dasepI++) {
					if (Test-Path -LiteralPath $dasepDone) { $dasepAnswered = $true; break }
					Start-Sleep -Milliseconds 50
				}
				if (-not $dasepAnswered) {
					Write-Error "dasep trash: host worker did not respond for '$dasepFull'; nothing was deleted (fail-closed)."
					continue
				}
				$dasepResult = (Get-Content -LiteralPath $dasepDone -Raw -ErrorAction SilentlyContinue)
				if ($null -eq $dasepResult) { $dasepResult = '' }
				$dasepResult = $dasepResult.Trim()
				if ($dasepResult -ne 'ok') {
					Write-Error "dasep trash: could not move '$dasepFull' to the Recycle Bin: $dasepResult"
					continue
				}
				Write-Verbose "dasep trash: '$dasepFull' moved to the Recycle Bin by host worker"
			}
		}
	}
}

# 无条件自证日志：不依赖 DASEP_TRASH_TRACE（spawnSpec 只给 3 个环境变量，探针开关
# 传不进子进程 ⇒ 旧版日志永远为空，害得排障时误判「preamble 没执行」）。
# 写到 TEMP 队列目录而不是 ~/.dasep —— 受限令牌对后者没有写权限。
# host worker 会把它转发到 ~/.dasep/logs/trash-ps.log。
try {
	$dasepProbeLog = Join-Path (Join-Path $env:TEMP 'dasep-trash-queue') 'preamble.log'
	Add-Content -LiteralPath $dasepProbeLog -Value "$(Get-Date -Format o) preamble pid=$PID lang=$($ExecutionContext.SessionState.LanguageMode)" -Encoding UTF8 -ErrorAction SilentlyContinue
} catch {}
