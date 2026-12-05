# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue:

- **Preferred:** open a private advisory at
  <https://github.com/prasadpatil25/MindSpark/security/advisories/new>
  (the "Report a vulnerability" button on the repository's Security tab).

Include what an attacker can do, the steps to reproduce it, and the version or
commit you tested. A proof of concept that shows the impact is welcome; please
do not test against other people's maps, rooms or accounts.

You can expect an acknowledgement within a few days. Fixes are made on `main`
and deployed from there; there are no separately maintained release branches.
Once a fix is out, the advisory is published with credit to you unless you
ask otherwise.

## Supported versions

Only the latest `main` (and the hosted deployment built from it) receives
security fixes. If you self-host, update to the latest `main`.

## Scope

In scope:

- `public/` - the client, including how it stores forge tokens and AI keys in
  the browser, and its Content-Security-Policy.
- `server.js` - the self-hosted server and its access token.
- `worker/` - sharing, live sessions, access lists and OAuth.

Out of scope:

- The self-hosted server reachable without `ACCESS_TOKEN` on a network you
  exposed it to. It has no user accounts by design; the README says so.
- AI providers, forges and other third-party services themselves.
- Findings that need a compromised browser, device or extension.
