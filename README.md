# Cutbench

Cutbench is a browser-based SVG editor for preparing laser-cut layouts. Import and arrange parts on a millimetre grid, manage operation colors, draw simple shapes, add joints, and export the full sheet or a selection. SVG files are processed locally in your browser.

> **Project status** — Cutbench is a fully AI-generated throwaway project. No maintenance, bug fixes, or support should be expected. Vendored third-party code retains its own attribution and license notices.

![Cutbench showing the workshop sample, the inline panel name editor, color layers, and sheet controls](docs/screenshot.jpg)

## Test it

https://vmarseguerra.github.io/cutbench/


## Run locally

From the repository root, serve `dist/` with an HTTP server:

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory dist
```

Open <http://127.0.0.1:8000/>. The app comes with two sample layouts. The HingeBox sample loads over HTTP.

## License and credits

The Cutbench code is available under the [MIT License](LICENSE). The vendored [Joinery](https://clementzheng.github.io/joinery/) [geometry generators](dist/vendor/JOINERY-LICENSE.txt) and [Paper.js](dist/vendor/PAPER-LICENSE.txt) retain their licenses. The included HingeBox sample was generated with [Boxes.py](https://boxes.hackerspace-bamberg.de/HingeBox).
