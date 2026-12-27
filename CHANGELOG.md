# Changelog

## 1.8.0

- feat: new web app. A live dashboard with an hour meter per engine, one-tap
  trip reset with undo, custom engine names, and light, dark and red
  night-vision displays. Auto follows the boat's `environment.mode`
- feat: service reminders by running hours, by date or both, shown in the web app
  and published as Signal K notifications
- feat: works without an internet connection (no icons or fonts from a CDN)
- feat: crew accounts can view hours, reset the trip and mark service as done on
  servers that support per-route access; everything else stays admin-only
- feat: `/engines` API that changes one engine or value at a time
- fix: saving in the web app no longer rolls back hours counted since the page
  was opened
- fix: switching between revolutions and state keeps the logged hours
- fix: an engine whose data goes silent is shown as stopped
- fix: nothing is saved before the stored hours have been read. If reading took
  more than 5 seconds after a start, older versions saved 0 over them, which
  showed at the next restart
- fix: stored hours are never overwritten without keeping them. After every
  update, the file is first copied to `engines.json.backup-<time>`
- fix: a damaged `engines.json` no longer sets every engine to 0. Totals that can
  still be read are used, the file is kept as `engines.json.corrupt-<time>`, and
  the page says so. It also says so when hours can't be saved
- fix: of two entries for the same engine, the one with the most hours stays

## 1.7.0

- feat: minimum report interval — runtime values are re-sent to Signal K at
  least every `minReportInterval` hours (default 12h, 0 disables) even when
  unchanged, so a stopped engine no longer goes silent
- fix: values edited in the WebApp (PUT /hours) are published to Signal K
  immediately instead of on the next engine state change
- ci: Signal K plugin CI workflow, changelog and App Store screenshot

## 1.6.0

- fix: accrual clamp, auth, input hardening, UI state

## 1.5.0

- feat: engine hours reporting optimized

## 1.4.1

- fix: engine hours accrual bug

## 1.4.0

- feat: improved time calculation accuracy

## 1.3.1

- chore: clean-up

## 1.3.0

- new UI and fixes to code

## 1.2.0

- feat: option to monitor `propulsion.*.state`

## 1.1.0

- fix: improve error handling and validation for engine data

## 1.0.0

- 1st release

## 0.4.0

- tooltip to show hrs:min

## 0.3.1

- fixes to editor UI

## 0.3.0

- editor UI modifications

## 0.2.1

- fix for runTimeTrip meta

## 0.2.0

- runTimeTrip added and improvements to editor

## 0.1.1

- Improvements to editor

## 0.1.0

- Improvements, custom API and simple hours editor

## 0.0.1

- Initial release
