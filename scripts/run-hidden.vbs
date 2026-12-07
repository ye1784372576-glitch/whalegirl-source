' run-hidden.vbs -- launch a command with a hidden window (for Task Scheduler)
'
' WHY: Windows 11 delegates console programs to Windows Terminal by default.
' When a scheduled task starts node.exe directly, Windows Terminal pops its
' window to the foreground, which minimizes any exclusive-fullscreen game.
' Launching through WScript.Shell.Run(..., 0, ...) uses SW_HIDE so no window
' is ever shown or activated.
'
' USAGE: wscript.exe run-hidden.vbs "<exe>" ["<arg>" ...]
' Exit code: 2 = bad usage

Option Explicit
Dim sh, cmd, i, a
If WScript.Arguments.Count < 1 Then WScript.Quit 2
Set sh = CreateObject("WScript.Shell")
cmd = ""
For i = 0 To WScript.Arguments.Count - 1
    a = WScript.Arguments(i)
    If InStr(a, " ") > 0 Then a = """" & a & """"
    If i > 0 Then cmd = cmd & " "
    cmd = cmd & a
Next
sh.Run cmd, 0, False
