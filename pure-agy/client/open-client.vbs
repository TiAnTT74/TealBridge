Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
corePs = fso.BuildPath(here, "..\..\packages\core\client\client.ps1")
sh.CurrentDirectory = here
sh.Run """C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & corePs & """ -ClientDir """ & here & """", 0, False
