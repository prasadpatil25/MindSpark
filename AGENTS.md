# AGENTS.md

Rules for anyone changing this repository, human or AI agent. Code comments and
CI cite these by number ("AGENTS.md rule 2"), so keep the numbering stable:
add new rules at the end, never renumber.

[CONTRIBUTING.md](CONTRIBUTING.md) covers setup, the test harness and what CI
runs. This file covers the conventions that are easy to break without noticing.

## Rules

### 1. No runtime dependencies, no build step

MindSpark self-hosts from plain files: `public/app.js` is loaded as written,
and `server.js` needs nothing but Node 22 (built-in HTTP and `node:sqlite`).
Do not add a package the app needs at runtime, a bundler, a transpiler or a
framework. Dev-only tooling is a separate question; raise it in an issue first.

### 2. No em dash (U+2014) in anything we author

Use a hyphen, a colon, or rewrite the sentence. This applies to code, comments,
Markdown, HTML, CSS, JSON and YAML. CI fails on it (`.github/workflows/ci.yml`,
"No em dashes"). The character is nearly invisible in review and creeps back in
through generated or pasted text, so a human check does not hold.

### 3. One implementation per behaviour

When two features need the same plumbing, it lives once and each feature
supplies only what differs. Examples already in the code: the shared canvas
loop for the animated looks (`LOOK_FX` in `public/app.js`), the forge
descriptors (one `FORGES` entry per forge, never `if(forge.id==='github')`
inside `CloudStore`), and `LLM_SHAPES` for AI providers. Copying a block and
editing it is how two versions drift apart and one of them stops being tested.

### 4. Tests run the shipped code

`test/helpers/load-app-fns.mjs` lifts functions and constants out of the real
`public/*.js` files. Do not test a copy, and do not bend the code to dodge the
harness. If you rename a function a test names, update the test. Anything you
could only check in a browser, say so in the pull request.

### 5. A failure the user could lose work over is never silent

An empty `catch(e){}` is fine for best-effort storage writes, DOM teardown and
cosmetic work. It is not fine where an error can lose edits, leave local and
remote state disagreeing, or make a click do nothing: there, `console.warn`,
and `toast()` too if the user started the action.

## Data tables

Registries are flat tables, one row per item, readable top to bottom:
`PREFS` (every `localStorage` key), `LOOKS`, `LLM_BUILTIN`, `FORGES`. Prefer a
new row over a new special case in code. Several have guard tests: for example
`test/prefs-registry.test.mjs` fails when a `mindspark:` key is written
anywhere in `app.js` without a `PREFS` row.

## External hosts need a CSP entry

The Content-Security-Policy is what stops injected script from sending a
stored forge token or API key to another origin: `script-src` has no external
host and no `'unsafe-inline'`, and `connect-src` is an allowlist. Every
external origin the app talks to must be listed, and adding one widens that
allowlist, so add only what a feature needs.

The policy is written in three places, and `test/csp.test.mjs` fails if they
drift:

| Copy | Used by |
|---|---|
| `public/index.html` (`<meta>`) | Every deployment, and the only one GitHub Pages honours |
| `public/_headers` | Cloudflare Workers / Pages |
| `server.js` | The local SQLite server (`EXTRA_CONNECT_SRC` adds origins without a code change) |

Exported standalone HTML carries its own policy (`STANDALONE_CSP` in
`public/app.js`). Keep every script in a file (`boot.js`, `sw-register.js`),
never inline.

## Accessibility

The canvas is `role="tree"` and each node a `treeitem` with `aria-level`,
`aria-selected` and, when it has children, `aria-expanded`
(`nodeAria()` in `public/app.js`). Selection changes are read out through the
`#a11yStatus` live region. The outline dock is a keyboard-navigable tree
(arrow keys, Home/End, Enter). A new control needs a visible label or an
`aria-label`, and must be reachable by keyboard.
