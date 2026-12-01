const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;
const PIN_ITERATIONS = 100000;
const encoder = new TextEncoder();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
}
function fail(message, status = 400) { return json({ error: message }, status); }
function bytesToHex(bytes) { return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, "0")).join(""); }
function randomHex(size = 32) { const b = crypto.getRandomValues(new Uint8Array(size)); return bytesToHex(b); }
async function sha256(value) { return bytesToHex(await crypto.subtle.digest("SHA-256", encoder.encode(value))); }
async function pinHash(pin, salt) {
  let key;
  try {
    key = await crypto.subtle.importKey("raw", encoder.encode(pin), "PBKDF2", false, ["deriveBits"]);
  } catch (error) {
    throw new Error("PIN_HASH_IMPORT_FAILED (" + (error?.name || "Error") + ")");
  }
  let bits;
  try {
    const saltBytes = Uint8Array.from(salt.match(/.{2}/g), byte => Number.parseInt(byte, 16));
    bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: saltBytes, iterations: PIN_ITERATIONS, hash: "SHA-256" }, key, 256);
  } catch (error) {
    throw new Error("PIN_HASH_DERIVE_FAILED (" + (error?.name || "Error") + ")");
  }
  return bytesToHex(bits);
}
function cookieValue(request, name) {
  const raw = request.headers.get("cookie") || "";
  const part = raw.split(";").map(x => x.trim()).find(x => x.startsWith(name + "="));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : "";
}
function sessionCookie(token, maxAge = SESSION_TTL_SECONDS) {
  return `watercart_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
async function bodyJson(request) {
  try { return await request.json(); } catch { return null; }
}
function safeUser(user) {
  return { id: user.id, username: user.username, name: user.name, phone: user.phone, role: user.role, active: !!user.active };
}
async function authenticate(request, env) {
  const token = cookieValue(request, "watercart_session");
  if (!token) return null;
  const tokenHash = await sha256(token);
  const row = await env.DB.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.active=1").bind(tokenHash, Math.floor(Date.now()/1000)).first();
  return row || null;
}
async function requireAdmin(user) { return !!user && user.role === "admin"; }
function orderFromRow(row) {
  return { id: row.id, customer: row.customer, phone: row.phone, address: row.address, lat: row.lat, lng: row.lng, items: JSON.parse(row.items_json || "[]"), rawMessage: row.raw_message, note: row.note, source: row.source, status: row.status, assignee: row.assignee_name || "", assigneeId: row.assignee_user_id || "", created: row.created_label || row.created_at, createdAt: row.created_at, updatedAt: row.updated_at };
}
async function verifyWhatsAppSignature(rawBytes, signatureHeader, appSecret) {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=") || !appSecret) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(appSecret), { name:"HMAC", hash:"SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, rawBytes));
  const expected = bytesToHex(digest), supplied = signatureHeader.slice(7).toLowerCase();
  if (expected.length !== supplied.length) return false;
  let difference = 0;
  for (let i=0;i<expected.length;i++) difference |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  return difference === 0;
}
function whatsappAddressData(message) {
  const location = message.location || null;
  if (location) {
    const address = [location.name,location.address].filter(Boolean).join(", ") || (location.latitude != null && location.longitude != null ? "Shared map pin" : "");
    return { address, lat:location.latitude != null && Number.isFinite(Number(location.latitude))?Number(location.latitude):null, lng:location.longitude != null && Number.isFinite(Number(location.longitude))?Number(location.longitude):null };
  }
  const interactive = message.interactive || {};
  if (interactive.nfm_reply?.response_json) {
    try {
      const data = typeof interactive.nfm_reply.response_json === "string" ? JSON.parse(interactive.nfm_reply.response_json) : interactive.nfm_reply.response_json;
      const parts = [data.house_number,data.floor_number,data.tower_number,data.building_name,data.address,data.landmark_area,data.city,data.state,data.in_pin_code].filter(Boolean);
      return { address:parts.join(", "), customer:String(data.name || ""), phone:String(data.phone_number || ""), lat:null, lng:null };
    } catch {}
  }
  return { address:"", lat:null, lng:null };
}
function whatsappMessageText(message) {
  if (message.type === "text") return String(message.text?.body || "").trim();
  if (message.type === "button") return String(message.button?.text || "").trim();
  if (message.type === "interactive") return String(message.interactive?.button_reply?.title || message.interactive?.list_reply?.title || message.interactive?.nfm_reply?.body || "Customer submitted an address form").trim();
  if (message.type === "location") {
    const loc=message.location||{};
    return "Shared WhatsApp location: " + ([loc.name,loc.address].filter(Boolean).join(", ") || [loc.latitude,loc.longitude].join(", "));
  }
  if (message.type === "order") {
    const items = message.order?.product_items || [];
    return items.map(item => String(item.quantity || 1) + " × " + String(item.product_retailer_id || item.name || "Item")).join(", ") || "WhatsApp catalogue order";
  }
  return "Received " + String(message.type || "attachment") + " message on WhatsApp. Please review the original message in WhatsApp.";
}
async function recordOrderEvent(env, orderId, message) {
  await env.DB.prepare("INSERT INTO notifications(id,user_id,order_id,kind,message) VALUES(?,NULL,?,?,?)").bind("evt_" + randomHex(10), orderId, "order_event", message).run();
}

async function ensurePushTable(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, p256dh TEXT NOT NULL DEFAULT '', auth TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions(user_id)").run();
}
async function ensureVapidKeyTable(env) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS push_vapid_keys (id INTEGER PRIMARY KEY CHECK(id=1), public_key TEXT NOT NULL, private_key_ciphertext TEXT NOT NULL, private_key_iv TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)").run();
}
function base64UrlEncode(value) {
  const bytes=typeof value==="string"?encoder.encode(value):new Uint8Array(value);
  let binary=""; for(let i=0;i<bytes.length;i+=0x8000) binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
  return btoa(binary).replace(/=/g,"").replace(/\+/g,"-").replace(/\//g,"_");
}
function base64UrlDecode(value) {
  const normalized=String(value).replace(/-/g,"+").replace(/_/g,"/");
  const binary=atob(normalized+"=".repeat((4-normalized.length%4)%4));
  return Uint8Array.from(binary,c=>c.charCodeAt(0));
}
function concatBytes(...parts) {
  const arrays=parts.map(part=>new Uint8Array(part));
  const output=new Uint8Array(arrays.reduce((total,part)=>total+part.length,0));
  let offset=0; for(const part of arrays){output.set(part,offset);offset+=part.length;}
  return output;
}
async function vapidStorageKey(env) {
  if(!env.BOOTSTRAP_SECRET) throw new Error("BOOTSTRAP_SECRET is required to protect WaterCart's notification signing key.");
  const material=await crypto.subtle.importKey("raw",encoder.encode(String(env.BOOTSTRAP_SECRET)),"HKDF",false,["deriveKey"]);
  return crypto.subtle.deriveKey(
    {name:"HKDF",hash:"SHA-256",salt:encoder.encode("WaterCart VAPID storage salt v1"),info:encoder.encode("WaterCart VAPID private key encryption v1")},
    material,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]
  );
}
async function getVapidKeyPair(env) {
  await ensureVapidKeyTable(env);
  let row=await env.DB.prepare("SELECT public_key,private_key_ciphertext,private_key_iv FROM push_vapid_keys WHERE id=1").first();
  if(!row) {
    const generated=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
    const privateBytes=new Uint8Array(await crypto.subtle.exportKey("pkcs8",generated.privateKey));
    const publicBytes=new Uint8Array(await crypto.subtle.exportKey("raw",generated.publicKey));
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const wrappingKey=await vapidStorageKey(env);
    const encrypted=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv},wrappingKey,privateBytes));
    await env.DB.prepare("INSERT OR IGNORE INTO push_vapid_keys(id,public_key,private_key_ciphertext,private_key_iv) VALUES(1,?,?,?)")
      .bind(base64UrlEncode(publicBytes),base64UrlEncode(encrypted),base64UrlEncode(iv)).run();
    row=await env.DB.prepare("SELECT public_key,private_key_ciphertext,private_key_iv FROM push_vapid_keys WHERE id=1").first();
  }
  if(!row) throw new Error("WaterCart could not initialize its notification signing key.");
  const wrappingKey=await vapidStorageKey(env);
  const privateBytes=await crypto.subtle.decrypt(
    {name:"AES-GCM",iv:base64UrlDecode(row.private_key_iv)},
    wrappingKey,base64UrlDecode(row.private_key_ciphertext)
  );
  const privateKey=await crypto.subtle.importKey("pkcs8",privateBytes,{name:"ECDSA",namedCurve:"P-256"},false,["sign"]);
  return {publicKey:row.public_key,privateKey};
}
async function createVapidToken(audience,env,privateKey) {
  const now=Math.floor(Date.now()/1000);
  const header=base64UrlEncode(JSON.stringify({typ:"JWT",alg:"ES256"}));
  const payload=base64UrlEncode(JSON.stringify({aud:audience,exp:now+43200,sub:env.VAPID_SUBJECT||"mailto:admin@watercart.pages.dev"}));
  const unsigned=header+"."+payload;
  const signature=await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},privateKey,encoder.encode(unsigned));
  return unsigned+"."+base64UrlEncode(signature);
}
async function encryptWebPush(subscription,serverPublicKey,payload) {
  const userPublicBytes=base64UrlDecode(subscription.p256dh);
  const authSecret=base64UrlDecode(subscription.auth);
  if(userPublicBytes.length!==65||userPublicBytes[0]!==4||authSecret.length<16) throw new Error("Stored browser push subscription has invalid encryption keys.");
  const userPublicKey=await crypto.subtle.importKey("raw",userPublicBytes,{name:"ECDH",namedCurve:"P-256"},false,[]);
  const ephemeral=await crypto.subtle.generateKey({name:"ECDH",namedCurve:"P-256"},true,["deriveBits"]);
  const serverPublicBytes=new Uint8Array(await crypto.subtle.exportKey("raw",ephemeral.publicKey));
  const sharedSecret=await crypto.subtle.deriveBits({name:"ECDH",public:userPublicKey},ephemeral.privateKey,256);

  const authMaterial=await crypto.subtle.importKey("raw",sharedSecret,"HKDF",false,["deriveBits"]);
  const info=concatBytes(encoder.encode("WebPush: info\0"),userPublicBytes,serverPublicBytes);
  const ikm=await crypto.subtle.deriveBits({name:"HKDF",hash:"SHA-256",salt:authSecret,info},authMaterial,256);
  const salt=crypto.getRandomValues(new Uint8Array(16));
  const ikmKey=await crypto.subtle.importKey("raw",ikm,"HKDF",false,["deriveBits"]);
  const contentKey=await crypto.subtle.deriveBits(
    {name:"HKDF",hash:"SHA-256",salt,info:encoder.encode("Content-Encoding: aes128gcm\0")},
    ikmKey,128
  );
  const nonce=await crypto.subtle.deriveBits(
    {name:"HKDF",hash:"SHA-256",salt,info:encoder.encode("Content-Encoding: nonce\0")},
    ikmKey,96
  );
  const aesKey=await crypto.subtle.importKey("raw",contentKey,{name:"AES-GCM"},false,["encrypt"]);
  const plaintext=concatBytes(encoder.encode(JSON.stringify(payload)),Uint8Array.of(2));
  const ciphertext=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,tagLength:128},aesKey,plaintext));
  const header=new Uint8Array(21+serverPublicBytes.length);
  header.set(salt,0);
  new DataView(header.buffer).setUint32(16,4096,false);
  header[20]=serverPublicBytes.length;
  header.set(serverPublicBytes,21);
  return concatBytes(header,ciphertext);
}
async function sendPushToUser(env,userId,payload) {
  const result={subscriptions:0,sent:0,failures:[]};
  try {
    await ensurePushTable(env);
    const [keys,rows]=await Promise.all([
      getVapidKeyPair(env),
      env.DB.prepare("SELECT endpoint,p256dh,auth FROM push_subscriptions WHERE user_id=?").bind(userId).all()
    ]);
    result.subscriptions=(rows.results||[]).length;
    await Promise.all((rows.results||[]).map(async row=>{
      try {
        const endpoint=new URL(row.endpoint);
        const token=await createVapidToken(endpoint.origin,env,keys.privateKey);
        const body=await encryptWebPush(row,keys.public_key||keys.publicKey||keys.publicKey,{...payload,tag:"watercart-"+String(payload.orderId||"update")});
        const response=await fetch(row.endpoint,{method:"POST",headers:{
          "TTL":"60","Urgency":"high","Authorization":"vapid t="+token+", k="+keys.publicKey,
          "Content-Encoding":"aes128gcm","Content-Type":"application/octet-stream"
        },body});
        if(response.status===404||response.status===410) {
          await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint=?").bind(row.endpoint).run();
          result.failures.push("Subscription expired; enable alerts again on this device.");
        } else if(!response.ok) {
          result.failures.push("Push service returned HTTP "+response.status+".");
          console.warn("WaterCart push delivery returned",response.status);
        } else result.sent++;
      } catch(error) {
        result.failures.push(String(error?.message||error));
        console.warn("WaterCart push delivery failed:",error?.message||String(error));
      }
    }));
  } catch(error) {
    result.failures.push(String(error?.message||error));
    console.warn("WaterCart push notification error:",error?.message||String(error));
  }
  return result;
}
async function notifyUsers(env, userIds, orderId, kind, message) {
  const ids = [...new Set((userIds || []).filter(Boolean))];
  if (!ids.length) return;
  await env.DB.batch(ids.map(userId => env.DB.prepare("INSERT INTO notifications(id,user_id,order_id,kind,message) VALUES(?,?,?,?,?)").bind("ntf_" + randomHex(10), userId, orderId || null, kind, message)));
  const title=kind==="new_order"?"WaterCart · New order":kind==="assigned"?"WaterCart · Delivery assigned":"WaterCart · Delivery update";
  const payload={title,body:String(message||"You have a new WaterCart update.").slice(0,240),orderId:orderId||"",url:"/"};
  await Promise.all(ids.map(userId => sendPushToUser(env,userId,payload)));
}
async function usersByRole(env, role) {
  const rows = await env.DB.prepare("SELECT id FROM users WHERE role=? AND active=1").bind(role).all();
  return (rows.results || []).map(row => row.id);
}
async function notificationEnabled(env, key) {
  const row = await env.DB.prepare("SELECT value_json FROM settings WHERE key=?").bind(key).first();
  if (!row) return true;
  try { return JSON.parse(row.value_json) !== false; } catch { return true; }
}
async function getState(user, env) {
  let ordersQuery = "SELECT o.*,u.name AS assignee_name FROM orders o LEFT JOIN users u ON u.id=o.assignee_user_id ORDER BY o.created_at DESC";
  let ordersStmt = user.role === "admin" ? env.DB.prepare(ordersQuery) : env.DB.prepare(ordersQuery + " WHERE o.assignee_user_id=?").bind(user.id);
  // Keep WHERE before ORDER BY for the salesperson query.
  if (user.role !== "admin") ordersStmt = env.DB.prepare("SELECT o.*,u.name AS assignee_name FROM orders o LEFT JOIN users u ON u.id=o.assignee_user_id WHERE o.assignee_user_id=? ORDER BY o.created_at DESC").bind(user.id);
  const [orderRows, settingRows, notificationRows, userRows] = await Promise.all([
    ordersStmt.all(),
    env.DB.prepare("SELECT key,value_json FROM settings").all(),
    env.DB.prepare("SELECT id,kind,message,order_id,read_at,created_at FROM notifications WHERE kind!='order_event' AND (user_id IS NULL OR user_id=?) ORDER BY created_at DESC LIMIT 100").bind(user.id).all(),
    user.role === "admin" ? env.DB.prepare("SELECT * FROM users ORDER BY name").all() : Promise.resolve({ results: [user] })
  ]);
  const settings = {};
  for (const row of settingRows.results || []) { try { settings[row.key] = JSON.parse(row.value_json); } catch {} }
  return { orders: (orderRows.results || []).map(orderFromRow), users: (userRows.results || []).map(safeUser), settings,
    notifications: (notificationRows.results || []).map(n => ({ id:n.id, text:n.message, kind:n.kind, orderId:n.order_id, readAt:n.read_at, at:n.created_at })) };
}
async function handle(request, env) {
  if (!env.DB) return fail("WaterCart database is not connected yet. Configure the D1 binding named DB.", 503);
  const url = new URL(request.url), path = url.pathname.replace(/\/$/, "") || "/";
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { "access-control-allow-methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS", "access-control-allow-headers": "content-type,x-setup-secret", "access-control-max-age": "86400" } });

  if (path === "/api/health" && request.method === "GET") {
    const result = await env.DB.prepare("SELECT 1 AS ok").first();
    return json({ ok: result?.ok === 1, service: "watercart-api", database: "connected" });
  }

  if (path === "/api/setup" && request.method === "POST") {
    let setupStage = "checking setup configuration";
    try {
      if (!env.BOOTSTRAP_SECRET) return fail("Initial setup is disabled. Add the BOOTSTRAP_SECRET Pages secret first.", 503);
      if (request.headers.get("x-setup-secret") !== env.BOOTSTRAP_SECRET) return fail("Invalid setup secret.", 401);
      setupStage = "checking the users table";
      const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
      if (count.n !== 0) return fail("Initial setup has already been completed.", 409);
      setupStage = "validating the Admin details";
      const data = await bodyJson(request);
      if (!data || !/^[a-z0-9._-]{3,32}$/i.test(String(data.username||"")) || !/^\d{6,12}$/.test(String(data.pin||"")) || !String(data.name||"").trim()) return fail("Provide a name, a valid username and a 6–12 digit admin PIN.");
      setupStage = "generating the secure PIN hash";
      const salt = randomHex(16), hash = await pinHash(String(data.pin), salt);
      setupStage = "saving the Admin account to D1";
      await env.DB.prepare("INSERT INTO users(id,username,name,phone,role,pin_salt,pin_hash,active) VALUES(?,?,?,?,?,?,?,1)")
        .bind("usr_"+randomHex(12), String(data.username).toLowerCase(), String(data.name).trim(), String(data.phone||"").trim(), "admin", salt, hash).run();
      return json({ ok: true, message: "Admin account created. Sign in using the new credentials." }, 201);
    } catch (error) {
      console.error("WaterCart setup failed at stage:", setupStage, error?.stack || error?.message || String(error));
      return fail("Admin setup failed while " + setupStage + (error?.message ? ": " + error.message : "") + ". Please share this message; do not share your PIN or setup secret.", 500);
    }
  }

  if (path === "/api/whatsapp/webhook" && request.method === "GET") {
    if (!env.WHATSAPP_VERIFY_TOKEN) return fail("WhatsApp webhook verification is not configured.",503);
    const mode = url.searchParams.get("hub.mode"), token = url.searchParams.get("hub.verify_token"), challenge = url.searchParams.get("hub.challenge");
    if (mode !== "subscribe" || token !== env.WHATSAPP_VERIFY_TOKEN || !challenge) return new Response("Forbidden",{status:403,headers:{"content-type":"text/plain"}});
    return new Response(challenge,{status:200,headers:{"content-type":"text/plain; charset=utf-8","cache-control":"no-store"}});
  }
  if (path === "/api/whatsapp/webhook" && request.method === "POST") {
    if (!env.WHATSAPP_APP_SECRET) return fail("WhatsApp webhook signature verification is not configured.",503);
    const rawBytes = await request.arrayBuffer();
    const signature = request.headers.get("x-hub-signature-256");
    if (!await verifyWhatsAppSignature(rawBytes,signature,env.WHATSAPP_APP_SECRET)) return fail("Invalid WhatsApp webhook signature.",401);
    let payload;
    try { payload = JSON.parse(new TextDecoder().decode(rawBytes)); } catch { return fail("Invalid WhatsApp webhook payload."); }
    if (payload.object !== "whatsapp_business_account") return json({ok:true,ignored:true});
    for (const entry of payload.entry || []) for (const change of entry.changes || []) {
      if (change.field !== "messages") continue;
      const value = change.value || {};
      for (const message of value.messages || []) {
        if (!message.id || !message.from) continue;
        const contact = (value.contacts || []).find(item => item.wa_id === message.from) || {};
        const addressData = whatsappAddressData(message);
        const customer = String(addressData.customer || contact.profile?.name || "WhatsApp customer").trim();
        const phone = "+" + String(addressData.phone || message.from).replace(/^\+/,"");
        const messageText = whatsappMessageText(message) || ("WhatsApp " + String(message.type || "message"));
        // A deterministic primary key makes webhook retries and concurrent duplicate deliveries idempotent.
        const orderId = "WCWA" + (await sha256(String(message.id))).slice(0,20).toUpperCase();
        const inserted = await env.DB.prepare("INSERT OR IGNORE INTO orders(id,customer,phone,address,lat,lng,items_json,raw_message,note,source,status,created_label) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
          .bind(orderId,customer.slice(0,80),phone.slice(0,30),String(addressData.address||"").slice(0,500),addressData.lat,addressData.lng,"[]",messageText.slice(0,2000),"","WhatsApp","Pending",new Date().toISOString()).run();
        if ((inserted.meta?.changes || 0) !== 1) continue;
        await recordOrderEvent(env,orderId,"Order received automatically from WhatsApp · Pending.");
        if (await notificationEnabled(env,"notifyNewOrder")) await notifyUsers(env,await usersByRole(env,"admin"),orderId,"new_order","New WhatsApp order received: "+customer+" ("+orderId+").");
      }
    }
    return json({ok:true});
  }

  if (path === "/api/login" && request.method === "POST") {
    const data = await bodyJson(request);
    if (!data || !String(data.username||"").trim() || !/^\d{6,12}$/.test(String(data.pin||""))) return fail("Enter your username and 6–12 digit PIN.", 400);
    const user = await env.DB.prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE AND active=1").bind(String(data.username).trim()).first();
    if (!user || await pinHash(String(data.pin), user.pin_salt) !== user.pin_hash) return fail("Username or PIN is incorrect.", 401);
    const token = randomHex(32), expires = Math.floor(Date.now()/1000) + SESSION_TTL_SECONDS;
    await env.DB.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)").bind(await sha256(token), user.id, expires).run();
    return json({ user: safeUser(user) }, 200, { "set-cookie": sessionCookie(token) });
  }

  if (path === "/api/logout" && request.method === "POST") {
    const token = cookieValue(request, "watercart_session");
    if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await sha256(token)).run();
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }

  const user = await authenticate(request, env);
  if (!user) return fail("Sign in required.", 401);
  if (path === "/api/me" && request.method === "GET") return json({ user: safeUser(user) });
  if (path === "/api/state" && request.method === "GET") return json(await getState(user, env));

  if (path === "/api/push/public-key" && request.method === "GET") {
    try {
      const keys=await getVapidKeyPair(env);
      return json({publicKey:keys.publicKey});
    } catch(error) {
      console.warn("WaterCart push key initialization failed:",error?.message||String(error));
      return fail("WaterCart could not initialize background notifications. Confirm BOOTSTRAP_SECRET is configured in Cloudflare Pages Production.",503);
    }
  }
  if (path === "/api/push/subscribe" && request.method === "POST") {
    const data=await bodyJson(request), sub=data?.subscription;
    if(!sub||typeof sub.endpoint!=="string"||!sub.endpoint.startsWith("https://")||!sub.keys?.p256dh||!sub.keys?.auth) return fail("A valid browser push subscription is required.");
    await ensurePushTable(env);
    await env.DB.prepare("INSERT INTO push_subscriptions(endpoint,user_id,p256dh,auth,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth,updated_at=CURRENT_TIMESTAMP").bind(sub.endpoint,user.id,String(sub.keys.p256dh),String(sub.keys.auth)).run();
    return json({ok:true});
  }
  if (path === "/api/push/test" && request.method === "POST") {
    const result=await sendPushToUser(env,user.id,{title:"WaterCart · Test alert",body:"Your phone can receive WaterCart notifications.",orderId:"test",url:"/"});
    if(!result.subscriptions) return json({ok:false,subscriptions:0,sent:0,error:"No push subscription is saved for this login. Tap Enable alerts again."},409);
    return json({ok:result.sent>0,...result});
  }
  if (path === "/api/push/unsubscribe" && request.method === "POST") {
    const data=await bodyJson(request);
    if(typeof data?.endpoint!=="string") return fail("A push endpoint is required.");
    await ensurePushTable(env);
    await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?").bind(data.endpoint,user.id).run();
    return json({ok:true});
  }

  if (path === "/api/notifications/read-all" && request.method === "POST") {
    await env.DB.prepare("UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE (user_id=? OR user_id IS NULL) AND read_at IS NULL").bind(user.id).run();
    return json({ ok:true });
  }
  const notificationMatch = path.match(/^\/api\/notifications\/([A-Za-z0-9_-]+)\/read$/);
  if (notificationMatch && request.method === "POST") {
    await env.DB.prepare("UPDATE notifications SET read_at=CURRENT_TIMESTAMP WHERE id=? AND (user_id=? OR user_id IS NULL)").bind(notificationMatch[1], user.id).run();
    return json({ ok:true });
  }

  if (path === "/api/settings" && request.method === "PUT") {
    if (!(await requireAdmin(user))) return fail("Administrator access required.", 403);
    const data = await bodyJson(request);
    if (!data || typeof data !== "object" || Array.isArray(data)) return fail("Invalid settings payload.");
    const allowed = ["businessName","businessPhone","businessAddress","whatsappNumber","deliveryFee","freeDeliveryAbove","deliveryRadius","notifyNewOrder","notifyAssigned","notifyDeliveryUpdates"];
    const statements = allowed.filter(k => Object.hasOwn(data,k)).map(k => env.DB.prepare("INSERT INTO settings(key,value_json,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=CURRENT_TIMESTAMP").bind(k, JSON.stringify(data[k])));
    if (statements.length) await env.DB.batch(statements);
    return json({ ok:true });
  }

  const orderMatch = path.match(/^\/api\/orders\/([A-Za-z0-9_-]+)(?:\/history)?$/);
  if (path === "/api/orders" && request.method === "POST") {
    if (!(await requireAdmin(user))) return fail("Administrator access required.", 403);
    const d = await bodyJson(request);
    if (!d || !String(d.customer||"").trim() || !String(d.phone||"").trim() || !String(d.rawMessage||"").trim()) return fail("Customer, WhatsApp number and original message are required.");
    const last = await env.DB.prepare("SELECT id FROM orders WHERE id LIKE 'WC%' ORDER BY CAST(SUBSTR(id,3) AS INTEGER) DESC LIMIT 1").first();
    const next = Math.max(1000, Number(String(last?.id||"WC1000").slice(2)) || 1000) + 1;
    const id = "WC"+next;
    await env.DB.prepare("INSERT INTO orders(id,customer,phone,address,items_json,raw_message,note,source,status,created_label) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(id,String(d.customer).trim(),String(d.phone).trim(),String(d.address||""),JSON.stringify(Array.isArray(d.items)?d.items:[]),String(d.rawMessage).trim(),String(d.note||""),"WhatsApp","Pending",new Date().toISOString()).run();
    await recordOrderEvent(env, id, "Order created by " + user.name + " · Pending.");
    if (await notificationEnabled(env, "notifyNewOrder")) {
      await notifyUsers(env, await usersByRole(env, "admin"), id, "new_order", "New WhatsApp order captured: " + String(d.customer).trim() + " (" + id + ").");
    }
    return json({ id }, 201);
  }
  if (orderMatch && request.method === "GET") {
    const id = orderMatch[1];
    const order = await env.DB.prepare("SELECT id,assignee_user_id FROM orders WHERE id=?").bind(id).first();
    if (!order) return fail("Order not found.",404);
    if (user.role === "sales" && order.assignee_user_id !== user.id) return fail("This order is not assigned to your account.",403);
    const rows = await env.DB.prepare("SELECT id,message,created_at FROM notifications WHERE order_id=? AND kind='order_event' ORDER BY created_at DESC LIMIT 100").bind(id).all();
    return json({ history:(rows.results||[]).map(row=>({id:row.id,message:row.message,at:row.created_at})) });
  }
  if (orderMatch && request.method === "PATCH") {
    const id = orderMatch[1], d = await bodyJson(request);
    if (!d || typeof d !== "object" || Array.isArray(d)) return fail("Invalid order update.");
    const order = await env.DB.prepare("SELECT * FROM orders WHERE id=?").bind(id).first();
    if (!order) return fail("Order not found.",404);
    if (user.role === "sales" && order.assignee_user_id !== user.id) return fail("This order is not assigned to your account.",403);
    const updates = [], changed = [];
    const add = (column,value,label) => { updates.push(env.DB.prepare("UPDATE orders SET "+column+"=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(value,id)); changed.push(label); };
    if (user.role === "admin") {
      if (Object.hasOwn(d,"status")) {
        if (!["Pending","Confirmed","Assigned","Out for Delivery","Delivered","Delivery Failed"].includes(d.status)) return fail("Invalid order status.");
        add("status",d.status,"status → "+d.status);
      }
      if (Object.hasOwn(d,"assigneeUserId")) {
        const targetId = d.assigneeUserId || null;
        if (targetId) {
          const target = await env.DB.prepare("SELECT id FROM users WHERE id=? AND role='sales' AND active=1").bind(targetId).first();
          if (!target) return fail("Choose an active salesperson.");
        }
        add("assignee_user_id",targetId,"assignment → "+(targetId?"updated":"cleared"));
        if (targetId && !Object.hasOwn(d,"status")) add("status","Assigned","status → Assigned");
        if (!targetId && order.status==="Assigned") add("status","Confirmed","status → Confirmed");
      }
      for (const [key,col] of [["customer","customer"],["phone","phone"],["address","address"],["note","note"],["rawMessage","raw_message"]]) if (typeof d[key]==="string" && d[key] !== (order[col] || "")) add(col,d[key].slice(0,2000),key+" updated");
    } else {
      if (!["Out for Delivery","Delivered","Delivery Failed"].includes(d.status)) return fail("Salespersons can only update delivery status.",403);
      add("status",d.status,"status → "+d.status);
      if (typeof d.note==="string" && d.note !== (order.note || "")) add("note",d.note.slice(0,2000),"delivery note updated");
    }
    if (updates.length) {
      await env.DB.batch(updates);
      await recordOrderEvent(env, id, user.name + ": " + changed.join("; "));
    }
    const nextAssignee = Object.hasOwn(d,"assigneeUserId") ? (d.assigneeUserId || null) : order.assignee_user_id;
    const nextStatus = Object.hasOwn(d,"status") ? d.status : (Object.hasOwn(d,"assigneeUserId") ? (nextAssignee ? "Assigned" : "Confirmed") : order.status);
    if (nextAssignee && nextAssignee !== order.assignee_user_id && await notificationEnabled(env,"notifyAssigned")) {
      await notifyUsers(env,[nextAssignee],id,"assigned","Order "+id+" has been assigned to you for delivery.");
    }
    if (nextStatus !== order.status && (user.role === "sales" || await notificationEnabled(env,"notifyDeliveryUpdates"))) {
      const message = "Order "+id+" ("+order.customer+") status changed: "+nextStatus+".";
      const admins = await usersByRole(env,"admin");
      const recipients = user.role==="sales" ? admins : [nextAssignee].filter(Boolean);
      if (recipients.length) await notifyUsers(env,recipients,id,"status_update",message);
    }
    return json({ ok:true });
  }

  if (orderMatch && request.method === "DELETE") {
    if (!(await requireAdmin(user))) return fail("Administrator access required.",403);
    const id = orderMatch[1];
    const exists = await env.DB.prepare("SELECT id FROM orders WHERE id=?").bind(id).first();
    if (!exists) return fail("Order not found.",404);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM notifications WHERE order_id=?").bind(id),
      env.DB.prepare("DELETE FROM orders WHERE id=?").bind(id)
    ]);
    return json({ok:true});
  }

  if (path === "/api/users" && request.method === "POST") {
    if (!(await requireAdmin(user))) return fail("Administrator access required.",403);
    const d = await bodyJson(request);
    if (!d || !String(d.name||"").trim() || !/^[a-z0-9._-]{3,24}$/i.test(String(d.username||"")) || !/^\d{6,12}$/.test(String(d.pin||""))) return fail("Provide a name, username and 6–12 digit PIN.");
    const salt=randomHex(16), hash=await pinHash(String(d.pin),salt), id="usr_"+randomHex(12);
    try {
      await env.DB.prepare("INSERT INTO users(id,username,name,phone,role,pin_salt,pin_hash,active) VALUES(?,?,?,?,?,?,?,1)").bind(id,String(d.username).toLowerCase(),String(d.name).trim(),String(d.phone||""),"sales",salt,hash).run();
    } catch { return fail("Username is already in use.",409); }
    return json({ id },201);
  }
  const userMatch = path.match(/^\/api\/users\/([A-Za-z0-9_-]+)$/);
  if (userMatch && request.method === "DELETE") {
    if (!(await requireAdmin(user))) return fail("Administrator access required.",403);
    const targetId = userMatch[1];
    const target = await env.DB.prepare("SELECT id,role FROM users WHERE id=?").bind(targetId).first();
    if (!target || target.role !== "sales") return fail("Salesperson account not found.",404);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(targetId),
      env.DB.prepare("DELETE FROM notifications WHERE user_id=?").bind(targetId),
      env.DB.prepare("UPDATE orders SET assignee_user_id=NULL,status=CASE WHEN status='Assigned' THEN 'Confirmed' ELSE status END,updated_at=CURRENT_TIMESTAMP WHERE assignee_user_id=?").bind(targetId),
      env.DB.prepare("DELETE FROM users WHERE id=? AND role='sales'").bind(targetId)
    ]);
    return json({ok:true});
  }
  if (userMatch && request.method === "PATCH") {
    if (!(await requireAdmin(user))) return fail("Administrator access required.",403);
    const targetId = userMatch[1], d = await bodyJson(request);
    const target = await env.DB.prepare("SELECT id,role FROM users WHERE id=?").bind(targetId).first();
    if (!target || target.role !== "sales") return fail("Salesperson account not found.",404);
    if (!d || typeof d !== "object" || Array.isArray(d)) return fail("Invalid account update.");
    const statements = [];
    if (Object.hasOwn(d,"pin")) {
      if (!/^\d{6,12}$/.test(String(d.pin))) return fail("PIN must contain 6–12 digits.");
      const salt=randomHex(16), hash=await pinHash(String(d.pin),salt);
      statements.push(env.DB.prepare("UPDATE users SET pin_salt=?,pin_hash=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(salt,hash,targetId));
    }
    if (Object.hasOwn(d,"active")) {
      if (typeof d.active !== "boolean") return fail("Active must be true or false.");
      statements.push(env.DB.prepare("UPDATE users SET active=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(d.active?1:0,targetId));
      if (!d.active) statements.push(env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(targetId));
    }
    if (Object.hasOwn(d,"name")) {
      if (!String(d.name||"").trim()) return fail("Name cannot be empty.");
      statements.push(env.DB.prepare("UPDATE users SET name=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(String(d.name).trim().slice(0,100),targetId));
    }
    if (Object.hasOwn(d,"phone")) {
      statements.push(env.DB.prepare("UPDATE users SET phone=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(String(d.phone||"").trim().slice(0,30),targetId));
    }
    if (statements.length) await env.DB.batch(statements);
    return json({ok:true});
  }
  return fail("Not found.",404);
}

export async function onRequest(context) {
  try { return await handle(context.request, context.env); }
  catch (error) {
    console.error("WaterCart API request failed:", error?.stack || error?.message || String(error));
    return json({ error: "Internal server error. Check the WaterCart Pages Function logs for the request error." }, 500);
  }
}
