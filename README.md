# ClaudeBot

Multiple Claude agents working at the same time on a folder or repository, with a minimal interface: groups (with their bots) and standard bots on the left, the chat in the center.

## Installation (Windows program)

You need Claude Code already connected to your account (`claude` and then `/login`, just once): ClaudeBot uses that login.

1. Open `dist\ClaudeBot-Setup.exe` and follow the installation (no administrator permissions needed).
2. Start **ClaudeBot** from the desktop shortcut or the Start menu.

The program is not digitally signed: on first launch Windows may show "Windows protected your PC". Click **More info** and then **Run anyway**.

Bots and chats are saved in `%APPDATA%\ClaudeBot\data`: they stay even if you uninstall or update the program.

## For those editing the code

You need [Node.js](https://nodejs.org) 20 or later; the first time, run `npm install`.

- `npm run app` (or double-click `avvia.bat`): opens the program without installing it.
- `npm run dist`: creates the installer `dist\ClaudeBot-Setup.exe`, overwriting the previous one (builds in a temporary folder outside iCloud).
- `npm start`: browser version, at http://localhost:3777 (data in `data\` inside the project).

## What you can do

- **Groups**: work happens only in groups. Each group has a shared folder, a **coordinator** and the bots you choose (even none: then the coordinator works alone). Write to the group and the coordinator replies: it divides the work, assigns tasks to the bots (which work in parallel), collects the results, asks for corrections if needed and summarizes everything for you. Tasks appear as cards in the group chat.
- **Standard bots**: you create them once, in their own section of the sidebar, and add them to any groups you like (by dragging them onto a group in the sidebar, or from the group dialog or the bot dialog). Each one has an icon (a geometric shape with two eyes, whose shape and color you choose, or an image of your own), a name, an optional description (the coordinator uses it to choose who gets each task), a model (Opus, Sonnet, Haiku, Fable), permissions and optional instructions. They have no folder: they work in the group's, with a separate conversation for each group. Editing a standard bot applies in all its groups.
- **Bot chats in the group**: under each group, in the sidebar, are its bots (the small arrow hides them). Click one to see the tasks it received and the work it did, and to write to it directly.
- **Order**: drag groups, standard bots and the bots inside a group in the sidebar to reorder them.
- **Reasoning effort**: with the bars button in the composer, choose Low, Medium, High, Very high or Maximum, for each bot and each coordinator. For bots you can also set it in the bot dialog, and decide whether it is always fixed or whether the coordinator chooses it for each task by difficulty.
- **Stopwatch**: while a bot or coordinator is replying, the bottom of the chat shows what it is doing (thinking, working, writing, waiting for you or for commands left running in the background) and for how long. When it finishes, the total time stays under the response.
- **Long commands**: before launching a test or another command that may take more than about 2 minutes, bots are instructed to tell you the estimated duration, the timeout they set and the time at which it would be stopped.
- **Duplicable bots**: turn on *Duplicable* in the bot dialog to let the coordinator run several copies of the same bot at once (up to 3 per group; further tasks are queued). Copies share the bot's chat in the group, where each message shows its copy number (#1, #2…).
- **Account usage**: at the bottom left you can see how much of your Claude plan you have used in the 5-hour session and in the week, with the time left until reset. It updates by itself; a click refreshes it immediately.
- **Compact context at**: the slider at the bottom left sets how large a conversation can get (70k to 960k tokens, 120k at first) before its oldest part is summarized. Lower uses less of your plan, higher remembers more detail. It applies to all bots and coordinators from their next message; models with a smaller context window compact earlier.
- **Permissions**, per bot:
  - *Ask before acting*: a card with **Allow** / **Deny** appears in chat before it modifies files or runs commands.
  - *Automatic edits*: edits files on its own, asks only for commands.
  - *Full autonomy*: asks for nothing. Use it only on folders you have a copy of (for example a git repo).
- **Stop** halts the current turn (in the group, also the assigned tasks), including commands left running in the background, also inside WSL; **New conversation** in the group restarts the coordinator and bots from scratch, in a bot's chat only that bot. Files are not touched.
- **Saving tokens**: the coordinator sees each bot's model, relative cost and description, and picks the cheapest one that can do each task; it creates as few tasks as possible, and at most 3 run at once in a group. After a stop, an error or the usage limit, write "go on": the interrupted tasks resume from their own conversation instead of starting over, even after restarting the program.
- From version 1.0: existing bots become standard bots and stay in their groups; their old individual chats no longer appear (the files remain in `data\chats`).

## How it is built

- `electron/main.js`: the desktop program: window, icon, notifications, folder selection, close confirmation if bots are working.
- `lib/server.js`: local server (Express + WebSocket) that the program starts internally, reachable only from this computer.
- `server.js`: starts the browser version.
- `scripts/build-win.mjs`: creates the installer.
- `lib/agents.js`: runs the agents with the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) and gives the coordinator the tools `list_team`, `assign_task`, `continue_task`, `wait_for_tasks`, `task_status`.
- `lib/engine.js`: chooses the agents' engine: the Claude Code installed on the PC, which updates itself and brings the latest models, or the one bundled with the SDK if the former is missing or older.
- `lib/usage.js`: reads the Claude plan usage (the same data as Claude Code's `/usage` command; in the SDK this feature is still experimental).
- `lib/models.js`: keeps the exact version of each model (e.g. Opus 5.6), as reported by the engine.
- `lib/wsl.js`: stops the Linux processes a bot launched inside WSL, when you press Stop.
- `lib/store.js`: saves bots, groups and chats in `data/` (JSON files; a bot's chat in a group is `<group>~<bot>.json`).
- `public/`: interface (HTML, CSS and JavaScript with no build step).

Useful variables: `PORT` (port of the browser version, default 3777), `CLAUDEBOT_DATA` (data folder), `npm run dev` to restart the browser server on every change.

## Good to know

- Agents use your Claude Code account: several bots working in parallel consume the usage limits faster.
- If two bots modify the same file at the same time they can get in each other's way: the coordinator is instructed to avoid this, but for important projects work in a git repo.
