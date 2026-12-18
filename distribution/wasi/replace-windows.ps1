# Windows PowerShell uses the .NET Framework FileStream overload that sets
# access rules at creation, before any bytes from stdin reach the temp file.
param([Parameter(Mandatory = $true)][string]$Target)

$ErrorActionPreference = 'Stop'
$directory = [IO.Path]::GetDirectoryName($Target)
$staged = [IO.Path]::Combine($directory, '.envctl-' + [Guid]::NewGuid().ToString('N'))
$backup = $staged + '.backup'
$created = $false
$replacing = $false
try {
	$original = [IO.FileInfo]::new($Target)
	if (!$original.Exists -or ($original.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
		throw 'Edit target is no longer a regular file'
	}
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
		[Console]::OpenStandardInput().CopyTo($stream)
		$stream.Flush($true)
	} finally {
		$stream.Dispose()
	}
	$current = [IO.FileInfo]::new($Target)
	if (!$current.Exists -or ($current.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
		$current.Length -ne $original.Length -or $current.LastWriteTimeUtc -ne $original.LastWriteTimeUtc -or
		$current.CreationTimeUtc -ne $original.CreationTimeUtc) {
		throw 'File changed before replacement'
	}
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
