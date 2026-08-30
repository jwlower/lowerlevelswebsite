#!/usr/bin/env python3
"""
Local development server for the Lower Levels site.

Plain `python -m http.server` sends Last-Modified headers, and browsers cache
ES modules aggressively enough that editing a .js file often leaves the old one
running -- which looks exactly like your change not working. This server sends
no-store on everything, so a plain refresh always picks up the current files.

Also serves on all interfaces by default, which is what you want for the LAN:
other devices can reach it at http://<your-ip>:8000/

    python tools/dev-server.py            # port 8000, all interfaces
    python tools/dev-server.py 8123       # a different port
    python tools/dev-server.py 8000 127.0.0.1   # localhost only

HTTPS
-----
The character creator can be installed to a phone's home screen and used
offline, but that relies on a service worker, and browsers only run those on a
SECURE origin: https:// or localhost. A phone opening http://192.168.1.20:8000
gets no worker, so it cannot be installed.

    python tools/dev-server.py 8443 0.0.0.0 --https

generates a self-signed certificate (once, into tools/.certs/) and serves over
TLS. The phone will warn that the certificate is not trusted -- accept it once
per device and the app becomes installable. The certificate covers this
machine's LAN addresses, so it keeps working as long as the IP does not change.
"""

import ipaddress
import socket
import ssl
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class NoCacheHandler(SimpleHTTPRequestHandler):
    """Serves files with caching disabled and the JSON mime type set correctly."""

    # Some Windows registry setups map .js to the wrong type, which breaks
    # ES module loading with a strict-MIME error. Pin the ones that matter.
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".json": "application/json",
        ".css": "text/css",
        ".html": "text/html",
        ".svg": "image/svg+xml",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def log_message(self, fmt, *args):
        # Quieter than the default: skip the successful asset noise.
        status = args[1] if len(args) > 1 else ""
        if str(status).startswith(("4", "5")):
            super().log_message(fmt, *args)


CERT_DIR = Path(__file__).resolve().parent / ".certs"
CERT_FILE = CERT_DIR / "dev-cert.pem"
KEY_FILE = CERT_DIR / "dev-key.pem"


def local_addresses() -> list[str]:
    """Every IPv4 address this machine answers on, so the cert covers them."""
    addresses = {"127.0.0.1"}
    try:
        # Connecting a UDP socket does not send anything, but it does make the
        # OS pick the interface it would use to reach the outside world.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("8.8.8.8", 80))
            addresses.add(probe.getsockname()[0])
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            addresses.add(info[4][0])
    except OSError:
        pass
    return sorted(addresses)


def ensure_certificate() -> tuple[Path, Path]:
    """
    Makes a self-signed certificate the first time, then reuses it.

    Needs the `cryptography` package, which is the only dependency this project
    has anywhere, and only for this optional path.
    """
    if CERT_FILE.exists() and KEY_FILE.exists():
        return CERT_FILE, KEY_FILE

    try:
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.x509.oid import NameOID
    except ImportError:
        print("HTTPS needs the `cryptography` package:")
        print("    pip install cryptography")
        raise SystemExit(1)

    import datetime

    CERT_DIR.mkdir(parents=True, exist_ok=True)
    hosts = local_addresses()
    print(f"Generating a self-signed certificate for: {', '.join(hosts)}")

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Lower Levels dev server")])

    alt_names = [x509.DNSName("localhost")]
    for host in hosts:
        try:
            alt_names.append(x509.IPAddress(ipaddress.ip_address(host)))
        except ValueError:
            alt_names.append(x509.DNSName(host))

    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=825))
        .add_extension(x509.SubjectAlternativeName(alt_names), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )

    KEY_FILE.write_bytes(key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.TraditionalOpenSSL,
        encryption_algorithm=serialization.NoEncryption(),
    ))
    CERT_FILE.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    print(f"Written to {CERT_DIR}")
    return CERT_FILE, KEY_FILE


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    use_https = "--https" in sys.argv

    port = int(args[0]) if len(args) > 0 else (8443 if use_https else 8000)
    host = args[1] if len(args) > 1 else "0.0.0.0"

    root = Path(__file__).resolve().parent.parent
    handler = partial(NoCacheHandler, directory=str(root))
    server = ThreadingHTTPServer((host, port), handler)

    scheme = "http"
    if use_https:
        cert, key = ensure_certificate()
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certfile=str(cert), keyfile=str(key))
        server.socket = context.wrap_socket(server.socket, server_side=True)
        scheme = "https"

    print(f"Serving {root}")
    print(f"  local:  {scheme}://localhost:{port}/")
    if host == "0.0.0.0":
        for address in local_addresses():
            if address == "127.0.0.1":
                continue
            print(f"  LAN:    {scheme}://{address}:{port}/dnd/character-creator.html")
    print("Caching is disabled, so a refresh always loads your latest edits.")
    if use_https:
        print("Self-signed certificate: each device will warn once. Accept it, and")
        print("the character creator becomes installable to the home screen.")
    else:
        print("Note: installing to a home screen needs --https (or localhost).")
    print("Ctrl+C to stop.")

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
