/* resident.js - the resident map (Step 3)
 *
 * What it does, in plain language:
 *   1. Draws the map and the demo-area boundary
 *   2. Every few seconds asks the server "anything new?" (polling)
 *   3. Shows the safe zones (green = open, red = full) and blocked streets (red X)
 *   4. When the resident taps the map, asks the server for the best route and draws it
 *   5. If something changes (a street is blocked, a zone fills up), it
 *      automatically asks for the route again and tells the resident
 *
 * COORDINATES: Leaflet uses [lat, lon]. Our API uses ?lat=..&lon=..
 * Leaflet gives us e.latlng.lat and e.latlng.lng (lng = longitude).
 */

// ---------- SETTINGS ----------
const CENTER = [14.684443, 120.990409];   // [lat, lon] center of the demo area
const RADIUS_M = 1000;
const POLL_MS = 4000;                     // ask the server for updates every 4 seconds

// ---------- MAP SETUP ----------
//two separate maps: one for the map tab, one for the report tab
let mainMap = null;
let reportMap = null;

let zoneLayer, blockedLayer, routeLayer, reportLayer;
let hazardLayer, liveHazardLayer, pastFireLayer, hazBldgLayer;
let reportMarker = null;
let startMarker = null;

// ---------- STATE ----------
let lastVersion = null;     // the server's version number the last time we looked
let lastClick = null;       // where the resident last tapped, as {lat, lng}
let lockedZoneId = null;
let lastRouteKey = null;    // "zoneId|distance" of the route currently shown
let requestCounter = 0;     // used to ignore slow, out-of-date answers
let currentZones = []; // store zones for the home list
let isMapViewOnly = false;
let userGpsCoords = null;
let isPickingLocation = false;
let personnelMap = null;
let personnelWatchId = null;
let personnelId = Math.random().toString(36).substring(2, 9);

// Report State
let reportLatLng = null;
let sending = false;
let chosenPhoto = null;

let clientId = localStorage.getItem("svw_client_id");
if (!clientId) {
  clientId = Math.random().toString(36).substring(2);
  localStorage.setItem("svw_client_id", clientId); 
} 
let alertLocations = []; 
let aMap = null, aMarker = null, aCircle = null;

// ---------- SMALL HELPERS ----------
const $ = (id) => document.getElementById(id);

// Prevents text from the server being treated as HTML
function esc(text) {
  const d = document.createElement("div");
  d.textContent = text == null ? "" : String(text);
  return d.innerHTML;
}

function zoneStatusText(z) {
  if (z.is_full) return "Marked full";
  if (!z.is_open) return "No space left";
  return `${z.remaining} of ${z.capacity} spaces left`;
}

function setStatus(online) {
  $("status").className = "status " + (online ? "online" : "offline");
  $("status-text").textContent = online ? "live" : "offline, retrying...";
}

// Update the bottom panel. kind = "idle" | "ok" | "error"
function setPanel(kind, title, detail, note) {
  if (isMapViewOnly) return;
  $("panel").className = kind;
  $("panel").hidden = false;
  $("panel-title").textContent = title;
  $("panel-detail").textContent = detail;
  $("panel-note").hidden = !note;
  $("panel-note").textContent = note || "";
  $("clear-btn").hidden = kind === "idle";
}

function hidePanel() {
  $("panel").hidden = true;
}

function showToast(text, isError) {
  const t = $("toast");
  t.textContent = text;
  t.style.background = isError ? "#ff4147" : "#56da3b";
  t.hidden = false;
  setTimeout(() => { t.hidden = true; }, 4000);
}

// ---------- GEOLOCATION & NAVIGATION ----------
function getCurrentLocation(callback) {
  if (!navigator.geolocation) {
    showToast("geoloc is not supported", true);
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      userGpsCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      callback(userGpsCoords);
    },
    (err) => {
      showToast("could not get location, using map center", true);
      callback({ lat: CENTER[0], lng: CENTER[1] });
    },
    { enableHighAccuracy: true, timeout: 5000 }
  );
}

function goToMapView(startLocation, zoneIdToLock = null, isViewOnly = false) {
  isMapViewOnly = isViewOnly;
  lockedZoneId = zoneIdToLock;
  isPickingLocation = false;
  
  // update nav ui
  document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
  const mapTabBtn = document.querySelector('[data-target="view-map"]');
  if (mapTabBtn && !isViewOnly) mapTabBtn.classList.add('active');
  
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById('view-map').classList.add('active');

  if (mainMap) {
    setTimeout(() => mainMap.invalidateSize(), 50);
  }

  if (isViewOnly) {
    hidePanel();
    $("map-top-bar").style.display = "none";
    if (routeLayer) routeLayer.clearLayers();
    if (startMarker) mainMap.removeLayer(startMarker);
    startMarker = null;
  } else {
    $("map-top-bar").style.display = "flex";
    if (startLocation) {
      lastClick = startLocation;
      $("location-text").textContent = "Current Location";
      updateStartMarker(startLocation);
      setPanel("idle", "Finding your route...", "Wait.");
      requestRoute(startLocation, false);
    }
  }
}

function updateStartMarker(latlng) {
  if (!mainMap) return;
  if (startMarker) mainMap.removeLayer(startMarker);
  startMarker = L.circleMarker([latlng.lat, latlng.lng], {
    radius: 8, color: "#fff", weight: 3, fillColor: "#0B5CAD", fillOpacity: 1,
  }).addTo(mainMap);
}

$("btn-pick-location").addEventListener("click", () => {
  if (isMapViewOnly) return;
  isPickingLocation = !isPickingLocation;
  if (isPickingLocation) {
    showToast("Tap the map to set your starting location", false);
    $("btn-pick-location").style.background = "var(--app-accent)";
    $("btn-pick-location").querySelector("img").style.filter = "invert(1)";
  } else {
    $("btn-pick-location").style.background = "var(--white)";
    $("btn-pick-location").querySelector("img").style.filter = "none";
  }
});

window.promptChangeLocation = () => {
  if (!lastClick) {
    showToast("no current location to modify", true);
    return;
  }
  const newLoc = prompt("Enter starting location or leave blank to tap the map:", `${lastClick.lat.toFixed(5)}, ${lastClick.lng.toFixed(5)}`);
  if (!newLoc) return;
  const parts = newLoc.split(",");
  if (parts.length === 2) {
    const lat = parseFloat(parts[0].trim());
    const lng = parseFloat(parts[1].trim());
    if (!isNaN(lat) && !isNaN(lng)) {
      lastClick = { lat, lng };
      $("location-text").textContent = "Custom Location";
      updateStartMarker(lastClick);
      requestRoute(lastClick, false);
      mainMap.setView([lat, lng], 16);
    } else {
      showToast("Invalid format. Please use 'Lat, Lon'.", true);
    }
  }
};

$("btn-evacuate").addEventListener("click", () => {
  getCurrentLocation((coords) => {
    goToMapView(coords, null, false);
  });
});

$("btn-back-home").addEventListener("click", () => {
  document.querySelector('[data-target="view-home"]').click();
});

//fire proximity alert
function getDistanceInMeters(lat1, lon1, lat2, lon2) {
  const R = 6371e3;
  const toRad = (value) => value * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

let isInDangerZone = false;

function checkFireProximity(liveHazards) {
  if (!userGpsCoords) return;
  
  let inDanger = false;
  
  liveHazards.forEach(h => {
    if (h.type === "fire" && h.status === "active") {
      const dist = getDistanceInMeters(userGpsCoords.lat, userGpsCoords.lng, h.lat, h.lon);
      
      const dangerRadius = h.radius ? h.radius : 150;
      
      if (dist <= dangerRadius) {
        inDanger = true;
      }
    }
  });

  if (inDanger !== isInDangerZone) {
    isInDangerZone = inDanger;
    const card = document.getElementById("main-safety-card");
    const title = document.getElementById("safety-title");
    const desc = document.getElementById("safety-desc");
    const btn = document.getElementById("btn-evacuate");

    if (isInDangerZone) {
      card.style.background = "#ea1000";
      card.style.color = "#fff";
      title.textContent = "FIRE NEARBY";
      desc.textContent = "there is an active fire near your current location, evacuate ASAP";
      desc.style.color = "#fff";
      btn.style.background = "#F4B000";
      btn.style.color = "#1f1f1f";
      btn.style.borderColor = "#1f1f1f";
      btn.textContent = "EVACUATE NOW";
    } else {
      card.style.background = "";
      card.style.color = "";
      title.textContent = "Are you safe?";
      desc.textContent = "if you need to evacuate, this will guide you to the nearest evacuation center with available space";
      desc.style.color = "";
      btn.style.background = "";
      btn.style.color = "";
      btn.style.borderColor = "";
      btn.textContent = "Evacuate Now";
    }
  }
}

// ---------- LANDING PAGE & PERSONNEL ----------
window.selectRole = (role) => {
  if (role === 'resident') {
    document.getElementById('view-landing').classList.remove('active');
    document.getElementById('view-home').classList.add('active');
    document.getElementById('nav-home-btn').style.display = 'flex';
    document.getElementById('bottom-nav').style.display = 'flex';
  } else {
    document.getElementById('view-landing').classList.remove('active');
    document.getElementById('view-personnel').classList.add('active');
    document.getElementById('bottom-nav').style.display = 'none';
  }
};

document.getElementById('btn-duty-on').addEventListener('click', () => {
  document.getElementById('personnel-status').textContent = "Current Status: On Duty";
  startPersonnelTracking();
  setTimeout(() => mainMap.invalidateSize(), 50);
});

document.getElementById('btn-duty-off').addEventListener('click', () => {
  document.getElementById('personnel-status').textContent = "Current Status: Off Duty";
  stopPersonnelTracking();
});

function startPersonnelTracking() {
  if (!navigator.geolocation) return alert("Geolocation not supported.");
  
  if (personnelWatchId) navigator.geolocation.clearWatch(personnelWatchId);
  
  personnelWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const payload = {
        id: personnelId,
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        is_duty: true
      };
      fetch("/api/personnel/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
    },
    (err) => console.error("Error tracking location:", err),
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 5000 }
  );
}

function stopPersonnelTracking() {
  if (personnelWatchId) {
    navigator.geolocation.clearWatch(personnelWatchId);
    personnelWatchId = null;
  }
  fetch("/api/personnel/update", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: personnelId, lat: 0, lon: 0, is_duty: false })
  });
}

// ---------- NAVIGATION ----------
document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', (e) => {
    const target = btn.dataset.target;
    if (!target) return;
    
    //upd ui
    document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    const targetView = document.getElementById(target);
    if(targetView) targetView.classList.add('active');

    if (target === 'view-map') {
      // opened via navbar
      goToMapView(null, null, true); 
    } else if (target === 'view-report') {
      setTimeout(() => reportMap.invalidateSize(), 50);
      hidePanel();
      startReport();
    } else if (target === 'view-home') {
      isMapViewOnly = true; // disable routing if they go back
      hidePanel();
      if (mainMap) mainMap.invalidateSize();
    }
  });
});

// ---------- DRAW SAFE ZONES ----------
function renderZones(zones) {
  currentZones = zones;
  
  // updating map
  if (zoneLayer) {
    zoneLayer.clearLayers();
    zones.forEach((z) => {
      const icon = L.divIcon({
        className: "",
        html: `<div class="zone-pin ${z.is_open ? "open" : "full"}">S</div>`,
        iconSize: [30, 30],
        iconAnchor: [15, 15],
      });
      const label = `<b>${esc(z.name)}</b><br>${esc(zoneStatusText(z))}`;
      L.marker([z.lat, z.lon], { icon })
        .bindTooltip(label, { permanent: true, direction: "top", offset: [0, -16], className: "zone-tip" })
        .addTo(zoneLayer);
    });
  }
// upd the list in home
  const list = $('zone-list');
  if (list) {
    $('zone-count').textContent = zones.length;
    list.innerHTML = zones.map(z => `
      <div class="zone-card">
        <div class="info">
          <h3>${esc(z.name)}</h3>
          <p>${esc(zoneStatusText(z))}</p>
        </div>
        <button class="btn-route" onclick="routeToZone(${z.id})">Route</button>
      </div>
    `).join('');
  }
}
// used when clicking "route" on a zone card
window.routeToZone = (zoneId) => {
  const z = currentZones.find(z => z.id === zoneId);
  if (!z) return;
  getCurrentLocation((coords) => {
    goToMapView(coords, zoneId, false);
  });
};

// ---------- DRAW BLOCKED STREETS ----------
function renderBlocked(blocked) {
  if (!blockedLayer) return;
  blockedLayer.clearLayers();
  blocked.forEach((b) => {
    if (!b.path || b.path.length < 2) return;
    L.polyline(b.path, { color: "#C4161C", weight: 7, opacity: 0.9 })
      .bindPopup("Blocked street. Not passable.")
      .addTo(blockedLayer);
    // Put a red X at the middle of the blocked piece
    const mid = b.path[Math.floor(b.path.length / 2)];
    L.marker(mid, {
      icon: L.divIcon({ className: "", html: '<div class="block-x">X</div>', iconSize: [22, 22], iconAnchor: [11, 11] }),
      interactive: false,
    }).addTo(blockedLayer);
  });
}

// ---------- ROUTING ----------
// isUpdate = true when we are re-checking because the server data changed
async function requestRoute(latlng, isUpdate) {
  if (isMapViewOnly) return;
  const myId = ++requestCounter;       // if the resident taps again, older answers are ignored
  try {
    let url = `/api/route?lat=${latlng.lat}&lon=${latlng.lng}`;
    if (lockedZoneId) url += `&target_zone=${lockedZoneId}`;
    
    const res = await fetch(url, { cache: "no-store" });
    const data = await res.json();
    if (myId !== requestCounter) return;
    if (!mainMap) return;
    routeLayer.clearLayers();
    updateStartMarker(latlng);

    if (!data.ok) {                       // no route / tapped too far from a street
      lastRouteKey = null;
      setPanel("error", "No route found", data.message || "Something went wrong.");
      return;
    }

    // The blue walking route
    const line = L.polyline(data.path, { color: "#0B5CAD", weight: 6, opacity: 0.9 }).addTo(routeLayer);

    // Dashed grey bits: from the tap to the street, and from the street end to the building
    L.polyline([[latlng.lat, latlng.lng], data.start_snap], { color: "#4A5866", weight: 3, dashArray: "4 6" }).addTo(routeLayer);
    const last = data.path[data.path.length - 1];
    // L.polyline([last, [data.zone.lat, data.zone.lon]], { color: "#4A5866", weight: 3, dashArray: "4 6" }).addTo(routeLayer);

    // check if personnel are near
    let personnelWarning = "";
    if (mainMap && personnelMap) {
      const routeBounds = line.getBounds().pad(0.1);
      personnelMap.eachLayer((marker) => {
        if (routeBounds.contains(marker.getLatLng())) {
          personnelWarning = "a response vehicle is near your route. the road may not be passable for vehicles";
        }
      });
    }

    // Did the route change because of an update? Tell the resident.
    const key = `${data.zone.id}|${data.distance_m}`;
    let note = "";
    if (isUpdate && lastRouteKey && key !== lastRouteKey) {
      note = "Route updated because street or safe zone conditions changed.";
    }
    lastRouteKey = key;

    setPanel(
      "ok",
      `Go to ${data.zone.name}`,
      `${data.distance_m} m walk, about ${data.walk_minutes} min. ${zoneStatusText(data.zone)}.`,
      note + (personnelWarning ? "\n" + personnelWarning : "")
    );

    // Zoom to fit the route only when the resident taps (not during background updates,
    // which would make the map jump around while they are looking at it)
    if (!isUpdate) {
      mainMap.fitBounds(line.getBounds().extend([data.zone.lat, data.zone.lon]).extend([latlng.lat, latlng.lng]), {
        paddingTopLeft: [20, 80],
        paddingBottomRight: [20, 190],     // leave room for the bottom panel
        maxZoom: 18,
      });
    }
  } catch (err) {
    if (myId !== requestCounter) return;
    setPanel("error", "Cannot reach the server", "Check your Wi-Fi connection. We will keep trying.");
  }
}

let activeFireData = null;
let lastPersonnelStart = null;
let currentApproachIndex = 0;
const APPROACH_DIRECTIONS = ["North", "East", "South", "West"];

async function requestPersonnelRoute(latlng, destLat, destLng, isReroute = false, directionName = "") {
  if (!mainMap) return;
  routeLayer.clearLayers();
  updateStartMarker(latlng);
  lastPersonnelStart = latlng;
  
  setPanel("idle", "finding route...", "calculating path...");
  
  try {
    const url = `/api/route-to-coord?lat=${latlng.lat}&lon=${latlng.lng}&dest_lat=${destLat}&dest_lon=${destLng}`;
    const res = await fetch(url, { cache: "no-store" });
    const data = await res.json();
    
    if (!data.ok) {
      setPanel("error", "no route found", data.message || "something went wrong");
      return;
    }

    const line = L.polyline(data.path, { color: "#C4161C", weight: 6, opacity: 0.9 }).addTo(routeLayer);
    L.polyline([[latlng.lat, latlng.lng], data.start_snap], { color: "#4A5866", weight: 3, dashArray: "4 6" }).addTo(routeLayer);

    let detail = `${data.distance_m} m drive, about ${data.walk_minutes} min`;
    let note = "";
    
    if (isReroute) {
       note = `Approaching from the ${directionName} side.`;
    }

    setPanel("ok", "Route to Fire", detail, note);
    
    const existingControls = document.getElementById("dynamic-reroute-controls");
    if (existingControls) existingControls.remove();

    if (activeFireData) {
      const btnContainer = document.createElement("div");
      btnContainer.id = "dynamic-reroute-controls";
      btnContainer.style.marginTop = "12px";
      
      const nextDir = APPROACH_DIRECTIONS[(currentApproachIndex + 1) % 4];
      
      const rerouteBtn = document.createElement("button");
      rerouteBtn.className = "primary";
      rerouteBtn.style.width = "100%";
      rerouteBtn.style.background = "#F4B000";
      rerouteBtn.style.color = "#1f1f1f";
      rerouteBtn.innerHTML = `↻ Reroute to ${nextDir} Side`;
      rerouteBtn.onclick = () => cycleApproach();
      
      btnContainer.appendChild(rerouteBtn);
      $("panel").appendChild(btnContainer);
    }

    mainMap.fitBounds(line.getBounds().extend([latlng.lat, latlng.lng]), {
      paddingTopLeft: [20, 80],
      paddingBottomRight: [20, 190],
      maxZoom: 18,
    });
  } catch (err) {
    setPanel("error", "cannot reach server", "check internet");
  }
}

window.routeToFire = (id, lat, lng) => {
  if (lat === undefined || lng === undefined || lat === null || lng === null) {
    alert("Error: Invalid fire coordinates.");
    return;
  }
  
  activeFireData = { id, lat: Number(lat), lng: Number(lng) };
  currentApproachIndex = 0;
  
  getCurrentLocation((coords) => {
    document.getElementById('view-personnel').classList.remove('active');
    document.getElementById('view-map').classList.add('active');
    document.getElementById('map-top-bar').style.display = "flex";
    document.getElementById('btn-back-home').style.display = "none";
    document.getElementById('btn-back-personnel').style.display = "flex";
    
    setTimeout(() => mainMap.invalidateSize(), 50);
    
    requestPersonnelRoute(coords, activeFireData.lat, activeFireData.lng, false);
  });
};

window.cycleApproach = () => {
  if (!activeFireData || !lastPersonnelStart) return;
  
  currentApproachIndex = (currentApproachIndex + 1) % 4;
  const direction = APPROACH_DIRECTIONS[currentApproachIndex];

  const F = activeFireData;
  const offset = 0.0006;
  let destLat = F.lat;
  let destLng = F.lng;

  if (direction === "North") destLat += offset;
  else if (direction === "East") destLng += offset;
  else if (direction === "South") destLat -= offset;
  else if (direction === "West") destLng -= offset;
  
  requestPersonnelRoute(lastPersonnelStart, destLat, destLng, true, direction);
};

$("btn-back-personnel").addEventListener("click", () => {
  document.getElementById('view-map').classList.remove('active');
  document.getElementById('view-personnel').classList.add('active');
  document.getElementById('map-top-bar').style.display = "none";
  document.getElementById('btn-back-personnel').style.display = "none";
  document.getElementById('btn-back-home').style.display = "flex";
});

$("clear-btn").addEventListener("click", () => {
  requestCounter++;
  lastClick = null;
  lastRouteKey = null;
  if (routeLayer) routeLayer.clearLayers();
  if (startMarker) mainMap.removeLayer(startMarker);
  
  const existingControls = document.getElementById("dynamic-reroute-controls");
  if (existingControls) existingControls.remove();
  activeFireData = null;
  
  setPanel("idle", "Tap the map where you are", "We will show the shortest walking route to the nearest safe zone that still has space.");
});

// ---------- POLLING ----------
// Every POLL_MS we ask /api/state for the current version number.
// Only if the version changed do we redraw and recalculate the route.
async function poll() {
  try {
    const res = await fetch("/api/state", { cache: "no-store" });
    const s = await res.json();
    setStatus(true);

    if (s.version !== lastVersion) {
      const firstLoad = lastVersion === null;
      lastVersion = s.version;
      renderZones(s.zones);
      renderBlocked(s.blocked);
      
      if (s.hazard_zones) renderHazardZones(s.hazard_zones);
      if (s.live_hazards) renderLiveHazards(s.live_hazards);
      if (s.haz_bldgs) renderHazBldgs(s.haz_bldgs);
      if (s.personnel) renderPersonnel(s.personnel);
      if (s.live_hazards) checkFireProximity(s.live_hazards);
      if (s.live_hazards) renderPersonnelFires(s.live_hazards);
      
      if (!firstLoad && lastClick && !isMapViewOnly) requestRoute(lastClick, true);
    }
  } catch (err) {
    setStatus(false);               // server unreachable; we just try again next time
  }
}

// poll();                              // once right away
// setInterval(poll, POLL_MS);          // then every few seconds
// =====================================================================
// REPORT A HAZARD (Step 4)
// =====================================================================
function onPhotoPicked(ev) {
  const f = ev.target.files[0];
  if (!f) return;
  chosenPhoto = f;
  $("photo-name").textContent = "Photo selected: " + f.name;
}

function startReport() {
  // reportMode = true;
  reportLatLng = null;

  if (reportLayer) reportLayer.clearLayers();
  if (reportMarker && reportMap) {
    reportMap.removeLayer(reportMarker);
    reportMarker = null;
  }
  
  $("report-form").reset();
    chosenPhoto = null;
  $("photo-name").textContent = "No photo selected";
  $("report-form").hidden = true;          // form appears after the spot is chosen
  $("report-cancel-1").hidden = false;
  $("report-error").hidden = true;
  $("report-hint").textContent = "Getting your current location...";
  getCurrentLocation((coords) => {
    userGpsCoords = coords;
    if (reportMap) reportMap.setView([coords.lat, coords.lng], 17);
    $("report-hint").textContent = "Step 1: Tap the map to mark where the hazard is (fire or obstruction).";
    if (reportMap) {
      L.circle(CENTER, { radius: RADIUS_M, color: "#4A5866", weight: 1.5, dashArray: "6 6", fill: false }).addTo(reportMap);
    }
  });
}

function endReport() {
  // switch back to home
  document.querySelector('[data-target="view-home"]').click();
  startReport(); // reset form
}

// Called when the resident taps the map in reporting mode
function setReportSpot(latlng) {
  reportLatLng = latlng;
  if (reportMarker && reportMap) reportMap.removeLayer(reportMarker);
  
  if (reportMap) {
    reportMarker = L.marker([latlng.lat, latlng.lng], {
      icon: L.divIcon({ className: "", html: '<div class="report-pin">!</div>', iconSize: [28, 28], iconAnchor: [14, 14] }),
      interactive: false,
    }).addTo(reportMap);
  }

  $("report-hint").textContent = "Step 2: Describe the hazard. Tap the map again to move the pin.";
  $("report-form").hidden = false;
  $("report-cancel-1").hidden = true;      // the form has its own Cancel button
}

// Shrink a phone photo before uploading (saves mobile data and makes the demo faster).
// If anything goes wrong we just send the original file.
async function shrinkImage(file, maxSide = 1280, quality = 0.8) {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * scale);
    const h = Math.round(bmp.height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    return blob || file;
  } catch (err) {
    return file;
  }
}

function showReportError(msg) {
  $("report-error").textContent = msg;
  $("report-error").hidden = false;
}

async function submitReport(ev) {
  ev.preventDefault();                     // stop the browser from reloading the page
  if (sending) return;
  $("report-error").hidden = true;

  const desc = $("report-desc").value.trim();
  if (!reportLatLng) return showReportError("Please tap the map to choose the spot first.");
  if (!desc) return showReportError("Please write a short description.");

  sending = true;
  $("report-send").disabled = true;
  $("report-send").textContent = "Sending...";

  try {
    const fd = new FormData();             // a "package" of fields + file, like a paper form
    fd.append("lat", reportLatLng.lat);
    fd.append("lon", reportLatLng.lng);    // Leaflet calls longitude "lng"; our API calls it "lon"
    fd.append("description", desc);
    if (userGpsCoords) {
      fd.append("user_lat", userGpsCoords.lat);
      fd.append("user_lon", userGpsCoords.lng);
    }

    const type = document.querySelector('input[name="report-type"]:checked').value;
    fd.append("type", type);

    if (chosenPhoto) fd.append("photo", await shrinkImage(chosenPhoto), "photo.jpg");

    const res = await fetch("/api/reports", { method: "POST", body: fd });
    const data = await res.json();

    if (data.ok) {
      showToast("Report sent. Routing to nearest safe zone...", false);
      setTimeout(poll, 500);
      goToMapView(userGpsCoords, null, false);
    } else {
      showReportError(data.message || "Could not send the report.");
    }
  } catch (err) {
    showReportError("Could not reach the server. Check your Wi-Fi and try again.");
  } finally {
    sending = false;
    $("report-send").disabled = false;
    $("report-send").textContent = "Send report";
  }
}

function renderHazardZones(hazards) {
  if (!hazardLayer) return;
  hazardLayer.clearLayers();
  
  hazards.forEach(z => {
    let color = "#0A7A4A"; 
    if (z.level === "Moderate") color = "#F4B000"; 
    if (z.level === "High") color = "#C4161C";

    if (z.polygon) {
       L.polygon(z.polygon, {
        color: color,
        fillColor: color,
        fillOpacity: 0.25,
        weight: 2,
        dashArray: "4 4"
      }).bindPopup(`<b>${esc(z.name)}</b><br>Hazard Level: <b style="color:${color}">${z.level}</b>`).addTo(hazardLayer);
    } else {
       L.circle([z.lat, z.lon], {
        radius: z.radius,
        color: color,
        fillColor: color,
        fillOpacity: 0.25,
        weight: 2,
        dashArray: "4 4"
      }).bindPopup(`<b>${esc(z.name)}</b><br>Hazard Level: <b style="color:${color}">${z.level}</b>`).addTo(hazardLayer);
    }
  });
}

function renderPersonnelFires(hazards) {
  const list = $("personnel-fires-list");
  if (!list) return;
  
  const activeFires = hazards.filter(h => h.type === "fire" && h.status === "active");
  
  if (activeFires.length === 0) {
    list.innerHTML = '<p class="meta">No active fires found.</p>';
    return;
  }
  
  list.innerHTML = activeFires.map(f => `
    <div style="background: #fff; border: 2px solid var(--app-dark); border-radius: 8px; padding: 12px; display: flex; justify-content: space-between; align-items: center;">
      <div>
        <b style="font-size: 14px; display: block; margin-bottom: 4px;">Fire #${f.id}</b>
        <p style="margin: 0; font-size: 13px; color: var(--ink-2);">${esc(f.description.substring(0, 40))}...</p>
      </div>
      <button class="btn-primary" style="min-height: 36px; padding: 0 12px; font-size: 14px; background: var(--app-accent);" onclick="routeToFire(${f.id}, ${Number(f.lat)}, ${Number(f.lon)})">Route</button>
    </div>
  `).join('');
}

function renderPersonnel(persons) {
  if (!personnelMap) return;
  personnelMap.clearLayers();
  
  persons.forEach(p => {
    const icon = L.icon({ iconUrl: "/static/assets/fire-truck.png", iconSize: [32, 32], iconAnchor: [16, 16] });
    L.marker([p.lat, p.lon], { icon }).addTo(personnelMap);
  });
}

function renderLiveHazards(hazards) {
  if (!liveHazardLayer) return;
  liveHazardLayer.clearLayers();
  pastFireLayer.clearLayers();
  
  hazards.forEach(h => {
        if (h.status === "active" || h.status === "pending") {
      let iconUrl = h.type === "fire" ? "/static/assets/fire.png" : "/static/assets/obstruction.png";
      let icon = L.icon({ iconUrl: iconUrl, iconSize: [32, 32], iconAnchor: [16, 16] });
      
      if (h.type === "fire" && h.radius) {
        L.circle([h.lat, h.lon], {
          radius: h.radius,
          color: "#C4161C",
          fillColor: "#C4161C",
          fillOpacity: 0.15,
          weight: 1.5,
          dashArray: "4 4"
        }).addTo(liveHazardLayer);
      }

      L.marker([h.lat, h.lon], { icon })
        .bindPopup(`<b>${esc(h.type ? h.type.toUpperCase() : "HAZARD")}</b><br>${esc(h.description)}`)
        .addTo(liveHazardLayer);
    }
      
    if (h.type === "fire" && h.status === "resolved") {
      L.marker([h.lat, h.lon], { icon: L.icon({ iconUrl: "/static/assets/pastfire.png", iconSize: [24, 24], iconAnchor: [12, 12] }) })
        .addTo(pastFireLayer);
    }
  });
}

function renderHazBldgs(bldgs) {
  if (!hazBldgLayer) return;
  hazBldgLayer.clearLayers();
  bldgs.forEach(b => {
    if (b.polygon) {
      L.polygon(b.polygon, {
        color: "#F4B000",
        fillColor: "#F4B000",
        fillOpacity: 0.4,
        weight: 2
      }).bindPopup("Marked Hazardous Building").addTo(hazBldgLayer);
    } else {
      L.marker([b.lat, b.lon], { icon: L.icon({ iconUrl: "/static/assets/hazardbldg.png", iconSize: [28, 28], iconAnchor: [14, 14] }) })
        .addTo(hazBldgLayer);
    }
  });
}

// ---------- INITIALIZATION ----------
function initMaps() {
  // main map
  mainMap = L.map("map", { zoomControl: false }).setView(CENTER, 17);
  L.control.zoom({ position: 'bottomright' }).addTo(mainMap);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(mainMap);
  L.circle(CENTER, { radius: RADIUS_M, color: "#4A5866", weight: 1.5, dashArray: "6 6", fill: false }).addTo(mainMap);
  
  zoneLayer = L.layerGroup().addTo(mainMap);
  blockedLayer = L.layerGroup().addTo(mainMap);
  routeLayer = L.layerGroup().addTo(mainMap);
  hazardLayer = L.layerGroup().addTo(mainMap);
  liveHazardLayer = L.layerGroup().addTo(mainMap);
  pastFireLayer = L.layerGroup().addTo(mainMap);
  hazBldgLayer = L.layerGroup().addTo(mainMap);
  personnelMap = L.layerGroup().addTo(mainMap);

  mainMap.on("click", (e) => {
    if (isMapViewOnly) return;
    if (!isPickingLocation) return; 
        
    isPickingLocation = false;
    $("btn-pick-location").style.background = "var(--white)";
    $("btn-pick-location").querySelector("img").style.filter = "none";

    lastClick = e.latlng;
    $("location-text").textContent = "Custom Location";
    updateStartMarker(e.latlng);
    setPanel("idle", "Finding your route...", "One moment.");
    requestRoute(e.latlng, false);
  });

  // report map
  reportMap = L.map("report-map").setView(CENTER, 18);
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(reportMap);
  reportLayer = L.layerGroup().addTo(reportMap);

  reportMap.on("click", (e) => {
    setReportSpot(e.latlng);
  });
  
  $("toggle-hazard").addEventListener("change", (e) => {
    if (e.target.checked) mainMap.addLayer(hazardLayer); else mainMap.removeLayer(hazardLayer);
  });
  $("toggle-pastfires").addEventListener("change", (e) => {
    if (e.target.checked) mainMap.addLayer(pastFireLayer); else mainMap.removeLayer(pastFireLayer);
  });
  $("toggle-hazbldgs").addEventListener("change", (e) => {
    if (e.target.checked) mainMap.addLayer(hazBldgLayer); else mainMap.removeLayer(hazBldgLayer);
  });

  getCurrentLocation((coords) => {
    userGpsCoords = coords;
    if (lastVersion !== null) {
      fetch("/api/state", { cache: "no-store" })
        .then(res => res.json())
        .then(s => checkFireProximity(s.live_hazards || []));
    }
  });
}

// $("report-btn").addEventListener("click", startReport);
$("report-cancel-1").addEventListener("click", endReport);
$("report-cancel-2").addEventListener("click", endReport);
$("report-form").addEventListener("submit", submitReport);

// Photo buttons: each one opens its hidden file input
$("photo-cam-btn").addEventListener("click", () => $("report-photo-cam").click());
$("report-photo-cam").addEventListener("change", onPhotoPicked);
// $("report-photo").addEventListener("change", onPhotoPicked);

// Start everything up
initMaps();
poll(); // once right away
setInterval(poll, POLL_MS); // then every few seconds

// ---------- ALERTS SYSTEM ----------
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').then(reg => {
    window.swRegistration = reg;
  });
}

const alertsPanel = $("alerts-panel");
const alertMapModal = $("alert-map-modal");

$("btn-modify-alerts").addEventListener("click", () => {
  alertsPanel.hidden = false;
  renderAlertLocations();
});

$("alerts-close").addEventListener("click", () => alertsPanel.hidden = true);

function renderAlertLocations() {
  const list = $("alert-locations-list");
  if (alertLocations.length === 0) {
    list.innerHTML = '<p class="meta">No locations set.</p>';
    return;
  }
  list.innerHTML = alertLocations.map((loc, i) => `
    <div style="background: #f0f0f0; padding: 10px; border-radius: 6px; margin-bottom: 8px; display: flex; justify-content: space-between;">
      <div><b>${esc(loc.label)}</b> - ${loc.radius}m radius</div>
      <button onclick="removeAlertLocation(${i})" class="danger" style="min-height: 30px; padding: 0 10px;">X</button>
    </div>
  `).join('');
}

window.removeAlertLocation = (i) => {
  alertLocations.splice(i, 1);
  renderAlertLocations();
};

$("btn-add-location").addEventListener("click", () => {
  if (alertLocations.length >= 3) return alert("Max 3 locations allowed.");
  alertMapModal.hidden = false;
  
  if (!aMap) {
    aMap = L.map("alert-map").setView(CENTER, 16);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png").addTo(aMap);
    aMap.on("click", (e) => {
      if (aMarker) aMap.removeLayer(aMarker);
      if (aCircle) aMap.removeLayer(aCircle);
      aMarker = L.marker(e.latlng).addTo(aMap);
      aCircle = L.circle(e.latlng, { radius: 100, color: "#0B5CAD", fillOpacity: 0.2 }).addTo(aMap);
      aMarker.latlng = e.latlng;
    });
  }
  setTimeout(() => aMap.invalidateSize(), 100);
});

$("alert-map-cancel").addEventListener("click", () => alertMapModal.hidden = true);

$("alert-loc-radius").addEventListener("input", (e) => {
  if (aCircle && aMarker) aCircle.setRadius(parseInt(e.target.value) || 100);
});

$("alert-map-save").addEventListener("click", () => {
  if (!aMarker || !aMarker.latlng) return alert("Click the map to drop a pin.");
  const label = $("alert-loc-label").value.trim() || "My Location";
  const radius = parseInt($("alert-loc-radius").value) || 100;
  
  alertLocations.push({ label, radius, lat: aMarker.latlng.lat, lon: aMarker.latlng.lng });
  alertMapModal.hidden = true;
  renderAlertLocations();
});

$("alerts-save").addEventListener("click", async () => {
  const phone = $("alert-phone").value.trim();
  if (!phone) return alert("enter phone num");
  
  try {
    if (!('Notification' in window) || !('PushManager' in window)) {
      return alert("add to homescreen");
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return alert("allow notifs");

    const reg = await navigator.serviceWorker.ready;
    
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array("BCUXQaqesRh7ustfLR3tiyJj2AKOYx2pNU_3Dq7PAAeAPZH0elonoyBBR8aOglbUk-qrtaAnwehXZ6GcIy7NJZ8")
    });

    await fetch("/api/alerts/subscribe", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({ client_id: clientId, subscription: sub, is_admin: false })
    });

    await fetch("/api/alerts/update", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({ client_id: clientId, phone: phone, locations: alertLocations })
    });

    alert("alert saved");
    alertsPanel.hidden = true;
  } catch (err) {
    console.error(err);
    alert("failed to save alerts error: " + err.message);
  }
});

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding)
    .replace(/\-/g, '+')
    .replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}