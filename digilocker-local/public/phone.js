"use strict";
const form = document.querySelector("form[data-max],form[data-unlock]");
let submitting = false;
if (form?.hasAttribute("data-max")) {
  const boxes = [...form.querySelectorAll('input[type="checkbox"]')];
  const button = form.querySelector('button[type="submit"]');
  const count = form.querySelector("#selection-count");
  const label = count.textContent.replace(/^0\s*/, "");
  const update = () => {
    const selected = boxes.filter(b => b.checked).length;
    button.disabled = selected < 1 || selected > Number(form.dataset.max);
    count.textContent = `${selected} ${label}`;
  };
  form.addEventListener("change", update);
  form.addEventListener("submit", event => {
    update();
    if (button.disabled) { event.preventDefault(); return; }
    submitting = true;
    button.disabled = true; form.setAttribute("aria-busy", "true");
  });
  update();
}
if(form?.hasAttribute("data-unlock")){
  const field=form.querySelector('[name="password"]');
  form.addEventListener("submit",()=>{submitting=true;form.querySelector('button[type="submit"]').disabled=true;form.setAttribute("aria-busy","true");});
  window.addEventListener("pagehide",()=>{field.value="";});
  window.addEventListener("pageshow",event=>{if(event.persisted){field.value="";location.reload();}});
}

// Use absolute deadlines so background tabs expire when brought back. Polling
// checks validity but never extends inactivity; only actual interaction does.
if (form || document.body.dataset.phonePageExpiry) {
  const hardExpiry = Number(form?.dataset.expires || document.body.dataset.phonePageExpiry);
  const idleMs = Number(form?.dataset.idleMs || 180000);
  let idleExpiry = Number(form?.dataset.idleExpires || Math.min(Date.now() + idleMs, hardExpiry));
  let ended = false, lastSent = 0, pendingActivity = false, inFlight = false;
  const base = form?.getAttribute("action").replace(/\/(select|unlock)$/, "");
  const csrf = form?.querySelector('[name="csrf"]')?.value;
  const notice = document.createElement("p");
  notice.className = "phone-session-clock";
  document.querySelector(".phone")?.appendChild(notice);
  function expire(notify = true) {
    if (ended) return;
    ended = true;
    if (notify && base) void fetch(base + "/phone-expire", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({csrf}),keepalive:true}).catch(()=>{});
    const panel = document.querySelector(".phone");
    panel.replaceChildren();
    const heading = document.createElement("h1"); heading.textContent = "Session ended";
    const message = document.createElement("p"); message.textContent = form?.dataset.ended || "Return to the kiosk to start again. You can close this tab.";
    panel.append(heading,message);
    addQrRetry(panel);
  }
  function check() {
    if (ended) return;
    if (Date.now() >= hardExpiry || (!submitting && Date.now() >= idleExpiry)) { expire(); return; }
    const seconds = Math.max(0,Math.ceil((Math.min(hardExpiry,idleExpiry)-Date.now())/1000));
    const remaining=`${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,"0")}`;
    notice.textContent = submitting ? "Sending documents…" : form ? `Session ends in ${remaining} without activity` : `This page clears in ${remaining}`;
  }
  async function sync(activity) {
    if (ended || submitting || inFlight || !base) return;
    inFlight = true;
    try {
      const response = await fetch(base + (activity ? "/phone-activity" : "/phone-status"), activity
        ? {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({csrf})}
        : {cache:"no-store"});
      if (response.status === 410 || response.status === 401 || response.status === 403) { expire(false); return; }
      if (response.ok) {
        const data = await response.json();
        if (!pendingActivity) idleExpiry = Math.min(hardExpiry,data.idleExpiresAt);
      }
    } catch { /* Local absolute deadline remains effective if disconnected. */ }
    finally { inFlight = false; }
  }
  for (const event of ["pointerdown","keydown","input","change","touchstart","wheel"]) {
    window.addEventListener(event, () => {
      check();
      if (ended || submitting) return;
      const previousExpiry = idleExpiry;
      idleExpiry = Math.min(hardExpiry,Date.now()+idleMs);
      pendingActivity = true;
      if (base && !inFlight && (Date.now()-lastSent>=5000 || previousExpiry-Date.now()<=5000)) {
        lastSent=Date.now();pendingActivity=false;void sync(true);
      }
      check();
    }, {capture:true,passive:true});
  }
  setInterval(() => {
    check();
    if (ended || inFlight || Date.now()-lastSent<5000) return;
    lastSent = Date.now();
    const activity = pendingActivity; pendingActivity = false;
    void sync(activity);
  },1000);
  document.addEventListener("visibilitychange", () => {check();if(!ended)void sync(false);});
  window.addEventListener("pageshow",check);
  check();
}


// Native photo capture works on the private HTTP demo as well as HTTPS.
// QR images are decoded on this phone and never uploaded.
function addQrRetry(panel) {
  if (!panel || panel.querySelector('[data-qr-retry]')) return;
  const section = document.createElement('section'); section.dataset.qrRetry = 'true';
  const note = document.createElement('p');
  note.textContent = 'On the kiosk, choose DigiLocker or Refresh QR. Then scan the new QR below.';
  const button = document.createElement('button'); button.type = 'button'; button.textContent = 'Scan kiosk QR again';
  const input = document.createElement('input'); input.type = 'file'; input.accept = 'image/*'; input.setAttribute('capture','environment'); input.hidden = true;
  const status = document.createElement('p'); status.setAttribute('role','status');
  button.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const file = input.files[0]; if (!file) return;
    button.disabled = true; status.textContent = 'Reading QR?';
    let bitmap;
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('Please take a smaller photo of the QR.');
      bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas'); canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
      const context = canvas.getContext('2d'); context.drawImage(bitmap,0,0,canvas.width,canvas.height);
      const pixels = context.getImageData(0,0,canvas.width,canvas.height);
      const result = jsQR(pixels.data,pixels.width,pixels.height);
      if (!result) throw new Error('QR not found. Take a clear, close photo of the kiosk QR and try again.');
      const url = new URL(result.data);
      if (url.origin !== location.origin || !/^\/digilocker\/start\/[A-Za-z0-9_-]+$/.test(url.pathname) || url.search || url.hash || url.username || url.password) throw new Error('Scan the DigiLocker QR from this kiosk.');
      location.assign(url.href);
    } catch (error) { status.textContent = error.message || 'Could not read the QR. Try again, or use your phone Camera app.'; }
    finally { bitmap?.close(); input.value = ''; button.disabled = false; }
  });
  const hint = document.createElement('p'); hint.textContent = 'If the camera does not open, use your phone Camera app to scan the new kiosk QR.';
  section.append(note,button,input,status,hint); panel.append(section);
}
if (document.body.dataset.phoneRetry) addQrRetry(document.querySelector('.phone'));
