# Working on Cutbench

- `dist/` contains the editable app and the deployable files. There is no build or dependency installation step. Run `python3 -m http.server 8000 --bind 127.0.0.1 --directory dist` from the repository root to preview it.
- `dist/bench.js` handles the SVG document, import and export, selection, sizing, color layers, and layout. `dist/bench-tools.js` handles drawing and joint interaction. `dist/joint-profiles.js` adapts the vendored geometry engine.
- Keep SVG processing in the browser and asset URLs relative so the app also works under a GitHub Pages repository path. Preserve physical millimetre dimensions, path geometry, and operation colors across export and re-import.
- Keep upstream notices with the code in `dist/vendor/`. Make app-specific changes in the adapter when possible.
- Run `node --check` on changed JavaScript. For editor changes, use the built-in workshop or HingeBox sample to exercise the affected feature through the UI. For import or export changes, reopen the resulting SVG and check its dimensions and layers.
- The workflow in `.github/workflows/pages.yml` publishes `dist/` to GitHub Pages. Keep setup instructions in `README.md` aligned with changes to the deployment process.
