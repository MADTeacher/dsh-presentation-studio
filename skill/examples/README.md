# Layout examples (generated)

The 15 `<layout-id>.html` files in this directory are **generated** from the `@prs/core` layout catalog (`packages/core/src/layouts/*.yaml`): each file is the catalog `example` field trimmed plus one final newline. They are the canonical examples for the layouts and are embedded verbatim in the generated `layouts` guide; the Russian example text comes from the catalog and is kept as is.

Do not edit these files by hand. Change the catalog YAML and run:

```powershell
node skill/scripts/build.mjs
node skill/scripts/build.mjs --check
```

See `skill/README.md` for the full build and budget workflow.
