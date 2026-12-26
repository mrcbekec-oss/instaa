/* İnsattt online: Firebase girişi, ortak gönderiler, yorumlar ve beğeniler.
   firebase-config.js doluysa index.html bu dosyayı yükler; ekranlar ve botlar index.html'dedir. */
const SDK = "https://www.gstatic.com/firebasejs/13.5.1/";
const CHUNK = 950000, MAX_MB = 25;
/* Bot videoları sabit saatlere bağlıdır: 3 saatte bir sıradaki paylaşılır, liste bitince baştan döner */
const EPOCH = Date.UTC(2026, 11, 1), STEP = 3 * 3600e3;

const okId = s => typeof s === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(s);
const okPic = s => typeof s === "string" && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(s);
const userError = m => Object.assign(new Error(m), { user: true });
const canvasOf = (src, w, h, max) => {
  const k = Math.min(1, max / Math.max(w, h)), c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  c.getContext("2d").drawImage(src, 0, 0, c.width, c.height); return c;
};
async function videoThumb(file) {
  const v = document.createElement("video"), url = URL.createObjectURL(file);
  try {
    v.muted = true; v.playsInline = true; v.preload = "auto"; v.src = url;
    await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = no; setTimeout(no, 15000); });
    await new Promise(ok => { v.onseeked = ok; setTimeout(ok, 3000); v.currentTime = Math.min(.5, (v.duration || 1) / 2); });
    if (!v.videoWidth) throw 0;
    return canvasOf(v, v.videoWidth, v.videoHeight, 360).toDataURL("image/jpeg", .6);
  } catch { throw userError("Bu video açılamıyor. MP4 (H.264) olarak kaydedip tekrar dene"); }
  finally { v.removeAttribute("src"); URL.revokeObjectURL(url); }
}

export async function start(cfg) {
  const local = cfg.projectId.startsWith("demo-"); // sahte Firebase (emülatör)
  const [{ initializeApp }, A, F] = await Promise.all(["app", "auth", "firestore"].map(m => import(`${SDK}firebase-${m}.js`)));
  const app = initializeApp(cfg), auth = A.getAuth(app), fs = F.getFirestore(app);
  if (local) { A.connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true }); F.connectFirestoreEmulator(fs, "127.0.0.1", 8080); }

  let my = null, stops = [], timer, savedProfile = "", rawPosts = [], rawComments = [], likes = new Map(), likeStops = new Map();
  const users = new Map(), asked = new Set(), loading = new Map();
  const who = id => id === my ? "me" : "u:" + id;
  const oops = e => { console.error(e); toast(e.code === "resource-exhausted" ? "Bugünlük ücretsiz kota doldu, yarın tekrar dene" : "Olmadı, tekrar dene"); };

  /* ---- sunucudan gelenleri index.html'in beklediği hale çevir ---- */
  function botPosts() {
    const now = Math.floor((Date.now() - EPOCH) / STEP), out = [];
    for (let k = Math.max(0, now - BOT_VIDEOS.length + 1); k <= now + 1; k++) {
      const v = BOT_VIDEOS[k % BOT_VIDEOS.length], id = "bot-" + k;
      out.push({ id, who: v.who, kind: "video", caption: v.caption, ts: EPOCH + k * STEP + Math.floor(seeded(id + "t", () => rnd()) * STEP * .8), events: [] });
      urls.set(id, `videolar/${v.file}.mp4`);
    }
    return out;
  }
  function rebuild() {
    const list = [...botPosts(), ...rawPosts.map(d => ({ ...d, who: d.uid === my ? undefined : "u:" + d.uid, events: [] }))];
    for (const p of list) {
      seeded(p.id, () => planBots(p));
      const cs = rawComments.filter(c => c.post === p.id).map(c => ({ id: c.id, type: "comment", who: who(c.uid), at: c.ts, text: c.text, parent: c.parent || undefined, to: c.to }));
      p.events.push(...cs);
      for (const c of cs) seeded(c.id, () => planReply(p, c, c.to ? { who: c.to } : null));
      const byId = new Map(p.events.map(e => [e.id, e]));
      for (const c of cs) {
        // üst yorum yoksa (silinmiş ya da eski) kendi başına göster
        if (c.parent && !byId.has(c.parent)) c.parent = undefined;
        if (c.who !== "me") c.tome = c.to === "u:" + my || byId.get(c.parent)?.who === "me";
      }
      for (const [u, targets] of Object.entries(likes.get(p.id) || {})) for (const [t, at] of Object.entries(targets || {})) {
        if (typeof at !== "number") continue;
        const target = t === "post" ? p : byId.get(t); if (!target) continue;
        if (u === my) target.liked = true;
        else p.events.push(t === "post" ? { id: "l" + u, type: "like", who: "u:" + u, at } : { id: "l" + u + t, type: "clike", who: "u:" + u, target: t, at, tome: target.who === "me" });
      }
    }
    posts = list; sortPosts();
    watchLikes(); askUsers();
  }
  let queued = false;
  function changed() {
    if (queued) return; queued = true;
    queueMicrotask(() => { queued = false; if (my) { rebuild(); if (timer) tick(); } });
  }
  function watchLikes() {
    const want = new Set(posts.map(p => p.id));
    for (const [id, stop] of likeStops) if (!want.has(id)) { stop(); likeStops.delete(id); likes.delete(id); }
    for (const id of want) if (!likeStops.has(id)) likeStops.set(id, F.onSnapshot(F.doc(fs, "likes", id), s => {
      if (s.exists() || likes.has(id)) { likes.set(id, s.data() || {}); changed(); }
    }, console.error));
  }
  function askUsers() {
    const ids = new Set([...rawPosts, ...rawComments].map(d => d.uid));
    Object.keys(api.followers).forEach(u => ids.add(u));
    Object.keys(api.follows).forEach(w => { if (w.startsWith("u:")) ids.add(w.slice(2)); });
    for (const l of likes.values()) Object.keys(l).forEach(u => ids.add(u));
    for (const id of ids) if (id !== my && !asked.has(id)) {
      asked.add(id);
      F.getDoc(F.doc(fs, "users", id)).then(s => {
        const d = s.data(); if (!d) return;
        users.set(id, { name: String(d.name).slice(0, 30), bio: String(d.bio || ""), pic: okPic(d.pic) ? d.pic : "" });
        document.querySelectorAll("[data-name]").forEach(b => { if (b.dataset.name === "u:" + id && b.dataset.act === "bot" && b.closest(".post")) b.innerHTML = `${avatar("u:" + id)}<b>${esc(d.name)}</b>`; });
        if (timer) tick();
      }).catch(e => { asked.delete(id); console.error(e); });
    }
  }

  /* ---- medya: parçaları indir, birleştir, bu tarayıcıda sakla ---- */
  function fetchMedia(p) {
    if (!loading.has(p.id)) loading.set(p.id, (async () => {
      let blob = await read("media", "get", p.id);
      if (!blob) {
        const parts = new Array(p.chunks); let next = 0;
        await Promise.all(Array.from({ length: 4 }, async () => {
          while (next < p.chunks) {
            const i = next++, s = await F.getDoc(F.doc(fs, "media", p.id, "chunks", String(i)));
            if (!s.exists()) throw new Error("eksik parça " + i);
            parts[i] = s.data().data.toUint8Array();
          }
        }));
        blob = new Blob(parts, { type: p.mime });
        write(["media"], t => t.objectStore("media").put(blob, p.id)).catch(console.warn);
      }
      urls.set(p.id, URL.createObjectURL(blob)); return urls.get(p.id);
    })().catch(e => { loading.delete(p.id); throw e; }));
    return loading.get(p.id);
  }
  const lazyIo = new IntersectionObserver(es => es.forEach(async e => {
    if (!e.isIntersecting) return;
    const el = e.target; lazyIo.unobserve(el);
    const p = posts.find(x => x.id === el.dataset.load); if (!p) return;
    try {
      el.src = await fetchMedia(p); el.removeAttribute("data-load");
      if (el.tagName === "VIDEO") { io.unobserve(el); io.observe(el); }
    } catch (err) {
      console.error(err);
      if (el.isConnected) el.parentElement.insertAdjacentHTML("beforeend", `<div class="err">Yüklenemedi. Sayfayı yenileyip tekrar dene.</div>`);
    }
  }), { rootMargin: "300px" });

  /* ---- index.html'in çağırdıkları ---- */
  /* Takipler de "likes" koleksiyonunda durur, kuralı aynıdır (herkes yalnız kendi alanını yazar):
     fw-<kişi> = onu takip edenler, fg-<kullanıcı> = onun takip ettikleri */
  const fwId = w => "fw-" + (w.startsWith("u:") ? w.slice(2) : "bot-" + fold(w).replace(/[^a-z0-9]/g, "-"));
  const times = (o, ok) => Object.fromEntries(Object.entries(o || {}).filter(([k, v]) => typeof v === "number" && ok(k)));
  const readFollowers = d => times(Object.fromEntries(Object.entries(d || {}).map(([u, m]) => [u, m?.on])), okId);
  const readFollows = (d, u) => times(d?.[u], k => isBot(k) || k.startsWith("u:") && okId(k.slice(2)));
  const api = {
    users, follows: {}, followers: {}, get my() { return my; },
    follow(w, on) {
      const v = on ? Date.now() : F.deleteField(), put = (id, x) => F.setDoc(F.doc(fs, "likes", id), { [my]: x }, { merge: true });
      Promise.all([put(fwId(w), { on: v }), put("fg-" + my, { [w]: v })]).catch(oops);
    },
    async social(w) {
      const get = id => F.getDoc(F.doc(fs, "likes", id)).then(s => s.data());
      try {
        const u = w.startsWith("u:") && w.slice(2), [a, b] = await Promise.all([get(fwId(w)), u ? get("fg-" + u) : null]);
        return { followers: readFollowers(a), follows: u ? readFollows(b, u) : {} };
      } catch (e) { console.error(e); return null; }
    },
    lazy: el => lazyIo.observe(el),
    saveMe() {
      localStorage.setItem("seen-" + my, me.seen);
      const d = { name: me.name, bio: me.bio, pic: me.pic }, j = JSON.stringify(d);
      if (j === savedProfile) return;
      savedProfile = j; F.setDoc(F.doc(fs, "users", my), d).catch(e => { savedProfile = ""; oops(e); });
    },
    like(p, target, on) {
      F.setDoc(F.doc(fs, "likes", p.id), { [my]: { [target]: on ? Date.now() : F.deleteField() } }, { merge: true }).catch(oops);
    },
    comment(p, c, target) {
      const to = !target ? "" : target.who === "me" ? "u:" + my : target.who;
      F.setDoc(F.doc(fs, "comments", c.id), { uid: my, post: p.id, text: c.text, parent: c.parent || "", to, ts: F.serverTimestamp() }).catch(oops);
    },
    async upload(p, file, progress) {
      let blob = file, thumb;
      if (p.kind === "image") {
        let bmp; try { bmp = await createImageBitmap(file); } catch { throw userError("Bu fotoğraf açılamadı"); }
        blob = await new Promise(ok => canvasOf(bmp, bmp.width, bmp.height, 1600).toBlob(ok, "image/jpeg", .85));
        thumb = canvasOf(bmp, bmp.width, bmp.height, 360).toDataURL("image/jpeg", .6);
      } else {
        if (file.size > MAX_MB * 1e6) throw userError(`Video en fazla ${MAX_MB} MB olabilir, bu ${(file.size / 1e6).toFixed(0)} MB`);
        thumb = await videoThumb(file);
      }
      const id = `${my}_${uid()}`, n = Math.ceil(blob.size / CHUNK), ref = i => F.doc(fs, "media", id, "chunks", String(i));
      let next = 0, done = 0; progress(0);
      try {
        await Promise.all(Array.from({ length: 3 }, async () => {
          while (next < n) {
            const i = next++, buf = await blob.slice(i * CHUNK, (i + 1) * CHUNK).arrayBuffer();
            await F.setDoc(ref(i), { data: F.Bytes.fromUint8Array(new Uint8Array(buf)) });
            progress(Math.round(++done / n * 100));
          }
        }));
        urls.set(id, URL.createObjectURL(blob));
        await F.setDoc(F.doc(fs, "posts", id), { uid: my, kind: p.kind, mime: blob.type || "video/mp4", caption: p.caption, thumb, chunks: n, ts: F.serverTimestamp() });
      } catch (e) {
        for (let i = 0; i < n; i++) F.deleteDoc(ref(i)).catch(() => {});
        throw e;
      }
      rebuild(); return id;
    },
    async del(p) {
      await F.deleteDoc(F.doc(fs, "posts", p.id));
      rawPosts = rawPosts.filter(x => x.id !== p.id);
      await Promise.allSettled(Array.from({ length: p.chunks }, (_, i) => F.deleteDoc(F.doc(fs, "media", p.id, "chunks", String(i)))));
      write(["media"], t => t.objectStore("media").delete(p.id)).catch(console.warn);
    }
  };

  /* ---- giriş ---- */
  ACT.login = async () => {
    try { await A.signInWithPopup(auth, new A.GoogleAuthProvider()); }
    catch (e) { if (!/popup-closed|cancelled-popup/.test(e.code)) { console.error(e); toast(e.code === "auth/popup-blocked" ? "Tarayıcı giriş penceresini engelledi, izin ver" : e.code === "auth/unauthorized-domain" ? "Bu site adresi Firebase'de izinli alan adlarına eklenmemiş" : "Giriş yapılamadı"); } }
  };
  ACT.logout = () => A.signOut(auth);

  function stopAll() {
    stops.forEach(f => f()); likeStops.forEach(f => f()); clearInterval(timer);
    stops = []; likeStops.clear(); likes.clear(); timer = null; my = null; posts = []; rawPosts = []; rawComments = []; api.follows = {}; api.followers = {};
  }
  const first = (q, map, set) => new Promise((ok, no) => stops.push(F.onSnapshot(q, s => {
    set(s.docs.filter(d => okId(d.id)).map(d => map(d.id, d.data({ serverTimestamps: "estimate" }))).filter(Boolean)); ok(); changed();
  }, no)));

  A.onAuthStateChanged(auth, async user => {
    stopAll();
    const nav = document.querySelector("nav");
    if (!user) {
      nav.hidden = true;
      $("#main").innerHTML = `<div class="empty"><h2>İnsattt'a hoş geldin</h2><p>Video paylaş, arkadaşlarının videolarına yorum yap. Buradaki bazı hesaplar gerçek kişi değildir, uygulamanın kendi karakterleridir.</p><button class="btn" data-act="login">Google ile gir</button></div>`;
      return;
    }
    my = user.uid; cloud = api; const mine0 = my;
    $("#main").innerHTML = `<div class="empty"><p>Yükleniyor…</p></div>`;
    try {
      const s = await F.getDoc(F.doc(fs, "users", my)), d = s.data();
      me = { name: d?.name || (user.displayName || "").split(" ")[0].slice(0, 30) || "yeni kullanıcı", bio: d?.bio || "", pic: okPic(d?.pic) ? d.pic : "", seen: +localStorage.getItem("seen-" + my) || Date.now() };
      savedProfile = d ? JSON.stringify({ name: d.name, bio: d.bio, pic: d.pic }) : "";
      api.saveMe();
      const watchDoc = (id, set) => new Promise((ok, no) => stops.push(F.onSnapshot(F.doc(fs, "likes", id), s => { set(s.data()); ok(); askUsers(); syncFollows(); }, no)));
      await Promise.all([
        watchDoc("fw-" + my, d => api.followers = readFollowers(d)),
        watchDoc("fg-" + my, d => api.follows = readFollows(d, mine0)),
        first(F.query(F.collection(fs, "posts"), F.orderBy("ts", "desc"), F.limit(50)),
          (id, x) => okPic(x.thumb) && okId(x.uid) && ["video", "image"].includes(x.kind) && { id, uid: x.uid, kind: x.kind, mime: /^(video|image)\//.test(x.mime) ? x.mime : "video/mp4", caption: String(x.caption), thumb: x.thumb, chunks: x.chunks, ts: x.ts.toMillis() }, v => rawPosts = v),
        first(F.query(F.collection(fs, "comments"), F.orderBy("ts", "desc"), F.limit(300)),
          (id, x) => okId(x.uid) && { id, uid: x.uid, post: x.post, text: String(x.text), parent: x.parent, to: x.to, ts: x.ts.toMillis() }, v => rawComments = v)
      ]);
      if (my !== mine0) return;
      rebuild(); nav.hidden = false; view = "feed"; render();
      lastTick = Date.now();
      let n = 0; timer = setInterval(() => { if (++n % 60 === 0) rebuild(); tick(); }, 1000);
      if (!d) ACT.edit();
    } catch (e) {
      console.error(e);
      $("#main").innerHTML = `<div class="empty"><h2>Bağlanılamadı</h2><p>İnternetini kontrol edip sayfayı yenile.</p></div>`;
    }
  });
}
