# SOD2 LAN direct

*[Version française](LISEZMOI.md)*

A small launcher to play **State of Decay 2** co-op over a **direct connection** between players (local network or internet), without going through the game's online relay.

## Why

The stock co-op routes all traffic through a relay server, even between two PCs plugged into the same router. If you live far from those servers (we are on Réunion Island), that means about 400 ms of latency: unplayable. Here, guests connect straight to the host's PC.

## What this is not

- **This is not a crack and the game is not included.** Every player must own the game. This repository contains no game files.
- This project is not affiliated with Undead Labs, Xbox Game Studios or Microsoft.
- Nothing is written to the game folder: everything happens in memory while the game runs, and is gone when it closes.

## Supported game version

- **State of Decay 2 version 38.2 (build 741435), Steam edition, 64-bit Windows.**
- `StateOfDecay2-Win64-Shipping.exe`, 76,998,672 bytes, SHA-256 starting with `EBF0A73E164BAA70`.
- Before touching anything, the launcher checks a few bytes of the game at every location it modifies. If the version does not match, it stops and reports "Version du jeu non reconnue" (game version not recognised), without changing anything.
- The Microsoft Store / Game Pass edition has not been tried.

## Test status

| What | Status |
|---|---|
| 4-player co-op on a local network | validated (movement, combat, looting, saves, 56 minutes without a crash) |
| Purchased Steam edition | tested successfully on a local network |
| Over the internet (port forwarding) | tested successfully with 2 players, Steam edition on both sides, two connections from the same provider (3 to 5 ms of latency). Not tried yet between distant regions or with more than 2 players |
| More than 4 players | not possible: with 5, the host crashes |

## Download

The ready-made program, `SOD2-LAN.exe`, is on the [Releases](https://github.com/sebh974/sod2-lan-direct/releases) page. Nothing to install: a single file to run.

It is also on [Nexus Mods](https://www.nexusmods.com/stateofdecay2/mods/1810), same file.

## How to use

The launcher's interface is in French; the button names below are the ones shown on screen.

1. Every player starts the game normally and goes to the **main menu** (not the "Press any key" screen). On Steam, the game requires signing in to an Xbox account to reach that menu.
2. Every player opens `SOD2-LAN.exe`.
3. **The host** selects "Héberger la partie" (host the game), clicks "Héberger", then loads their save (Campaign, Continue). Listening starts by itself on UDP port 7777.
4. **A guest** selects "Rejoindre un hôte" (join a host), types the host's IP address and clicks "Rejoindre". In the game: "Join game", then confirm the difficulty.
5. If a dialog pops up on the host's screen, the host must confirm it, otherwise the guest stays on the loading screen.
6. **Keep the launcher open for the whole session.** Closing it cuts the network.
7. To quit: wait for an autosave (5 minutes at most), and **the host quits first**. The guest sees "Network error, code 5": this is expected, click OK.

To switch role (host or guest), or to host again, restart the game.

### Over the internet

The host gives their public IP address and forwards **UDP port 7777** on their router to their PC.

### The "Monde libre" (free world) option, host side

Ticked by default. It changes three things compared with stock co-op:

- guests are no longer pulled back to the host (no more tether);
- the world is loaded around every player, not only around the host;
- characters and zombies are updated 60 times per second on guests instead of 5, so they no longer stutter.

### Telemetry

The launcher blocks what the game sends to the publisher's telemetry and crash-report servers (`undeadlabs.live`), from the moment you click "Héberger" or "Rejoindre". A game modified in memory should not send skewed reports to its publisher.

## Limits and known pitfalls

- **4 players at most** (the host and 3 guests).
- **`.pak` mods must be identical for all players.** The game checks nothing on connection: each PC applies its own files.
- Do not run the game as administrator: the launcher could not attach to it.
- A guest who tried to join a host that was not listening yet must restart their game.
- **Antivirus**: the launcher injects itself into another program, which some malware also does. Some antivirus products will flag it. The source code is here: you can read it and build the program yourself.
- Log file: `%LOCALAPPDATA%\SOD2LAN\sod2lan.log`. Tick "Debug" for details.

## Risks

You use this tool at your own risk. On Steam, the game is signed in to your Xbox account while the launcher modifies it in memory. The game has no anti-cheat and we have seen no sanction, but we cannot guarantee there never will be one. The tool comes with no warranty of any kind.

## How it works

State of Decay 2 is built on Unreal Engine 4. Its network driver, `UDaytonNetDriver`, inherits from the standard `UIpNetDriver` and overrides only two methods, which plug the relay service in as a plain socket layer. The launcher plugs ordinary Windows sockets back in, makes the host's single-player world listen, and makes the guest run the equivalent of the `open <ip>` console command.

Injection is done with [Frida](https://frida.re). The addresses below are relative to the start of the exe (ImageBase `0x140000000`) and are only valid for the version stated above.

| Role | Location | Relative address | Action |
|---|---|---|---|
| Host and guest | `UDaytonNetDriver::GetSocketSubsystem` | `0x24ccd0` | returns the Windows socket subsystem (global `0x463b248`) |
| Host and guest | `UDaytonNetDriver::InitConnectionClass` | `0x24efa0` | calls the base version (`0x1e2ca70`, `UIpConnection`) |
| Host and guest | `TryGetSessionGameDifficulty` / `TryGetSessionGamePlayMode` | `0x4218b0` / `0x421a50` | return an empty value (otherwise a fatal error without an online session) |
| Host | PreLogin check "Mismatch between net id and entity id" | `0x3ebdd6` | forced jump: the guest is accepted |
| Host | `UWorld::Listen` | `0x20b1540` | called once the single-player world is loaded, port 7777 |
| Host | `APlayerController::SetPause` | `0x1f2a360` | pausing is refused while listening |
| Host, free world | `UTetherComponent::BeginPlay` | `0x7013fa` | the guest is not tethered |
| Host, free world | `WorldComposition` flag (`+0x60`) | data | world tiles are loaded around all players |
| Host, free world | `UActorChannel::ReplicateActor` | `0x1cd3500` | character update frequency raised to 60 per second |
| Guest | `UGameEngine::Exec` | `0x205b620` | runs `open <ip>` from the main menu |

Files:

- `src/sod2_lan.py`: the launcher window (Python, Tkinter);
- `src/host_listen.js`: script injected on the host;
- `src/client_open.js`: script injected on the guest;
- `src/engine_log.js`: copies the engine logs in Debug mode (game started with `-log`);
- `src/block_telemetry.js`: telemetry blocking.

Code comments are in French.

## Running from source, or building the program

You need Python 3.10 on Windows.

```
pip install frida==17.8.2
python src\sod2_lan.py
```

To build `SOD2-LAN.exe` (a single file of about 52 MB, Frida included):

```
pip install frida==17.8.2 pyinstaller==6.19.0
build.bat
```

## Porting to another game version

Addresses change with every version of the exe. For each row of the table, you need to find the function in the new exe and update the address and the byte guard in the `SIG` tables at the top of `host_listen.js` and `client_open.js`. The function names in the table and the game's strings (for example "Mismatch between net id and entity id") serve as landmarks in a disassembler.

## Credits

A project by sebh974, to play with friends from Réunion Island. The game analysis and the code were largely done with Claude (Anthropic), over several months of trials.

MIT licence: see [LICENSE](LICENSE).
