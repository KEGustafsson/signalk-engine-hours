# signalk-engine-hours

Keeps the running hours of every engine on your boat, in one place, for as long as you own her.

![The Engine Hours dashboard](docs/screenshots/main.png)

- **Nothing to set up.** Turn the plugin on and start an engine. Every engine that reports revolutions to Signal K appears by itself.
- **Reads like the meter on your engine panel.** Total hours, trip hours and whether the engine is running, updated live.
- **Made for the helm.** Large buttons, light and dark displays, and a red one that spares your night vision. _Auto_ follows the boat's `environment.mode` when it has one.
- **Works offline.** The page loads everything from your own server.

## Using it

Open **Engine Hours** from the server's Webapps page.

| To                           | Do this                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------------- |
| Start a new trip             | Tap **Reset trip**. Tapped it by mistake? **Undo reset** stays on the card for a day. |
| Match an existing hour meter | Tap **Edit** and type the total, as `1250.5`, `1250,5` or `1250:30`.                  |
| Name an engine               | Tap **Edit** and type a name.                                                         |
| Remove an old engine         | Tap **Edit**, then **Remove engine**.                                                 |

On a server with security enabled, everyone who can view the boat's data can view the hours, accounts with write access can also reset the trip, and administrators can edit. Older servers only let administrators in.

## Settings

The defaults suit most boats.

- **How to detect a running engine**: engine speed (`propulsion.*.revolutions`) or engine state (`propulsion.*.state`). Switching keeps the logged hours.
- **Check engines every (seconds)**: default 60.
- **Re-send unchanged hours every (hours)**: keeps loggers and dashboards supplied while an engine is off. Default 12, maximum 168, `0` turns it off.

## For developers

Hours are published in seconds as `propulsion.<engine>.runTime` and `propulsion.<engine>.runTimeTrip`.

The HTTP API is under `/plugins/signalk-engine-hours`. Durations are in seconds and `:path` is the monitored path, for example `propulsion.port.revolutions`.

| Request                            | Body                                       | Access |
| ---------------------------------- | ------------------------------------------ | ------ |
| `GET /engines`                     |                                            | read   |
| `POST /engines/:path/trip/reset`   | `{ "tripId": "…" }` from `GET /engines`    | write  |
| `POST /engines/:path/trip/undo`    | the same `tripId`, to take that reset back | write  |
| `PATCH /engines/:path?revision=…`  | any of `name`, `runTime`, `runTimeTrip`    | admin  |
| `DELETE /engines/:path?revision=…` |                                            | admin  |
| `GET /hours`, `PUT /hours`         | the whole list, kept for older clients     | admin  |

`GET /engines` gives the `tripId` and the `revision`. They change with every new trip and every edit, and a request that names an old one is answered with 409 and changes nothing.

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

See [CHANGELOG.md](CHANGELOG.md) for details.
