# Label Camera (web)

A small web app that stamps photos with a place, date and time label. It works in the phone's browser, and you can add it to the home screen.

**Open it:** https://sapan-raj.github.io/label-camera-web/

## Features
- **Take photo:** on a phone this opens the phone's camera. On a computer it opens the webcam inside the page.
- **Choose from gallery:** stamps photos you already have. You can pick several at once.
- **Presets:** save as many place / address / latitude-longitude / date / time / GMT-offset labels as you need. You can edit, duplicate and delete them, and back them up to a file or restore them from one.
- **Live GPS mode:** stamps the device's current location and time.
- **Map thumbnail** of the location (OpenStreetMap, needs internet) and an optional **Indian flag** after the place name.
- **Style:** text size, top or bottom position, date format, and 12- or 24-hour clock.
- **Works offline** once it has been opened. Everything stays on the device; nothing is uploaded.

## Safeguards
- A preset stamp always carries an amber **MANUALLY ENTERED – not GPS/clock verified** line at the top of the box, and no setting removes it.
- The saved JPEG is re-drawn from a canvas, so it has no EXIF GPS or camera date. Typed values appear only as visible text.
- The stamp text can't name another camera app (for example "GPS Map Camera" or "Captured by ...").
- In Live GPS mode, a gallery photo that wasn't just taken gets a **STAMPED LATER** band.

Preset stamps are labels for documentation. They are not location, time or attendance records.

## Run locally
```
python -m http.server 8765
```
Then open http://localhost:8765. Live GPS and offline use need `https` or `localhost`.

Map data © OpenStreetMap contributors (ODbL).
