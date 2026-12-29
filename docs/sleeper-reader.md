# Repeatable Sleeper offer checks

The reader uses one league config, by default the git-ignored
`.local/league.json` (copy `league.example.json` to start). It resolves your
roster from your Sleeper user ID on each live read.
It requires macOS and Python 3.10 or later. There are no packages to install.
The [supported architecture](adr/0004-reader-snapshot-boundary.md) keeps
the reader independent of Node. The TypeScript evaluator reads the saved
file and never invokes the reader or accesses the session.

## Optional authenticated reader

The offer reader is **optional and off by default**. Only the reader's
`connect` and `offers` commands send the session. `status` checks it locally.
The evaluator, backtest and all tests work without it.

What it is, factually:

- It uses **your own** Sleeper session, not an application credential or a
  supported OAuth grant. This repository does not explain how to obtain one.
- It sends **read-only** queries to Sleeper's **undocumented** GraphQL
  endpoint. That endpoint can change or break without notice, and automated
  use of it may not be permitted by Sleeper's terms. **Review Sleeper's terms
  of service yourself** and decide whether to use it; this project makes no
  claim that such use is allowed.
- The session is stored only in the macOS Keychain, never in files, arguments,
  logs, or snapshots.

If you choose to use it, run this in your own Terminal, never by pasting the
credential into chat or a shared session:

```bash
python3 <repo>/scripts/sleeper_reader.py connect
```

The reader asks for the session value at a hidden prompt. Setup refuses to
continue if hidden input is unavailable. The value does not appear on screen,
enter shell history, or become a command argument. Treat it like a password.

Only the dedicated generic-password Keychain item is stored/updated:

- Service: `dynasty-gm.sleeper`
- Account: the `account` value in `.local/league.json`

macOS may ask for permission to read this item, using a system dialog and your
Mac login password. Never enter that password in chat. The reader does not grant
all applications automatic access: native Keychain storage resets all decrypt
access lists to empty trusted-app lists, including when replacing a session.
No connection-success message is printed
until an authenticated, read-only pending-offer query succeeds. If validation
fails after storage, the saved item remains, and the message says it was stored
but not verified.

## Repeatable checks

```bash
python3 <repo>/scripts/sleeper_reader.py offers
```

This retrieves live proposed trades, classifies incoming/outgoing, decodes
player names and original pick owners, shows warnings, and saves a private
timestamped snapshot. An assistant working in this local workspace can invoke
the same command, subject to network/Keychain permissions, without seeing the
credential in tool output.

For machine-readable output of the same sanitized report:

```bash
python3 <repo>/scripts/sleeper_reader.py offers --json
```

To check local credential availability and optional expiry hints, without a
network read or printing the credential:

```bash
python3 <repo>/scripts/sleeper_reader.py status
```

`status` does not prove that the server still accepts the session. JWT hints are
decoded without signature verification and are explicitly labeled unverified.

## Safety and limitations

- This is an unofficial, undocumented authenticated API, not a supported
  Sleeper OAuth connection. Endpoint or response changes can break reads, and
  the platform's terms may not allow this use.
- Persistent does not mean permanent. An expired/revoked/replaced session needs
  a fresh session value and another local `connect` run; no automatic refresh has
  been verified or implemented.
- The session itself may authorize account changes. **Read-only is enforced by
  this reader**, not by a limited-permission token. Other software with the
  credential could have broader access.
- There are no accept, reject, counter, cancel, lineup, waiver, drop, or trade
  submission commands, and no generic GraphQL/query flag.
- The authenticated request is sent only to `https://sleeper.com/graphql`;
  redirects are refused, and public decoding requests carry no session header.
- No passwords or tokens are stored in source, `.env`, offer files, or logs.
  Upstream error bodies and tracebacks are suppressed rather than printed.
- Public name/ownership data can be cached by Sleeper. Ownership conflicts are
  flagged; the reader never silently reverses a pick's direction to fit a guess.
- Proposals are timestamped observations, not guarantees that offers remain
  available. A query-limit warning means the list may be incomplete; omitted
  earlier offers then have undetermined status, not a disappearance claim.
- FAAB components, if present, are explicitly shown as unresolved and must be
  verified in Sleeper before evaluating the complete deal.
- No background polling, recurring automation, or hosted service is created.

## Saved snapshots

Both commands use the `sleeper/` directory beside the selected league config.
The default remains the ignored `.local/sleeper/`. An empty or unset
`DYNASTY_GM_CONFIG` selects the default. A relative override starts at the
process working directory. Run both commands from the repository root or use
the same absolute config path. Keep each league/account in its own private
directory outside Git or under the ignored `.local/` tree. Two config files
in the same directory share an inbox. This repository also ignores the
reader's latest, history, lock and temporary files in relocated `sleeper/`
directories. Other repositories and custom config filenames need their own
privacy protections.

The config's parent directory follows the filesystem's interpretation of
directory links and `..`. The reader resolves that directory before loading
the account. Switching a profile link during a read leaves publication in the
original directory. A link to the config file itself keeps the inbox beside
the link. Use a real private directory for the config and snapshots. The
reader refuses a symlinked `sleeper/`, `.lock` or `latest.json`.

**If you previously relocated the config**, the reader used to write to
the repository default even though the evaluator looked beside the config.
Neither command searches other directories or moves existing history. Run
`offers` with the intended config to start or refresh its inbox.
An empty destination starts a new change baseline. A prior latest snapshot
for a different league, user or roster blocks publication and evaluation.

**New season:** Sleeper gives the league a new ID each season. After updating
`leagueId`, move the whole `sleeper/` directory somewhere private outside Git,
then run `offers`. Moving only `latest.json` is not enough, because the reader
also checks the history files.

- `latest.json`: last successfully saved decoded report and change summary.
- `snapshot-*.json`: individual successful observations with unique names.
- `.lock`: serializes concurrent snapshot writes.

Use a dedicated inbox. The reader checks ownership and validates the previous
file before tightening permissions. A different account, an unreadable prior
report or an unrelated nonempty directory on first use blocks publication.
The lock must be empty. The lock and latest must each be regular files with
one link.

If the first write stopped after saving history, retry with the same profile.
When `latest.json` is missing, the reader checks every history file and
nonempty temporary file against the configured league, user and roster.
Unreadable or mismatched files block publication. Empty temporary files alone
cannot establish ownership. Only `latest.json` supplies the previous report
for changes. A successful retry starts a new baseline and leaves the earlier
files in place.

The reader selects the fields once for each new report. Under the lock it
validates the prior report and compares the two `retrievedAt` times. An older
pending read cannot replace a newer one, even if decoding finishes later.
Equal instants are allowed. Retry `offers` to get a fresh read. The same limit
of 4,194,304 characters applies on read and write, including changes,
indentation and the final newline. An older or oversized report leaves both
history and latest untouched.

The reader verifies the config directory and keeps the inbox open through
locking, both writes and temporary file cleanup. Renaming a directory cannot
redirect those operations into a replacement profile. The reader checks the
directory and lock before each atomic replacement. If either check fails
before replacing latest, check the selected profile before retrying. A failed
replacement leaves the prior latest intact, though a new history file may
already exist. A busy writer fails promptly and can be retried.

Replacing `latest.json` completes the save. If the final path or lock check
fails or the reader has trouble closing the inbox, `offers` still exits
successfully and prints the saved report. It warns on stderr and omits the
path. Check the selected profile before using that inbox. A retry would
compare against the report just saved.

Text and `--json` use that command's published report even if another writer
immediately refreshes latest. Labels are limited to 150 characters after
filtering control characters. An alias left blank by filtering or clipping
displays as `Unknown manager`.

Player IDs are digits, or two or three capital letters for a team defense
(such as `DET`). Any other player ID fails the whole read.

New proposal IDs must be strings of 1 to 24 ASCII digits. Keep every digit,
including leading zeros. The [public transaction examples](https://docs.sleeper.com/#get-transactions)
show decimal strings. The 24-digit limit is a local compatibility policy
shared with the evaluator, `--offer` and `--record`. Sleeper does not document
that limit for pending offers. An incompatible new ID fails the whole read
before publication. The reader still accepts the broader digit strings from
older v1 files when computing changes. The evaluator skips incompatible rows
and reports the malformed count while retaining readable peers.

The reader rejects a malformed or duplicate proposal in a new batch. In a
saved file, the evaluator excludes every occurrence of a duplicate ID from
decisions, even if one copy is malformed. It can display older entries missing
the version, status, consent or per-offer times. Missing consent cannot
establish an actionable offer. The reader requires a complete, valid prior
v1 report for changes and refuses to replace an unreadable latest file.

Successful publication sets the snapshot directory and its `.local` parent,
if present, to mode 0700. New files and the lock use 0600. Headers, credentials
and unrelated manager metadata are excluded. A failed query or validation
does not replace `latest`.
History is not automatically deleted. A proposal disappearing from a later
snapshot means only **no longer proposed**. Its final disposition is unknown.
When a read hits the query limit, missing IDs go in `absenceUndetermined`
instead. `observedAt` records offer creation when available, while
`retrievedAt` is the time of the pending read used for freshness.

To disconnect, remove only the item named `dynasty-gm.sleeper` for your configured account in
Keychain Access. Removing the local item does not revoke a session at Sleeper;
account-side session revocation is a separate action not performed by this tool.

## Tests

```bash
python3 -m unittest discover -s tests/sleeper -t tests/sleeper -v
```

Tests use synthetic fixtures, temporary storage, and fake HTTP/process
boundaries. They never inspect or modify the real Keychain or send live requests.
The reader tests compare output and disk with [reviewed v1 reports](../tests/parity/reader/v1/).
On Node 24, `npm run check` independently verifies the evaluator against
the same reports.
