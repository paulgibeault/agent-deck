# agent-deck

A local cockpit for coding agents: Claude Code, and any agent that speaks the
Agent Client Protocol (opencode first). See every session and subagent on
this machine, follow their event streams at high fidelity, inspect what they
changed, and run your own commands next to them.

Claude Code sessions started elsewhere (terminal, desktop app, IDE) are
observe-only: the deck reads what Claude Code already writes under
`~/.claude` and never touches them. Which agents the deck can launch is set
in `~/.agent-deck/harnesses.json` (see [PLAN-harnesses.md](PLAN-harnesses.md)). Sessions you start from the deck (**New session**, or `n`) run
under it, and you can send, queue and interrupt them and answer their
permission prompts. Any session that is not running takes a prompt too:
sending starts it again. **Read aloud** narrates what sessions say as it
happens. See [PLAN.md](PLAN.md) for the full design.

## Run

```bash
node server.mjs
```

Prints a URL like `http://127.0.0.1:7777/?t=<token>`. Open it; the token is
stored in a cookie so the page can be reloaded without it. The token itself
is kept in `~/.agent-deck/token`, so the cookie keeps working across
restarts. Node 20+, no dependencies, no build step.

Optional: `npm run setup-voices` adds natural voices for Read aloud,
generated on this machine (see [Better voices](#better-voices)).

### Install as an app

The deck is an installable web app. With it open, use Chrome/Edge's
"Install agent-deck" (address bar icon) or Safari's File → Add to Dock. The
app opens even when the backend is stopped: it shows a welcome screen with a
**Launch backend** button and connects as soon as the backend answers.

The button opens an `agent-deck://` link, which needs a one-time helper
install (macOS):

```bash
npm run install-app
```

That puts `Agent Deck Launcher.app` in `~/Applications`, registered for
`agent-deck://`; it starts `server.mjs` in the background (log:
`~/.agent-deck/server.log`) using the `PATH` and `node` from the shell you
installed from. Re-run it if you move the repo or change Node. The first
click asks the browser to allow opening the launcher. `npm run
uninstall-app` removes it.

Flags and environment:

| Option | Default | Meaning |
|---|---|---|
| `--port N` / `DECK_PORT` | 7777 | listen port (always on 127.0.0.1) |
| `--days N` | 3 | sessions modified within N days count as "Recent" |
| `--token X` / `DECK_TOKEN` | saved random | fixed launch token (dev convenience) |
| `--open` | off | open the browser on start |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | where Claude Code keeps its state |
| `DECK_EDITOR` | `code` | command for "open in editor" (`<cmd> -g file:line`) |
| `--no-narrator` / `DECK_NARRATOR=off` | on | turn off the generated Brief and Ask (no model calls) |
| `DECK_LLM` | `openai` | transport for the Brief and Ask: `openai` (an OpenAI-compatible endpoint) or `claude` (`claude -p`) |
| `DECK_LLM_URL` | `http://127.0.0.1:8080/v1` | endpoint for `openai` (the household model via the open-act tunnel) |
| `DECK_LLM_MODEL` | `qwen3.6-35b-a3b` | model for `openai` |
| `DECK_BRIEF_MODEL` | `DECK_LLM_MODEL`, or `haiku` with `claude` | model for the generated Brief |
| `DECK_ASK_MODEL` | `DECK_LLM_MODEL`, or `sonnet` with `claude` | model for Ask about this |
| `DECK_CLAUDE_BIN` | `claude` | CLI used for `claude -p` model calls and `/usage` |
| `DECK_AGENT_BIN` | `claude` | CLI used for deck-launched sessions |
| `DECK_GH` | `gh` | GitHub CLI the workstreams repo setup uses (point it at a stand-in to try the flow offline; the repo is cloned to `$DECK_STATE_DIR/workstreams`) |
| `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION` | unset | Microsoft neural voices for Read aloud (or set them in its settings) |
| `DECK_STATE_DIR` | `~/.agent-deck` | launch token, hidden sessions, the delete trash, Kokoro voices |

The Brief and Ask run on the household model by default, through the
open-act tunnel at `DECK_LLM_URL`. If the tunnel is down, calls fail and
retry; check it with the open-act client bootstrap's `--status`. With `DECK_LLM=claude` they call `claude -p` instead, with no
tools, no MCP servers and no session persistence, using whatever login the
CLI already has. If that login has expired the deck says so in the Brief;
run `claude` in a terminal and `/login`. To try both flows without a model,
set `DECK_LLM=claude` and point `DECK_CLAUDE_BIN` at
`test/fixtures/fake-claude.mjs` (the `agent-deck-fake-model` preview config
does this).

Tests: `npm test` (parser, index, brief scheduler, Ask and trash against
`test/fixtures/session.jsonl`; deck-launched sessions against
`test/fixtures/fake-agent.mjs`; ACP sessions against
`test/fixtures/fake-acp.mjs`). The `agent-deck-fake-agent` preview config
runs the whole deck on the fakes with a throwaway `CLAUDE_CONFIG_DIR`, so
you can try launching without a login or touching `~/.claude`. Its prompt
words steer it: "permission" asks to run a command, "slow" works for a
minute, "crash" exits with an error.

### Agents the deck can launch

The New session dialog picks the agent. By default the deck offers
**opencode on the household model** (the default, driven over the Agent
Client Protocol: `opencode acp`) and **Claude Code** (`claude -p`). opencode must be installed
and set up by the open-act client bootstrap, which points it at the model and
makes edits and commands ask first, so their permission prompts reach the
deck. Its permission choices: ask me in the deck, allow everything, or plan
only.

To change the list, write `~/.agent-deck/harnesses.json`; any ACP agent is
one entry:

```json
{
  "default": "opencode",
  "harnesses": {
    "claude":   { "type": "claude" },
    "opencode": { "type": "acp", "bin": "opencode", "args": ["acp"], "label": "opencode · household" }
  }
}
```

**Google models** (a Google AI Pro or Ultra subscription) come through the
Antigravity CLI. Install it (`curl -fsSL https://antigravity.google/cli/install.sh | bash`),
run `agy login`, then add:

```json
"antigravity": { "type": "acp", "bin": "/Users/you/.local/bin/agy", "args": ["acp"],
                 "label": "Antigravity · AI Pro", "resume": "agy --conversation {id}" }
```

Use the full path to `agy` if the deck does not have `~/.local/bin` on its
PATH. If `agy models` says the account is not eligible, follow the link it
prints once in a browser. The Gemini CLI no longer serves personal Google
accounts, only API keys and Google Cloud projects. `agy usage` shows the
five-hour and weekly limits; the deck reads it at start, after each
Antigravity turn (at most once a minute) and on Check now, and shows it in
the main menu and the usage card.

ACP sessions have no transcript file: their events stream from the
agent while the deck runs. Stopping one closes it in its agent, and sending
to it again resumes it with its context. Past ACP sessions are not
listed yet after a deck restart.

### Backends

Every session shows where its model runs: a glyph on its row in the session
list, and a chip next to its title (Local, Claude Code, Google, OpenAI). A
harness's backend follows from its agent (claude → Claude Code, opencode →
Local, agy or gemini → Google, codex → OpenAI); set `"backend"` (and optionally
`"backendLabel"`) in its `harnesses.json` entry to say otherwise.

Click the chip to **move the session** to another backend. Agents keep their
own history, so a move starts a new session on the other agent in the same
folder. Its first prompt is a handoff built from the transcript and git, with
no model call: the place, every prompt, the conversation so far, the files
touched, what is not committed yet, the last test run, and an optional "what
next". The move dialog shows the handoff; edit it before sending if you like.
Queued prompts go along, a deck-run original ends, and the two sessions link
to each other. Moving a session back to the backend it came from resumes the
original session, which hears only what happened while it was away.

Under the title, a session's place: its folder, the git worktree it is in
(when it is a linked one), its branch, and the GitHub issues and pull
requests it worked on: links in the conversation, `gh pr|issue` commands,
"fixes #N" in commits, and the branch's own PR. Titles and states come from
`gh` when it is installed and signed in. The branch's PR also shows its CI (a
dot; hover for which checks) and review state, and a branch with no PR gets a
link to open one. When a live session has finished its turn and its branch's
PR has red CI, the session needs you, like an error would. The deck checks
this with `gh` every two minutes, for live sessions only.

The status dot at the top left opens the **main menu** (or press `m`):
backend status, which agent new sessions run on, what each backend used
today (tokens, and for Claude Code the cost at API list rates, an estimate
since a plan is not billed per token), Claude Code's plan limits, and
**Restart backend**. The plan-usage ring in the title bar now appears
only while a window is filling up.

### Better voices

Read aloud speaks with the browser's voices out of the box. Three ways to
better ones, all free. In Edge, Microsoft's natural voices come with the
browser and none of this is needed.

#### Kokoro voices (recommended)

[Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) is a small open model
(82M, Apache-2.0) whose voices come close to Microsoft's neural ones. The
deck's server generates them on this machine: no account, and the text never
leaves it.

```bash
npm run setup-voices
```

That installs `kokoro-js` and the model (about 730 MB together) into
`~/.agent-deck/kokoro`, not the repo, so agent-deck itself keeps no
dependencies. It ends by generating a test sentence and, on macOS, printing
the Premium voice steps below. The running deck picks the voices up without a
restart: reopen Read aloud settings and they head the Voice list (Heart is
the default). `npm run setup-voices -- --uninstall` removes them.

The model loads on first use (under a second once downloaded, about 1 GB of
memory) and unloads after 5 idle minutes. On Apple Silicon it generates
speech about 5× faster than it plays, a sentence ahead of the one being read.

#### Mac Premium voices

Apple's Premium voices are a free download and need no setup in the deck:

1. System Settings → Accessibility → Spoken Content.
2. Next to **System voice**, open the menu → **Manage Voices…**
3. Under **English**, download a Premium voice, e.g. **Zoe (Premium)** or
   **Ava (Premium)** (each a few hundred MB). Enhanced voices are smaller
   and a step below.
4. Quit and reopen the browser. The voices appear under Local. When no
   voice is chosen, the deck picks Kokoro first, then Premium or Enhanced.

They are clearly better than the default voices, though below Kokoro.

#### Microsoft voices (Azure Speech key)

Microsoft's neural voices, through Azure AI Speech. The free tier (F0)
covers 0.5M characters a month, but signing up for Azure asks for a card.

1. Sign in to the [Azure portal](https://portal.azure.com) (a free
   [Azure account](https://azure.microsoft.com/free/) works).
2. [Create a Speech resource](https://portal.azure.com/#create/Microsoft.CognitiveServicesSpeechServices):
   pick a subscription, a resource group (make one), a region near you, any
   name, and pricing tier **Free F0**. Review + create.
3. Open the resource, then **Keys and Endpoint**. Copy **KEY 1** and the
   **Location/Region** (e.g. `eastus`).
4. In the deck, open Read aloud settings (the speaker) → **Add Microsoft
   voices (Azure)**, paste both and Save. Or set `AZURE_SPEECH_KEY` and
   `AZURE_SPEECH_REGION` before starting the server.

The deck checks the key before keeping it, stores it in
`~/.agent-deck/tts.json` (0600) and never sends it back to the page. The ☁
voices then appear under Voice. More in Microsoft's
[Speech service docs](https://learn.microsoft.com/azure/ai-services/speech-service/overview).

## What you get

- **Overview.** What shows when no session is open: sessions waiting on you
  or failing, cards for working agents with their brief, recently finished.
- **Sessions rail.** Active sessions grouped by repo, Recent, Closed, Hidden.
  Counters for working / your turn / with errors filter the list. Subagents
  show as a progress bar under their parent, running first.
  Collapse it (`[` or the panel button) to a column of chips: one per live
  session, then recent ones. The ring colour is the state, an amber chip
  pulses when Claude asked you something or wants a permission, and badges
  count errors, running subagents and queued prompts. Hover or focus a chip
  for a card with whose move it is, the current tool or question, the brief,
  any Watch item, progress, running subagents, the queue, and errors, turns,
  files, cost and model.
- **Model picker.** The title bar picks the model new sessions start
  with (Default shows what your Claude settings use, e.g. `opus[1m]`).
  The New session dialog starts on it, where a different pick applies to
  that launch only. A session that is not running starts again on it when
  you send it a prompt. For an ACP agent the list is the models it reports
  (asked once with an empty session, no model call, then kept in
  `~/.agent-deck/models-<harness>.json`), with a thinking level picker for
  models that have levels. A woken session on Default goes back to the
  model it ran with.
- **Plan usage.** A small ring in the top bar shows how full your tightest
  plan window is (green, amber from 75% or when the pace would run out
  before the reset, red when limited). Hover for each window (5-hour,
  weekly) with reset times and pace, extra-usage status, what the deck's
  own brief / Ask / quota-check calls have cost, and live session spend.
  Quota comes from the `rate_limit_event` every `claude` call reports, so it
  updates for free whenever the deck or a deck-launched session makes a
  call; if nothing has for 30 minutes while the deck is open, it checks
  with a one-word Haiku call. Click the ring to check now.
- **States.** One signal per session, the same colour in every view:
  yellow working (pulses), orange paused on your input (a permission prompt,
  or a turn that ended on a question), red the newest event is an error,
  green done, grey ended. Orange and red are **Needs you**: they lead the
  overview, fill the "need you" counter and the tab title count, and pulse
  in the rail. The status line for a red session jumps to the error.
- **Needs you events.** `lib/attention.mjs` watches the signals and turns
  each settled change into an entry with a priority and one sentence to
  speak ("release check is asking: should we ship it?"). They stream as
  `attention` SSE events (and `GET /api/attention`); the page reads them
  out through a polite live region for screen readers, and spoken
  narration will consume the same entries.
- **Which model, and how.** Every event a model produced carries a quiet
  model label (with the effort on the first event of each API response; ↻
  marks a model switch, amber a reply cut off at the output limit or
  refused). Hover it for that response: model, effort, why it stopped,
  context used of the window, cached / written / new input, output and
  thinking tokens, cache hit or the reason for a miss (model changed,
  history changed) with the tokens re-read, dropped thinking blocks, an
  estimate of the cost at API list prices (`public/pricing.js`), and the
  request id.
- **Brief.** A model-written summary of the session to date: what it has
  done, a progress bar when the work has countable units, done / next, and
  a Watch line for risks that links to the event. It refreshes on events
  that change the story, not on a clock: when the agent hands back (turn
  end, a question), when a subagent finishes, on a commit, push or PR, and
  mid-turn once enough work piles up (edits and commands count, reads
  barely do; at most every 3m, at least every 10m while it keeps working).
  Permission prompts and reads alone never refresh it. In the background,
  live sessions refresh only on handoffs, finished subagents and every 10m
  of solid work; everything else waits until opened. Each refresh is
  incremental (previous brief + new events only). The footer says how old
  the brief is and why it ran, tallies what has happened since (counted
  from the event stream, free), and shows what refreshes it next, with a
  small meter filling toward the mid-turn refresh. The live status line
  under it says what the agent is doing right now, so the brief does not.
  Folder, model, tokens, cost and what the brief itself has cost sit
  behind the ⓘ in the session's title row.
- **Ask about this.** On every list, message, command, output, file, diff,
  shell run and the brief (or press `a`). Context starts as just that item;
  chips add its turn or the session brief. Answers come from a separate
  read-only call and never reach the session.
- **Close / delete.** Close hides a session from the deck (Undo, or find it
  under Hidden). Delete moves a finished session's transcript and subagent
  files to `~/.agent-deck/trash/` after a confirm.
- **New session.** Pick a folder, write the first prompt, choose a model and
  a permission mode (ask me, accept edits, auto, plan only). The deck runs
  `claude -p --input-format stream-json --output-format stream-json
  --permission-prompt-tool stdio --include-partial-messages
  --include-hook-events`, and the session shows up like any other.
  There is no starting or stopping a session yourself: send a prompt to
  any session that is not running (the deck's or not) and the deck resumes
  it (`--resume <id>`) with that prompt, on the title bar's model and the
  permission mode it last ran with. A deck process idle for 30 minutes ends
  by itself; the next prompt starts it again.
- **Live strip and hook runs** (sessions the deck launched). While a
  message is being written, a line above Events shows its newest words, the
  tool call being filled in, the thinking-token count, or that the CLI is
  waiting on the model or compacting; it goes once the message ends and the
  transcript takes over. Each hook run (its output, exit code and time) is a
  Hook row in Events: no transcript holds those, so the deck keeps them in
  `~/.agent-deck/side/<session>.jsonl`.
- **Status.** The line just above the prompt box says whose move it is: **CLAUDE**
  (thinking, writing, running a tool, waiting on subagents, with a clock) or
  **YOU** (your turn, Claude asked you a question, or a permission prompt).
  A working session with no new events for 90s shows as **quiet**, which
  may mean a stall. Sessions waiting on an answer pulse in the rail, and the
  tab title counts the sessions waiting on you.
- **Prompt.** Sits under the brief, above the tabs, so it stays in reach
  whichever tab is open; its header line collapses it and keeps the queue
  count in view. For deck sessions there is one send button (⌘↩): it sends
  when Claude is idle and queues while it works. The deck owns the queue and
  writes only when the turn ends, so items can be moved, sent next or
  removed; then everything queued goes out together, as one message (a
  message for a subagent still goes as its own relay). Click a queued prompt to reword it in place: ⌘↩ or
  clicking away saves, Esc cancels, and the deck holds that prompt back
  while you type so a turn ending mid-edit does not send the old wording.
  **Send now** (the bolt, ⇧⌘↩) stops the current turn and sends everything
  queued, plus whatever is typed, as one message (with nothing typed it just
  flushes the queue). **Stop** (the square, ⌘.) shows while Claude works:
  it ends the turn and holds the queue. A faint power button in the header
  ends the process early if you want it gone. Prompts still queued when the
  backend stops are kept, and wait for play (▷) when it comes back.
  Subagents have no prompt box (they take instructions from their parent),
  and a session running in a terminal or the desktop app can only be
  watched; the panel says which, and mirrors that session's queue. **Attachments:** paste a file or
  screenshot into the prompt box, drop files on the panel, or use the
  paperclip in the box's corner (the New session dialog takes them too).
  Images go as images (big ones are scaled down to fit the API's 5 MB
  limit), PDFs as documents, and text files are inlined. They show as small
  thumbnails pinned in the box's bottom-right corner (the box never moves;
  they fade while text runs under them; click an image to enlarge, "+n"
  lists the rest), a paperclip count on queued prompts, and thumbnails in
  the prompt's details.
- **Permissions.** A deck session's permission prompt shows as a card with
  the command, path or plan: Allow, Allow for session (applies the CLI's
  suggested rule or mode), or Deny with an optional reason for Claude. It
  counts as "your turn" in the rail and the overview. AskUserQuestion is
  turned off for deck sessions; Claude asks in plain text instead.
- **Events.** Virtualized, dense list, newest on top. **Live** (green
  dot) keeps the list and the details pane on the newest event; picking an
  event, scrolling away or opening a file greys it out, and clicking either
  Live button (list or details) brings both back to the newest event. `tool_use` and its result fold into
  one row. Each row leads with a bare glyph: its color is the family (git,
  run, change, inspect, delegate, external, talk, system) and its shape the
  kind, classified by what happened (`public/classify.js`; a Bash command by
  what it does). Claude's description leads, the command dims after it;
  results add small facts (commit, PR, test counts); a faint duration sits
  flush right, with model, tokens and Ask on hover. The turn's last message
  is marked as its answer. Agent rows can be opened as a session or expanded
  inline. Filter box, a multi-select glyph filter (All, conversation,
  thinking, each family, errors; from All a pick isolates one kind), Live. Keys:
  ↓/↑ move, `Enter` details, `a` ask, `l` live / pause, `/` filter,
  `1`–`4` tabs, `Esc` overview, `?` help.
- **Files.** A tree of the session's folder, loaded a level at a time and
  git-aware: ignored entries hidden (or shown dim), status marks on files
  and rolled up to folders, and a dot on each file this session read (blue)
  or wrote (amber). Find-as-you-type across every file, a breadcrumb, and a
  "touched only" view of just what the session read or wrote. Keys: ↑/↓
  move (and preview), →/← open/close or go to parent, `Enter`, `e` editor.
  Picking a file renders it in Details: images on a checkerboard (click for
  actual size), SVG, PDF, audio/video, markdown rendered with its images and
  relative links working, JSON formatted, `.env` values masked, CSV as a
  table, code and config highlighted. Folders open and close in place.
- **Changes.** By turn (default): every turn that changed files, newest
  first, each file with its +/− and a small diffstat. At each turn start and
  end seen live, the deck snapshots the working tree into a git tree object
  through a private index (your index, branch and stash are untouched), so a
  turn's changes are exactly what changed, whether by tools, shell scripts or
  subagents. Turns from before the deck was watching fall back to the
  Edit/Write tool calls, with file-editing commands listed without a diff.
  Clicking a file opens a rich diff in Details: split or unified, syntax
  highlighted, with the changed words marked. The other view is the working
  tree vs HEAD, with recent commits.
- **Details.** Markdown for assistant text; side-by-side diff for Edit;
  highlighted source for Read/Write (highlight.js vendored); command +
  stdout/stderr for Bash; decoded images; subagent card for Agent; JSON for
  everything else. Copy buttons, raw-record toggle, open in editor.
- **Files.** Union of Read/Edit/Write paths and file-history records with
  counts, last touched, hot/cold. Click to view, open in editor.
- **Changes.** `git status`, numstat, ahead/behind upstream and default
  branch, recent commits for the session's cwd or worktree. Click a file for
  a side-by-side diff. Refreshes every 10s while visible.
- **Read aloud.** The speaker next to the model picker opens its settings:
  - **Narrate:** off, the selected session, or all sessions.
  - **Include subagents.**
  - **Voice:** Kokoro, Local, or ☁ Online. Kokoro voices are generated on
    this machine once installed; online voices are Microsoft's natural
    voices: in Edge they come with the browser; elsewhere add an Azure Speech
    key. See [Better voices](#better-voices).
  - **Speed.**
  - **Read:** which events to narrate (Said by default; also Needs you,
    Errors, Finished, Brief updated).
  - **Skip to the latest per session**, and **read in full** or the first
    ~600 characters.

  Each narration says the session's title, then the content, in a pane that
  slides over the details column (details keeps its state underneath).

  - The sentence being read is highlighted, along with the word when the
    voice reports it. Click any sentence to read from there.
  - Needs-you items go to the top of the queue.
  - Read aloud buttons on assistant messages, the brief and Ask answers cut
    in; the interrupted item resumes afterwards.
  - New items wait while you type a prompt and play once it is sent or you
    leave the field.
  - Media keys and AirPods play, pause and skip.

  The bell at the left of the title bar keeps every narration event, even
  with narration off. Its badge counts what is still queued. Open it with a
  click or `b`; search, then `Enter` opens an event in its session.

  Keys: `Space` play / pause, `]` next, `j` open what is being read, `r` read
  the selection, `b` the bell.
- **Background.** Commands Claude runs in the background (or that hit the
  2-minute limit and were moved there), Monitors and background agents.
  - **Strip:** while any run, a strip under the status line lists them with
    a clock and the latest Monitor event.
  - **Markers:** the rail shows ⧗ and a count, and the overview says how
    many are running.
  - **Background tab** (`5`): every task with its state, exit code, kind,
    command, when it started, how long it ran and the latest event. Filter by
    text, or by running or finished.
  - **Details:** a task's details show its command (copy, run in Shell), a
    Monitor's events, the result, and the live end of its output file. It
    refreshes every 2s while it runs.
  - **Events list:** the call that started a task carries a `background`
    button. Task updates appear as `Bg` rows rather than as your prompts.
  - **Read aloud:** "Background finished" can be narrated (off by default).
  - **Stop:** a running command's details show its pid and a **Stop it**
    button (SIGTERM to the command and everything it started). Deck sessions
    also offer "Ask Claude to stop it".
- **Processes** (`p`, or the pulse icon above the rail). A task manager for
  the agents on this machine. One `ps` reads the host, and each process is
  tied back to what the deck knows: the deck's server, every live session's
  `claude`, the Bash calls and background tasks it is running (matched by the
  exact command Claude Code wraps in `eval '…'`), Shell tab runs, MCP servers
  and the deck's own `claude -p` calls. Subagents appear dimmed under their
  session; they run inside its process. Commands that outlived their session
  are flagged **detached**.
  - **List:** a tree with CPU, memory and uptime. It shows the deck and its
    agents, or every process on the host (the deck's are tinted). Search by
    name, pid, command or session; ↑/↓ move, ←/→ collapse and expand.
  - **Details:** Overview (command, state, CPU and memory with sparklines,
    folder, user, process group, lineage and children), Agent (its session,
    task or call, one click away), Files and Network (from `lsof`), and
    Environment (secret-looking values masked until you show them).
  - **Controls:** pause/resume, terminate, force kill, plus interrupt and
    hang-up from a menu. A toggle sends the signal to everything below the
    process too. Anything that ends a process asks first. The server refuses
    pid 1, the deck itself and its ancestors, and checks the process's start
    time so a reused pid is never signalled. A deck session's Terminate goes
    through the deck's own stop.
  - **Pids link here:** the session card and session details, the Background
    tab and task details, and a running Bash call's details.
  - It polls every 2s only while open; macOS and Linux.
- **Shell.** Pilot's command runner: pick a cwd (defaults to the selected
  session's), run a command, see streamed stdout/stderr, exit code and
  duration, kill long runs. History with ↑/↓.
- **Vault.** A local-only place for files, scratch code and artifacts that
  should never reach GitHub: a git repo with no remote at
  `~/.agent-deck/vault/` (`loose/` and one folder per workstream). The vault
  glyph beside a file or image in the details pane copies it in, with a
  `.meta.json` note of where it came from; a clashing name gets `-2`, never
  an overwrite. The menu's **Vault** lists it and starts sessions inside it.
  The deck refuses to add a remote, blocks pushes with a hook, and warns if
  one appears. **Backup** is not handled here: Time Machine (or whatever
  backs up your home folder) covers `~/.agent-deck`.

## Layout and security

```
server.mjs            http + sse + tail + git + shell
lib/transcript.mjs    the ONLY file that knows Claude Code's file formats
lib/sessions.mjs      registry, buckets, subagent tree, watching, loading
lib/brief.mjs         heuristic brief (instant state, NOW line, figures)
lib/briefs.mjs        generated brief: cadence, incremental prompts
lib/narrator.mjs      one-shot `claude -p` calls
lib/digest.mjs        events -> compact text for the model
lib/ask.mjs           Ask about this: scope resolution + answer
lib/deckstate.mjs     hidden sessions, delete trash
lib/gitinfo.mjs       status / diff / log, and a session's place (root, worktree, branch, GitHub repo)
lib/ghrefs.mjs        GitHub issues and PRs a session worked on; titles via `gh`
lib/vault.mjs         the Vault: local-only git repo, append-only saves, workstream pointers
lib/handoff.mjs       the first prompt of a session moved to another backend (or back)
lib/daily.mjs         today's tokens and cost per backend, read incrementally
lib/shell.mjs         pilot shell runner
lib/agent.mjs         deck-launched sessions: queue, wake, idle stop, permissions
lib/harness/claude.mjs  driver: `claude -p` stream-json
lib/live.mjs          live strip (partial messages, status) and hook runs, kept in side files
lib/harness/acp.mjs   driver: any ACP agent (opencode), one process for all sessions
lib/harnesses.mjs     harnesses.json -> drivers
lib/acp.mjs           ACP client: JSON-RPC 2.0 over stdio
lib/acp-events.mjs    ACP session/update -> normalized events
lib/procs.mjs         process view: ps/lsof, tying processes to sessions, signals
lib/tts.mjs           Read aloud: Azure neural voices + audio cache
lib/kokoro.mjs        Read aloud: Kokoro voices generated on this machine
public/narration.js   Read aloud player: voices, queue, pane, highlights
public/speech.js      Read aloud queue + text rules (pure, tested)
public/procs.js       the process view dialog
public/               index.html, app.js, events.js, styles.css, vendor/
design/               Claude Design canvas source for the current look
test/                 node --test; fixtures/ holds a sanitized transcript
```

The server binds `127.0.0.1` only and checks the launch token (query, cookie
or `X-Deck-Token`) on every request. Transcripts contain everything the
agents saw, and the Shell tab is remote code execution by design, so never
expose the port.

Transcript parsing is incremental (byte offset + partial line), so large,
growing transcripts are never re-read. Unknown record types render as raw
events instead of failing; the format is undocumented, so re-check
`lib/transcript.mjs` after a Claude Code upgrade (verified on 2.1.284).
