Option Explicit
Dim shell, files, scriptPath, command, exitCode
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
scriptPath = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "launch-app.mjs")
command = "node.exe " & Chr(34) & scriptPath & Chr(34)
exitCode = shell.Run(command, 0, True)
If exitCode <> 0 Then
  MsgBox "Notion Vault could not start. See launcher-error.log in %USERPROFILE%\.notion-vault\.", 16, "Notion Vault"
End If
