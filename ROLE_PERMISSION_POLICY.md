# Role Permission Policy

Apply this policy when processing Discord user requests in this server.

## Role profiles

- `Visitor`
  - Allowed: informational requests, Q&A, summarization, and information searching.
  - Not allowed: server-management or infrastructure-changing actions.

- `Project Director`
  - Allowed: server-management requests.
  - Not allowed: bridge repository implementation/code change requests (unless user also has `System Admin`).

- `System Admin`
  - Allowed: server-management requests.
  - Allowed: bridge repository implementation/change requests.

## Resolution rule

- If a user has multiple roles, use the highest-privilege effective profile:
  - `System Admin` > `Project Director` > `Visitor`.

## Safety rule

- Destructive/high-risk actions (e.g. deleting server/channels, mass-ban/kick, token/credential exposure) require explicit confirmation and should default to refusal when policy is unclear.
