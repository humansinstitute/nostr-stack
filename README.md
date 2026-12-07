![NStack logo](docs/assets/nstack-readme.svg)

# NStack (Nostr Stack)

Your shared business and agent memory.

NStack is a standalone Nostr-authenticated backend for people, agents and apps to
share workspace data. It provides identities and access control, workspace APIs,
record sync, file storage and optional graph capabilities.

## Getting started

Install Git, host **Bun 1.4.4**, and Docker with Compose. Start Docker Desktop on
macOS, or Docker Engine with the Compose v2 plugin on Linux, before running:

```sh
git clone https://github.com/humansinstitute/nostr-stack.git
cd nostr-stack
bun install --frozen-lockfile
bun run nstack:setup my-nstack
```

Replace `my-nstack` with your installation name: 1–63 characters, starting with a
lowercase letter or digit, followed by lowercase letters, digits, `_` or `-`.
Keep the clone in a permanent folder and reuse the same name when retrying setup
to preserve its data, credentials and identity.

Open the local URL printed by setup and follow the prompts to assign your Nostr
administrator identity. Setup generates credentials and uses bundled SeaweedFS;
you do not need to write an env file. See the [setup guide](docs/nstack-setup.md)
for resource requirements, signing options, recovery and existing installations.

To sign in you need a Nostr signer for the administrator identity: a NIP-07
browser extension such as nos2x or Alby, or an nsec entered only in that browser
tab. The browser console at `/ui` is enough to try NStack. Flight Deck/Ambulando
is a separate client application and is not required. Contributors can also
[run the API from source](docs/nstack-setup.md#run-the-api-from-source).

## Capabilities

- Nostr authentication, workspace ownership, groups and explicit access control.
- Record sync, real-time notifications and app-owned data namespaces.
- Private file storage with explicit opt-in publication.
- Browser administration at `/ui`, operator tools and an OpenAPI contract.
- Optional graph, relay, Blossom and private Git modules.

Apps own their domain schemas and interfaces. NStack stores shared data and
checks permissions; no companion client is required to try the console.
Existing client APIs and installation identifiers remain supported.

## Documentation

Start at the [documentation index](docs/README.md): **Run NStack**, **Build an
app**, or **Contribute**. It separates current guides from proposals and history.

- [Setup and recovery](docs/nstack-setup.md)
- [Application integration](.agents/skills/building-with-nstack/SKILL.md)
- [Contributing and checks](CONTRIBUTING.md)
- [Release and platform status](docs/status.md) · [Changelog](CHANGELOG.md)
- [Security reporting](SECURITY.md)
- [Compatibility names](docs/branding-compatibility.md) · [MIT license](LICENSE)

Source support does not imply activation on an existing installation. Published
launcher archives are experimental previews; check platform and validation limits
before using durable data.
