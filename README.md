# triaxial

A vanilla-JS, no-build-step Three.js app for designing weave graphs: polygonal
cells joined vertex-to-vertex with a triangle adjacent to every edge.

Run `python3 serve.py` in this directory and open http://localhost:8000.
Any static file server works, but `serve.py` also tells the browser not to
cache, so the page never mixes old and new files after an update. Opening
`index.html` straight from disk does not work: browsers refuse to load its
modules from a `file://` page. The app shell (menu, files,
undo/redo, autosave) is the [`<design-app>`](https://github.com/vorth/design-app)
web component, loaded from its hosted URL, so a network connection is needed.

## Tests

```
npm test
```

Runs the test suites (`*.test.js`) via Node's built-in test runner. Run
`npm install` once first: the strip physics tests need Rapier, the one dev
dependency. In the browser, Rapier is loaded from unpkg.
