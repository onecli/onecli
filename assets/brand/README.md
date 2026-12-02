# OneCLI logo mark

The source files for the `>>` mark and the full logo. The product uses them: the table below says which file serves which place.

The same mark is live on onecli.sh.

## The mark

Two solid chevrons cut at 45 degrees, with no underline. Each chevron is 13 wide and 17 tall with a 5-wide stroke, and the second sits 10 to the right of the first (a 23 x 17 box).

```svg
<path d="M0 0h5l8 8.5-8 8.5h-5l8-8.5z"/>
<path d="M10 0h5l8 8.5-8 8.5h-5l8-8.5z"/>
```

Beside the wordmark ("onecli" in Oxanium Regular) the mark is as tall as the small letters: 0.52em high, with a 0.128em gap to the word.

## Files

| File                        | What it is                                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `mark.svg`                  | The mark alone, 23 x 17, `fill="currentColor"`. Use it inline to colour it with CSS.                                    |
| `logo-icon.svg`             | The mark in a 48 x 52 box, dark green `#0B5530`.                                                                        |
| `favicon.svg`               | Tab icon, square (72 x 72 viewBox), green `#19a35a`. The same file as the site's, so the tab icon is identical in both. |
| `icon-512.png`              | The same icon as a 512 x 512 PNG, transparent.                                                                          |
| `onecli-full-logo.png`      | Mark and wordmark for light backgrounds (mark `#0B5530`, word black), 6908 x 1496, transparent.                         |
| `onecli-full-logo-dark.png` | Mark and wordmark for dark backgrounds (mark `#0B5530`, word white), 6908 x 1496, transparent.                          |

## Where the product uses them

| Place                                                                           | Product file                                                                            | Source here                                  |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------- |
| Tab icon                                                                        | `apps/web/public/favicon.svg`                                                           | `favicon.svg` (same file)                    |
| App icon                                                                        | `apps/web/src/app/icon.png`                                                             | `icon-512.png` (same file)                   |
| Sidebar folded to icons, mobile                                                 | `BrandMark` (inline SVG, `brand-mark.tsx`)                                              | `mark.svg`                                   |
| App-connect pages                                                               | `apps/web/public/logo-icon.svg`                                                         | `logo-icon.svg` (same file)                  |
| Sidebar, sign-in and setup screens, join and claim, 404, create-org, onboarding | `apps/web/public/onecli-full-logo.png`, `onecli-full-logo-dark.png` via `BrandWordmark` | the two full-logo PNGs, as 560 px web copies |
| Sign-in code and join-a-team emails                                             | `https://app.onecli.sh/onecli-full-logo.png`, shown at 120 x 26                         | `onecli-full-logo.png`, as the web copy      |
| Repo README                                                                     | `assets/icons/logo.svg`, beside the top heading                                         | `mark.svg`, redrawn as 28 green pixels       |

## Notes

- The full logos here are 6908 x 1496 (about 4.62:1), cropped tight to the letters. `BrandWordmark` takes a width and derives the height from that shape.
- `apps/web/public` ships 560 px wide copies (560 x 121), not the 145 KB originals. `next/image` resizes in the app, but its largest request for the biggest use (140 px at 2x) is 384 px, and the emails load the PNG directly with no resizing, so a 6908 px file would only cost bytes. Remake the copies with `sips --resampleWidth 560` when the originals change.
- The mark is dark green `#0B5530` in every product file except the tab icon. On the dark theme it is faint next to the white word.
