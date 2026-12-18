---
"@kitsunekode/sweep": patch
---

Bind interactive apply confirmations to the exact reviewed epoch. The dialog now owns an immutable copy of the ordered candidates, target identity, risk totals, policy, mode, backend and scan generation it displays; rescans, queue or configuration changes, folder switches, scope/risk changes, backend flips, or candidate replacement close the confirmation instead of letting consent widen or redirect. Caller-owned scan plan objects are cloned before review, so mutating them after the dialog opens cannot change what applies. The confirmation also discloses how many blocked rows remain protected and keeps target names plus hidden counts legible from 60 through 120 columns.
