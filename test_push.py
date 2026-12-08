import json
import os
from pywebpush import webpush, WebPushException

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
VAPID_PRIVATE_KEY = os.path.join(BASE_DIR, "private_key.pem")
VAPID_CLAIMS = {"sub": "mailto:admin@safevway.com"}

# Load the latest subscription from your alerts.json
with open("data/alerts.json", encoding="utf-8") as f:
    alerts = json.load(f)

if not alerts:
    print("No subscriptions found. Please click Enable Alerts in the browser first.")
else:
    # Try the most recent subscription
    sub = alerts[-1]["push_subscription"]
    print(f"Sending test push to endpoint: {sub['endpoint'][:50]}...")
    
    try:
        headers = {"X-WNS-Type": "wns/toast", "TTL": "86400"}
        webpush(
            subscription_info=sub,
            data=json.dumps({"title": "Test Alert", "body": "Backend works!"}),
            vapid_private_key=VAPID_PRIVATE_KEY,
            vapid_claims=VAPID_CLAIMS,
            headers=headers
        )
        print("SUCCESS! Check your screen.")
    except WebPushException as ex:
        print(f"FAILED: {ex}")