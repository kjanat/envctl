# Windows PowerShell uses the .NET Framework FileStream overload that sets
# access rules at creation, before any bytes from stdin reach the temp file.
param(
	[Parameter(Mandatory = $true)][string]$Target,
	[Parameter(Mandatory = $true)][long]$ExpectedLength,
	[Parameter(Mandatory = $true)][long]$ExpectedWriteTicks,
	[Parameter(Mandatory = $true)][long]$ExpectedCreationTicks
)

$ErrorActionPreference = 'Stop'
$directory = [IO.Path]::GetDirectoryName($Target)
$staged = [IO.Path]::Combine($directory, '.envctl-' + [Guid]::NewGuid().ToString('N'))
$backup = $staged + '.backup'
$created = $false
$replacing = $false

function Assert-SnapshotMetadata {
	$current = [IO.FileInfo]::new($Target)
	if (!$current.Exists -or ($current.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
		$current.Length -ne $ExpectedLength -or $current.LastWriteTimeUtc.Ticks -ne $ExpectedWriteTicks -or
		$current.CreationTimeUtc.Ticks -ne $ExpectedCreationTicks) {
		throw 'File changed before replacement'
	}
}

function Assert-Snapshot {
	Assert-SnapshotMetadata
	$inputFile = [IO.File]::Open($Target, [IO.FileMode]::Open, [IO.FileAccess]::Read,
		([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
	$sha = [Security.Cryptography.SHA256]::Create()
	try {
		$actual = [BitConverter]::ToString($sha.ComputeHash($inputFile))
		if ($actual -ne $expectedDigest) { throw 'File changed before replacement' }
	} finally {
		$sha.Dispose()
		$inputFile.Dispose()
	}
	Assert-SnapshotMetadata
}

try {
	# The first 32 bytes are the guest snapshot digest; the rest is replacement data.
	$inputStream = [Console]::OpenStandardInput()
	$digest = [byte[]]::new(32)
	for ($offset = 0; $offset -lt $digest.Length;) {
		$n = $inputStream.Read($digest, $offset, $digest.Length - $offset)
		if ($n -eq 0) { throw 'Missing snapshot digest' }
		$offset += $n
	}
	$expectedDigest = [BitConverter]::ToString($digest)
	Assert-Snapshot
	$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
	try {
		$security = [Security.AccessControl.FileSecurity]::new()
		$security.SetAccessRuleProtection($true, $false)
		$security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
			$identity.User, [Security.AccessControl.FileSystemRights]::FullControl,
			[Security.AccessControl.AccessControlType]::Allow))
	} finally {
		$identity.Dispose()
	}
	$stream = [IO.FileStream]::new($staged, [IO.FileMode]::CreateNew,
		[Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None,
		65536, [IO.FileOptions]::None, $security)
	$created = $true
	try {
		$inputStream.CopyTo($stream)
		$stream.Flush($true)
	} finally {
		$stream.Dispose()
	}
	Assert-Snapshot
	# Windows can report errors after moving the original. Keep both recovery
	# names on any replacement error rather than guessing what is safe to delete.
	$replacing = $true
	[IO.File]::Replace($staged, $Target, $backup, $false)
	try {
		[IO.File]::Delete($backup)
	} catch {
		[Console]::Error.WriteLine("Replacement succeeded; could not remove backup: $backup")
	}
} catch {
	[Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
	if ($replacing) {
		[Console]::Error.WriteLine("Replacement failed. Check the original and recovery paths: $Target, $staged, $backup")
	} elseif ($created) {
		[IO.File]::Delete($staged)
	}
	exit 1
}
