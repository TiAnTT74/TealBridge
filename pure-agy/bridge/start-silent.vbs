Set ws = CreateObject("Wscript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetFolder(fso.GetParentFolderName(WScript.ScriptFullName)).ShortPath
ws.CurrentDirectory = scriptDir
ws.Run "cmd.exe /c " & scriptDir & "\start.bat", 0, False
