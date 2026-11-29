# Forge broker — merge requests for runs that hold no forge token

A lance-nuit run executes code its agent can write: the project's
`.lance-nuit/project.ts`, kit pipelines, the worktree's `.git/config` (hooks,
`core.fsmonitor`). Any process of the same user can also read
`/proc/<pid>/environ`. A forge token handed to a run is therefore a token handed
to the agent.

This optional broker keeps the token out of the run. It runs as a systemd user
service, which has the real session D-Bus and so reaches GNOME Keyring, and
lends the run a closed set of operations over a private unix socket:

| Verb | Does |
|---|---|
| `ping` | lists the configured hosts and their kind |
| `find-mr` | returns the open MR/PR from `source` to `target`, if any |
| `open-mr` | reuses that MR/PR, or creates it with `title` and `description` |
| `upload-png` | uploads one PNG (checked signature, 10 MB max) to a GitLab project |

There is no free API call. The branch push is not brokered: the run pushes over
SSH with the SSH agent, `git` started without user or system config, hooks or
fsmonitor.

```mermaid
sequenceDiagram
    participant R as run (publish step)
    participant B as lancenuit-forge (systemd --user)
    participant K as GNOME Keyring
    participant F as GitLab / GitHub
    R->>F: git push over SSH (no token)
    R->>B: find-mr / upload-png / open-mr (unix socket 0600)
    B->>B: check verb, fields, host, project allowlist
    B->>K: secret-tool lookup (every call)
    B->>F: HTTPS API call with the token
    B-->>R: URL only
```

## Rules the broker keeps

- The token is read from the keyring for each forge call and never cached or
  written anywhere; revoking it in the keyring takes effect at once.
- The broker calls the forge API itself over HTTPS (Python standard library),
  never `glab` or `gh`: those binaries and their config sit in user-writable
  places (`~/.local/bin`, `~/.config/glab-cli`) that an agent could replace.
- Redirects are not followed and environment proxies are ignored, so the token
  only goes to `https://<host>`.
- Every request names `host` and `project`; the host must be configured and the
  project must match one of its `projects` patterns (`fnmatch`, `*` crosses
  `/`). Unknown verbs or fields are refused before the keyring is touched.
- The socket is `$XDG_RUNTIME_DIR/lancenuit-forge.sock`, mode `0600`, and the
  peer must be the same user (`SO_PEERCRED`).
- `install.sh` copies the script to `~/.local/libexec/lancenuit-forge/`: agents
  edit this repository, and the running broker must not pick up their edits.
- Each verdict is logged as `ALLOWED`, `REFUSED` or `FAILED`, without
  descriptions, images or secrets: `journalctl --user -u lancenuit-forge`.

What it does not protect against: an agent that can rewrite the service unit,
the config or the installed script, then restart the service, controls the
broker. The broker narrows what a run can do with the token; it is not a
boundary between two users.

## Setup

1. Install `secret-tool` if missing: `sudo apt install libsecret-tools`.
2. Install the broker and its unit:

   ```sh
   tools/forge-broker/install.sh
   ```

3. Edit `~/.config/lancenuit-forge/config.json`:

   ```json
   {
     "forges": [
       { "host": "gitlab.example.com", "kind": "gitlab", "projects": ["my-group/*"] },
       { "host": "github.com", "kind": "github", "projects": ["my-org/my-repo"] }
     ]
   }
   ```

4. Store one token per host, from a terminal of the desktop session (it prompts
   for the token, which then never appears in the shell history):

   ```sh
   secret-tool store --label="lancenuit-forge gitlab.example.com" service lancenuit-forge host gitlab.example.com
   ```

   GitLab: a personal or project access token with the `api` scope. GitHub: a
   fine-grained token with *Pull requests: read and write* on the allowed
   repositories.

5. Start it:

   ```sh
   systemctl --user enable --now lancenuit-forge
   journalctl --user -u lancenuit-forge -f
   ```

The config is read at start: `systemctl --user restart lancenuit-forge` after
editing it, and rerun `install.sh` after updating the script.

## Client side

The broker speaks one JSON object per line and answers one JSON line:

```json
{"verb": "open-mr", "host": "gitlab.example.com", "project": "my-group/app",
 "source": "feat/x", "target": "main", "title": "feat: x", "description": "…"}
{"ok": true, "kind": "gitlab", "url": "https://gitlab.example.com/my-group/app/-/merge_requests/3", "created": true}
```

A refusal is `{"ok": false, "refused": true, "error": "…"}`; a forge or keyring
failure is `{"ok": false, "error": "…"}`. A pipeline decides whether to use the
broker; the maintainer's kit uses it when `LANCENUIT_FORGE_BROKER` names the
socket, or when the default socket exists, and keeps calling `glab`/`gh` with
the user's login otherwise. `LANCENUIT_FORGE_BROKER=off` forces the latter.

## Tests

```sh
python3 -B -m unittest discover -s tools/forge-broker -p 'test_*.py'
```

They run the broker on a real unix socket against a fake GitLab and GitHub
served over local HTTP; nothing reaches a real forge or the keyring.
