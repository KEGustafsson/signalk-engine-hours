# signalk-engine-hours

Keeps the running hours of every engine on your boat, in one place, for as long as you own her.

![The Engine Hours dashboard](docs/screenshots/main.png)

- **Nothing to set up.** Turn the plugin on and start an engine. Every engine that reports revolutions to Signal K appears by itself.
- **Reads like the meter on your engine panel.** Total hours, trip hours and whether the engine is running, updated live.
- **Tells you when service is due.** By running hours, by date, or whichever comes first, on the page and as Signal K notifications.
- **Made for the helm.** Large buttons, light and dark displays, and a red one that spares your night vision. _Auto_ follows the boat's `environment.mode` when it has one.
- **Works offline.** The page loads everything from your own server.

## Using it

Open **Engine Hours** from the server's Webapps page.

| To                           | Do this                                                                                                        |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Start a new trip             | Tap **Reset trip**. Tapped it by mistake? **Undo reset** stays on the card for a day, or until the next reset. |
| Match an existing hour meter | Tap **Edit engine** and type the total, as `1250.5`, `1250,5` or `1250:30`.                                    |
| Get reminded of service      | Tap **Add reminder**, pick a job and check the interval against your manual.                                   |
| Record a finished service    | Tap **Done** next to it. The next interval starts from now. **Undo done** stays for a day.                     |
| Name an engine               | Tap **Edit engine** and type a name.                                                                           |
| Remove an old engine         | Tap **Edit engine**, then **Remove engine**.                                                                   |

On a server with security enabled, everyone who can view the boat's data can view the hours, accounts with write access can also reset the trip and mark service as done, and administrators can edit. Older servers only let administrators in.

## Settings

The defaults suit most boats.

- **How to detect a running engine**: engine speed (`propulsion.*.revolutions`) or engine state (`propulsion.*.state`). Switching keeps the logged hours.
- **Check engines every (seconds)**: default 60.
- **Re-send unchanged hours every (hours)**: keeps loggers and dashboards supplied while an engine is off. Default 12, maximum 168, `0` turns it off.

## For developers

Hours are published in seconds as `propulsion.<engine>.runTime` and `propulsion.<engine>.runTimeTrip`.

A service reminder is published as `notifications.propulsion.<engine>.service.<id>`: `normal`, `alert` for the last tenth of its interval and `warn` once it is due. It is `normal` again after it is done or removed.

The HTTP API is under `/plugins/signalk-engine-hours`. `:path` is the monitored path, for example `propulsion.port.revolutions`. Running times (`runTime`, `runTimeTrip`, `remaining`) are in seconds, `everyHours` is in hours and `everyMonths` in months. Dates like `2026-05-10` are calendar days, and a reminder falls due by the day in the server's time zone, which `GET /engines` gives as `today`.

| Request                                               | Body                                                                                                             | Access |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------ |
| `GET /engines`                                        |                                                                                                                  | read   |
| `POST /engines/:path/trip/reset`                      | `{ "tripId": "…" }` from `GET /engines`                                                                          | write  |
| `POST /engines/:path/trip/undo`                       | the same `tripId`, to take that reset back                                                                       | write  |
| `PATCH /engines/:path?revision=…`                     | any of `name`, `runTime`, and `runTimeTrip` with its `tripId`                                                    | admin  |
| `DELETE /engines/:path?revision=…`                    |                                                                                                                  | admin  |
| `POST /engines/:path/services?revision=…`             | `{ "name": "Oil", "everyHours": 100, "everyMonths": 12 }`, optionally `done: { runTime, date }`, now if left out | admin  |
| `PUT /engines/:path/services/:id?revision=…`          | `name`, `everyHours`, `everyMonths`, optionally `done` with the `doneId` it corrects                             | admin  |
| `POST /engines/:path/services/:id/done`               | `{ "doneId": "…" }` from `GET /engines`                                                                          | write  |
| `POST /engines/:path/services/:id/undo`               | the same `doneId`, to take that back                                                                             | write  |
| `DELETE /engines/:path/services/:id?revision=…`       |                                                                                                                  | admin  |
| `POST /engines/:path/services/:id/restore?revision=…` | to put it back, for a day or until the engine is edited                                                          | admin  |
| `GET /hours`, `PUT /hours`                            | the whole list, kept for older clients                                                                           | admin  |

`GET /engines` gives these ids. They keep a late request from changing something newer:

- `tripId` changes when a trip is reset, restored or edited. Repeating a reset answers 200 and changes nothing. Undo works for a day, or until the next reset or trip edit, and answers `undone: false` when there is nothing to undo.
- `doneId` is the same for the interval of a reminder: it changes when the job is marked done, that is undone (for a day), or somebody corrects when it was last done.
- `revision` changes with every edit, not with a trip reset or a finished job, and not while the engine runs.
- Ending any other trip or interval, an edit of an older revision and a new value for an older trip or interval are answered with 409.

The ids protect against other people's changes, not against the engine itself. A new total or trip is a meter reading: `PATCH` sets the counter to it when it is saved, whatever was counted while it was being typed. Counters that aren't sent keep counting.

An engine can be stored twice, by its revolutions and by its state, if the detection setting was changed. Only the entry for the current setting is sent to Signal K, and it has the reminders: they move along when another entry takes over. The other one has `publishes: false`, and the page says so.

`PUT /hours` replaces the whole list with what is sent, so it is only safe while no engine runs: hours counted since the list was read are overwritten, and engines that are not in it are removed. Engines with reminders stay, because the list doesn't show those: remove them with `DELETE`. It sets names and hours. Whether and when a known engine ran comes from the engine alone, so its `running` and `time` are ignored. A trip value other than the current one starts a new trip and ends the undo. To change one engine or value, use `PATCH`.

Stored hours are never overwritten without keeping them. All files are in `plugin-config-data/signalk-engine-hours` in the server's settings folder:

- `engines.json.backup-<time>` is the file as it was before an update. To go back to it, stop the server, copy the current `engines.json` to another name, and then copy the backup over it. Keep the copy of the current file: only that one has what was counted since the update. If you have changed how engines are detected since then, change that back first.
- `engines.json.corrupt-<time>` is a file that was damaged, for example by a power failure. The plugin uses the totals it can still read, and the page asks you to check them. Names, trip hours and reminders have to be entered again. Open the file in a text editor to see what is in it, and correct the totals with **Edit engine**. The file has them as `runTime` in seconds, and the page takes hours, so divide by 3600.

If such a copy can't be made, nothing is saved. The page says so whenever hours can't be saved.

When upgrading from 1.7.0 or older, let the plugin start once before changing how it detects engines, and check that the page doesn't warn that hours aren't being saved. Older files don't say which path the hours belong to; the first start adds that, and from then on hours follow the setting.

Before going back to 1.7.0 or older, keep a copy of `engines.json` from the plugin's data directory. Older versions drop names, reminders and undo information. They also don't move hours between `revolutions` and `state`, so keep the setting that the hours are stored under or rename the `path` in the file while the server is stopped.

## Versions

- v0.0.1 Initial release
- v0.1.0 Improvements, custom API and simple hours editor
- v0.1.1 Improvements to editor
- v0.2.0 runTimeTrip added and improvements to editor
- v0.2.1 fix for runTimeTrip meta
- v0.3.0 editor UI modifications
- v0.3.1 fixes to editor UI
- v0.4.0 tooltip to show hrs:min
- v1.0.0 1st release
- v1.1.0 fix: improve error handling and validation for engine data
- v1.2.0 feat: option to monitor propulsion.\*.state
- v1.3.0 new UI and fixes to code
- v1.3.1 chore: clean-up
- v1.4.0 feat: improved time calculation accuracy
- v1.4.1 fix: engine hours accrual bug
- v1.5.0 feat: engine hours reporting optimized
- v1.6.0 fix: accrual clamp, auth, input hardening, UI state
- v1.7.0 feat: minimum report interval (default 12h), publish edits immediately, Signal K plugin CI
- v1.8.0 feat: live dashboard, service reminders, crew access, works offline

See [CHANGELOG.md](CHANGELOG.md) for details.
