# Terafactory brand assets

The logo, the mark, the favicons and the social preview in this folder
are **not licensed under the Apache License, Version 2.0**. The names
"Terafactory" and "terafactory", the logo and these assets are trademarks of
their owner, and the Apache License grants no right to use them (see
[NOTICE](../../NOTICE) and the README's Licensing section). You may say that
your project works with Terafactory, but not suggest that it is Terafactory or
is endorsed by it. The files are here so the floor and the documentation draw
from one source, not as a licence to reuse them.

## The files

| File | Use |
|---|---|
| `terafactory-primary.svg` | Mark and name on a dark ground: paper letters, paper square with navy corners. Transparent. |
| `terafactory-inverse.svg` | Mark and name on a light ground: navy letters, navy square with paper corners. Transparent. |
| `terafactory-on-accent.svg` | Mark and name on the cyan field: black letters. |
| `terafactory-lockup.svg` | The primary version on its Ink 0 ground, for places that cannot be transparent. |
| `terafactory-mark.svg` | The square mark alone, for app icons and avatars. |
| `favicon.svg`, `favicon-16.png`, `favicon-32.png`, `favicon-64.png` | The mark for browsers; the floor links them. |
| `social-preview.png` | 1280 by 640, for the repository's social preview. |

The mark is two interlocking corners, for the builder and the independent
inspector. The name is set in Geist Medium with the tracking drawn tight,
converted to outlines so it looks the same without the font installed.

## Rules

- Do not redraw, recolour, stretch, rotate or reweight the mark or the name,
  or add a shadow or glow.
- Keep clear space of at least a quarter of the mark's height on every side,
  and show the mark with the name no narrower than 110 px on screen.
- In prose, the name is "Terafactory" with a capital T. The command, the
  package, paths and code stay lowercase: `terafactory`.

## Colour and type

| Token | Hex | Role |
|---|---|---|
| Navy | `#13213C` | The logo only, never interface colour |
| Ink 0 | `#000000` | Ground |
| Ink 1 | `#07070A` | Panels |
| Ink 3 | `#15171B` | Raised surfaces |
| Paper 5 | `#3A3E44` | Rules |
| Paper 3 | `#9AA0A6` | Meta text |
| Paper 1 | `#F6F7F8` | Text on dark, ground on light |
| Cyan | `#7DD3E0` | The one accent, and the active place |
| Pass, retry, halt, running | `#5BC079`, `#E8B958`, `#E45A4D`, `#5DA5E0` | State only |

Interface type is Geist; identifiers, hashes and numbers are JetBrains Mono.
Both are served from the floor itself (SIL Open Font License 1.1, notices in
`factory/floor/assets/THIRD_PARTY_NOTICES.txt` of a built floor), so a floor
makes no request to a font service.
