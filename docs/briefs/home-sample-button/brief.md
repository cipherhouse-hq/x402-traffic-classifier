# Brief: sample seller result from the home page (2026-12-24)

Mode: refine one step between a landing visit and a lookup.
Problem: visits land on `/` (417 human), which has no lookup input or sample button, only a nav link. Lookups: 17.
Audience and moment: a first-time visitor with no address at hand, on the first screen.
One message: see what a seller result looks like, in one click.
Surface: one button on `/` under the page summary, opening the static seller page (instant), 1440 and 390.
Bans: no price or paid wording, no new page, no data/refresh/workflow changes, no CSS or token changes.
Success: `lookup_demo_home_human` and `lookup_human` deltas against `visits_human` deltas after the deploy. Sample views are not lookups.
