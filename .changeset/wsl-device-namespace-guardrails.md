---
"@kitsunekode/sweep": patch
---

Refuse WSL mounts of Windows system directories, and judge DOS device paths the same way as ordinary Windows paths. The whole `/mnt/<drive>/Windows` tree is blocked, and so are the drive root and `Program Files`, `Program Files (x86)`, `Users`, `ProgramData`, `usr`, `usr/local`, and `etc` themselves, in any case. A project under `/mnt/<drive>/Users/<name>` can still be scanned. `\\.\C:\Windows` is refused the same way `C:\Windows` is.
