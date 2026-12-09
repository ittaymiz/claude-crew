# Claude Crew

A local dashboard for people who run many Claude Code sessions at once. It shows every session on your Mac, the agents each one started, the PRs they opened, and which ones are waiting for you.

![The board: two sessions wait for an answer, two finished, four are working](docs/screenshots/overview.png)

It is one Node file and one HTML page, with no dependencies and nothing to install. It reads the files Claude Code already writes under `~/.claude` and serves a page on `http://127.0.0.1:4317`.

Not an official Anthropic project.

## Why I built it

With one Claude Code session, you watch it work. With six, you stop watching. One is building a feature with a team of agents, one is waiting on CI, one asked you a question twenty minutes ago, and one finished an hour ago and you never looked.

The work runs in parallel. You still don't. Every switch costs you: you have to find the right window, scroll back, and remember what that session was doing and what it needs from you. Most of my lost time was not Claude being slow. It was a session sitting idle because I didn't know it was done.

Claude Crew is the page I keep open on a second screen to answer three questions without opening any session:

1. Which sessions need me right now, and for what?
2. What is each session and each of its agents doing?
3. What has each session produced (PRs, finished work)?

## Quick start

You need Node 18 or newer. The dashboard is built and tested on macOS.

```bash
git clone https://github.com/ittaymiz/claude-crew.git
cd claude-crew
node server.js
```

Open http://127.0.0.1:4317 and leave it open. It refreshes every 2 seconds.

To try it with made-up sessions (nothing read from your machine):

```bash
DEMO=1 node server.js
```

All the screenshots in this README come from demo mode.

## What you see

### Your turn: everything waiting for you, at the top

![Your turn with a question and a plan](docs/screenshots/your-turn.png)

Sessions that need you go to the top of the page, above everything else.

A session that is blocked on you gets a red card. The card shows the actual question, with every option and its description, the way Claude Code shows it. The "(Recommended)" option is green. A plan waiting for approval shows the plan text. A permission prompt shows the tool and the command. Above it are the last lines Claude wrote, so you have the context before you switch.

A session that finished its turn in the last 24 hours gets an orange card with the first lines of its final message. Often that is enough to know if you need to open it at all.

Each card has buttons to clear it:

- **Got it** hides the card until that session finishes again.
- **Later** folds a question to one line of chips, so it stops taking space. If the session asks something new, the card opens again by itself.
- **Hide all finished** clears the orange cards in one click.

![Questions folded for later](docs/screenshots/later.png)

The browser tab title starts with "🙋 2 need you", so you see it from any tab.

### The board: one card per working session

Sessions that are working sit side by side, packed in columns. Each card has the session's state (busy, watching, idle), the project, the model and effort, when it last wrote, and what it is doing right now.

A session running a workflow shows its phases, a progress bar, and the whole team as small avatars in phase order. The agents working right now get a line each with the tool and command they are running.

![A feature team in the build phase](docs/screenshots/workflow-card.png)

A session that sent out helper agents shows all of them, working and done, so you can see how far a fan-out has gone.

![Three helpers working at once](docs/screenshots/helpers-card.png)

Each agent type gets an animal (owl for the PM, lion for the lead, fox and panda for two devs, a detective for QA, a squirrel for Explore). After a day you read a card at a glance.

### PRs on every session

Each card lists the PRs the session worked on, with title and state (open, draft, merged, closed). A PR that a subagent opened shows that agent's animal. Click a PR to open it on GitHub. Open PRs come first.

PR titles and states come from the `gh` CLI. Without `gh`, you still get the PR numbers and links.

### Goals and the watchdog

If you use `/goal` in Claude Code, the Goals tab shows each goal, every time Claude stopped, what the judge said, and what the session is waiting on.

![The Goals tab](docs/screenshots/goals.png)

The watchdog reads the goal's PRs every minute: checks, unresolved review threads, new reviews. When a session should act (fix a failing check, resolve threads, or end its turn because everything is green), it writes the exact message to send. The included `goal-watcher` skill sends it for you (see below).

![A session waiting on CI with a goal](docs/screenshots/goal-card.png)

When a goal is met you hear a sound and get a macOS notification.

### Read any transcript without switching

Click any session or agent to open its recent activity in a side panel: the task it got, what Claude said, each tool call and result.

![The transcript drawer](docs/screenshots/transcript.png)

### Jump to the session

The ↗ button opens the session where it runs. VS Code sessions open in VS Code, in the right window. Sessions from the Claude desktop app's Code tab open in the Claude app, on the right session. If the app is minimized, the button brings it back.

### Alerts

Every change (an agent finished, a workflow failed, a session went idle, a goal was met) shows a toast and plays a sound. The card keeps a badge until you click it. The sound button switches between a spoken sentence that says what changed, beeps, and silent. The bell keeps a list of everything that happened since you opened the page.

### Other views

**Detailed view** (header button) shows the older full-width layout with a "Roll call" list of every working agent across all sessions. The **nap room** at the bottom lists idle sessions, newest first. **Show finished agents** adds the done agents back onto the cards.

![The detailed view with the roll call](docs/screenshots/detailed-view.png)

## From one session at a time to many

This is how I use it day to day.

I start a session per task. Big tasks get a workflow (for example a team with a PM, a lead, two devs and QA). Small questions go to helper agents. Then I leave them alone. The board tells me when to come back.

I only switch when something lands in Your turn. A red card means a session is blocked, so it comes first. An orange card means a session finished, so I read the two lines on the card and either open it or press Got it.

Before I open a session, the card already shows its last message, its PRs and its open question. I arrive knowing what it wants. A question I can't answer yet goes to Later, and it doesn't come back until the session asks something new.

For work that ends in a PR, I set a `/goal` like "PR has green checks and every review comment resolved". The judge checks after every turn, the watchdog nudges the session when CI or a reviewer changes something, and I hear a sound when it's met. A session can wait on CI for an hour without me looking at it.

If I want to know how an agent is doing, I open its transcript in the drawer. The session keeps running and I don't break its flow or mine.

## How it works

The server reads these files every time the page asks (every 2 seconds), and caches what it can:

| What | Where |
|---|---|
| Live sessions, their status, and whether they wait for input | `~/.claude/sessions/*.json` |
| Transcripts (what Claude did, questions, plans, PR links) | `~/.claude/projects/<project>/<session>.jsonl` |
| Helper agents and workflow agents | `~/.claude/projects/<project>/<session>/subagents/` |
| Claude desktop app session ids (for the open button) | `~/Library/Application Support/Claude/claude-code-sessions/` |
| PR titles, states, checks and review threads | `gh api` |

It only reads Claude Code's files. The server writes two small files of its own next to `server.js`: `notified.json` (goals it already announced) and `watch-sent.json` (pings the goal watcher already sent). The page keeps your choices (hidden cards, view, sound mode) in the browser's local storage.

The server listens on `127.0.0.1` only. The open-in-app endpoint needs a custom header, so other websites can't trigger it.

### Settings

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `4317` | The port to serve on |
| `DEMO` | off | `DEMO=1` serves the made-up sessions in `demo/fixture.js` |
| `GOAL_SOUND` | `/System/Library/Sounds/Glass.aiff` | Sound played when a goal is met |
| `INDEX_FILE` | `index.html` | Serve a different page (for working on the UI) |

## The goal-watcher skill

`skills/goal-watcher/SKILL.md` is a Claude Code skill that delivers the watchdog's messages. It asks the dashboard which sessions need a ping, sends each one the prepared message with SendMessage, and reports back so the same state is never pinged twice.

Copy it into your skills folder and run it on a loop from any session:

```bash
cp -r skills/goal-watcher ~/.claude/skills/
```

```
/loop 2m /goal-watcher
```

## What it can't show

- Conversations in the Claude app's Chat tab, and cloud Code sessions. They live on Anthropic's servers, so there is nothing on your Mac to read. Code-tab sessions that run on "This computer" do show up.
- Sessions on other machines.

It also depends on the format of Claude Code's local files, which is not a public API. A Claude Code update can break a part of the page until the parser catches up.

The open buttons, notifications and sounds use macOS commands (`open`, `osascript`, `afplay`). On Linux the dashboard itself should work, but those buttons won't.

## Changing the UI

Everything on the page is in `index.html` (CSS and JavaScript inline, no build step). The server re-reads it on every request, so a browser reload shows your change.

To retake the screenshots after a change:

```bash
DEMO=1 PORT=4399 node server.js &
node scripts/screenshots.mjs
```

The script drives headless Chrome directly and needs Node 22 or newer. It writes to `docs/screenshots/`.

## License

MIT. See [LICENSE](LICENSE).
