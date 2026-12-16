# Velvet PC Engine (phone-first, LAN)

This folder contains the local bridge that lets a phone use the PC's ComfyUI installation for image generation. The browser app is served by the bridge itself, so the phone talks to the PC using one same-origin address over the home Wi-Fi network. This avoids the browser mixed-content restriction that would block an HTTPS GitHub Pages page from calling a plain HTTP PC address.

## What stays where

**Phone browser**
- The prompt is typed in the phone browser.
- The resulting image and exact prompt are saved together in the phone browser's IndexedDB database.
- The pairing code is saved only in that phone browser's localStorage.
- The personal gallery, prompt history, backup and deletion features remain on the phone.

**PC**
- ComfyUI and the chosen model/checkpoint are installed on the PC.
- The bridge receives the prompt in RAM, submits it to ComfyUI, receives the generated image bytes and sends those bytes back to the phone.
- The bridge does not write prompts or generated image files to its own data directory and does not log request paths or bodies.
- The bridge requests deletion of the ComfyUI history item and deletes the PreviewImage temp file after retrieving it, when the ComfyUI temp directory is configured.
- Requests originating from the PC's own loopback or LAN addresses receive only an engine-status notice, not the Velvet prompt/gallery interface. The app interface is served to a different device on the LAN, such as your phone.

**Privacy limits:** the PC must process the prompt and image in memory, so they necessarily exist temporarily in RAM/VRAM. Python, Windows, drivers, crash dumps, paging/hibernation, security software or a ComfyUI build may retain incidental traces outside this bridge's control. This is not a forensic no-trace guarantee. The bridge does not log prompt contents. ComfyUI's own internal behavior can vary by version and configuration. Use a trusted home Wi-Fi network, do not share the pairing code, do not expose the bridge port to the public internet, and do not set up router port forwarding.

## Requirements

1. Windows PC with Python 3.9+ available in PATH.
2. ComfyUI installed and running on the PC with its local API at `http://127.0.0.1:8188`.
3. At least one compatible Stable Diffusion checkpoint installed in ComfyUI's `models/checkpoints` directory.
4. Phone and PC connected to the same private Wi-Fi network.

The bridge itself uses only Python's standard library; it has no paid API, subscription, cloud inference or separate pip packages.

## Set up

1. Install ComfyUI using the installation route appropriate for your GPU and Windows version. Official project: https://github.com/comfyanonymous/ComfyUI
2. Install a compatible model/checkpoint in `ComfyUI/models/checkpoints/`. Model files are not bundled with Velvet; check the model's license and download size before installing.
3. Start ComfyUI. Its local API should respond at `http://127.0.0.1:8188`. You do not need to use the ComfyUI browser interface after it starts.
4. On the PC, download the Velvet repository ZIP from GitHub and extract it, or clone the repository. Keep the `pc-engine` folder next to `index.html`, `app.js` and `styles.css`.
5. Double-click `pc-engine/start-velvet-engine.bat`.
6. When asked, paste the full path to the ComfyUI folder (the folder containing `main.py`). This lets the bridge find and delete ComfyUI's temporary PreviewImage output after returning it.
7. The terminal prints a pairing code and one or more LAN addresses such as `http://192.168.1.20:8765/`. Keep this terminal window open.
8. On the phone, while connected to the same Wi-Fi, open the LAN address printed by the PC. Do not open the GitHub Pages address for PC mode.
9. In Velvet on the phone, open **Settings → Connect your PC engine**, paste the pairing code and press **Save on this phone**. Then press **Test connection**.
10. Return to Create, choose **My PC**, enter a prompt and generate. The returned image and prompt are saved into that phone's local gallery.

## Windows Firewall

If Windows asks whether Python may communicate on the network, allow it only on **Private networks** (your trusted home network). Do not allow Public networks. Do not create router port-forwarding rules. If the address does not load, check that both devices are on the same Wi-Fi, the bridge terminal is still running, and Python is allowed on your private network.

## AMD GPU notes

The bridge does not install or select GPU drivers. ComfyUI must already be installed with a backend compatible with the PC's exact AMD GPU and Windows driver. AMD support paths differ between GPU generations and ComfyUI packages; do not use an NVIDIA/CUDA-only package for an AMD card. If the selected ComfyUI build cannot use the GPU, it may fail or run on CPU and be much slower. We need the exact GPU model and available RAM/VRAM to choose the correct ComfyUI installation route.

## Endpoints and data handling

- `GET /api/status`: reports whether the bridge and local ComfyUI API are reachable.
- `POST /api/test`: validates the phone's pairing code and checks ComfyUI availability.
- `POST /api/generate`: accepts a prompt and dimensions, uses a ComfyUI API workflow with `PreviewImage` (not `SaveImage`), returns PNG bytes directly, then requests history deletion and removes the configured temp preview file.

The pairing token is generated in RAM each time the bridge starts. It is printed once in the PC terminal and is not written to a token file. If you restart the bridge, pair the phone again with the new code. The phone stores its token in its own localStorage; it is not uploaded to a gallery server.

The bridge serializes requests so only one generation runs at a time. Its generation wait timeout is 60 minutes. Closing the phone tab may disconnect the response, but the PC job could continue until ComfyUI finishes; the bridge then performs cleanup.

## Local Wi-Fi only

This first version is intended for same-Wi-Fi use at home. It is not configured for remote access from outside the home network. A future remote mode should use a private VPN such as a personal mesh VPN, not an open internet port.
