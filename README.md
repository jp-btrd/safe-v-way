# Safe V-Way

A web-based fire hazard mapping and evacuation routing prototype for one pilot
barangay: **Gen. T. De Leon, Valenzuela City, Metro Manila**
(500 m radius around 14.684443, 120.990409).

> Capstone prototype. Safe zone capacities and occupancy are **sample values, not official data**.

## What it does
- Shows safe zones and their remaining capacity on a mobile-friendly Leaflet map.
- Residents tap their location and get the shortest walking route to the nearest safe zone that is not full (OSMnx + NetworkX / Dijkstra).
- Residents report hazards with a location, description, and photo. Reports start as "pending".
- An admin (hard-coded password) approves or rejects reports, taps the alley to block (snapped to the nearest street piece), and updates safe zone occupancy or marks a zone full.
- Resident phones poll the server every 4 seconds, so blocked streets and new routes appear without refreshing.

## What it does not do (future work)
Real GPS, official data, real authentication, database (Supabase), real-time sockets (Socket.IO),
cloud deployment, push notifications / SMS. Everything is stored in local files and memory.
Routes are only as accurate as OpenStreetMap, which may be missing narrow alleys.

## Tech stack
Python, Flask, OSMnx, NetworkX, plain HTML/CSS/JavaScript, Leaflet.js

## Set up on a new device (Windows)
You need Python, Git and an internet connection.

### 1. Clone and install
```bash
python -m venv venv
venv\Scripts\activate
pip install -r requirements.txt
winget install --id Cloudflare.cloudflared
```
Open a new terminal after installing cloudflared so it is recognized.

## Run a demo
Terminal 1:
```bat
venv\Scripts\activate
python app.py
```
Terminal 2:
```bat
cloudflared tunnel --url http://localhost:5000
```
- Phones: open the `https://....trycloudflare.com` URL that is printed. Add `/admin` for the admin page.
- Same laptop: http://localhost:5000/ and http://localhost:5000/admin

The tunnel URL changes on every restart, so phones must set locations and enable alerts again.

## Folder structure
```
app.py              Flask server and routing logic
download_graph.py   Downloads the street graph (run once)
seed_reports.py     Creates sample pending reports
reset_demo.py       Resets everything to the demo starting state
data/               Graph file, safe zones, runtime JSON
templates/          index.html (resident), admin.html
static/             CSS and JavaScript
sw.js               Service worker for push notifications
private_key.pem     Push signing key (not committed)
uploads/            Report photos (not committed)
```

## Security note
The admin password is hard-coded and the app runs on plain HTTP with no rate limiting.
This is acceptable only for a classroom prototype.

## Map data
Street data and map tiles © OpenStreetMap contributors (ODbL).