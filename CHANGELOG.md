# Changelog

## 3.2.0 (unreleased)

- Approve bounded SSH reads for the current turn. A disclosed raw Docker log grant can cover counts and filtered previews. Combine separately approved sources within their individual limits.
- Approve a range for an SSH log-count pipeline without granting access to raw logs. Existing fixed approvals keep their original scope.
- Narrow or stop log reads with a session instruction. The optional `taskScopedApprovals` setting allows a single eligible read to continue across supported follow-ups. It defaults to off.
- Apply session limits to the total source lines requested before filtering, including supported spacing, double quotes and the compact `--tail=N` spelling. Unknown bounds on recognized reads remain blocked.
- Recheck pending approvals before dispatch and explain why a call needs another review. Linked children still need their own permissions.

See the [usage guide](README.md) for supported commands and host requirements.
