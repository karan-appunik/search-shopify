// =========================================================
// DEVELOPER DASHBOARD — BLOG EDITOR
// =========================================================
//
// Write, preview, publish, edit and delete the posts shown on
// askmerce.space/blog. Everything goes through this same origin's
// /dev-api/blog/* routes (server.js), which hold the backend
// secret. Posts are written in Markdown; the backend renders and
// cleans the HTML.
// =========================================================

(function () {
  const SITE = "https://askmerce.space";
  const $ = (id) => document.getElementById(id);

  const blog = {
    loaded: false,
    categories: null,
    currentId: null,
    currentStatus: "draft",
    slugEdited: false,
    dirty: false,
    posts: [],
    filter: "all",
    previewTimer: 0
  };

  const esc = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));

  const slugify = (value) =>
    String(value || "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 100);

  // Dates are always shown in India time, the same as the website.
  const fmtDate = (value) =>
    value
      ? new Date(value).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" })
      : "—";

  // "YYYY-MM-DD" of an instant in India time.
  const istDay = (value) => new Date(new Date(value).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

  const isScheduled = (post) => post.status === "published" && post.publishedAt && new Date(post.publishedAt) > new Date();

  // draft | scheduled | published
  const postState = (post) => (post.status !== "published" ? "draft" : isScheduled(post) ? "scheduled" : "published");

  // The chosen date is in the future (India time) = the post will be scheduled.
  const chosenDateIsFuture = () => {
    const value = $("blog-date").value;
    return Boolean(value) && value > istDay(Date.now());
  };

  async function api(method, path, body) {
    const options = { method, headers: { Accept: "application/json" } };

    if (body !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }

    try {
      const response = await fetch(path, options);
      const data = await response.json().catch(() => ({ success: false, message: "Invalid response" }));
      return { ok: response.ok && data.success !== false, data };
    } catch {
      return { ok: false, data: { success: false, message: "Network error — please try again." } };
    }
  }

  // ---------------------------------------------------------
  // LIST
  // ---------------------------------------------------------

  async function loadList() {
    const wrap = $("blog-list");
    wrap.innerHTML = `<p class="muted">Loading…</p>`;

    const { ok, data } = await api("GET", "/dev-api/blog/posts");

    if (!ok) {
      wrap.innerHTML = `<p class="error">${esc(data.message || "Unable to load posts")}</p>`;
      return;
    }

    blog.posts = data.data.posts || [];
    renderList();
  }

  function statusBadge(post) {
    const state = postState(post);
    if (state === "scheduled") return `<span class="badge scheduled">Scheduled</span><span class="muted bl-slug">Goes live ${fmtDate(post.publishedAt)}</span>`;
    return state === "published" ? `<span class="badge ok">Published</span>` : `<span class="badge draft">Draft</span>`;
  }

  function renderList() {
    const wrap = $("blog-list");
    const all = blog.posts;
    const count = (state) => all.filter((p) => postState(p) === state).length;

    $("blog-count-all").textContent = all.length;
    $("blog-count-published").textContent = count("published");
    $("blog-count-scheduled").textContent = count("scheduled");
    $("blog-count-draft").textContent = count("draft");

    const posts = blog.filter === "all" ? all : all.filter((p) => postState(p) === blog.filter);

    if (!posts.length) {
      wrap.innerHTML = `<p class="muted bl-empty">${all.length ? "No posts here." : "No posts yet. Click “+ New post” to write the first one."}</p>`;
      return;
    }

    wrap.innerHTML = `
      <table class="bl-table">
        <thead><tr><th>Post</th><th>Status</th><th>Category</th><th>Publish date</th><th>Updated</th><th></th></tr></thead>
        <tbody>
          ${posts.map((p) => `
            <tr>
              <td><div class="bl-post-cell">
                ${/^https:\/\//i.test(p.coverImageUrl || "") ? `<img class="bl-thumb" src="${esc(p.coverImageUrl)}" alt="" loading="lazy" />` : `<span class="bl-thumb bl-thumb-empty"></span>`}
                <span><span class="blog-row-title">${esc(p.title)}</span><span class="muted bl-slug">/blog/${esc(p.slug)}</span></span>
              </div></td>
              <td>${statusBadge(p)}</td>
              <td>${esc(p.category)}</td>
              <td>${p.status === "draft" && !p.publishedAt ? "—" : fmtDate(p.publishedAt)}</td>
              <td>${fmtDate(p.updatedAt)}</td>
              <td><div class="blog-row-actions">
                <button type="button" class="btn-link" data-edit="${esc(p._id)}">Edit</button>
                ${postState(p) === "published" ? `<a class="btn-link" href="${SITE}/blog/${encodeURIComponent(p.slug)}" target="_blank" rel="noopener">View ↗</a>` : ""}
              </div></td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    `;
  }

  $("blog-filters").addEventListener("click", (event) => {
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    blog.filter = button.dataset.filter;
    document.querySelectorAll("#blog-filters button").forEach((b) => b.classList.toggle("on", b === button));
    renderList();
  });

  $("blog-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-edit]");
    if (button) openEditor(button.dataset.edit);
  });

  // ---------------------------------------------------------
  // COVER IMAGE UPLOAD
  // ---------------------------------------------------------
  //
  // The file is sent exactly as chosen: no resizing, no conversion.
  // PNG / JPG / WebP, max 1 MB. A different pixel size only shows a
  // warning (recommended 1200 x 630).
  // ---------------------------------------------------------

  const COVER_TYPES = ["image/png", "image/jpeg", "image/webp"];
  const COVER_MAX_BYTES = 1024 * 1024;

  function coverNote(kind, text) {
    const note = $("blog-cover-note");
    note.hidden = !text;
    note.className = `bl-cover-note ${kind || ""}`;
    note.textContent = text || "";
  }

  function resetCoverNote() {
    coverNote("", "");
    $("blog-cover-frame").classList.remove("busy", "drag");
  }

  // Read the pixel size in the browser (the file itself is untouched).
  function readImageSize(file) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { resolve({ width: img.naturalWidth, height: img.naturalHeight, url }); };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
      img.src = url;
    });
  }

  async function discardUploadedImage() {
    const id = blog.uploadedId;
    blog.uploadedId = null;
    // Only images uploaded in this session and never saved with a post.
    if (id) await api("DELETE", `/dev-api/blog/images/${id}`);
  }

  async function uploadCover(file) {
    if (!file) return;

    if (!COVER_TYPES.includes(file.type)) return coverNote("err", "Only PNG, JPG or WebP images are allowed.");
    if (file.size > COVER_MAX_BYTES) return coverNote("err", `This image is ${(file.size / 1048576).toFixed(1)} MB. The maximum is 1 MB.`);

    const size = await readImageSize(file);
    if (!size) return coverNote("err", "This file could not be read as an image.");

    const frame = $("blog-cover-frame");
    frame.classList.add("busy");
    coverNote("", "Uploading…");

    let result;

    try {
      const response = await fetch("/dev-api/blog/images", {
        method: "POST",
        headers: { "Content-Type": file.type, Accept: "application/json" },
        body: file
      });
      result = { ok: response.ok, data: await response.json().catch(() => ({ success: false, message: "Invalid response" })) };
    } catch {
      result = { ok: false, data: { message: "Network error — please try again." } };
    }

    frame.classList.remove("busy");

    if (!result.ok || result.data.success === false) {
      URL.revokeObjectURL(size.url);
      return coverNote("err", result.data.message || "Upload failed.");
    }

    await discardUploadedImage(); // a previous, still unsaved upload

    blog.uploadedId = result.data.data.id;
    $("blog-cover-url").value = result.data.data.url;
    // Show the local file; the public address only works once the website serves it.
    const preview = $("blog-cover-preview");
    preview.src = size.url;
    blog.coverShown = result.data.data.url;
    setDirty(true);
    updateMeta();

    coverNote(
      size.width === 1200 && size.height === 630 ? "" : "warn",
      size.width === 1200 && size.height === 630
        ? ""
        : `Recommended size is 1200 × 630 px; this image is ${size.width} × ${size.height}.`
    );
  }

  async function removeCover() {
    await discardUploadedImage();
    $("blog-cover-url").value = "";
    blog.coverShown = "";
    $("blog-cover-preview").removeAttribute("src");
    coverNote("", "");
    setDirty(true);
    updateMeta();
  }

  $("blog-cover-upload").addEventListener("click", () => $("blog-cover-file").click());
  $("blog-cover-remove").addEventListener("click", removeCover);
  $("blog-cover-file").addEventListener("change", (event) => {
    uploadCover(event.target.files[0]);
    event.target.value = "";
  });

  {
    const frame = $("blog-cover-frame");
    frame.addEventListener("click", () => $("blog-cover-file").click());
    frame.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); $("blog-cover-file").click(); }
    });
    ["dragenter", "dragover"].forEach((name) =>
      frame.addEventListener(name, (event) => { event.preventDefault(); frame.classList.add("drag"); })
    );
    ["dragleave", "drop"].forEach((name) =>
      frame.addEventListener(name, (event) => { event.preventDefault(); frame.classList.remove("drag"); })
    );
    frame.addEventListener("drop", (event) => uploadCover(event.dataTransfer?.files?.[0]));
  }

  // ---------------------------------------------------------
  // EDITOR
  // ---------------------------------------------------------

  const FIELDS = {
    title: "blog-title",
    slug: "blog-slug",
    seoTitle: "blog-seo-title",
    excerpt: "blog-excerpt",
    content: "blog-content",
    category: "blog-category",
    author: "blog-author",
    coverImageUrl: "blog-cover-url",
    coverImageAlt: "blog-cover-alt"
  };

  async function loadCategories() {
    if (blog.categories) return;

    const { ok, data } = await api("GET", "/dev-api/blog/categories");
    blog.categories = ok ? data.data : ["Guides", "Shopify search", "Askmerce updates"];
    $("blog-category").innerHTML = blog.categories.map((c) => `<option>${esc(c)}</option>`).join("");
  }

  function showMessage(kind, text, list) {
    const box = $("blog-message");
    box.className = `blog-message ${kind}`;
    box.innerHTML = esc(text) + (list && list.length > 1 ? `<ul>${list.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : "");
    box.hidden = false;
    box.scrollIntoView({ block: "nearest" });
  }

  function setView(view) {
    blog.view = view;
    document.querySelectorAll(".blog-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.view === view));
    $("blog-panes").classList.toggle("split", view === "split");
    $("blog-content").hidden = view === "preview";
    $("blog-preview").hidden = view === "write";
    if (view !== "write") refreshPreview();
  }

  // Preview from the backend renderer (the same HTML the website shows).
  async function refreshPreview() {
    const box = $("blog-preview");
    if (!box.innerHTML) box.innerHTML = `<p class="muted">Loading preview…</p>`;

    const { ok, data } = await api("POST", "/dev-api/blog/preview", { content: $("blog-content").value });
    // HTML comes from the backend renderer, which escapes raw
    // HTML and unsafe links.
    box.innerHTML = ok
      ? (data.data.html || `<p class="muted">Nothing to preview yet.</p>`)
      : `<p class="error">${esc(data.message || "Preview failed")}</p>`;
  }

  function setDirty(value) {
    blog.dirty = value;
    $("blog-dirty").hidden = !value;
  }

  const toDateInput = (value) => {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : istDay(date);
  };

  function updateMeta() {
    const title = $("blog-title").value.trim();
    const seoTitle = $("blog-seo-title").value.trim();
    const slug = $("blog-slug").value.trim() || slugify(title);

    $("blog-slug-preview").textContent = slug || "…";
    $("serp-slug").textContent = slug || "…";
    $("serp-title").textContent = `${seoTitle || title || "Post title"} — Askmerce Blog`;
    $("serp-desc").textContent = $("blog-excerpt").value.trim() || "Description";

    document.querySelectorAll(".blog-editor .count").forEach((el) => {
      const length = $(el.dataset.for).value.length;
      const max = Number(el.dataset.max);
      el.textContent = `${length}/${max}`;
      el.classList.toggle("over", length > max || (el.dataset.for === "blog-excerpt" && length > 0 && length < 50));
    });

    const coverUrl = $("blog-cover-url").value.trim();
    const cover = $("blog-cover-preview");
    cover.hidden = !/^https:\/\//i.test(coverUrl);
    $("blog-cover-empty").hidden = !cover.hidden;
    $("blog-cover-remove").hidden = cover.hidden;
    // An image just uploaded is shown from the local file (blog.coverShown
    // remembers which link that preview belongs to).
    if (!cover.hidden && blog.coverShown !== coverUrl && cover.getAttribute("src") !== coverUrl) cover.src = coverUrl;
  }

  // "Schedule" when the chosen date is in the future, otherwise Publish / Update.
  function updatePublishButton() {
    const button = $("blog-publish");

    if (chosenDateIsFuture()) button.textContent = blog.currentStatus === "published" ? "Update schedule" : "Schedule";
    else button.textContent = blog.currentStatus === "published" ? "Update" : "Publish";
  }

  function fillForm(post) {
    for (const [key, id] of Object.entries(FIELDS)) {
      $(id).value = post?.[key] ?? "";
    }

    $("blog-tags").value = (post?.tags || []).join(", ");
    $("blog-date").value = toDateInput(post?.publishedAt);
    $("blog-preview").innerHTML = "";
    if (!post) $("blog-category").value = blog.categories[0];

    blog.currentId = post?._id || null;
    blog.currentStatus = post?.status || "draft";
    blog.slugEdited = Boolean(post);
    setDirty(false);

    blog.currentPublishedAt = post?.publishedAt || null;
    blog.uploadedId = null; // image uploaded in this editing session, not saved with a post yet
    blog.coverShown = "";
    resetCoverNote();

    const state = post ? postState(post) : "draft";
    const status = $("blog-status");
    status.textContent = { draft: "Draft", scheduled: "Scheduled", published: "Published" }[state];
    status.className = `bl-status ${state === "published" ? "ok" : state}`;

    const live = $("blog-view-live");
    live.hidden = state !== "published";
    if (!live.hidden) live.href = `${SITE}/blog/${encodeURIComponent(post.slug)}`;

    $("blog-delete").hidden = !blog.currentId;
    updatePublishButton();
    $("blog-save-draft").textContent = blog.currentStatus === "published" ? "Unpublish (save as draft)" : "Save draft";

    setView("write");
    updateMeta();
    updatePublishButton();
  }

  async function openEditor(id) {
    await loadCategories();
    $("blog-message").hidden = true;

    if (id) {
      const { ok, data } = await api("GET", `/dev-api/blog/posts/${encodeURIComponent(id)}`);

      if (!ok) {
        alert(data.message || "Unable to open this post.");
        return;
      }

      fillForm(data.data);
    } else {
      fillForm(null);
    }

    $("blog-list-view").hidden = true;
    $("blog-editor").hidden = false;
    $("blog-title").focus();
  }

  function closeEditor() {
    if (blog.dirty && !confirm("You have unsaved changes. Leave without saving?")) return;

    discardUploadedImage();
    $("blog-editor").hidden = true;
    $("blog-list-view").hidden = false;
    loadList();
  }

  function collect(status) {
    const body = { status };

    for (const [key, id] of Object.entries(FIELDS)) {
      body[key] = $(id).value;
    }

    body.slug = body.slug.trim() || slugify(body.title);
    body.tags = $("blog-tags").value.split(",").map((t) => t.trim()).filter(Boolean);
    body.publishedAt = $("blog-date").value;

    return body;
  }

  async function save(status) {
    if (status === "draft" && blog.currentStatus === "published" &&
        !confirm("This will remove the post from the website and keep it as a draft. Continue?")) {
      return;
    }

    const buttons = [$("blog-save-draft"), $("blog-publish"), $("blog-delete")];
    buttons.forEach((b) => { b.disabled = true; });

    const body = collect(status);
    const { ok, data } = blog.currentId
      ? await api("PUT", `/dev-api/blog/posts/${encodeURIComponent(blog.currentId)}`, body)
      : await api("POST", "/dev-api/blog/posts", body);

    buttons.forEach((b) => { b.disabled = false; });

    if (!ok) {
      showMessage("err", data.errors?.length > 1 ? "Please fix these before saving:" : (data.message || "Could not save."), data.errors);
      return;
    }

    fillForm(data.data);
    showMessage(
      "ok",
      postState(data.data) === "scheduled"
        ? `Scheduled. It goes live on ${fmtDate(data.data.publishedAt)} (India time) at askmerce.space/blog/${data.data.slug}`
        : data.data.status === "published"
          ? `Published. It is live at askmerce.space/blog/${data.data.slug}`
          : "Saved as draft. It is not visible on the website."
    );
  }

  $("blog-editor").addEventListener("submit", (event) => {
    event.preventDefault();
    const status = event.submitter?.value === "published" ? "published" : "draft";
    save(status);
  });

  $("blog-delete").addEventListener("click", async () => {
    if (!blog.currentId) return;
    if (!confirm("Delete this post permanently? This can't be undone.")) return;

    const { ok, data } = await api("DELETE", `/dev-api/blog/posts/${encodeURIComponent(blog.currentId)}`);

    if (!ok) {
      showMessage("err", data.message || "Could not delete.");
      return;
    }

    setDirty(false);
    closeEditor();
  });

  $("blog-new").addEventListener("click", () => openEditor(null));
  $("blog-back").addEventListener("click", closeEditor);

  $("blog-editor").addEventListener("input", (event) => {
    setDirty(true);

    // Side by side: refresh the preview shortly after typing stops.
    if (event.target.id === "blog-content" && blog.view === "split") {
      clearTimeout(blog.previewTimer);
      blog.previewTimer = setTimeout(refreshPreview, 600);
    }

    if (event.target.id === "blog-cover-url") coverNote("", "");
    if (event.target.id === "blog-slug") blog.slugEdited = true;
    if (event.target.id === "blog-title" && !blog.slugEdited) $("blog-slug").value = slugify(event.target.value);

    updateMeta();
    updatePublishButton();
  });

  document.querySelectorAll(".blog-tab").forEach((tab) => {
    tab.addEventListener("click", () => setView(tab.dataset.view));
  });

  window.addEventListener("beforeunload", (event) => {
    if (blog.dirty && !$("blog-editor").hidden) event.preventDefault();
  });

  // Load the list the first time the Blog tab is opened.
  $("tabs").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-tab]");
    if (button?.dataset.tab === "blog" && !blog.loaded) {
      blog.loaded = true;
      loadList();
    }
  });
})();
