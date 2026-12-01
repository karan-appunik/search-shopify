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
    dirty: false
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

  const fmtDate = (value) => (value ? new Date(value).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "—");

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

    const posts = data.data.posts || [];

    if (!posts.length) {
      wrap.innerHTML = `<p class="muted">No posts yet. Click “+ New post” to write the first one.</p>`;
      return;
    }

    wrap.innerHTML = `
      <table>
        <thead><tr><th>Title</th><th>Status</th><th>Category</th><th>Published</th><th>Updated</th><th></th></tr></thead>
        <tbody>
          ${posts.map((p) => `
            <tr>
              <td><div class="blog-row-title">${esc(p.title)}</div><div class="muted">/blog/${esc(p.slug)}</div></td>
              <td>${p.status === "published" ? `<span class="badge ok">Published</span>` : `<span class="badge draft">Draft</span>`}</td>
              <td>${esc(p.category)}</td>
              <td>${fmtDate(p.publishedAt)}</td>
              <td>${fmtDate(p.updatedAt)}</td>
              <td class="blog-row-actions">
                <button type="button" class="btn-link" data-edit="${esc(p._id)}">Edit</button>
                ${p.status === "published" ? `<a class="btn-link" href="${SITE}/blog/${encodeURIComponent(p.slug)}" target="_blank" rel="noopener">View ↗</a>` : ""}
              </td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    `;
  }

  $("blog-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-edit]");
    if (button) openEditor(button.dataset.edit);
  });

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
    document.querySelectorAll(".blog-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.view === view));
    $("blog-content").hidden = view !== "write";
    $("blog-preview").hidden = view !== "preview";
  }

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
    if (!cover.hidden && cover.getAttribute("src") !== coverUrl) cover.src = coverUrl;
  }

  function fillForm(post) {
    for (const [key, id] of Object.entries(FIELDS)) {
      $(id).value = post?.[key] ?? "";
    }

    $("blog-tags").value = (post?.tags || []).join(", ");
    if (!post) $("blog-category").value = blog.categories[0];

    blog.currentId = post?._id || null;
    blog.currentStatus = post?.status || "draft";
    blog.slugEdited = Boolean(post);
    blog.dirty = false;

    const live = $("blog-view-live");
    live.hidden = blog.currentStatus !== "published";
    if (!live.hidden) live.href = `${SITE}/blog/${encodeURIComponent(post.slug)}`;

    $("blog-delete").hidden = !blog.currentId;
    $("blog-publish").textContent = blog.currentStatus === "published" ? "Update" : "Publish";
    $("blog-save-draft").textContent = blog.currentStatus === "published" ? "Unpublish (save as draft)" : "Save draft";

    setView("write");
    updateMeta();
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
      data.data.status === "published"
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

    blog.dirty = false;
    closeEditor();
  });

  $("blog-new").addEventListener("click", () => openEditor(null));
  $("blog-back").addEventListener("click", closeEditor);

  $("blog-editor").addEventListener("input", (event) => {
    blog.dirty = true;

    if (event.target.id === "blog-slug") blog.slugEdited = true;
    if (event.target.id === "blog-title" && !blog.slugEdited) $("blog-slug").value = slugify(event.target.value);

    updateMeta();
  });

  document.querySelectorAll(".blog-tab").forEach((tab) => {
    tab.addEventListener("click", async () => {
      if (tab.dataset.view === "preview") {
        $("blog-preview").innerHTML = `<p class="muted">Loading preview…</p>`;
        setView("preview");

        const { ok, data } = await api("POST", "/dev-api/blog/preview", { content: $("blog-content").value });
        // HTML comes from the backend renderer, which escapes raw
        // HTML and unsafe links.
        $("blog-preview").innerHTML = ok
          ? (data.data.html || `<p class="muted">Nothing to preview yet.</p>`)
          : `<p class="error">${esc(data.message || "Preview failed")}</p>`;
      } else {
        setView("write");
      }
    });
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
