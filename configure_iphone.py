"""Prepare a trusted local archive identity for a development build on this Mac."""
import os
from pathlib import Path
import plistlib
import re
import subprocess
import tempfile

base = Path(__file__).resolve().parent
host = subprocess.check_output(["scutil", "--get", "LocalHostName"], text=True).strip().lower() + ".local"
if not re.fullmatch(r"[a-z0-9-]+\.local", host):
    raise SystemExit("Set this Mac's local hostname in System Settings first.")
os.umask(0o077)
folder = base / ".local" / "https" / host
folder.mkdir(parents=True, exist_ok=True)
cert, key = folder / "server.pem", folder / "server.key"
if not cert.exists() or not key.exists():
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        staging = Path(tmp)
        config = staging / "tls.cnf"
        config.write_text(f"""[req]
distinguished_name=subject
x509_extensions=extensions
prompt=no
[subject]
CN={host}
[extensions]
subjectAltName=DNS:{host}
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
""")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes",
                        "-days", "365", "-config", str(config), "-keyout", str(staging / "key"),
                        "-out", str(staging / "cert")], check=True, capture_output=True)
        (staging / "key").replace(key)
        (staging / "cert").replace(cert)
resources = base.parent / "Mementa" / "Resources"
der = subprocess.check_output(["openssl", "x509", "-in", str(cert), "-outform", "der"])
with (resources / "LocalArchive.plist").open("wb") as file:
    plistlib.dump({"url": f"https://{host}:8918", "certificate": der}, file)
print("Prepared local iPhone pairing for", host)
