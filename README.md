# Mementa family archive

Mementa lets a storyteller share voice recordings and transcripts with people they choose.

## Hosted family pilot

On the storyteller’s iPhone, open Mementa, enable family sharing and generate a six-digit code. A listener opens the [family website](https://mementa-family.destroywerk.workers.dev), signs in, and enters those digits. Each code admits one listener within 30 minutes. Generate a fresh code for each additional relative. The storyteller can revoke individual listeners from the phone. Listening and reading are restricted to members of that family.

The hosted pilot uses private object storage for audio and separate memberships for each family. Audio, original text and completed translations stay available while the storyteller’s phone is offline. New transcripts and some translations depend on the phone syncing its results. Selecting a language starts translation automatically. The account-owned pilot uses Sign in with Apple. See the [cloud application and deployment guide](cloud/README.md) for the storage limits and processing details.

## Self-hosted edition

The original Python edition below supports a single family and offers offline Whisper transcription and Argos translation on the archive host. It remains available for installations using the earlier owner-issued pairing workflow.

## New installation

Use Python 3.11 or 3.12 with TLS 1.3 support. Run these commands in the folder containing `receiver.py`.

```sh
python3.12 -m venv .local/venv
.local/venv/bin/python -m pip install -r requirements-speech.txt
.local/venv/bin/python receiver.py --folder .local/archive models --model small --languages en pl es fr de
.local/venv/bin/python receiver.py --folder .local/archive serve --local --port 8917 --family "Our family"
```

Open [the local archive](http://127.0.0.1:8917) on the same computer and create the owner account. Keep the server running while using the website. On macOS, run `chmod +x "Start Family Archive.command"` once after cloning or downloading the repository. You can then double-click **Start Family Archive.command** to start the server again. Use one server process per archive folder.

The website and iPhone ingestion service use the Python standard library. Model setup adds local speech recognition and translation. It downloads a multilingual Whisper model and translation models in both directions between English and each selected language. Start with fewer languages or a smaller Whisper model if disk space is limited. Restart the server after adding models.

## Connect an iPhone

On the owner's website choose **Pair an iPhone**. In Mementa on the phone, open **Settings → Family archive**, enter the six-digit code and connect. A code expires after ten minutes, works once, and is replaced by the next one issued. The app discovers the configured HTTPS origin.

For development on a Mac with the iOS project, place this archive folder next to the `Mementa/` source folder. Run `python3 configure_iphone.py` before building the app in Xcode. The helper adds this Mac's public certificate and local hostname to that build and keeps the private key under `.local/https/`. Start the server with **Start Family Archive.command** and put both devices on the same Wi-Fi. The website opens on loopback port 8917 and the phone connects over HTTPS on port 8918. Allow local network access on the phone and incoming access to the server on the Mac when prompted. A standalone website checkout can use the hosted setup below.

## Host the archive for family elsewhere

Use a persistent server with a DNS hostname, a current trusted TLS certificate, and storage you can back up. This repository contains the application source. The Python process serves the website, accepts device uploads and runs local speech jobs.

1. Point your chosen hostname at the server and allow inbound TCP port 443.
2. Install Docker with the Compose plugin. Clone this repository on the server. Create a `certs/` directory containing a readable `fullchain.pem` and its matching private `privkey.pem`. Supply complete files, including the certificate chain. Keep the private key and backups outside version control.
3. Run the commands below. The owner command prompts for a password. Model downloads require internet access and several GB of disk. Allow additional storage for recordings, transcripts and backups. The service keeps its archive and models in the named `memories` volume.
4. Visit your hostname over HTTPS, sign in and check the library. After validating the address, update the repository-root `archive.json` on `main` with the real public HTTPS origin, for example `{"archiveURL":"https://archive.example.org"}`. The phone reads that manifest before pairing. The address is public, so put only the origin in it. Setting the origin to `null` disables discovery for that deployment.
5. Choose **Pair an iPhone** and enter the code on the phone. Create family invitations from the reachable HTTPS address.

```sh
docker compose build
docker compose run --rm archive owner --email owner@example.org
docker compose run --rm archive models --model small --languages en pl es fr de
docker compose up -d
```

Set `MEMENTA_FAMILY` when starting Compose to customise the displayed family name. Renew the certificate before expiry and run `docker compose restart archive` after replacing it. Running the owner command again with the same email resets the password and signs out existing owner sessions.

To run directly on a host, use the virtual environment from **New installation** and supply the certificate and key to the HTTPS listener. Include a nonstandard port in the manifest origin if you expose one.

```sh
.local/venv/bin/python receiver.py --folder .local/archive owner --email owner@example.org
.local/venv/bin/python receiver.py --folder .local/archive serve \
  --family "Our family" --bind 0.0.0.0 --port 8443 \
  --cert /path/to/fullchain.pem --key /path/to/privkey.pem
```

## Listening, transcription and translation

**Invite family** makes a one-use invitation valid for 48 hours. Each listener chooses their own email and password. The owner manages pairing and archive deletion. Deleting from the website removes its archived audio and associated text. The iPhone keeps its original. Deleting on the phone leaves previously synced family copies in the archive.

New recordings enter a persistent transcription queue. The local speech engine detects the language and saves time-aligned words and passages. When an automatically named memory has a transcript, the server can suggest a short title. A name chosen on the phone takes precedence. Choose **Read in → Translate into…** in the reader to queue a translation. English, Polish, Spanish, French and German are supported with their models installed. Other pairs within this group can translate through English. Transcripts, generated titles and translations can contain errors. The device API provides the resulting text to the paired iPhone.

Renaming or retagging a recording on the phone updates its archived metadata on the next successful sync. Identical audio keeps its existing transcript and translations. Replacing the audio starts a new transcription. Retry failed jobs in the reader. Processing resumes after a server restart. Models run on the archive host. [Whisper implementation](https://github.com/SYSTRAN/faster-whisper) · [Argos language packages](https://github.com/argosopentech/argospm-index)

## Backups and verification

Back up the whole archive folder or Docker volume together, ideally while the service is stopped. It contains recordings, private family transcripts, account/password hashes and processing state. Use encrypted storage and protect backups.

```sh
python3 -B -m unittest discover -s . -p 'test_*.py'
```

The test suite creates temporary HTTPS certificates with OpenSSL, an isolated archive, synthetic test audio and a deterministic speech fixture. It exercises device pairing and uploads, authenticated playback, metadata and title handling, text sync, invitations, translations and deletion. Browser assets are bundled with the server. Images, audio and transcripts stay on the host during normal use.
