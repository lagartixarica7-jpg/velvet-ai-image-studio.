# Velvet — AI Image Studio

A static, mobile-friendly AI image-generation PWA with a device-local image library. It is designed to be hosted as a static site (for example, on GitHub Pages), with no app backend, no app account, no paid API key, and no payment form.

## Features

- **Online generation:** sends a prompt to Stable Horde using its anonymous API key. The app requests one image, checks the community queue, and retrieves the result.
- **Automatic local saving:** a successful generation is stored as a `Blob` in IndexedDB together with the exact prompt entered, timestamp, size, model, and source metadata.
- **Gallery:** browse, search, open, download, and delete saved images.
- **Prompt history:** copy a prompt or reuse it in the generator.
- **Individual and bulk deletion:** an individual deletion removes the associated prompt with the image; bulk deletion uses a confirmation dialog.
- **Backup and restore:** export the complete image library and prompts to a JSON backup; import that backup later.
- **Storage information:** display saved-image size and browser storage estimates; request persistent browser storage when supported.
- **PWA/offline shell:** installable on supported browsers and caches the app shell. Image generation still requires an internet connection.
- **Import existing images:** add an image from the device and optionally attach its prompt.

## Privacy and free-use boundaries

The app has no application server and does not upload the library to a Velvet gallery server. Images and prompts saved in the library remain in the browser's IndexedDB storage for the current site origin and device.

When a user chooses to generate an image, the exact prompt is sent to **Stable Horde** so its community workers can generate the image. This is an external service, not local processing. Stable Horde is a community-powered service with anonymous access; anonymous requests may wait in a queue and availability is not guaranteed. The app does not request a payment method, store a billing credential, or use a paid API key. A third-party service can change its availability or rules, so the free generation connection should be tested after deployment.

The app requests the browser's persistent-storage permission where available. This reduces the chance of automatic eviction, but it cannot protect content if a user clears their browser data, resets their device, or removes the site data. **Export backups regularly.** The app intentionally does not synchronize data: a phone and a computer have separate libraries, even when they open the same website.

## Deploy to GitHub Pages

1. Open the repository's **Settings → Pages**.
2. Under **Build and deployment**, choose **Deploy from a branch**.
3. Select branch `main` and folder `/ (root)`, then click **Save**.
4. Wait for the Pages deployment to finish, then open the published HTTPS URL.
5. On a phone, open the site in Chrome and use **Add to Home screen** / **Install app** where available.

The app files must stay in the repository root: `index.html`, `styles.css`, `app.js`, `sw.js`, `manifest.webmanifest`, and `icon.svg`.

## Local database structure

IndexedDB database: `velvet-local-library`

Object store: `images` (key: `id`)

Each record contains:

- `id`: unique image ID
- `blob`: original generated/imported image bytes
- `prompt`: exact prompt string saved for that image
- `createdAt`: timestamp
- `mimeType`, `width`, `height`, `model`, `source`: descriptive metadata

The image and its prompt are stored in one record, so deletion removes them together.

## Provider integration

The generation adapter is in `app.js` (`generateWithStableHorde`). It uses the Stable Horde v2 async generation endpoint and the anonymous key `0000000000`, with `nsfw: false` and `censor_nsfw: true`. The generation network is independent of local library storage. If its endpoint, CORS policy, anonymous access or response shape changes, the adapter may need to be updated. The rest of the local library does not depend on that provider.
