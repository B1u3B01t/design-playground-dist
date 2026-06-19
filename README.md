# design-playground

> Drag components onto a canvas and generate AI-powered layout and style variations — right inside your Next.js project.

## Installation

Inside any Next.js project (App Router), run:

```bash
npx design-playground@latest
```

This will:

1. Download the latest playground from GitHub (default `master` branch)
2. Copy it into your `app/playground/` (or `src/app/playground/`) directory
3. Automatically install all required npm dependencies

To install from a different branch (e.g. experimental or preview builds), pass the `-beta` flag to enable interactive branch selection:

```bash
npx design-playground@latest -beta
```

To upgrade an existing install while keeping your iterations, registry, and data:

```bash
npx design-playground@latest --update
```

Then start your dev server and visit **`/playground`**.

## Requirements

- Next.js 13+ with App Router
- React 18 or 19
- Tailwind CSS v4
- Node.js 18+

## What gets installed

The playground lives entirely in `app/playground/` — no global config changes, no wrappers. To uninstall, delete that folder.

## Source

[github.com/B1u3B01t/design-playground](https://github.com/B1u3B01t/design-playground)
