# Research documentation policy

Owner-specific trading research, broker history, strategy scorecards, realized outcomes, exposure analyses and experiment reports are private operational evidence. Keep them in the owner-controlled private evidence store, not in this public repository.

Public research documentation may describe algorithms, test methodology, synthetic examples, acceptance criteria and reproducible evaluation procedures. It must not contain real account rows, broker exports, transaction timestamps, account identifiers, exact financial exposure or owner-specific performance results.

CI fixtures must be fabricated and clearly labeled synthetic. A report that needs real broker or account evidence must consume it as an explicitly supplied private input and write its output outside Git with owner-only permissions.
