---
"@kitsunekode/sweep": patch
---

The terminal UI's colour-depth output wrapper (used when the terminal reports 256, 16 or no colours) now works on raw bytes. OSC, DCS, APC (Kitty graphics), PM and SOS strings pass through byte for byte, as do CSI sequences that end in `m` but carry a private marker (such as `CSI > 4 ; 2 m`) and output that is not valid UTF-8. Only colour SGR in normal text is down-converted.
