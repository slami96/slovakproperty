# Slovakproperty

Houses, chaty and land around the Vysoké Tatry, Nízke Tatry and Malá Fatra,
collected every morning from three sources and shown on one page.

| Source | What it adds |
|---|---|
| **Nehnuteľnosti.sk** | The big agency portal. Its listings also appear on TopReality.sk and Reality.sk (same company, one admin), and Bezrealitky.sk and bezmaklerov.sk mirror theirs here, so this one source covers all five. |
| **Bazoš.sk** | Private sellers: village houses and chaty that never reach an agency. |
| **Býval.sk** | Agencies that publish only on their own websites (the link goes straight to the agency). |

The same property on several sites becomes one card with all the links.

## Changing the search

Edit `config.json` on GitHub (pencil icon) and commit. The collector runs at
once with the new settings.

- `areas` — which okresy count for each area. Every okres in these lists is searched.
- `priceTo` — highest price in euros.
- `areaFrom` / `areaTo` — plot size range in m² (listings with no plot size stay in).
- `bazosCircles` — Bazoš searches by postcode + radius (km); these circles cover the okresy above.

## How it runs

`.github/workflows/collect.yml` runs `collector.js` every morning (and on the
**Run workflow** button in the Actions tab). It writes `public/data/`, commits,
and Vercel publishes the `public/` folder (the page is `public/index.html`).
