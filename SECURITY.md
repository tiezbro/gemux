# Security

## Trust boundary

Run gemux in a controlled development environment with explicitly trusted projects, host adapters, programs and dependencies. Use isolated local fixtures for testing. Do not expose a public MCP listener directly to the internet. Keep the control listener on loopback and never forward it. Grant each local caller its own credentials. Use a distinct private state directory outside every workspace and extra read root.

The filesystem guard mediates gemux tools. A project test or build may execute code with the operating-system permissions of the process. Presets, argument checks, process groups and redaction do not isolate hostile repositories, privileged local software, or processes that escape supervision. Use a separate locked-down execution environment for untrusted code.

Managed writers coordinate access to a working tree. Independent editors and tools can race with filesystem operations. A rename replaces one file at a time. If a recovery is uncertain, preserve the workspace and private state together and inspect the recorded operation before continuing. Do not erase snapshots to bypass ownership checks.

## Native task tickets

The browser host reserves one page per binding and confirms a single complete wake before the first tool may return data. The application endpoint authenticates the connector. Each tool call requires a live `turn_id` for its worktree and role. A ticket is a bearer capability. Anyone with the connector address and a leaked live ticket could use it within that grant. Never forward a wake, copy it into another chat or put it in shared logs. Protect browser profiles and pairing files. Revoke affected work immediately on misdelivery.

The browser bridge listens on loopback. Keep its key separate from the public connector and all upstream tokens. An authenticated browser host can see the wakes it delivers. Only pair trusted hosts. The optional LAN console serves public summaries over HTTP. Use a trusted TLS certificate for authenticated management. Never proxy either console listener through the public tunnel.

## Handling sensitive data

An authenticated console user can request the full MCP link from the current browser. Keep the console private, disable clipboard history and synchronization before copying, and clear the clipboard after linking. A newly paired remote Host cannot claim work until its Google account has been bound.

Use only generated secrets in local configuration. Never publish credentials, MCP endpoint URLs containing secrets, snapshots, databases, receipts or raw process output. File backups can contain the original unredacted bytes. Do not keep a working tree with sensitive content in a publicly synchronized directory. When a credential is exposed, revoke it and review the corresponding activity.

## Reporting

Use GitHub private vulnerability reporting if enabled, or contact the maintainer privately through their GitHub profile. Provide the version, platform, affected boundary and a minimal reproduction with synthetic files. Do not put sensitive details in a public issue.
