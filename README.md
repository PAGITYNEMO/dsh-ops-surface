# dsh-ops-surface 2.3.1

A reshaped, model-facing file surface for DSH: five tools, **464 wire tokens**,
**no system-prompt section**, arguments that accept the shape a model already
uses, and every constraint delivered just in time by the call that violates it.

This package is the executable half of the review in
[`REFACTOR.zh.md`](./REFACTOR.zh.md). It is a drop-in replacement for the
model-facing layer of `T-Auto/dsh-ops` — not for its Rust worker.

## Install

Requires DeepSeek Harness (DSH) `0.3.0-rc.2` or a compatible `0.3.x` release.
It was tested on Windows with Node `24.12.0`, which ships with DSH Desktop.
No Python or npm runtime dependencies are needed by the installed plugin.

From GitHub, in DSH open **Plugins → Add plugin**, enter
`https://github.com/PAGITYNEMO/dsh-ops-surface`, install it, then choose
**Enable now** if it is not enabled automatically. From a checkout, select the
checkout folder with the same dialog, or ask DSH to run
`plugin_manager action=install_bundle target="<absolute-checkout-path>"`.

The bundle mounts the five `ops_*` tools below; its default `hideOfficial`
configuration hides the official read/write/edit/glob/grep tools. If the legacy
upstream `dsh-ops` file layer is active in the same profile, disable that row
first because both provide `ops_glob` and `ops_grep`. See
[`REFACTOR.zh.md`](./REFACTOR.zh.md) for the design rationale and upstream attribution in
[`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md).

## 2.3.0 fidelity and fence update

2.3.0 keeps the 464-token wire contract and closes the silent-mutation gaps
found in the 2.2 audit:

- `edit` requires an explicit `new_string` (`""` still deletes). It preserves
  UTF-8 BOM and UTF-16LE/BE encodings, and rejects invalid UTF-8 as `ENCODING`
  instead of round-tripping replacement characters into the file.
- Reads stay strict, but `grep` still searches non-UTF-8 files with replacement
  characters (ASCII matches keep working) and announces that in a note.
  Malformed odd-byte UTF-16 is refused instead of being silently truncated.
- An LF-shaped multi-line `old_string` now matches a CRLF file after an exact
  match fails; inserted newlines follow the file's style. Both conversions are
  announced in the receipt (`[line endings: ...]`), never silent.
- An edit keeps the new revision for `STALE` detection but clears observed line
  ranges, so unread lines come back as a body, not as an "unchanged" pointer.
- Numeric strings (`offset: "2"`) are accepted; top-level range fields apply to
  a scalar/string `files`; clamps and ignored unknown keys are announced;
  invalid batch entries become per-entry `INVALID_ARGUMENT` rows instead of
  vanishing.
- The 100 KB call budget is checked before a file is admitted (the old loop
  could return 120 KB from three 40 KB files). `glob`/`grep` now say when the
  scan stopped early and never render a truncated scan as "no matches".
- Observation keys and write/edit targets use the canonical path: junctions,
  symlinks and Windows casing aliases share one revision; writing through a
  link updates its target; credential/workspace fences inspect the resolved
  target (`.credentials.yaml` and friends are denied too). The Windows rename
  fallback moves the old file aside and restores it if the replacement still
  fails.
- The gates are now **57 assertions** (was 44); wire cost is still 464/480 and
  friction is still 14 recovered, 0 rejected/silent/wrong.

Known boundary: `ops_grep` still uses JavaScript `RegExp` on the calling
thread, so a deliberately catastrophic regex can block; there is no regex
timeout in this release.

## 2.3.1 open-source packaging

- Removed the hard-coded `dsh-ops-file` override from the default patch. A fresh
  profile without the legacy upstream bundle now installs without a
  `patch: entry "dsh-ops-file" not found` warning. If you are intentionally
  upgrading a profile where upstream `dsh-ops`'s file component is enabled,
  disable that row before enabling this bundle: both register `ops_glob` and
  `ops_grep`.
- Added package metadata, MIT licensing and upstream attribution.

## 2.2.0 security update

2.2.0 adds a credential/symlink read fence, a workspace write fence
(`workspaceRoot` + explicit grants, symlink-canonicalized), atomic writes with
a 2 MiB cap, and grep output that preserves indentation. Wire cost is unchanged
at 464 tokens.

## What it is

| | host tools | dsh-ops 0.5.0 | this package |
| --- | ---: | ---: | ---: |
| fixed cost per request | 615 + **124** = 739 | 2 898 | **464** |
| system-prompt prose | 124 | 604 | **0** |
| `read` 40 lines | 712 | 717 | **672** |
| `grep` 116 matches | 2 207 | 2 073 | **1 709** |
| 8 files read | 512 tok / **8 requests** | 1 request | **191 tok / 1 request** |

The host column includes its five `tool:*` prompt sections, measured live in
`test/friction.mjs`; earlier drafts of this README omitted them and understated
the baseline by 124 tokens. The `dsh-ops 0.5.0` column is the candidate with the
three upstream patches from `REFACTOR.zh.md` §7 applied (`grep` 5 491 → 2 073,
`read` 734 → 717).

All figures are cl100k_base tokens measured on a real host; see
`test/ab.mjs` / `test/budget.mjs` / `test/friction.mjs`.

## Design rules

1. **Price a constraint by how often it is transmitted.** A rule that is always
   true costs a request every time it is written down; a rule that is rarely
   violated costs one call when it is. Prose is for cross-tool routing only.
2. **Wide door, narrow desk.** The schema declares one canonical shape; the
   executor accepts the model's prior spelling (`path`, `oldText`, scalar
   `files`, `pattern: []`) and maps it. A rejected call costs a whole request,
   a mapped one costs nothing.
3. **Silence on syntax, speech on semantics.** A repaired spelling produces no
   note. A repair that changed the outcome (dropped files, clamped range, a
   reinterpreted key) says so in one bracketed line.
4. **Continuation is derived, not serialised.** `[+98 lines; offset=401]` is nine
   tokens and can be used without thinking; a JSON resume handle is about thirty
   and says nothing the model could not compute.
5. **Constraints live in errors.** `STALE`, `AMBIGUOUS`, `READ_ONLY`,
   `OUT_OF_RANGE`, `INVALID_ARGUMENT` each carry a code, a cause and a next
   move. The happy path says nothing about itself.
6. **Shapes follow priors.** Argument names are the host's own (`file_path`,
   `old_string`, `new_string`, `replace_all`, `include`), so training transfers
   without a prompt explaining the difference.
7. **Preconditions are derived, not restated.** A per-session observation ledger
   knows which revisions the model has actually seen, so no mutation takes an
   `expectedRevision` and no edit costs a round trip to fetch one.
8. **Authority is a write fence, not a mode string.** `read-only` refuses
   mutations; `workspace-write` confines `write`/`edit` to the host policy's
   `workspaceRoot` plus explicit writable roots, and resolves symlinks before
   touching the file; `danger-full-access` opens. Reads keep the host's
   OS-readable semantics.
9. **One unbounded line is still a bound.** A line larger than the 40 KB file
   budget returns `LINE_TOO_LONG` with a next move instead of returning the
   line and bypassing the cap.

## Use

```js
import * as Surface from 'dsh-ops-surface'
// host row config
{ hideOfficial: true }
```

`hideOfficial` is deny-only and best-effort: if the host cannot scope a
restriction, both surfaces stay visible. Hiding costs one thing — a model that
calls `read` out of habit — so a `tools/pre-execute` listener answers that call
with `read is not available in this session: call ops_read({...})` instead of
`unknown tool`. It is paid only on the stray call; a stub schema would be paid
on every request.

## Tools

`ops_read` (batched, 1–16 files, byte-capped) · `ops_write` · `ops_edit` ·
`ops_glob` · `ops_grep` (`content` / `files` / `count`)

## Develop

```console
npm install            # devDependencies: the host packages + a real tokenizer
npm run build          # tsc -> lib/
npm test               # 57 assertions: contract, behaviour, normalisation, write fence, gates
node test/budget.mjs   # wire budget: 464 / 480
node test/friction.mjs # fixed cost + 18 prior-shaped calls (0 silent, 0 wrong)
DSH_OPS_V1_LIB=<path-to-dsh-ops-0.5.0/lib> node test/ab.mjs
                       # optional: host vs 0.5.0 vs this package, same content
```

The wire budget in `src/contract.ts` is a gate upstream applies only to its cheapest
configuration: `resident-tools.test.mjs` pins the minimal resident surface at 242 cl100k
tokens, while the Standard mode every session runs transmits 2 898 and had no ceiling.
This package budgets the whole surface, including the prompt section (zero).
