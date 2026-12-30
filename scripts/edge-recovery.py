"""Interactive Super Admin recovery for one retired Printing Kiosk Edge pilot."""
import getpass
import http.client
import json
import re
import ssl
import sys
import warnings

HOST = "api.theaaryatechnologies.com"
ROUTE = "/api/super-admin/edge-recovery"


class Stop(Exception):
    pass


def post(path, body, token=None):
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    conn = http.client.HTTPSConnection(HOST, timeout=20, context=ssl.create_default_context())
    try:
        conn.request("POST", path, json.dumps(body).encode("ascii"), headers)
        res = conn.getresponse()
        if res.status != 200:
            message = {
                401: "Super Admin login required or session expired.",
                403: "Check admin access, ID and setup code. Protected or unverified pilots cannot be released. Start a fresh review if the confirmation expired.",
                404: "Recovery unavailable. Check the deployed backend revision.",
                409: "Busy or recently online. Wait at least 10 minutes offline and reconcile payments and prints first.",
            }.get(res.status, "Could not verify the server result. Check the ID on the PC before retrying.")
            raise Stop("HTTP %d. %s" % (res.status, message))
        data = json.loads(res.read(8193))
        if not isinstance(data, dict) or data.get("ok") is not True:
            raise Stop("Invalid server result. Check the ID on the PC before retrying.")
        return data
    finally:
        conn.close()


def hidden(prompt):
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        return getpass.getpass(prompt)


def recover():
    print("Printing Kiosk | Super Admin | Retired Edge pilot recovery")
    print("Use only after verifying the old pilot is permanently removed, the assignment is correct")
    print("and all customer sessions, payments, scans and prints have finished.")
    print("If the original PC still has the pilot installed, use MOVE there instead.")
    kiosk = input("Kiosk ID from the verified assignment: ").strip().upper()
    if (not re.fullmatch(r"[A-Z0-9-]{1,32}", kiosk) or
            kiosk in {"KIOSK-01", "KIOSK-06", "LOCAL-KIOSK", "UNASSIGNED-KIOSK"}):
        raise Stop("Invalid or protected ID.")
    code = hidden("Current kiosk setup code (hidden): ").strip().upper()
    if not re.fullmatch(r"[A-Z0-9-]{1,16}", code):
        raise Stop("Invalid setup code format.")
    email = input("Super Admin email: ").strip()
    if not email:
        raise Stop("Email required.")
    login = post("/api/super-admin/login", {"email": email, "password": hidden("Super Admin password (hidden): ")})
    token = login.get("token")
    if login.get("role") != "super-admin" or not isinstance(token, str) or not re.fullmatch(r"[a-f0-9]{64}", token):
        raise Stop("Super Admin login could not be verified.")
    identity = {"kioskId": kiosk, "setupCode": code}
    review = post(ROUTE, dict(identity, action="review"), token)
    if (review.get("kioskId") != kiosk or review.get("state") != "review" or
            not re.fullmatch(r"[a-f0-9]{64}", str(review.get("nonce"))) or
            not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", str(review.get("lastOnline")))):
        raise Stop("Review unavailable. No release requested.")
    print("Review %s | Last contact UTC %s" % (kiosk, review["lastOnline"]))
    print("Confirm the retired PC and its last contact. This revokes its device token.")
    print("The ID, setup code, assignment and job history will be retained.")
    phrase = "RELEASE RETIRED " + kiosk
    if input("Within two minutes type %s or press Enter to cancel: " % phrase) != phrase:
        print("Cancelled. No release requested.")
        return
    result = post(ROUTE, dict(identity, action="release", nonce=review["nonce"], confirm=phrase), token)
    if result.get("kioskId") != kiosk or result.get("state") != "released":
        raise Stop("Release could not be confirmed. Check the ID on the PC before retrying.")
    print("RELEASED %s. Run CHECK on the intended PC. Install only after AVAILABLE." % kiosk)


def main():
    if len(sys.argv) != 1 or not sys.stdin.isatty() or not sys.stdout.isatty():
        print("Use a trusted interactive terminal. Run python3 -I scripts/edge-recovery.py without arguments.")
        return 2
    try:
        recover()
    except Stop as exc:
        print("STOP", exc)
        return 1
    except (KeyboardInterrupt, EOFError, OSError, ValueError, http.client.HTTPException, getpass.GetPassWarning):
        print("STOP Interrupted or server response unavailable. Use CHECK on the PC before retrying.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
