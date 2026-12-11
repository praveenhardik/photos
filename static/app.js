/* Photos — front end. Plain JavaScript, no libraries.
 * Nothing is fetched or shown until the server confirms a signed-in session.
 */
(() => {
  "use strict";

  const TOKEN_KEY = "photos_token";
  const TB = 1024 ** 4;

  const state = {
    token: readToken(),
    user: null,
    storage: null,
    albums: [],
    view: "photos",
    albumId: "",
    items: [],
    total: 0,
    selectMode: false,
    selected: new Set(),
    lbId: null,
    loadSeq: 0,
    refreshTimer: null,
    resetEmail: "",
    otpLoginEmail: "",
  };

  const BULK = {
    photos: [["Favorite", "favorite"], ["Add to album", "album_add"], ["Move to trash", "trash"]],
    favorites: [["Remove favorite", "unfavorite"], ["Add to album", "album_add"], ["Move to trash", "trash"]],
    album: [["Favorite", "favorite"], ["Remove from album", "album_remove"], ["Move to trash", "trash"]],
    trash: [["Restore", "restore"], ["Delete forever", "delete"]],
  };
  const EMPTY = {
    photos: ["No photos yet", "Upload photos and videos to start your library."],
    favorites: ["No favorites yet", "Open a photo and choose Favorite, or select photos and mark them."],
    trash: ["Trash is empty", "Items you move to the trash stay here until you delete them forever."],
    album: ["This album is empty", "Select photos in your library and choose Add to album."],
    albums: ["No albums yet", "Create an album to group photos together."],
  };

  // ---------- small helpers ----------
  const $ = (id) => document.getElementById(id);
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  function readToken() {
    try { return sessionStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
  }
  function writeToken(token) {
    try {
      if (token) sessionStorage.setItem(TOKEN_KEY, token);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch { /* private mode: the session simply lasts until reload */ }
  }
  function fmtBytes(n) {
    const units = ["B", "KB", "MB", "GB", "TB"];
    let v = Number(n) || 0;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    return `${i === 0 ? v : v.toFixed(v < 10 ? 2 : 1)} ${units[i]}`;
  }
  function dayKey(iso) {
    const d = new Date(iso);
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  }
  function dayLabel(iso) {
    const d = new Date(iso);
    const today = new Date();
    const yest = new Date(); yest.setDate(today.getDate() - 1);
    if (dayKey(iso) === dayKey(today.toISOString())) return "Today";
    if (dayKey(iso) === dayKey(yest.toISOString())) return "Yesterday";
    return d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  }
  function fmtDateTime(iso) {
    return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  }
  let toastTimer = null;
  function toast(message) {
    const t = $("toast");
    t.textContent = message;
    t.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add("hidden"), 3200);
  }
  function setAuthMsg(message, kind = "error") {
    const box = $("authMsg");
    if (!message) { box.classList.add("hidden"); box.textContent = ""; return; }
    box.textContent = message;
    box.className = `msg ${kind}`;
  }

  async function api(method, path, body) {
    const headers = {};
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(path, { method, headers, body: payload, cache: "no-store" });
    let data = {};
    try { data = await res.json(); } catch { /* empty body */ }
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // ---------- screens & session ----------
  function renderProfile(user) {
    const label = user ? (user.full_name || user.email || "?") : "";
    $("accountAvatar").textContent = label.trim().charAt(0).toUpperCase() || "?";
    $("accountName").textContent = user ? user.email : "";
    $("profileFullName").textContent = user ? user.full_name : "";
    $("profileEmail").textContent = user ? user.email : "";
  }
  function closeAccountMenu() {
    $("accountMenu").classList.add("hidden");
    $("menuBtn").setAttribute("aria-expanded", "false");
  }
  function toggleAccountMenu() {
    const open = $("accountMenu").classList.toggle("hidden") === false;
    $("menuBtn").setAttribute("aria-expanded", open ? "true" : "false");
  }
  function setSession(token, user) {
    state.token = token;
    state.user = user;
    writeToken(token);
    renderProfile(user);
    closeAccountMenu();
  }
  function clearSession() {
    state.token = "";
    state.user = null;
    state.items = [];
    state.albums = [];
    state.storage = null;
    closeAccountMenu();
    writeToken("");
  }
  function showAuth(message) {
    $("appScreen").classList.add("hidden");
    $("authScreen").classList.remove("hidden");
    switchAuthTab("login");
    setAuthMsg(message || "");
  }
  function showApp() {
    $("authScreen").classList.add("hidden");
    $("appScreen").classList.remove("hidden");
    setAuthMsg("");
    refreshStorage();
    loadAlbums();
    setView(state.view || "photos", state.albumId);
  }
  function handleSignedOut() {
    clearSession();
    showAuth("Your session has ended. Please sign in again.");
  }
  const EYE_OPEN_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/>' +
    '<circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a21.8 21.8 0 0 1 5.06-5.94"/>' +
    '<path d="M9.9 4.24A10.9 10.9 0 0 1 12 4c7 0 11 7 11 7a21.8 21.8 0 0 1-2.16 3.19"/>' +
    '<line x1="1" y1="1" x2="23" y2="23"/></svg>';

  function setPwVisibility(inputId, show) {
    const input = $(inputId);
    const btn = document.querySelector(`.pw-toggle[data-pw-for="${inputId}"]`);
    if (!input || !btn) return;
    input.type = show ? "text" : "password";
    btn.innerHTML = show ? EYE_OFF_SVG : EYE_OPEN_SVG;
    btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
    btn.setAttribute("aria-pressed", show ? "true" : "false");
  }

  function initPasswordToggles() {
    document.querySelectorAll(".pw-toggle").forEach((btn) => {
      const id = btn.dataset.pwFor;
      setPwVisibility(id, false);
      btn.addEventListener("click", () => {
        const input = $(id);
        setPwVisibility(id, input.type === "password");
      });
    });
  }

  function resetSignupOtpUi(clearFields = false) {
    ["signupName", "signupEmail", "signupPassword", "signupConfirm"].forEach((id) => {
      $(id).readOnly = false;
      if (clearFields) $(id).value = "";
    });
    if (clearFields) {
      setPwVisibility("signupPassword", false);
      setPwVisibility("signupConfirm", false);
    }
    $("signupCode").value = "";
    $("signupCode").classList.remove("input-error");
    $("signupOtpSection").classList.add("hidden");
    $("signupSendOtpBtn").classList.remove("hidden");
  }

  function switchAuthTab(tab) {
    document.querySelectorAll("[data-auth-tab]").forEach((b) => b.classList.toggle("active", b.dataset.authTab === tab));
    $("loginForm").classList.toggle("hidden", tab !== "login");
    $("signupForm").classList.toggle("hidden", tab !== "signup");
    $("forgotView").classList.add("hidden");
    $("otpLoginView").classList.add("hidden");
    $("authTabs").classList.remove("hidden");
    if (tab !== "signup") resetSignupOtpUi(false);
    setAuthMsg("");
  }
  function resetLoginOtpUi() {
    $("otpLoginCode").value = "";
    $("otpLoginCode").classList.remove("input-error");
    $("otpLoginPrompt").textContent = "";
  }
  function showOtpLogin() {
    $("loginForm").classList.add("hidden");
    $("signupForm").classList.add("hidden");
    $("forgotView").classList.add("hidden");
    $("authTabs").classList.add("hidden");
    $("otpLoginView").classList.remove("hidden");
    $("otpLoginSendForm").classList.remove("hidden");
    $("otpLoginVerifyForm").classList.add("hidden");
    $("otpLoginEmail").value = $("loginEmail").value || "";
    resetLoginOtpUi();
    setAuthMsg("");
  }
  function resetOtpUi() {
    $("resetCode").value = "";
    $("resetCode").readOnly = false;
    $("resetCode").classList.remove("input-error");
    $("verifyOtpBtn").classList.remove("hidden");
    $("resetPasswordFields").classList.add("hidden");
    $("resetPassword").value = "";
    $("resetConfirm").value = "";
    setPwVisibility("resetPassword", false);
    setPwVisibility("resetConfirm", false);
  }
  function showForgot() {
    $("loginForm").classList.add("hidden");
    $("signupForm").classList.add("hidden");
    $("otpLoginView").classList.add("hidden");
    $("authTabs").classList.add("hidden");
    $("forgotView").classList.remove("hidden");
    $("forgotForm").classList.remove("hidden");
    $("resetForm").classList.add("hidden");
    $("forgotEmail").value = $("loginEmail").value || "";
    resetOtpUi();
    setAuthMsg("");
  }

  // ---------- storage ----------
  async function refreshStorage() {
    try {
      state.storage = await api("GET", "/api/storage");
      renderStorage();
    } catch (e) {
      if (e.status === 401) handleSignedOut();
    }
  }
  function renderStorage() {
    const s = state.storage;
    if (!s) return;
    const pct = Math.min(100, Number(s.percent) || 0);
    const fill = $("storageFill");
    fill.style.width = `${pct.toFixed(2)}%`;
    fill.className = pct >= 100 ? "full" : pct >= 90 ? "warn" : "";
    $("storageText").textContent = `${fmtBytes(s.used_bytes)} of ${fmtBytes(s.limit_bytes)} used`;
    $("storageCounts").textContent = `${s.photos} photos · ${s.videos} videos · ${s.trashed} in trash`;
  }

  // ---------- albums ----------
  async function loadAlbums() {
    try {
      const data = await api("GET", "/api/albums");
      state.albums = data.albums;
      renderAlbumNav();
      if (state.view === "albums") renderAlbumsGrid();
    } catch (e) {
      if (e.status === 401) handleSignedOut();
    }
  }
  function renderAlbumNav() {
    const nav = $("albumNav");
    nav.innerHTML = "";
    state.albums.forEach((a) => {
      const b = el("button", "", a.name);
      b.type = "button";
      b.dataset.id = a.id;
      b.title = a.name;
      b.classList.toggle("active", state.view === "album" && state.albumId === a.id);
      b.addEventListener("click", () => setView("album", a.id));
      nav.appendChild(b);
    });
  }
  function renderAlbumsGrid() {
    const grid = $("albumsGrid");
    grid.innerHTML = "";
    state.albums.forEach((a) => {
      const card = el("button", "album-card");
      card.type = "button";
      const cover = el("div", "cover");
      if (a.cover) {
        const img = document.createElement("img");
        img.loading = "lazy";
        img.alt = "";
        img.src = a.cover.url;
        cover.appendChild(img);
      } else {
        cover.appendChild(el("span", "placeholder", "▦"));
      }
      card.appendChild(cover);
      card.appendChild(el("div", "name", a.name));
      card.appendChild(el("div", "muted small", `${a.item_count} item${a.item_count === 1 ? "" : "s"}`));
      card.addEventListener("click", () => setView("album", a.id));
      grid.appendChild(card);
    });
    $("emptyState").classList.toggle("hidden", state.albums.length > 0);
    if (!state.albums.length) setEmpty("albums");
  }

  // ---------- views ----------
  function setView(view, albumId = "") {
    state.view = view;
    state.albumId = albumId;
    exitSelectMode();
    closeSidebar();
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    const album = state.albums.find((a) => a.id === albumId);
    const titles = { photos: "Photos", favorites: "Favorites", trash: "Trash", albums: "Albums" };
    $("viewTitle").textContent = view === "album" ? (album ? album.name : "Album") : titles[view];

    const isAlbums = view === "albums";
    const isAlbum = view === "album";
    $("newAlbumBtn").classList.toggle("hidden", !isAlbums);
    $("renameAlbumBtn").classList.toggle("hidden", !isAlbum);
    $("deleteAlbumBtn").classList.toggle("hidden", !isAlbum);
    $("emptyTrashBtn").classList.toggle("hidden", view !== "trash");
    $("selectBtn").classList.toggle("hidden", isAlbums);
    $("albumsGrid").classList.toggle("hidden", !isAlbums);
    $("mediaGrid").classList.toggle("hidden", isAlbums);
    renderAlbumNav();

    if (isAlbums) {
      $("loadMore").classList.add("hidden");
      state.items = [];
      renderAlbumsGrid();
      return;
    }
    loadMedia(true);
  }

  function closeSidebar() {
    $("sidebar").classList.remove("open");
  }

  function setEmpty(view) {
    const [title, text] = EMPTY[view] || EMPTY.photos;
    const box = $("emptyState");
    box.innerHTML = "";
    box.appendChild(el("div", "big", title));
    box.appendChild(el("div", "", text));
  }

  async function loadMedia(reset) {
    if (reset) {
      state.items = [];
      state.total = 0;
      state.selected.clear();
    }
    const seq = ++state.loadSeq;
    const params = new URLSearchParams({ view: state.view, offset: String(state.items.length), limit: "200" });
    if (state.view === "album") params.set("album_id", state.albumId);
    try {
      const data = await api("GET", `/api/media?${params.toString()}`);
      if (seq !== state.loadSeq) return;
      state.items = state.items.concat(data.items);
      state.total = data.total;
    } catch (e) {
      if (e.status === 401) return handleSignedOut();
      toast(e.message);
    }
    renderGrid();
    updateToolbarState();
  }

  function renderGrid() {
    const grid = $("mediaGrid");
    grid.innerHTML = "";
    let lastDay = "";
    state.items.forEach((item, idx) => {
      const day = dayKey(item.taken_at);
      if (day !== lastDay) {
        lastDay = day;
        grid.appendChild(el("div", "day-head", dayLabel(item.taken_at)));
      }
      grid.appendChild(makeTile(item, idx));
    });
    const empty = state.items.length === 0;
    $("emptyState").classList.toggle("hidden", !empty);
    if (empty) setEmpty(state.view === "album" ? "album" : state.view);
    $("loadMore").classList.toggle("hidden", state.items.length >= state.total);
    updateBulkBar();
  }

  function scheduleRefresh() {
    // Signed photo links last 15 minutes. If one fails to load, fetch fresh links once.
    if (state.refreshTimer || !state.token) return;
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      if (state.token && state.view !== "albums" && state.selected.size === 0) loadMedia(false);
    }, 1500);
  }

  function makeTile(item) {
    const tile = el("div", "tile");
    tile.tabIndex = 0;
    tile.dataset.id = item.id;
    if (state.selected.has(item.id)) tile.classList.add("selected");
    if (state.selectMode) tile.classList.add("select-mode");
    let media;
    if (item.kind === "video") {
      media = document.createElement("video");
      media.muted = true;
      media.preload = "metadata";
      media.playsInline = true;
      media.src = item.url;
      tile.appendChild(media);
      tile.appendChild(el("span", "badge", "▶ Video"));
    } else {
      media = document.createElement("img");
      media.loading = "lazy";
      media.decoding = "async";
      media.alt = item.filename;
      media.src = item.url;
      tile.appendChild(media);
    }
    media.draggable = false;
    media.addEventListener("error", scheduleRefresh);
    if (item.favorite) tile.appendChild(el("span", "fav", "★"));
    const check = el("button", "check", "✓");
    check.type = "button";
    check.setAttribute("aria-label", "Select");
    tile.appendChild(check);

    tile.addEventListener("click", (e) => {
      if (e.target !== check && (e.ctrlKey || e.metaKey)) {
        window.open(item.url, "_blank", "noopener,noreferrer");
      } else if (e.target === check || state.selectMode) {
        if (!state.selectMode) enterSelectMode();
        toggleSelect(item.id);
      } else {
        openLightbox(item.id);
      }
    });
    tile.addEventListener("keydown", (e) => {
      if (e.key === "Enter") openLightbox(item.id);
      if (e.key === " ") { e.preventDefault(); if (!state.selectMode) enterSelectMode(); toggleSelect(item.id); }
    });
    return tile;
  }

  // ---------- selection & bulk actions ----------
  function enterSelectMode() {
    state.selectMode = true;
    $("selectBtn").textContent = "Done";
    renderGrid();
  }
  function exitSelectMode() {
    const wasSelecting = state.selectMode;
    state.selectMode = false;
    state.selected.clear();
    $("selectBtn").textContent = "Select";
    if (wasSelecting) renderGrid();
    updateBulkBar();
  }
  function toggleSelect(id) {
    if (state.selected.has(id)) state.selected.delete(id);
    else state.selected.add(id);
    document.querySelectorAll(".tile").forEach((tile) => {
      if (tile.dataset.id === id) {
        const on = state.selected.has(id);
        tile.classList.toggle("selected", on);
        tile.querySelector(".check").setAttribute("aria-label", on ? "Deselect" : "Select");
      }
    });
    updateBulkBar();
  }
  function updateBulkBar() {
    const bar = $("bulkBar");
    bar.classList.toggle("hidden", !state.selectMode);
    if (!state.selectMode) return;
    const n = state.selected.size;
    $("selCount").textContent = n ? `${n} selected` : "Select photos and videos";
    const actions = $("bulkActions");
    actions.innerHTML = "";
    (BULK[state.view] || BULK.photos).forEach(([label, key]) => {
      const b = el("button", key === "delete" ? "btn danger" : "btn ghost", label);
      b.type = "button";
      b.disabled = n === 0;
      b.addEventListener("click", () => runBulk(key));
      actions.appendChild(b);
    });
  }
  function updateToolbarState() {
    $("emptyTrashBtn").disabled = state.view === "trash" && state.total === 0;
  }

  async function runBulk(action) {
    const ids = [...state.selected];
    if (!ids.length) return;
    try {
      let albumId = "";
      if (action === "album_add") {
        albumId = await pickAlbum("Add to album");
        if (!albumId) return;
      }
      if (action === "delete" && !window.confirm(`Delete ${ids.length} item${ids.length === 1 ? "" : "s"} forever? This cannot be undone.`)) return;
      await api("POST", "/api/media/action", { ids, action, album_id: albumId });
      const done = {
        favorite: "Added to favorites", unfavorite: "Removed from favorites", trash: "Moved to trash",
        restore: "Restored", delete: "Deleted forever", album_add: "Added to album", album_remove: "Removed from album",
      }[action];
      toast(`${done} (${ids.length})`);
      exitSelectMode();
      await afterChange();
    } catch (e) {
      if (e.status === 401) return handleSignedOut();
      toast(e.message);
    }
  }

  async function afterChange() {
    await refreshStorage();
    await loadAlbums();
    if (state.view !== "albums") await loadMedia(true);
  }

  // ---------- modal dialogs ----------
  function openModal(title, { input, listItems, okText } = {}) {
    return new Promise((resolve) => {
      const modal = $("modal");
      const form = $("modalForm");
      const inputEl = $("modalInput");
      const listEl = $("modalList");
      const ok = $("modalOk");
      const cancel = $("modalCancel");
      $("modalTitle").textContent = title;
      inputEl.classList.toggle("hidden", !input);
      inputEl.value = (input && input.value) || "";
      inputEl.placeholder = (input && input.placeholder) || "";
      listEl.classList.toggle("hidden", !listItems);
      listEl.innerHTML = "";
      if (listItems) {
        listItems.forEach((item) => {
          const b = el("button", "", item.label);
          b.type = "button";
          b.addEventListener("click", () => finish(item.value));
          listEl.appendChild(b);
        });
      }
      ok.textContent = okText || "OK";
      ok.classList.toggle("hidden", !!listItems);
      modal.classList.remove("hidden");
      if (input) setTimeout(() => inputEl.focus(), 0);

      function cleanup() {
        modal.classList.add("hidden");
        form.removeEventListener("submit", onSubmit);
        cancel.removeEventListener("click", onCancel);
        document.removeEventListener("keydown", onKey);
      }
      function finish(value) { cleanup(); resolve(value); }
      function onSubmit(e) {
        e.preventDefault();
        if (listItems) return;
        finish(input ? inputEl.value.trim() : true);
      }
      function onCancel() { finish(null); }
      function onKey(e) { if (e.key === "Escape") finish(null); }
      form.addEventListener("submit", onSubmit);
      cancel.addEventListener("click", onCancel);
      document.addEventListener("keydown", onKey);
    });
  }

  async function askAlbumName(title, value = "") {
    const name = await openModal(title, { input: { value, placeholder: "Album name" }, okText: "Save" });
    return name ? name.replace(/\s+/g, " ").slice(0, 80) : null;
  }

  async function pickAlbum(title) {
    const items = state.albums.map((a) => ({ label: `${a.name} (${a.item_count})`, value: a.id }));
    items.push({ label: "+ New album", value: "__new" });
    const choice = await openModal(title, { listItems: items });
    if (!choice) return "";
    if (choice !== "__new") return choice;
    const name = await askAlbumName("New album");
    if (!name) return "";
    const res = await api("POST", "/api/albums", { name });
    await loadAlbums();
    return res.album.id;
  }

  // ---------- viewer ----------
  function openLightbox(id) {
    state.lbId = id;
    $("lightbox").classList.remove("hidden");
    document.body.style.overflow = "hidden";
    renderLightbox();
  }
  function closeLightbox() {
    $("lightbox").classList.add("hidden");
    $("lbStage").innerHTML = "";
    state.lbId = null;
    document.body.style.overflow = "";
  }
  function lbIndex() {
    return state.items.findIndex((i) => i.id === state.lbId);
  }
  function renderLightbox() {
    const idx = lbIndex();
    if (idx < 0) { closeLightbox(); return; }
    const item = state.items[idx];
    const stage = $("lbStage");
    stage.innerHTML = "";
    let node;
    if (item.kind === "video") {
      node = document.createElement("video");
      node.controls = true;
      node.autoplay = true;
      node.playsInline = true;
      node.src = item.url;
    } else {
      node = document.createElement("img");
      node.alt = item.filename;
      node.src = item.url;
    }
    node.addEventListener("error", scheduleRefresh);
    stage.appendChild(node);
    $("lbName").textContent = item.filename;
    $("lbDate").textContent = `${fmtDateTime(item.taken_at)} · ${fmtBytes(item.size)}`;
    $("lbFav").textContent = item.favorite ? "★ Favorited" : "☆ Favorite";
    $("lbFav").classList.toggle("hidden", state.view === "trash");
    $("lbDownload").href = item.download_url;
    $("lbTrash").textContent = state.view === "trash" ? "Restore" : "Move to trash";
    $("lbPrev").disabled = idx <= 0;
    $("lbNext").disabled = idx >= state.items.length - 1 && state.items.length >= state.total;
  }
  async function lbStep(delta) {
    let idx = lbIndex() + delta;
    if (idx >= state.items.length && state.items.length < state.total) {
      await loadMedia(false);
      idx = lbIndex() + delta;
    }
    if (idx >= 0 && idx < state.items.length) {
      state.lbId = state.items[idx].id;
      renderLightbox();
    }
  }
  async function lbFavorite() {
    const item = state.items[lbIndex()];
    if (!item) return;
    try {
      await api("POST", "/api/media/action", { ids: [item.id], action: item.favorite ? "unfavorite" : "favorite" });
      item.favorite = !item.favorite;
      renderGrid();
      renderLightbox();
    } catch (e) {
      if (e.status === 401) return handleSignedOut();
      toast(e.message);
    }
  }
  async function lbTrash() {
    const idx = lbIndex();
    const item = state.items[idx];
    if (!item) return;
    const restoring = state.view === "trash";
    try {
      await api("POST", "/api/media/action", { ids: [item.id], action: restoring ? "restore" : "trash" });
      toast(restoring ? "Restored" : "Moved to trash");
      state.items.splice(idx, 1);
      state.total = Math.max(0, state.total - 1);
      if (!state.items.length) { closeLightbox(); renderGrid(); }
      else {
        state.lbId = state.items[Math.min(idx, state.items.length - 1)].id;
        renderGrid();
        renderLightbox();
      }
      refreshStorage();
      loadAlbums();
    } catch (e) {
      if (e.status === 401) return handleSignedOut();
      toast(e.message);
    }
  }

  // ---------- uploads ----------
  function startUploads(fileList) {
    const files = [...fileList];
    if (!files.length) return;
    const panel = $("uploadPanel");
    const list = $("uploadList");
    panel.classList.remove("hidden");
    $("uploadTitle").textContent = `Uploading ${files.length} item${files.length === 1 ? "" : "s"}`;
    const rows = files.map((file) => {
      const row = el("div", "up-row");
      const top = el("div", "top");
      top.appendChild(el("span", "", file.name));
      top.appendChild(el("span", "muted", "Waiting"));
      row.appendChild(top);
      const bar = el("div", "bar");
      bar.appendChild(el("span"));
      row.appendChild(bar);
      list.prepend(row);
      return row;
    });
    (async () => {
      let ok = 0;
      for (let i = 0; i < files.length; i += 1) {
        if (await uploadOne(files[i], rows[i])) ok += 1;
      }
      $("uploadTitle").textContent = `Uploaded ${ok} of ${files.length}`;
      await refreshStorage();
      if (state.view === "photos" || state.view === "favorites") loadMedia(true);
    })();
  }

  function setRow(row, status, kind, progress) {
    row.querySelector(".top span:last-child").textContent = status;
    row.classList.toggle("err", kind === "err");
    row.classList.toggle("done", kind === "done");
    if (progress !== undefined) row.querySelector(".bar span").style.width = `${Math.round(progress * 100)}%`;
  }

  function uploadOne(file, row) {
    return new Promise((resolve) => {
      if (state.storage) {
        if (state.storage.used_bytes + file.size > state.storage.limit_bytes) {
          setRow(row, "Storage full", "err");
          resolve(false);
          return;
        }
        if (file.size > state.storage.max_upload_bytes) {
          setRow(row, "Too large", "err");
          resolve(false);
          return;
        }
      }
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/media/upload");
      xhr.setRequestHeader("Authorization", `Bearer ${state.token}`);
      xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
      xhr.setRequestHeader("X-Taken-At", new Date(file.lastModified || Date.now()).toISOString());
      xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) setRow(row, "Uploading", "", e.loaded / e.total);
      };
      xhr.onload = () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status >= 200 && xhr.status < 300) {
          setRow(row, data.duplicate ? "Already in your library" : "Done", "done", 1);
          resolve(true);
        } else {
          if (xhr.status === 401) handleSignedOut();
          setRow(row, data.error || "Failed", "err");
          resolve(false);
        }
      };
      xhr.onerror = () => { setRow(row, "Network error", "err"); resolve(false); };
      xhr.send(file);
    });
  }

  // ---------- auth actions ----------
  async function onLogin(e) {
    e.preventDefault();
    setAuthMsg("");
    const btn = $("loginForm").querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      const res = await api("POST", "/api/auth/login", {
        email: $("loginEmail").value, password: $("loginPassword").value,
      });
      $("loginPassword").value = "";
      setSession(res.token, res.user);
      showApp();
    } catch (err) {
      setAuthMsg(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function sendSignupOtp() {
    setAuthMsg("");
    const pw = $("signupPassword").value;
    if (pw !== $("signupConfirm").value) return setAuthMsg("The two passwords do not match.");
    const sendBtn = $("signupSendOtpBtn");
    const resendBtn = $("signupResendOtp");
    sendBtn.disabled = true;
    resendBtn.disabled = true;
    try {
      const res = await api("POST", "/api/auth/signup/send-otp", {
        full_name: $("signupName").value,
        email: $("signupEmail").value,
        password: pw,
      });
      if (!res.sent) {
        setAuthMsg(res.message);
        return;
      }
      ["signupName", "signupEmail", "signupPassword", "signupConfirm"].forEach((id) => {
        $(id).readOnly = true;
      });
      $("signupSendOtpBtn").classList.add("hidden");
      $("signupOtpSection").classList.remove("hidden");
      $("signupCode").value = "";
      $("signupCode").classList.remove("input-error");
      setAuthMsg(res.message, "ok");
      $("signupCode").focus();
    } catch (err) {
      setAuthMsg(err.message);
    } finally {
      sendBtn.disabled = false;
      resendBtn.disabled = false;
    }
  }

  async function onSendLoginOtp(e) {
    e.preventDefault();
    setAuthMsg("");
    const email = $("otpLoginEmail").value.trim();
    const btn = $("otpLoginSendForm").querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      const res = await api("POST", "/api/auth/login/send-otp", { email });
      if (!res.sent) {
        setAuthMsg(res.message);
        return;
      }
      state.otpLoginEmail = email;
      $("otpLoginSendForm").classList.add("hidden");
      $("otpLoginVerifyForm").classList.remove("hidden");
      resetLoginOtpUi();
      $("otpLoginPrompt").textContent = `Enter the 6-digit OTP sent to ${email}. Valid for 5 minutes.`;
      setAuthMsg(res.message, "ok");
      $("otpLoginCode").focus();
    } catch (err) {
      setAuthMsg(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function onVerifyLoginOtp(e) {
    e.preventDefault();
    setAuthMsg("");
    $("otpLoginCode").classList.remove("input-error");
    const btn = $("otpLoginVerifyBtn");
    btn.disabled = true;
    try {
      const res = await api("POST", "/api/auth/login/verify-otp", {
        email: state.otpLoginEmail,
        code: $("otpLoginCode").value,
      });
      resetLoginOtpUi();
      $("otpLoginView").classList.add("hidden");
      setSession(res.token, res.user);
      showApp();
      toast("Signed in with OTP.");
    } catch (err) {
      setAuthMsg(err.message);
      $("otpLoginCode").classList.add("input-error");
      $("otpLoginCode").focus();
    } finally {
      btn.disabled = false;
    }
  }

  async function onSignup(e) {
    e.preventDefault();
    if ($("signupOtpSection").classList.contains("hidden")) {
      return sendSignupOtp();
    }
    setAuthMsg("");
    $("signupCode").classList.remove("input-error");
    const pw = $("signupPassword").value;
    if (pw !== $("signupConfirm").value) return setAuthMsg("The two passwords do not match.");
    const btn = $("signupSubmitBtn");
    btn.disabled = true;
    try {
      const res = await api("POST", "/api/auth/signup", {
        full_name: $("signupName").value,
        email: $("signupEmail").value,
        password: pw,
        code: $("signupCode").value,
      });
      resetSignupOtpUi(true);
      setSession(res.token, res.user);
      showApp();
      toast("Your account is ready. You have 1 TB of storage.");
    } catch (err) {
      setAuthMsg(err.message);
      if (/wrong otp/i.test(err.message)) {
        $("signupCode").classList.add("input-error");
        $("signupCode").focus();
      }
    } finally {
      btn.disabled = false;
    }
  }

  async function onForgot(e) {
    e.preventDefault();
    setAuthMsg("");
    const email = $("forgotEmail").value.trim();
    const btn = $("forgotForm").querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      const res = await api("POST", "/api/auth/forgot", { email });
      if (!res.sent) {
        setAuthMsg(res.message);
        return;
      }
      state.resetEmail = email;
      $("forgotForm").classList.add("hidden");
      $("resetForm").classList.remove("hidden");
      resetOtpUi();
      setAuthMsg(res.message, "ok");
      $("resetCode").focus();
    } catch (err) {
      setAuthMsg(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function onVerifyOtp() {
    setAuthMsg("");
    $("resetCode").classList.remove("input-error");
    const btn = $("verifyOtpBtn");
    btn.disabled = true;
    try {
      const res = await api("POST", "/api/auth/verify-otp", {
        email: state.resetEmail, code: $("resetCode").value,
      });
      $("resetCode").readOnly = true;
      $("verifyOtpBtn").classList.add("hidden");
      $("resetPasswordFields").classList.remove("hidden");
      setAuthMsg(res.message || "SUCCESS OTP", "ok");
      $("resetPassword").focus();
    } catch (err) {
      setAuthMsg(err.message);
      $("resetCode").classList.add("input-error");
      $("resetCode").focus();
    } finally {
      btn.disabled = false;
    }
  }

  async function onReset(e) {
    e.preventDefault();
    if ($("resetPasswordFields").classList.contains("hidden")) {
      return onVerifyOtp();
    }
    setAuthMsg("");
    $("resetCode").classList.remove("input-error");
    if ($("resetPassword").value !== $("resetConfirm").value) return setAuthMsg("The two passwords do not match.");
    const btn = $("resetSubmitBtn");
    btn.disabled = true;
    try {
      await api("POST", "/api/auth/reset", {
        email: state.resetEmail, code: $("resetCode").value, new_password: $("resetPassword").value,
      });
      $("loginEmail").value = state.resetEmail;
      $("loginPassword").value = "";
      resetOtpUi();
      $("forgotView").classList.add("hidden");
      switchAuthTab("login");
      setAuthMsg("Your password was reset. Sign in with your new password.", "ok");
    } catch (err) {
      setAuthMsg(err.message);
      if (/wrong otp/i.test(err.message)) {
        $("resetCode").readOnly = false;
        $("resetCode").classList.add("input-error");
        $("resetCode").focus();
      }
    } finally {
      btn.disabled = false;
    }
  }

  async function signOut() {
    closeAccountMenu();
    try { await api("POST", "/api/auth/logout", {}); } catch { /* already signed out */ }
    clearSession();
    showAuth("You have signed out.");
  }

  async function deleteAccount() {
    closeAccountMenu();
    if (!window.confirm("Delete your account and all your photos forever? This cannot be undone.")) return;
    try {
      await api("POST", "/api/auth/delete-account", {});
      clearSession();
      showAuth("Your account has been deleted.");
    } catch (err) {
      if (err.status === 401) return handleSignedOut();
      toast(err.message);
    }
  }

  // ---------- wiring ----------
  function bindEvents() {
    document.querySelectorAll("[data-auth-tab]").forEach((b) => b.addEventListener("click", () => switchAuthTab(b.dataset.authTab)));
    document.querySelectorAll("[data-goto]").forEach((b) => b.addEventListener("click", () => {
      if (b.dataset.goto === "forgot") showForgot();
      else if (b.dataset.goto === "otp-login") showOtpLogin();
      else switchAuthTab("login");
    }));
    initPasswordToggles();
    $("loginForm").addEventListener("submit", onLogin);
    $("otpLoginSendForm").addEventListener("submit", onSendLoginOtp);
    $("otpLoginVerifyForm").addEventListener("submit", onVerifyLoginOtp);
    $("otpLoginCode").addEventListener("input", () => $("otpLoginCode").classList.remove("input-error"));
    $("otpLoginResend").addEventListener("click", () => { $("otpLoginSendForm").dispatchEvent(new Event("submit", { cancelable: true })); });
    $("otpLoginChangeEmail").addEventListener("click", () => {
      $("otpLoginVerifyForm").classList.add("hidden");
      $("otpLoginSendForm").classList.remove("hidden");
      resetLoginOtpUi();
      setAuthMsg("");
      $("otpLoginEmail").focus();
    });
    $("signupForm").addEventListener("submit", onSignup);
    $("signupCode").addEventListener("input", () => $("signupCode").classList.remove("input-error"));
    $("signupResendOtp").addEventListener("click", sendSignupOtp);
    $("signupEditBtn").addEventListener("click", () => { resetSignupOtpUi(false); setAuthMsg(""); });
    $("forgotForm").addEventListener("submit", onForgot);
    $("verifyOtpBtn").addEventListener("click", onVerifyOtp);
    $("resetForm").addEventListener("submit", onReset);
    $("resetCode").addEventListener("input", () => $("resetCode").classList.remove("input-error"));
    $("resendCode").addEventListener("click", () => { $("forgotForm").dispatchEvent(new Event("submit", { cancelable: true })); });
    $("menuBtn").addEventListener("click", (e) => { e.stopPropagation(); toggleAccountMenu(); });
    $("accountMenu").addEventListener("click", (e) => e.stopPropagation());
    document.addEventListener("click", closeAccountMenu);
    document.querySelectorAll(".mobile-nav-item").forEach((b) => b.addEventListener("click", () => {
      closeAccountMenu();
      setView(b.dataset.view);
    }));
    $("logoutBtn").addEventListener("click", signOut);
    $("deleteAccountBtn").addEventListener("click", deleteAccount);
    document.querySelectorAll(".nav-item").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
    $("uploadBtn").addEventListener("click", () => $("fileInput").click());
    $("fileInput").addEventListener("change", (e) => {
      startUploads(e.target.files);
      e.target.value = "";
    });
    $("uploadClose").addEventListener("click", () => $("uploadPanel").classList.add("hidden"));

    $("selectBtn").addEventListener("click", () => (state.selectMode ? exitSelectMode() : enterSelectMode()));
    $("bulkCancel").addEventListener("click", exitSelectMode);
    $("loadMore").addEventListener("click", () => loadMedia(false));

    $("newAlbumBtn").addEventListener("click", async () => {
      const name = await askAlbumName("New album");
      if (!name) return;
      try {
        const res = await api("POST", "/api/albums", { name });
        await loadAlbums();
        setView("album", res.album.id);
      } catch (err) {
        if (err.status === 401) return handleSignedOut();
        toast(err.message);
      }
    });
    $("renameAlbumBtn").addEventListener("click", async () => {
      const album = state.albums.find((a) => a.id === state.albumId);
      if (!album) return;
      const name = await askAlbumName("Rename album", album.name);
      if (!name) return;
      try {
        await api("POST", "/api/albums/rename", { album_id: album.id, name });
        await loadAlbums();
        $("viewTitle").textContent = name;
      } catch (err) {
        if (err.status === 401) return handleSignedOut();
        toast(err.message);
      }
    });
    $("deleteAlbumBtn").addEventListener("click", async () => {
      const album = state.albums.find((a) => a.id === state.albumId);
      if (!album || !window.confirm(`Delete the album "${album.name}"? Its photos stay in your library.`)) return;
      try {
        await api("POST", "/api/albums/delete", { album_id: album.id });
        toast("Album deleted");
        await loadAlbums();
        setView("albums");
      } catch (err) {
        if (err.status === 401) return handleSignedOut();
        toast(err.message);
      }
    });
    $("emptyTrashBtn").addEventListener("click", async () => {
      if (!window.confirm("Delete everything in the trash forever? This cannot be undone.")) return;
      try {
        const res = await api("POST", "/api/media/empty-trash", {});
        toast(`Deleted ${res.count} item${res.count === 1 ? "" : "s"} forever`);
        await afterChange();
      } catch (err) {
        if (err.status === 401) return handleSignedOut();
        toast(err.message);
      }
    });

    $("lbClose").addEventListener("click", closeLightbox);
    $("lbPrev").addEventListener("click", () => lbStep(-1));
    $("lbNext").addEventListener("click", () => lbStep(1));
    $("lbFav").addEventListener("click", lbFavorite);
    $("lbTrash").addEventListener("click", lbTrash);
    document.addEventListener("keydown", (e) => {
      if ($("lightbox").classList.contains("hidden")) return;
      if (e.key === "Escape") closeLightbox();
      if (e.key === "ArrowLeft") lbStep(-1);
      if (e.key === "ArrowRight") lbStep(1);
    });

    // Drag and drop uploads (only when signed in).
    const isFileDrag = (e) => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    window.addEventListener("dragover", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (state.token) $("dropHint").classList.remove("hidden");
    });
    window.addEventListener("dragleave", (e) => {
      if (e.relatedTarget === null) $("dropHint").classList.add("hidden");
    });
    window.addEventListener("drop", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      $("dropHint").classList.add("hidden");
      if (state.token && e.dataTransfer.files.length) startUploads(e.dataTransfer.files);
    });
  }

  async function boot() {
    bindEvents();
    if (state.token) {
      try {
        const me = await api("GET", "/api/auth/me");
        if (me.authenticated && me.user) {
          state.user = me.user;
          renderProfile(me.user);
          showApp();
          return;
        }
      } catch { /* fall through to sign in */ }
      clearSession();
    }
    showAuth();
  }

  boot();
})();
