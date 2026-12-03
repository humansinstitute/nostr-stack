---
name: building-with-nstack
description: Build or review an independent app using NStack; choose connection, identity, app data, local replication and private storage contracts. Use for NStack integrations, not operating or deploying the backend.
---

# Building with NStack

NStack is a reusable backend. The app owns its namespace, tables/collections, fields, storage use and domain behaviour. Normal app features should use supported contracts without changing NStack.

## Start with the application

Identify four separate things: backend instance (service URL), workspace (data/access boundary), app/schema namespace (data vocabulary), and signing user or agent (authority). A namespace identifies neither an official binary nor a permission grant.

Preserve the product's connection choice: consumer apps commonly accept a user's NStack; an operator-chosen fixed NStack is equally valid. Ask only if this choice is unresolved. Never add an endpoint chooser to a deliberately fixed app.

Before implementation, read [contracts](references/contracts.md) for connection/auth and the selected data/storage surface. Verify its current source and target-instance availability. Distinguish **principle**, **implemented contract**, and **deferred work** in the proposal; a source route is not proof of deployment or complete product support.

## Design the client

For consumer apps, replicate authorised data to the native device or browser for local search, joins and decryption. Choose a bounded working set, paging/filtering/content-type queries, cache lifetime, conflict handling and any offline writes for this app. NStack primitives do not automatically provide offline behaviour or require downloading everything.

Separate authentication (who signed), authorisation (what that identity may do), and decryption (which private content its keys unlock). Other apps and agents can use a published schema through supported APIs when authorised, without bespoke app integration. An agent signs as itself with actual permissions/delegation; retain key custody and approval boundaries. Never export owner keys or impersonate the owner to resolve a denial.

NStack enforces server-verifiable identity, isolation, structure and concurrency. Clients validate decrypted fields and domain constraints; the server cannot validate encrypted plaintext. Quarantine invalid records where appropriate so one bad record does not crash replication. This baseline does not solve malicious authorised writers.

For private content, encrypt on the client before upload so the provider cannot read the content; some metadata remains visible. Explicit public content is valid. Read the encryption gates in [contracts](references/contracts.md) before promising any private feature, especially native clients or media. Unsupported encryption must fail closed, with no plaintext fallback.

## Deliver a checked integration

Use [examples](references/examples.md) when choosing a consumer working set, fixed backend, or cross-schema agent flow. Name the chosen contract, permissions, crypto support, query/cursor rules and stale-write behaviour. Verify positive and denied access, concurrent changes and invalid decrypted input at the scope actually available; distinguish fixture, live API and device evidence.

Generic history, reversible deletion and recovery are architectural direction whose availability varies by contract. Use only verified existing operations. Signed publisher schemas and owner-approved schema-version upgrades are deferred until tooling/workflow is designed; current manifest approval is not that future trust system. Optional attestation is outside the baseline. Keep app behaviour in the app; report a reusable backend capability gap separately rather than inventing routes, SDKs, governance or recovery implementation.
