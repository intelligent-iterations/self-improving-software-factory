# Contributing

Issues and pull requests are welcome. For a larger change, open an issue first so
we can agree on the shape.

```sh
npm ci
npm run check             # types and tests
npm run test:integration  # the real worker, with outside services intercepted
npm run test:package      # a clean copy, installed with an empty home folder
npm run test:browser      # optional: needs Chromium and FFmpeg
```

- Keep each pull request to one change, and say what you ran.
- Tests may intercept GitHub, the model and Docker. The application may not.
- The README art is drawn by `python3 assets/readme/draw.py`, which needs Pillow.
- Never commit credentials, `config.json`, or anything from your state folder.

## Commits and releases

- Start the commit subject with a verb and say what changes, like "Run every check in
  its own container". One commit, one idea.
- `main` always works. Changes reach it through a reviewed pull request.
- Add anything a user would notice to **Unreleased** in [CHANGELOG.md](CHANGELOG.md).
- To release, a maintainer moves those notes under a new version, updates the version
  in `package.json` and `package-lock.json`, and merges that. Then they push an annotated
  tag (`git tag -a v0.2.0 -m "v0.2.0"`) and publish a GitHub release with the same notes.
  Published tags never move; a mistake gets a new version.

Everyone here follows the [Code of Conduct](CODE_OF_CONDUCT.md).

Report security problems privately: see [SECURITY.md](SECURITY.md).
