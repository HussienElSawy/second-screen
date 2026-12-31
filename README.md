# iPad virtual display streamer

If you have an old iPad, now you can use it as a second screen for your
Windows computer.

This experimental streamer captures only an active, non-primary `ROOT\MTTVDD`
virtual display and shows it as a JPEG stream in the iPad's browser. It
refuses to select another display or continue if the virtual display changes.
An iPad running iOS 9.3.5 has decoded a frame from the actual virtual display,
which the user has confirmed seeing on the iPad.

Requires Windows, Node.js 18 or later, and the separately installed
[Virtual Display Driver](https://github.com/VirtualDrivers/Virtual-Display-Driver).
The virtual display must not be the primary display; the server manages its
connection to the extended desktop.

## Project files

- `Start Second Screen.cmd` is the double-click launcher. It runs
  `start-viewer.ps1` and keeps the window open so you can read any errors.
- `start-viewer.ps1`, `capture.ps1` and `ensure-vdd.ps1` are PowerShell
  scripts for setup, screen capture and the virtual-display check.
- `server.js`, `display-controller.js`, `app.html` and `icon.png` run the
  streaming server and iPad viewer.
- `install.ps1` provides optional per-user installation. `new-certificate.ps1`
  is only needed for HTTPS setup.
- `server.test.js` and `build-archive.ps1` are developer tools for testing
  and creating a release archive; they are not needed to start the viewer.
- `.gitignore` and the hidden `.git` folder are for Git. `README.md` contains
  the instructions you are reading.

The `.cmd` and `.ps1` files have different roles: the former provides a
convenient Windows launcher, while the latter contain the PowerShell logic.
Keep them together with the other app files when running from this folder.

## Automatic display connection

While the server is running, it disconnects the virtual monitor from the
Windows desktop when idle and activates it when an authenticated iPad stream
connects. Physical displays are not selected for control. Only one server can
own automatic display control at a time; stop older server instances first.

After the viewer closes, the virtual monitor disconnects after a 10-second
grace period. Reconnecting during that period keeps it active. If Wi-Fi drops
without closing the connection, a 30-second viewer heartbeat timeout stops the
stream before the grace period begins. Closing or hiding the viewer releases
its stream. The installed virtual display device may remain visible in Device
Manager or Windows display settings, but it no longer extends the desktop.

Activation places the virtual display to the right of the active desktop.
Its resolution is retained during that server session. If Windows has no saved
resolution on startup, the driver must offer 1024x768 at 60 Hz. Windows may move
windows off the virtual monitor when it disconnects. Do not make it the primary
display or run other software that uses the same virtual monitor simultaneously.
The controller also disconnects on normal shutdown or loss of its server
connection; forced termination of both processes cannot guarantee cleanup.
At startup, Second Screen checks for exactly one installed `ROOT\MTTVDD`
device. If the device is missing, it downloads the pinned 26.12.3 signed
Virtual Driver Control app to `%LOCALAPPDATA%\SecondScreen`, verifies its
SignPath signature, and opens the app with administrator approval. Approve
**Download & install**, set the virtual display count to at least one, and
start Second Screen again. Setup does not start the streaming server
automatically after Windows login.

For an optional per-user setup, run the following from the extracted project:

```powershell
powershell.exe -NoProfile -File .\install.ps1
```

It copies the app to `%LOCALAPPDATA%\Programs\Second Screen` and adds a
current-user Start Menu shortcut. It refuses to overwrite an existing
installation or shortcut. It does not install Node.js or the driver and does
not register an entry in Windows Installed Apps. If setup is interrupted, it
may leave a partial installation that needs manual inspection.

To remove an unmodified installation:

```powershell
powershell.exe -NoProfile -File "$env:LOCALAPPDATA\Programs\Second Screen\install.ps1" -Uninstall
```

Removal refuses to delete modified or unexpected files and preserves pairing,
certificates, Node.js and the driver.

Double-click `Start Second Screen.cmd` for an experimental setup prompt that
checks the driver, offers HTTP or HTTPS, lists network addresses, and asks for
the iPad IP and port. For HTTPS, select the existing certificate whose root is
trusted on the iPad; see the HTTPS instructions below if you need to create one.
It also offers faster lower-resolution profiles. These can reduce image
sharpness and use more CPU; they do not guarantee a particular frame rate.
Connect both devices to the same trusted Wi-Fi network. On iOS 9, find the
iPad's address under **Settings > Wi-Fi > the information button next to
the connected network > IP Address**. Select the corresponding network address
on the Windows computer and enter the iPad's address in the prompt.
It saves a random access token protected by Windows DPAPI for the current
Windows user, so the URL remains usable on later starts if the addresses and
port stay the same. Keep its window open while viewing. This is not yet a
packaged installer or automated device pairing. The setup prompt uses its own
token; if you previously used a different token, update the Home Screen icon.

Alternatively, run:

```powershell
node .\server.js <laptop-wifi-ip> <ipad-ip> 8766
```

Open the printed connection-app URL on the iPad. The server allows only the configured iPad IP.
Direct `node` starts generate a new secret URL each time unless a token is set.
Press Ctrl+C to stop it.
The connection URL includes the access code, so normally the user only needs
to tap **Connect**. To change it, tap **Change computer or connection
details**: enter the Windows IPv4 address, the port selected in the Windows
launcher, and the **8-character access code** printed on the computer.
Letters are case-insensitive; the code excludes `0`, `1`, `I`, and `O`.
The code does not expire and stays the same across launcher restarts because
it is derived from the saved access token. HTTP and HTTPS retain separate codes.
Direct `node` starts need the same `IPAD_DISPLAY_TOKEN` to retain their code.
Five incorrect code attempts within a minute temporarily block code entry;
this cooldown does not change or expire the code. Keep the code private.
Existing saved 48-character tokens and direct secret URLs still work.
The short code resolves to the long secret URL internally.
The iPad's own address is entered into the
Windows launcher, not in the app's computer-address field.
To use it without Safari's browser controls, open the URL in Safari, tap Share,
then Add to Home Screen, and open the resulting Second Screen icon. This is a
home-screen web app, not a native iOS app; the iOS status bar may still appear.
Close the Safari viewer tab before opening the icon: only one viewer can stream
at a time. If the stream is busy or disconnects, the app retries automatically.
It releases the stream when the page is hidden and reconnects when visible.
While a stream is active, it also checks the computer periodically and retries
if that check fails; the check cannot detect every frozen-image condition.
The connection screen stores the computer's IPv4 address, port and access
token locally and lets you change them. Its secret-bearing launch URL is
private. On iOS 9 it requests the legacy Application Cache so the connection
screen may remain available when the original server is offline; this
offline behavior and full-screen embedding have not yet been verified on the
iPad. Do not rely on it as the only way to reconnect. Modern browsers may
not support Application Cache. If this separate connection app is unavailable,
use the printed direct viewer URL instead.
After a connection-app update, close and reopen the Home Screen app; older
iOS application caches may require another launch before the update appears.

The original direct-viewer icon uses the current secret URL. To keep it working after restarting
the server, set `IPAD_DISPLAY_TOKEN` to the 48-character token from that URL
before running the server again. Keep the token private. If the IP address or
token changes, add the new URL to the home screen.

```powershell
$env:IPAD_DISPLAY_TOKEN = '<48-character-token-from-the-saved-URL>'
node .\server.js <laptop-wifi-ip> <ipad-ip> 8766
```

HTTP is view-only: use the laptop's mouse and keyboard to control windows
on the virtual display. Experimental touch requires HTTPS and explicit opt-in
as described below. Capture defaults to at most 30 frames per second and
JPEG quality 80. Higher JPEG quality improves image fidelity but may reduce
speed or increase network use. Before starting the server, set `IPAD_CAPTURE_FPS` (1-60) or
`IPAD_CAPTURE_QUALITY` (20-90) to adjust performance; set `IPAD_CAPTURE_SCALE`
(25-100) to change the JPEG dimensions without changing Windows display
resolution. For example, 50 produces 512x384 frames from a 1024x768 display.
Lower values reduce sharpness and may improve decoding speed; capture and encoding
overhead can reduce the actual frame rate. Higher settings do not guarantee
that the laptop, network, or iPad can produce or display that many frames.
Rates above 30 FPS require Windows support for high-resolution waitable timers
and can use substantially more CPU and network bandwidth.
On the tested iPad 2, a 12-second browser-side sampling test observed about
20 distinct frames per second at 1024x768 with a 30 FPS capture target. This
measurement includes browser sampling overhead and is not a guarantee for
other scenes or networks; 50 FPS on the iPad has not been achieved.
Tap the gear over the display for both viewer settings and connection details.
Drag the gear to move it; its position is remembered when device storage is
available. Connection details are available there when using the connection
app; the direct viewer has only display settings.

The viewer's Settings menu offers image-detail, JPEG quality and FPS targets, fit or stretch
scaling, and an opt-in keep-awake control when the browser supports the Screen
Wake Lock API. Changing image detail or FPS reconnects the stream. **Computer
default** uses the Windows launcher's settings; JPEG quality 70 produces
smaller frames than 80, at the cost of some image fidelity. Quality 60 reduces
bandwidth further without changing the frame dimensions, but may show more
compression artifacts and does not guarantee a higher frame rate. In a short
native iPad transfer test at 1024x768, quality 60 produced about 13% fewer
JPEG bytes per frame than quality 70; the normal viewer was also running.
This did not measure the browser's displayed frame rate. The selectable detail levels
are 50%, 75%, and 100% of the virtual display dimensions. A 60 FPS target is
not a promise that the iPad can display 60 FPS. The menu
remembers these preferences on the device when browser storage is available,
and offers a manual Reconnect button. A browser may require permission again
or release the wake lock. The keep-awake control is hidden on iOS 9, and touch
is hidden unless HTTPS touch is enabled on the computer. On an
iPad 2, select **Never** under
**Settings > General > Auto-Lock** if desired; that system-wide setting remains in effect outside the
viewer and must be restored manually. Wake locks on supported browsers are
temporary and may require HTTPS.

To change the virtual display's resolution or orientation, use Windows
**Settings > System > Display** and select the Virtual Display Driver monitor,
not a physical monitor. Windows may reposition windows when its geometry
changes. Capture stops when the geometry changes and the viewer retries; it
will not capture if the virtual display overlaps another monitor or is primary.
This is **unencrypted HTTP**: anyone who can observe the trusted local network
may see the screen and access URL. Do not use it on an untrusted network.
Windows Firewall may require a narrow administrator-approved rule; do not
disable the firewall. The existing public-profile Node.js firewall rules on
some systems may be broader than this application needs and should be reviewed.

For optional HTTPS, supply a certificate and private key in PEM format:

```powershell
powershell.exe -NoProfile -File .\new-certificate.ps1 -ComputerAddress <laptop-wifi-ip>
```

This optional helper requires OpenSSL (including the copy shipped with Git for
Windows). It creates a new, current-user-only directory outside the project,
containing a local root CA and a separate server certificate for that IPv4
address. It prints the root certificate SHA-256 fingerprint and the paths
needed below. Both private keys are unencrypted on disk within that restricted
directory: keep them on the computer, do not upload them, and do not copy
them to the iPad. The root private key could be used to impersonate other
HTTPS sites trusted by the iPad if compromised. If the computer's address
changes or the certificate expires, a new certificate is needed.

Transfer only `root-cert.cer` to the iPad through a trusted channel. Before
trusting it, independently verify its SHA-256 fingerprint against the value
shown on the computer; if you cannot verify it, do not install or trust it.
This helper does not install or trust certificates on the iPad. A native iOS 9
diagnostic and Safari successfully connected after a root was manually
installed on one iPad 2; Safari decoded a virtual-display frame over HTTPS.
The user has also confirmed using the HTTPS Home Screen app on that iPad.
How to verify the fingerprint in the iPad's enrollment interface has not been
established.

```powershell
powershell.exe -NoProfile -File .\start-viewer.ps1 -TlsDirectory 'C:\path\to\certificate-directory'
```

The launcher expects `server-cert.pem` and `server-key.pem` in that directory.
Alternatively, set `IPAD_TLS_CERT` and `IPAD_TLS_KEY` to PEM file paths
before starting the launcher or `server.js` directly. The launcher stores a
separate HTTPS pairing token, so a token previously exposed over HTTP is not
reused. The HTTPS connection URL and Home Screen icon must be set up again.

The certificate must include the computer IPv4 address in its subject
alternative names and be currently valid; the server rejects an address
mismatch or expired certificate. It, or its issuing CA, must be securely
installed and trusted on the iPad before connecting. Verify
the CA certificate fingerprint through a separate trusted channel. Do not
send the private key to the iPad or bypass certificate warnings. The server
requires TLS 1.2 or newer. Certificate setup and pairing are not automated,
and HTTPS trust must be verified on each device. The HTTPS URL differs from the
HTTP URL, so update the home-screen icon. Unset both variables to use HTTP.
Trusting a custom CA can affect other HTTPS sites on the device; protect its
private key and remove the trust when no longer needed.

### Experimental touch

Touch is off by default and cannot be enabled over HTTP. After independently
verifying and trusting HTTPS on the iPad, the computer can opt in with:

```powershell
powershell.exe -NoProfile -File .\start-viewer.ps1 -TlsDirectory 'C:\path\to\certificate-directory' -AllowTouch
```

In the viewer's Settings, turn on **Touch control** for that connection.
Tap to click; a drag is sent only after the finger is lifted, not continuously.
Touch moves and clicks the shared Windows mouse, so do not use the computer
mouse simultaneously or leave important unsaved work exposed. Touch is
disabled on reconnect, errors, or an uncertain result. Coordinate mapping
has been tested without sending real input, but actual input has not been
verified on the iPad. Do not rely on this experimental feature.

For a diagnostic check without starting the server:

```powershell
powershell.exe -NoProfile -File .\capture.ps1 -Check
node --test .\server.test.js
```

Use `-CheckAvailable` instead of `-Check` to check for an installed virtual
display while it is disconnected. Both checks are read-only.

## Release status

This is an experimental prototype, not a finished public release. Offline
availability of its connection screen has not been verified on the iPad.
HTTPS Home Screen use is confirmed on one iPad 2. Pairing and certificate
trust are manual; experimental touch has not been tested with real input; and
50 FPS on the iPad has not been demonstrated.
A conventional Windows installer and broader device testing are still needed.
Licensing must also be resolved before public distribution. The
virtual-display driver is separate and is not included.

To create a portable experimental source archive without local tokens or
certificates, choose a new destination path and run:

```powershell
powershell.exe -NoProfile -File .\build-archive.ps1 -Destination 'C:\path\to\Second-Screen-experimental.zip'
```

The archive uses an explicit project-file list and refuses to overwrite an
existing file. It is not an installer and does not include Node.js or the
virtual-display driver.
