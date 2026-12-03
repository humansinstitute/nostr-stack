# Decisions in small apps

## Consumer: Field Notes

A browser or native field journal lets the user bring a NStack URL and choose an authorised workspace. Its app namespace defines notes and attachment references; the signing person is independent of that namespace. Replicate a recent-notes working set locally and fetch older pages on demand. Search and join decrypted notes with local attachment metadata. Decide explicitly whether edits queue offline, how retries preserve mutation IDs, and how stale versions reach a conflict UI.

Private note bodies and photos require a verified encryption path on every participating client. Current E1 pilot restrictions do not establish generic encrypted App Data or native/media support. If those requirements are unsupported on the target, report the gap and hold that feature; uploading plaintext with a private ACL would still let the provider read it. A deliberately public specimen photo can use explicit public storage independently.

The mistake is treating “NStack supports sync and storage” as a complete encrypted offline journal SDK. Pick the actual contract first; document unsupported requirements before implementation.

## Fixed backend: Account Desk

An account-management app intentionally uses its operator's NStack and a fixed app namespace. Preserve that endpoint configuration and its permissions. There is no requirement to add user-selected endpoints or portability UX. It may use authorised online queries where local replication adds no value; if it caches records, define retention and reauthorisation. The namespace still confers no authority on arbitrary copies of the binary.

## Agent: reading another app's schema

A planning agent wants permitted Field Notes records to prepare a weekly summary. Read the published schema, selected API contract and exact workspace binding. Sign requests as the agent, obtain explicit read authority from an authorised manager, and obtain the separately required crypto capability/key grant through the approved custody path. Successful NIP-98 authentication alone supplies neither permission nor a decryption key.

Use a bounded authorised query or sync, validate decrypted fields, and retain provenance. If summaries are written into another namespace, verify that target's independent registration and write permissions too. A routing app identity/header is not the data namespace or a permission grant. On denial, request the narrow missing authority through the existing approval path; neither owner signing nor an official-app integration is a workaround.
