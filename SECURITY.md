# Security Policy

## Supported Versions

OneWrite is currently in experimental `0.x` development. Security fixes are applied to the latest `0.x` release line on `main`.

| Version | Supported |
| :--- | :---: |
| `0.1.x` (`main`) | Yes |
| `< 0.1.0` | No |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities (such as fail-closed `AccessPolicy` bypasses, cross-tenant `scopeId` idempotency or stream leaks, or SQL identifier injection) through public GitHub issues.

Report vulnerabilities privately through one of the following channels:

1. **GitHub Private Vulnerability Reporting (Preferred):** Open a private advisory at `https://github.com/huanglvjing/onewrite/security/advisories/new`.
2. **Email:** Contact the maintainer at `<huanglvjing@users.noreply.github.com>` (replace with your direct security contact email if self-hosting a fork).

### What to Include

- Affected package(s) and version (e.g., `@onewrite/core@0.1.0`).
- Runtime environment (Node.js or Bun version, SQLite driver).
- Minimal runnable reproduction script showing the unexpected behavior.
- Potential impact (e.g., tenant isolation, authorization, denial of service).

### Response Commitment

OneWrite is maintained on an open-source **best-effort** basis. We aim to acknowledge receipt of private vulnerability reports promptly, validate the reproduction, and coordinate a patch and disclosure note once a fix is ready.
