r"""Serve the heat viewers over HTTPS on this machine only, for City ArcGIS
sign-in (OAuth redirect URLs must be https).

    python serve_https.py            ->  https://localhost:8443/index.html

On first run it creates a self-signed certificate for localhost / 127.0.0.1
in .devcert\ (outside the served folder; the private key never leaves this
machine). Browsers warn once that the certificate is not trusted: choose
Advanced -> Continue to localhost. This is for local testing only; a hosted
version should use the City web server's real certificate.

Register in the ArcGIS Online app item:
    App URL       https://localhost:8443/index.html
    Redirect URL  https://localhost:8443/oauth-callback.html

Usage:
    python serve_https.py [port]
"""
import datetime as dt
import http.server
import ipaddress
import ssl
import sys
from functools import partial
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

ROOT = Path(__file__).parent
WEB = ROOT / "viewer"
CERT_DIR = ROOT / ".devcert"
CERT, KEY = CERT_DIR / "localhost.crt", CERT_DIR / "localhost.key"
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8443


def make_cert() -> None:
    CERT_DIR.mkdir(exist_ok=True)
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost (heat viewer dev)")])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (x509.CertificateBuilder()
            .subject_name(name).issuer_name(name)
            .public_key(key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - dt.timedelta(minutes=5))
            .not_valid_after(now + dt.timedelta(days=365))
            .add_extension(x509.SubjectAlternativeName([
                x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.ExtendedKeyUsage([x509.oid.ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
            .sign(key, hashes.SHA256()))
    KEY.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                      serialization.NoEncryption()))
    CERT.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    print(f"Created self-signed certificate {CERT} (valid 1 year)")


def main() -> None:
    if not (CERT.exists() and KEY.exists()):
        make_cert()
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(CERT, KEY)
    handler = partial(http.server.SimpleHTTPRequestHandler, directory=str(WEB))
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)   # this machine only
    httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
    print(f"Serving {WEB} at https://localhost:{PORT}/index.html  (Ctrl+C to stop)", flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
