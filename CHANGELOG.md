# Changelog

## 4.0.0

- **Breaking change for custom reviewers.** Replace `recommend` with `authorization` (`in_scope`, `out_of_scope`, `unclear`). All backends require both authorization and a risk below the configured threshold for automatic approval. A partial answer can veto but cannot approve.
- Keep one review deadline across Pi classification, OMP judgment and chat. A failed model lookup stops review. Existing configuration, model selectors and grant formats are unchanged.
- Preserve user corrections and pair short replies with completed assistant proposals on the active branch. Review prompts omit internal detection labels. Set `contextMaxChars` to zero to omit conversation history.
- Defer Eval binding and task cancellation scans until an object-form tool write needs them.

### Also included since 3.1.0

- Show terminal controls and Unicode direction changes as visible escapes in approvals. Mark continuation lines in commands, code and paths without changing execution or grant matching.
- Keep native Bash and Eval on OMP and Pi. OMP retains its deny and prompt policies. Save new Bash and Eval grants only on matching successful results and track named services from native results.
- Review the input visible in `tool_call`. OMP can apply other extensions’ replacements after this check. Smart Approve no longer adds a capability marker to the Eval tool description.
- Approve bounded SSH reads for the current turn. A disclosed raw Docker log grant can cover counts and filtered previews. Combine separately approved sources within their individual limits.
- Approve a range for an SSH log-count pipeline without granting access to raw logs. Existing fixed approvals keep their original scope.
- Narrow or stop log reads with a session instruction. The optional `taskScopedApprovals` setting allows a single eligible read to continue across supported follow-ups. It defaults to off.
- Apply session limits to the total source lines requested before filtering, including supported spacing, double quotes and the compact `--tail=N` spelling. Unknown bounds on recognized reads remain blocked.
- Recheck pending approvals before handing control to the host and explain why a call needs another review. Linked children still need their own permissions.

See the [usage guide](README.md) for supported commands and host requirements.
