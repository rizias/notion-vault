$ErrorActionPreference = 'Stop'
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$Launcher = Join-Path $PSScriptRoot 'Launch-NotionVault.vbs'
$Shell = New-Object -ComObject WScript.Shell
$PackagedIcon = Join-Path $RepoRoot 'assets\icons\notion-vault.ico'
$IconLocation = if (Test-Path $PackagedIcon) { "$PackagedIcon,0" } else { (Join-Path $env:SystemRoot 'System32\shell32.dll') + ',171' }

foreach ($folder in @([Environment]::GetFolderPath('DesktopDirectory'), [Environment]::GetFolderPath('Programs'))) {
  $shortcut = $Shell.CreateShortcut((Join-Path $folder 'Notion Vault.lnk'))
  $shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
  $shortcut.Arguments = '"' + $Launcher + '"'
  $shortcut.WorkingDirectory = "$RepoRoot"
  $shortcut.Description = 'Notion Vault'
  $shortcut.IconLocation = $IconLocation
  $shortcut.Save()
}
Write-Output 'Installed Notion Vault shortcuts on Desktop and Start Menu.'
