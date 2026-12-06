Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
logsDir = here & "\logs"
If Not fso.FolderExists(logsDir) Then fso.CreateFolder(logsDir)
sh.CurrentDirectory = here
sh.Run "cmd /c node server.mjs 1>>logs\client.out.log 2>>logs\client.err.log", 0, False
