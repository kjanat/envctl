param(
	[Parameter(Mandatory = $true)][string]$Node,
	[Parameter(Mandatory = $true)][string]$Launcher
)

$ErrorActionPreference = 'Stop'
$work = Join-Path ([IO.Path]::GetTempPath()) ('envctl-wasi-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($work)
Push-Location -LiteralPath $work
try {
	$target = Join-Path $work '.env'
	$lf = [char]10
	$initial = "DEBUG=0$($lf)LABEL=stay$lf"
	[IO.File]::WriteAllText($target, $initial)
	$access = [Security.AccessControl.AccessControlSections]::Access
	# Use the Windows PowerShell .NET API directly, without module autoload.
	$original = [IO.File]::GetAccessControl($target, $access)
	$inherited = $original.GetSecurityDescriptorSddlForm($access)
	$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
	try {
		$original.SetAccessRuleProtection($true, $false)
		$original.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
			$identity.User, [Security.AccessControl.FileSystemRights]::FullControl,
			[Security.AccessControl.AccessControlType]::Allow))
		$reader = [Security.Principal.SecurityIdentifier]::new('S-1-5-19')
		if ($reader -eq $identity.User) { $reader = [Security.Principal.SecurityIdentifier]::new('S-1-5-18') }
		$original.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
			$reader, [Security.AccessControl.FileSystemRights]::Read,
			[Security.AccessControl.AccessControlType]::Allow))
	} finally {
		$identity.Dispose()
	}
	[IO.File]::SetAccessControl($target, $original)
	$expectedAcl = [IO.File]::GetAccessControl($target, $access).GetSecurityDescriptorSddlForm($access)
	if ($inherited -eq $expectedAcl) { throw 'Fixture must have a different inherited ACL' }

	function Invoke-Envctl {
		& $Node --disable-warning=ExperimentalWarning $Launcher @args
		if ($LASTEXITCODE -ne 0) { throw "envctl exited $LASTEXITCODE" }
		if ([IO.File]::GetAccessControl($target, $access).GetSecurityDescriptorSddlForm($access) -ne $expectedAcl) {
			throw 'envctl changed the file access rules'
		}
	}

	Invoke-Envctl set --dry-run DEBUG 1
	if ([IO.File]::ReadAllText($target) -ne $initial) { throw 'Dry run changed .env' }
	Invoke-Envctl set DEBUG 1
	if ([IO.File]::ReadAllText($target) -ne "DEBUG=1$($lf)LABEL=stay$lf") { throw 'Unexpected set output' }
	Invoke-Envctl disable DEBUG
	if ([IO.File]::ReadAllText($target) -notmatch '(?m)^#\s*DEBUG=1$') { throw 'Disable did not comment the value' }
	Invoke-Envctl enable DEBUG
	if ([IO.File]::ReadAllText($target) -notmatch '(?m)^DEBUG=1$') { throw 'Enable did not restore the value' }
	Invoke-Envctl delete DEBUG
	if ([IO.File]::ReadAllText($target) -ne "LABEL=stay$lf") { throw 'Unexpected delete output' }
	if (@(Get-ChildItem -Force -Filter '.envctl-*').Count -ne 0) { throw 'Successful edits left staging files' }

	# Share reads but not deletion, so the CLI can read and stage the edit,
	# but replacement fails while the original is locked.
	$lock = [IO.File]::Open($target, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
	try {
		$ErrorActionPreference = 'Continue'
		& $Node --disable-warning=ExperimentalWarning $Launcher set DEBUG blocked 2>$null
		if ($LASTEXITCODE -eq 0) { throw 'Replacement should fail while the original is locked' }
	} finally {
		$ErrorActionPreference = 'Stop'
		$lock.Dispose()
	}
	if ([IO.File]::ReadAllText($target) -ne "LABEL=stay$lf") { throw 'Failed replacement lost the original' }
	if ([IO.File]::GetAccessControl($target, $access).GetSecurityDescriptorSddlForm($access) -ne $expectedAcl) {
		throw 'Failed replacement changed the original ACL'
	}
	$staged = @(Get-ChildItem -Force -Filter '.envctl-*' | Where-Object { $_.Name -notlike '*.backup' })
	if ($staged.Count -ne 1) { throw 'Failed replacement did not preserve its candidate' }
	$stagedAcl = [IO.File]::GetAccessControl($staged[0].FullName, $access)
	if (!$stagedAcl.AreAccessRulesProtected -or $stagedAcl.Access.Count -ne 1) {
		throw 'Staged bytes are not in a private file'
	}
	if ([IO.File]::ReadAllText($staged[0].FullName) -notmatch '(?m)^DEBUG=blocked$') {
		throw 'Preserved candidate does not contain the proposed edit'
	}
} finally {
	Pop-Location
	Remove-Item -LiteralPath $work -Recurse -Force
}
