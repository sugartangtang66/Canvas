# Infinite Canvas Extension Migration

## Directory layout

Place the two directories side by side. The drive letter may be different.

```text
Canvas/
  Infinite-Canvas/
  Infinite-Canvas-ext/
```

## First run on the new computer

1. Install and open Accio Desktop.
2. Sign in to the target shop account.
3. Open the main/default Accio agent and send one normal text message. Wait for its reply.
4. Start `run-custom.bat` from this directory.
5. Open `http://127.0.0.1:3000/`.

The Accio Agent provider uses the current computer's local Accio session. Do not copy
Accio credentials or account files from another computer.

## Health check

Open the migration diagnostics first:

```text
http://127.0.0.1:3000/api/custom/accio-agent/diagnostics
```

HappyHorse video editing with a source video and reference images is available
only when `ready` is `true` and every check is successful. This endpoint performs
a video credit estimate but does not create a video task. It never returns the
Accio token or credential paths.

General provider status is available at:

```text
http://127.0.0.1:3000/api/custom/accio-agent/status
```

Expected values include `ready: true`, `state: "ready"`, and
`imageContextReady: true`. HappyHorse video editing with image references also
requires `directVideoEdit.ready: true`.

If `directVideoEdit.ready` is false, close Accio, open it under the same Windows
user that runs Canvas, sign out and sign in again, then restart `run-custom.bat`.
The direct video-edit session is protected by Windows DPAPI and cannot be copied
from another computer or Windows account.

## Notes

- The package keeps the extension's API provider, model, and default settings.
- Treat the archive as sensitive because those settings may include API keys.
- `run-custom.bat` verifies its actual Python interpreter on every launch and installs missing dependencies.
- This slim package does not contain Python wheels. Keep the new computer online during the first launch so `cryptography` can be installed when needed.
- The official `Infinite-Canvas` directory is not included and must be installed separately.
- The current Accio version must expose the local gateway on port `4097`.
- Text-to-image remains disabled when the installed Accio version does not expose its native bridge.
- Accio authentication is never copied; sign in to Accio separately on each computer/shop.
- When both Roaming and Local Accio session stores exist, the extension selects the most recently updated complete session.
